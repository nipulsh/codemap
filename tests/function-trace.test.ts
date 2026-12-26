import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { analyzeFixture, fixtureRoot } from './helpers.ts';
import {
  CallChainAnalyzer,
  createCallChainContext,
} from '../src/routes/CallChainAnalyzer.ts';
import type { WorkspaceAnalysisResult } from '../src/analysis/types.ts';
import type { StaticFunctionTrace } from '../src/routes/types.ts';
import { normalizePath } from '../src/utils/path.ts';

let cached: WorkspaceAnalysisResult | undefined;
function analysis(): WorkspaceAnalysisResult {
  cached ??= analyzeFixture('function-flow');
  return cached;
}

function fixtureFile(rel: string): string {
  return join(fixtureRoot('function-flow'), rel);
}

function traceFn(
  rel: string,
  name: string,
  maxDepth?: number,
): StaticFunctionTrace {
  const a = analysis();
  const ctx = createCallChainContext(a.workspaceRoot, a.files, a.tsconfigs);
  return new CallChainAnalyzer().analyzeFunction(
    { filePath: fixtureFile(rel), functionName: name },
    ctx,
    { maxDepth },
  );
}

describe('CallChainAnalyzer.analyzeFunction', () => {
  it('traces every call reachable from an arbitrary function', () => {
    const t = traceFn('src/controllers/authController.ts', 'authLoginUser');
    assert.equal(t.error, undefined);
    assert.ok(t.entry);
    assert.equal(t.entry!.functionName, 'authLoginUser');
    assert.equal(t.entry!.depth, 0);
    assert.equal(t.functionName, 'authLoginUser');
    assert.equal(t.filePath, normalizePath(fixtureFile('src/controllers/authController.ts')));

    const names = new Set(t.nodes.map((n) => n.functionName));
    for (const expected of [
      'authLoginUser',
      'login',
      'logInfo',
      'findUserByEmail',
      'runQuery',
      'verifyPassword',
      'hashString',
      'createSession',
      'signToken',
      'saveSession',
      'writeRow',
    ]) {
      assert.ok(names.has(expected), `missing ${expected}`);
    }
    assert.ok(
      t.nodes.some((n) => n.functionName === 'sign' && n.resolution === 'external'),
      'external jwt.sign call',
    );
  });

  it('records the call-site line on every edge', () => {
    const t = traceFn('src/services/authService.ts', 'login');
    const byName = new Map(t.nodes.map((n) => [n.functionName, n.id]));
    const lineOf = (to: string) =>
      t.edges.find((e) => e.from === t.entry!.id && e.to === byName.get(to))?.line;
    assert.equal(lineOf('findUserByEmail'), 6);
    assert.equal(lineOf('verifyPassword'), 7);
    assert.equal(lineOf('createSession'), 8);
  });

  it('uses a stable key of file and function name', () => {
    const a = traceFn('src/services/authService.ts', 'login');
    const b = traceFn('src/services/authService.ts', 'login');
    assert.equal(a.key, b.key);
    assert.ok(a.key.endsWith('#login'));
  });

  it('marks direct recursion as a cycle edge', () => {
    const t = traceFn('src/controllers/authController.ts', 'countdown');
    assert.ok(t.edges.some((e) => e.isCycle && e.from === e.to));
  });

  it('truncates at maxDepth', () => {
    const t = traceFn('src/controllers/authController.ts', 'authLoginUser', 1);
    assert.equal(t.truncated, true);
    assert.ok(t.nodes.every((n) => n.depth <= 1));
  });

  it('returns an error trace for a function that does not exist', () => {
    const t = traceFn('src/services/authService.ts', 'nope');
    assert.match(t.error ?? '', /not found/i);
    assert.equal(t.entry, undefined);
    assert.deepEqual(t.nodes, []);
  });

  it('returns an error trace for a file outside the analyzed workspace', () => {
    const t = traceFn('../../../package.json', 'anything');
    assert.match(t.error ?? '', /not part of the analyzed workspace/i);
    assert.deepEqual(t.nodes, []);
  });

  it('keeps route tracing working after the refactor', () => {
    const route = analyzeFixture('call-chain').routes.find(
      (r) => r.method === 'POST' && r.path === '/api/login',
    );
    assert.ok(route);
    const a = analyzeFixture('call-chain');
    const ctx = createCallChainContext(a.workspaceRoot, a.files, a.tsconfigs);
    const trace = new CallChainAnalyzer().analyzeRoute(route!, ctx);
    assert.equal(trace.entryHandler?.functionName, 'loginHandler');
    assert.ok(trace.edges.every((e) => typeof e.line === 'number' || e.line === undefined));
  });
});
