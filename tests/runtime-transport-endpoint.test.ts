import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  writeEndpointFile,
  readEndpointFile,
  removeEndpointFile,
  resolveTraceEndpoint,
  isLoopbackHttpUrl,
} from '../src/runtime/transport/endpointFile.ts';
import {
  ENV_TRACE_ENDPOINT,
  ENV_TRACE_TOKEN,
} from '../src/runtime/transport/protocol.ts';
import { RuntimeTraceServerController } from '../src/runtime/transport/RuntimeTraceServerController.ts';
import { TraceCollector } from '../src/runtime/TraceCollector.ts';
import { createServer, type Server } from 'node:http';
import { resolveRuntimeTraceRouteIds } from '../shared/runtimeTrace.ts';

const TOKEN = 'a'.repeat(64);
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codemap-endpoint-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('isLoopbackHttpUrl', () => {
  it('accepts loopback http URLs only', () => {
    assert.equal(isLoopbackHttpUrl('http://127.0.0.1:4000/v1/events'), true);
    assert.equal(isLoopbackHttpUrl('http://localhost:4000/v1/events'), true);
    assert.equal(isLoopbackHttpUrl('http://[::1]:4000/v1/events'), true);
    assert.equal(isLoopbackHttpUrl('https://127.0.0.1:4000/'), false);
    assert.equal(isLoopbackHttpUrl('http://evil.example/'), false);
    assert.equal(isLoopbackHttpUrl('http://127.0.0.1.evil.example/'), false);
    assert.equal(isLoopbackHttpUrl('not a url'), false);
  });
});

describe('endpoint file', () => {
  it('round-trips connection info', () => {
    const file = join(dir, 'nested', 'endpoint.json');
    writeEndpointFile(file, { url: 'http://127.0.0.1:4000/v1/events', token: TOKEN });
    const info = readEndpointFile(file);
    assert.equal(info?.url, 'http://127.0.0.1:4000/v1/events');
    assert.equal(info?.token, TOKEN);
    assert.equal(info?.pid, process.pid);
  });

  it('is written owner-only on POSIX', { skip: process.platform === 'win32' }, () => {
    const file = join(dir, 'endpoint.json');
    writeEndpointFile(file, { url: 'http://127.0.0.1:4000/v1/events', token: TOKEN });
    assert.equal(statSync(file).mode & 0o077, 0);
  });

  it('returns undefined for missing, malformed, or schema-invalid files', () => {
    assert.equal(readEndpointFile(join(dir, 'missing.json')), undefined);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{ nope');
    assert.equal(readEndpointFile(bad), undefined);
    writeFileSync(bad, JSON.stringify({ version: 1, url: 'http://127.0.0.1:1/' }));
    assert.equal(readEndpointFile(bad), undefined);
  });

  it('ignores files pointing at non-loopback hosts', () => {
    const file = join(dir, 'endpoint.json');
    writeFileSync(
      file,
      JSON.stringify({ version: 1, url: 'http://evil.example/v1/events', token: TOKEN, pid: 1, createdAt: 1 }),
    );
    assert.equal(readEndpointFile(file), undefined);
  });

  it('removes the file only when the token matches', () => {
    const file = join(dir, 'endpoint.json');
    writeEndpointFile(file, { url: 'http://127.0.0.1:4000/v1/events', token: TOKEN });
    assert.equal(removeEndpointFile(file, 'b'.repeat(64)), false);
    assert.ok(existsSync(file));
    assert.equal(removeEndpointFile(file, TOKEN), true);
    assert.ok(!existsSync(file));
    assert.equal(removeEndpointFile(file, TOKEN), false);
  });
});

describe('resolveTraceEndpoint', () => {
  it('prefers environment variables over the file', () => {
    const file = join(dir, 'endpoint.json');
    writeEndpointFile(file, { url: 'http://127.0.0.1:4000/v1/events', token: TOKEN });
    const resolved = resolveTraceEndpoint({
      env: {
        [ENV_TRACE_ENDPOINT]: 'http://127.0.0.1:5000/v1/events',
        [ENV_TRACE_TOKEN]: 'c'.repeat(64),
      },
      endpointFilePath: file,
    });
    assert.deepEqual(resolved, {
      url: 'http://127.0.0.1:5000/v1/events',
      token: 'c'.repeat(64),
      source: 'env',
    });
  });

  it('falls back to the file when env is incomplete', () => {
    const file = join(dir, 'endpoint.json');
    writeEndpointFile(file, { url: 'http://127.0.0.1:4000/v1/events', token: TOKEN });
    const resolved = resolveTraceEndpoint({
      env: { [ENV_TRACE_ENDPOINT]: 'http://127.0.0.1:5000/v1/events' },
      endpointFilePath: file,
    });
    assert.equal(resolved?.source, 'file');
  });

  it('refuses a non-loopback env endpoint', () => {
    const resolved = resolveTraceEndpoint({
      env: { [ENV_TRACE_ENDPOINT]: 'http://evil.example/', [ENV_TRACE_TOKEN]: TOKEN },
      endpointFilePath: join(dir, 'missing.json'),
    });
    assert.equal(resolved, undefined);
  });

  it('returns undefined when nothing is configured', () => {
    assert.equal(
      resolveTraceEndpoint({ env: {}, endpointFilePath: join(dir, 'missing.json') }),
      undefined,
    );
  });
});

describe('RuntimeTraceServerController', () => {
  it('starts the server, writes the endpoint file, and removes it on stop', async () => {
    const file = join(dir, 'endpoint.json');
    const controller = new RuntimeTraceServerController({
      sink: new TraceCollector(),
      endpointFilePath: file,
    });
    const info = await controller.start();
    try {
      assert.ok(controller.isRunning());
      const written = readEndpointFile(file);
      assert.equal(written?.url, info.url);
      assert.equal(written?.token, info.token);
    } finally {
      await controller.stop();
    }
    assert.ok(!controller.isRunning());
    assert.ok(!existsSync(file));
  });

  it('start is idempotent', async () => {
    const controller = new RuntimeTraceServerController({
      sink: new TraceCollector(),
      endpointFilePath: join(dir, 'endpoint.json'),
    });
    const a = await controller.start();
    const b = await controller.start();
    assert.deepEqual(a, b);
    await controller.stop();
  });

  it('concurrent start calls share one server', async () => {
    const controller = new RuntimeTraceServerController({
      sink: new TraceCollector(),
      endpointFilePath: join(dir, 'endpoint.json'),
    });
    const [a, b] = await Promise.all([controller.start(), controller.start()]);
    assert.deepEqual(a, b);
    await controller.stop();
  });

  it('does not delete an endpoint file another window overwrote', async () => {
    const file = join(dir, 'endpoint.json');
    const controller = new RuntimeTraceServerController({
      sink: new TraceCollector(),
      endpointFilePath: file,
    });
    await controller.start();
    writeEndpointFile(file, { url: 'http://127.0.0.1:4999/v1/events', token: 'd'.repeat(64) });
    await controller.stop();
    assert.ok(existsSync(file));
    assert.match(readFileSync(file, 'utf8'), /4999/);
  });

  it('formats an env snippet for the instrumented app', async () => {
    const controller = new RuntimeTraceServerController({
      sink: new TraceCollector(),
      endpointFilePath: join(dir, 'endpoint.json'),
    });
    assert.equal(controller.getEnvSnippet(), undefined);
    const info = await controller.start();
    assert.equal(
      controller.getEnvSnippet(),
      `${ENV_TRACE_ENDPOINT}=${info.url}\n${ENV_TRACE_TOKEN}=${info.token}`,
    );
    await controller.stop();
  });

  it('rejects with a clear error when the port is taken and stays stopped', async () => {
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as { port: number }).port;
    const file = join(dir, 'endpoint.json');
    try {
      const controller = new RuntimeTraceServerController({
        sink: new TraceCollector(),
        endpointFilePath: file,
        port,
      });
      await assert.rejects(controller.start(), new RegExp(String(port)));
      assert.ok(!controller.isRunning());
      assert.ok(!existsSync(file));
      // A later start on a free port must still work.
    } finally {
      blocker.close();
    }
  });
});

describe('resolveRuntimeTraceRouteIds (host-side route matching)', () => {
  const routes = [
    { id: 'route:a', method: 'GET' as const, path: '/orders/:id' },
    { id: 'route:b', method: 'POST' as const, path: '/orders' },
  ];
  const base = { startedAt: 1, status: 'completed' as const };

  it('fills routeId from method + route pattern', () => {
    const [s] = resolveRuntimeTraceRouteIds(
      [{ ...base, traceId: 't1', attributes: { httpMethod: 'get', routePattern: '/orders/:id' } }],
      routes,
    );
    assert.equal(s!.routeId, 'route:a');
  });

  it('ignores trailing slashes', () => {
    const [s] = resolveRuntimeTraceRouteIds(
      [{ ...base, traceId: 't1', attributes: { httpMethod: 'POST', routePattern: '/orders/' } }],
      routes,
    );
    assert.equal(s!.routeId, 'route:b');
  });

  it('keeps an existing routeId', () => {
    const [s] = resolveRuntimeTraceRouteIds(
      [{ ...base, traceId: 't1', routeId: 'route:x', attributes: { httpMethod: 'GET', routePattern: '/orders/:id' } }],
      routes,
    );
    assert.equal(s!.routeId, 'route:x');
  });

  it('leaves unmatched or metadata-less traces unchanged', () => {
    const input = [
      { ...base, traceId: 't1', attributes: { httpMethod: 'DELETE', routePattern: '/orders/:id' } },
      { ...base, traceId: 't2' },
    ];
    const out = resolveRuntimeTraceRouteIds(input, routes);
    assert.equal(out[0]!.routeId, undefined);
    assert.equal(out[1]!.routeId, undefined);
  });

  it('does not mutate its input', () => {
    const input = [{ ...base, traceId: 't1', attributes: { httpMethod: 'GET', routePattern: '/orders/:id' } }];
    resolveRuntimeTraceRouteIds(input, routes);
    assert.equal((input[0] as { routeId?: string }).routeId, undefined);
  });
});
