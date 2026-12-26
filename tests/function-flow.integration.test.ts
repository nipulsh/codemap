import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { analyzeFixture, fixtureRoot } from './helpers.ts';
import { FunctionFlowService } from '../src/routes/FunctionFlowService.ts';
import { buildFunctionFlow, type FunctionFlowLayout } from '../shared/functionFlow.ts';
import {
  safeParseExtensionToWebview,
  safeParseWebviewToExtension,
} from '../shared/messages.ts';
import { MAX_FUNCTION_TRACE_DEPTH } from '../shared/routeTrace.ts';
import { acceptFlowResponse, flowHistoryBack, flowHistoryPush } from '../src/webview/functionFlowState.ts';

function service(): FunctionFlowService {
  const a = analyzeFixture('function-flow');
  return new FunctionFlowService({
    workspaceRoot: a.workspaceRoot,
    files: a.files,
    tsconfigs: a.tsconfigs,
  });
}

function file(rel: string): string {
  return join(fixtureRoot('function-flow'), rel);
}

function mainLine(layout: FunctionFlowLayout): string[] {
  return layout.nodes
    .filter((n) => n.row === 0)
    .sort((a, b) => a.col - b.col)
    .map((n) => n.name);
}

describe('function flow: analysis → service → layout', () => {
  it('lists workspace functions with paths relative to the root', () => {
    const catalog = service().catalog();
    const entry = catalog.find((e) => e.name === 'authLoginUser');
    assert.ok(entry);
    assert.equal(entry!.relativePath, 'src/controllers/authController.ts');
    assert.equal(entry!.line, 4);
    assert.ok(catalog.some((e) => e.name === 'runQuery'), 'non-exported functions too');
    const names = catalog.map((e) => `${e.name}\0${e.relativePath}`);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
    assert.equal(new Set(catalog.map((e) => e.key)).size, catalog.length);
  });

  it('draws the login flow: main line right, utils and side calls below', () => {
    const trace = service().trace({
      filePath: file('src/controllers/authController.ts'),
      functionName: 'authLoginUser',
    });
    const layout = buildFunctionFlow(trace, { workspaceRoot: fixtureRoot('function-flow') });

    assert.deepEqual(mainLine(layout), [
      'authLoginUser',
      'login',
      'createSession',
      'saveSession',
      'writeRow',
    ]);

    const branch = (name: string) => layout.nodes.find((n) => n.name === name);
    assert.equal(branch('logInfo')?.role, 'branch');
    assert.equal(branch('logInfo')?.category, 'utility');
    assert.equal(branch('verifyPassword')?.category, 'utility');
    assert.equal(branch('signToken')?.category, 'utility');
    assert.equal(branch('findUserByEmail')?.role, 'branch');
    assert.equal(branch('findUserByEmail')?.category, 'flow');
    assert.equal(branch('findUserByEmail')?.childCount, 1);
    assert.equal(branch('hashString'), undefined, 'collapsed by default');
  });

  it('points every in-workspace node at its definition line (not the call site)', () => {
    const trace = service().trace({
      filePath: file('src/controllers/authController.ts'),
      functionName: 'authLoginUser',
    });
    const at = (name: string) => trace.nodes.find((n) => n.functionName === name);
    assert.equal(at('login')?.line, 5);
    assert.ok(at('login')?.filePath.endsWith('services/authService.ts'));
    assert.equal(at('createSession')?.line, 4);
    assert.equal(at('runQuery')?.line, 5);
    assert.equal(at('authLoginUser')?.line, 4);
    // Library calls keep the call site: that is where they live in this workspace.
    const sign = at('sign');
    assert.equal(sign?.resolution, 'external');
    assert.ok(sign?.filePath.endsWith('utils/token.ts'));
    assert.equal(sign?.line, 4);
  });

  it('expands a utility branch into its own line', () => {
    const svc = service();
    const trace = svc.trace({
      filePath: file('src/controllers/authController.ts'),
      functionName: 'authLoginUser',
    });
    const root = fixtureRoot('function-flow');
    const first = buildFunctionFlow(trace, { workspaceRoot: root });
    const verify = first.nodes.find((n) => n.name === 'verifyPassword')!;
    const layout = buildFunctionFlow(trace, {
      workspaceRoot: root,
      expanded: new Set([verify.id]),
    });
    const row = layout.nodes
      .filter((n) => n.row === layout.nodes.find((m) => m.id === verify.id)!.row)
      .sort((a, b) => a.col - b.col)
      .map((n) => n.name);
    assert.deepEqual(row.slice(row.indexOf('verifyPassword')), [
      'verifyPassword',
      'hashString',
      'digest',
      'encode',
    ]);
  });

  it('re-roots on any function, e.g. a repository', () => {
    const trace = service().trace({
      filePath: file('src/repositories/userRepository.ts'),
      functionName: 'findUserByEmail',
    });
    const layout = buildFunctionFlow(trace, { workspaceRoot: fixtureRoot('function-flow') });
    assert.deepEqual(mainLine(layout), ['findUserByEmail', 'runQuery']);
  });

  it('rejects paths outside the workspace', () => {
    const t = service().trace({
      filePath: join(fixtureRoot('function-flow'), '..', '..', '..', 'package.json'),
      functionName: 'x',
    });
    assert.ok(t.error);
    assert.deepEqual(t.nodes, []);
  });

  it('rejects classes and other non-function symbols', () => {
    const t = service().trace({
      filePath: file('src/services/authService.ts'),
      functionName: 'constructor',
    });
    assert.ok(t.error);
  });

  it('clamps the requested depth', () => {
    const svc = service();
    const deep = svc.trace({
      filePath: file('src/controllers/authController.ts'),
      functionName: 'authLoginUser',
      maxDepth: 10_000,
    });
    assert.equal(deep.maxDepth, MAX_FUNCTION_TRACE_DEPTH);
    const shallow = svc.trace({
      filePath: file('src/controllers/authController.ts'),
      functionName: 'authLoginUser',
      maxDepth: -3,
    });
    assert.equal(shallow.maxDepth, 1);
  });

  it('reuses one call-chain context across requests', () => {
    const svc = service();
    for (let i = 0; i < 3; i++) {
      svc.trace({
        filePath: file('src/services/authService.ts'),
        functionName: 'login',
      });
    }
    assert.equal(svc.contextsCreated, 1);
  });
});

describe('function flow: components, classes and packages a function uses (React page)', () => {
  const svc = () => {
    const a = analyzeFixture('component-flow');
    return new FunctionFlowService({ workspaceRoot: a.workspaceRoot, files: a.files, tsconfigs: a.tsconfigs });
  };
  const page = () =>
    svc().trace({ filePath: join(fixtureRoot('component-flow'), 'src/pages/AboutPage.tsx'), functionName: 'AboutPage' });

  it('the trace links JSX components and `new` classes to their code; package imports carry the package', () => {
    const t = page();
    const at = (name: string) => t.nodes.find((n) => n.functionName === name);
    assert.equal(at('Banner')?.resolution, 'resolved');
    assert.equal(at('Banner')?.via, 'jsx');
    assert.ok(at('Banner')?.filePath.endsWith('components/Banner.tsx'));
    assert.equal(at('Banner')?.line, 3, 'definition line');
    assert.equal(at('Logger')?.resolution, 'resolved');
    assert.equal(at('Logger')?.via, 'new');
    assert.equal(at('getBranding')?.resolution, 'resolved');
    assert.equal(at('useRouter')?.resolution, 'external');
    assert.equal(at('useRouter')?.module, 'next/navigation');
    assert.equal(at('Button')?.module, 'some-ui');
    assert.equal(at('Button')?.via, 'jsx');
    assert.equal(t.nodes.filter((n) => n.functionName === 'Button').length, 1, 'two <Button> uses, one node');
    assert.ok(at('formatTitle'), 'followed into Banner');
    assert.ok(at('Logger.write'), 'followed into the class');
  });

  it('the flow shows them by default; method calls on values (map, push) only with "Other calls"', () => {
    const t = page();
    const names = (showExternal: boolean) => {
      const layout = buildFunctionFlow(t, { workspaceRoot: fixtureRoot('component-flow'), showExternal });
      const used = new Set(layout.edges.filter((e) => e.source === layout.rootId).map((e) => e.target));
      return layout.nodes.filter((n) => used.has(n.id)).map((n) => n.name).sort();
    };
    assert.deepEqual(names(false), ['Banner', 'Button', 'Logger', 'getBranding', 'useRouter']);
    const all = names(true);
    for (const n of ['map', 'push']) {
      assert.ok(all.includes(n), n);
    }
  });

  it('classes are in the catalog and can be traced: every method call and `new` inside them', () => {
    const s = svc();
    const entry = s.catalog().find((e) => e.name === 'Logger');
    assert.equal(entry?.kind, 'Class');
    const t = s.trace({ filePath: entry!.filePath, functionName: 'Logger' });
    assert.equal(t.error, undefined);
    assert.ok(t.nodes.some((n) => n.functionName === 'Logger.write'));
  });

  it('wire schema keeps via and module', () => {
    const t = page();
    const parsed = safeParseExtensionToWebview({ type: 'functionFlow:data', payload: { requestId: 1, trace: t } });
    assert.ok(parsed.success, JSON.stringify(parsed.error?.issues?.slice(0, 2)));
    const banner = (parsed.data as { payload: { trace: typeof t } }).payload.trace.nodes.find((n) => n.functionName === 'Banner');
    assert.equal(banner?.via, 'jsx');
  });
});

describe('function flow: wire messages', () => {
  it('accepts a well-formed request and rejects malformed ones', () => {
    const ok = safeParseWebviewToExtension({
      type: 'functionFlow:request',
      payload: { requestId: 1, filePath: '/ws/a.ts', functionName: 'login', maxDepth: 8 },
    });
    assert.equal(ok.success, true);

    for (const payload of [
      { requestId: 1, filePath: '/ws/a.ts', functionName: '' },
      { requestId: -1, filePath: '/ws/a.ts', functionName: 'x' },
      { requestId: 1.5, filePath: '/ws/a.ts', functionName: 'x' },
      { requestId: 1, filePath: 'x'.repeat(5000), functionName: 'x' },
      { requestId: 1, filePath: '/ws/a.ts', functionName: 'x'.repeat(600) },
      { requestId: 1, filePath: '/ws/a.ts', functionName: 'x', maxDepth: 0 },
      { requestId: 1, filePath: '/ws/a.ts', functionName: 'x', maxDepth: 999 },
      { requestId: 1, filePath: '/ws/a.ts' },
    ]) {
      const r = safeParseWebviewToExtension({ type: 'functionFlow:request', payload });
      assert.equal(r.success, false, JSON.stringify(payload).slice(0, 80));
    }
  });

  it('round-trips a real trace and catalog through the webview schemas', () => {
    const svc = service();
    const trace = svc.trace({
      filePath: file('src/controllers/authController.ts'),
      functionName: 'authLoginUser',
    });
    const data = safeParseExtensionToWebview({
      type: 'functionFlow:data',
      payload: { requestId: 7, trace },
    });
    assert.equal(data.success, true, data.success ? '' : data.error.message);

    const routeData = safeParseExtensionToWebview({
      type: 'routeTrace:data',
      payload: { routes: [], traces: [], revision: 7, functions: svc.catalog() },
    });
    assert.equal(routeData.success, true);
    assert.equal(routeData.data.type === 'routeTrace:data' && routeData.data.payload.revision, 7);
  });

  it('still accepts route data without a function catalog', () => {
    const r = safeParseExtensionToWebview({
      type: 'routeTrace:data',
      payload: { routes: [], traces: [] },
    });
    assert.equal(r.success, true);
  });
});

describe('function flow: webview request bookkeeping', () => {
  it('only accepts the answer to the latest request', () => {
    assert.equal(acceptFlowResponse(3, 3), true);
    assert.equal(acceptFlowResponse(3, 2), false);
    assert.equal(acceptFlowResponse(undefined, 1), false);
  });

  it('keeps a back-stack of roots without duplicates of the current root', () => {
    let h = flowHistoryPush([], 'a');
    h = flowHistoryPush(h, 'b');
    h = flowHistoryPush(h, 'b');
    assert.deepEqual(h, ['a', 'b']);
    const back = flowHistoryBack(h);
    assert.deepEqual(back, { history: ['a'], current: 'a' });
    assert.deepEqual(flowHistoryBack(['a']), { history: ['a'], current: 'a' });
    assert.deepEqual(flowHistoryBack([]), { history: [], current: undefined });
  });

  it('bounds the history', () => {
    let h: string[] = [];
    for (let i = 0; i < 200; i++) {
      h = flowHistoryPush(h, `k${i}`);
    }
    assert.equal(h.length, 50);
    assert.equal(h[h.length - 1], 'k199');
  });
});
