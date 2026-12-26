/**
 * End-to-end: an instrumented Express app in a SEPARATE PROCESS sends runtime
 * events over HTTP to the extension-side ingest server; the host collector
 * builds traces that resolve to static routes and correlate in the overlay.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceCollector } from '../src/runtime/TraceCollector.ts';
import { RuntimeTraceServerController } from '../src/runtime/transport/RuntimeTraceServerController.ts';
import {
  ENV_TRACE_ENDPOINT,
  ENV_TRACE_ENDPOINT_FILE,
  ENV_TRACE_TOKEN,
} from '../src/runtime/transport/protocol.ts';
import { createTraceOverlay } from '../src/runtime/TraceOverlay.ts';
import { resolveRuntimeTraceRouteIds } from '../shared/runtimeTrace.ts';
import { analyzeWithCallChains, fixtureRoot } from './helpers.ts';
import type { StaticRouteTrace } from '../src/routes/types.ts';

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
  parsed?: {
    status: number;
    connected: boolean;
    stats: { sent: number; dropped: number; failedBatches: number };
  };
}

function runChild(env: Record<string, string | undefined>): Promise<ChildResult> {
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv[ENV_TRACE_ENDPOINT];
  delete childEnv[ENV_TRACE_TOKEN];
  delete childEnv[ENV_TRACE_ENDPOINT_FILE];
  Object.assign(childEnv, env);

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(fixtureRoot('runtime-transport'), 'child.ts')],
      { env: childEnv, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed: ChildResult['parsed'];
      try {
        parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '');
      } catch {
        parsed = undefined;
      }
      resolve({ code, stdout, stderr, parsed });
    });
  });
}

describe('runtime transport — cross-process integration', () => {
  let dir: string;
  let collector: TraceCollector;
  let controller: RuntimeTraceServerController;
  let info: { url: string; token: string; port: number };
  let staticTrace: StaticRouteTrace;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'codemap-transport-it-'));
    const analysis = analyzeWithCallChains('runtime-transport');
    const trace = analysis.routeTraces?.find(
      (t) => t.route.method === 'GET' && t.route.path === '/orders/:id',
    );
    assert.ok(trace, 'static analysis should find GET /orders/:id');
    staticTrace = trace;
  });

  after(async () => {
    await controller?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('delivers a request trace from the child app via the endpoint file', async () => {
    collector = new TraceCollector();
    const endpointFile = join(dir, 'endpoint.json');
    controller = new RuntimeTraceServerController({
      sink: collector,
      endpointFilePath: endpointFile,
    });
    info = await controller.start();

    const result = await runChild({ [ENV_TRACE_ENDPOINT_FILE]: endpointFile });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.parsed?.status, 200);
    assert.equal(result.parsed?.connected, true);
    assert.equal(result.parsed?.stats.failedBatches, 0);
    assert.ok((result.parsed?.stats.sent ?? 0) > 0);

    const traces = collector.getCompletedTraces();
    assert.equal(traces.length, 1);
    const runtime = traces[0]!;
    assert.equal(runtime.attributes?.httpMethod, 'GET');
    assert.equal(runtime.attributes?.routePattern, '/orders/:id');
    assert.ok(runtime.spans.some((s) => s.functionName === 'loadOrder'));

    // Host-side route resolution: the app never knew CodeMap's route IDs.
    const [summary] = resolveRuntimeTraceRouteIds(
      [
        {
          traceId: runtime.traceId,
          routeId: runtime.routeId,
          startedAt: runtime.startedAt,
          status: runtime.status,
          attributes: runtime.attributes,
        },
      ],
      [staticTrace.route],
    );
    assert.equal(summary!.routeId, staticTrace.routeId);

    // Overlay: the loadOrder span correlates to the static node.
    const overlay = createTraceOverlay(staticTrace, { ...runtime, routeId: staticTrace.routeId });
    const nameOf = (staticNodeId?: string) =>
      staticTrace.nodes.find((n) => n.id === staticNodeId)?.functionName;
    const described = overlay.nodes.map((n) => [nameOf(n.staticNodeId), n.observation]);
    assert.ok(
      described.some(([name, obs]) => name === 'loadOrder' && obs === 'observed'),
      `expected loadOrder observed; got ${JSON.stringify(described)}`,
    );
  });

  it('also works with explicit endpoint + token env vars', async () => {
    collector.clear();
    const result = await runChild({
      [ENV_TRACE_ENDPOINT]: info.url,
      [ENV_TRACE_TOKEN]: info.token,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(collector.getCompletedTraces().length, 1);
  });

  it('a wrong token is rejected and the app still serves the request', async () => {
    collector.clear();
    const result = await runChild({
      [ENV_TRACE_ENDPOINT]: info.url,
      [ENV_TRACE_TOKEN]: 'f'.repeat(64),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.parsed?.status, 200);
    assert.ok((result.parsed?.stats.failedBatches ?? 0) >= 1);
    assert.equal(collector.getCompletedTraces().length, 0);
  });

  it('with no endpoint configured the app runs unaffected and reports disconnected', async () => {
    collector.clear();
    const result = await runChild({
      [ENV_TRACE_ENDPOINT_FILE]: join(dir, 'does-not-exist.json'),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.parsed?.status, 200);
    assert.equal(result.parsed?.connected, false);
    assert.equal(collector.getCompletedTraces().length, 0);
  });

  it('when the extension server is stopped the app still serves the request', async () => {
    collector.clear();
    const endpointFile = join(dir, 'stale.json');
    const tmp = new RuntimeTraceServerController({
      sink: collector,
      endpointFilePath: endpointFile,
    });
    const tmpInfo = await tmp.start();
    await tmp.stop();
    const result = await runChild({
      [ENV_TRACE_ENDPOINT]: tmpInfo.url,
      [ENV_TRACE_TOKEN]: tmpInfo.token,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.parsed?.status, 200);
    assert.ok((result.parsed?.stats.failedBatches ?? 0) >= 1);
  });
});
