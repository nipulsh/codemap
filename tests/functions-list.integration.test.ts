import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFixture } from './helpers.ts';
import { FunctionFlowService } from '../src/routes/FunctionFlowService.ts';
import { safeParseExtensionToWebview } from '../shared/messages.ts';
import {
  describeFunctionCatalog,
  filterFunctionCatalog,
} from '../shared/functionFlow.ts';
import type { RouteTraceDataWire } from '../shared/routeTrace.ts';

const LIMIT = 200;

/** Host side: what ArchitecturePanel.sendRouteTraceData() posts. */
function hostRouteTraceData(fixture: string): RouteTraceDataWire {
  const result = analyzeFixture(fixture);
  const svc = new FunctionFlowService({
    workspaceRoot: result.workspaceRoot,
    files: result.files,
    tsconfigs: result.tsconfigs,
  });
  return {
    routes: result.routes,
    traces: result.routeTraces ?? [],
    runtimeTraces: [],
    functions: svc.catalog(),
  };
}

/** Webview side: validate like useExtensionMessages, then derive the list status. */
function webviewStatus(payload: unknown, query = '', workspaceRoot?: string) {
  const parsed = safeParseExtensionToWebview({ type: 'routeTrace:data', payload });
  assert.equal(parsed.success, true, parsed.success ? '' : parsed.error.message);
  if (!parsed.success || parsed.data.type !== 'routeTrace:data') {
    throw new Error('unreachable');
  }
  const functions = parsed.data.payload.functions;
  const matches = functions ? filterFunctionCatalog(functions, query, LIMIT) : [];
  return {
    functions,
    status: describeFunctionCatalog(functions, {
      matchCount: matches.length,
      limit: LIMIT,
      workspaceRoot,
    }),
  };
}

describe('functions list: host analysis → message schema → webview status', () => {
  it('lists functions of a JS-only workspace (default export, arrow const, plain function)', () => {
    const payload = hostRouteTraceData('functions-list/js-app');
    const { functions, status } = webviewStatus(payload);
    const names = (functions ?? []).map((f) => f.name).sort();
    for (const expected of ['formatName', 'greet', 'shout', 'startApp']) {
      assert.ok(names.includes(expected), `${expected} missing from ${names.join(', ')}`);
    }
    assert.equal(status.state, 'ok');
    assert.match(status.message, /of \d+ functions/);
  });

  it('keeps the function list through JSON transport (postMessage clones)', () => {
    const payload = JSON.parse(JSON.stringify(hostRouteTraceData('functions-list/js-app')));
    const { functions } = webviewStatus(payload);
    assert.ok((functions ?? []).length >= 4);
  });

  it('an older host that sends no list is reported as outdated, not as "no functions"', () => {
    // Exactly what a host built before "trace by function" posts.
    const { functions, status } = webviewStatus({ routes: [], traces: [], runtimeTraces: [] });
    assert.equal(functions, undefined, 'schema must not default a missing list to []');
    assert.equal(status.state, 'host-outdated');
    assert.doesNotMatch(status.message, /No functions found/);
  });

  it('a workspace without functions says so and names the analysed folder', () => {
    const payload = hostRouteTraceData('functions-list/no-functions');
    assert.deepEqual(payload.functions, []);
    const { status } = webviewStatus(payload, '', 'd:/projects/no-functions');
    assert.equal(status.state, 'empty');
    assert.match(status.message, /no-functions/);
  });

  it('a search that matches nothing is not reported as an empty workspace', () => {
    const payload = hostRouteTraceData('functions-list/js-app');
    const { status } = webviewStatus(payload, 'zzzz-no-such-function');
    assert.equal(status.state, 'no-match');
  });
});
