import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { analyzeFixture, fixtureRoot } from './helpers.ts';
import { FunctionFlowService } from '../src/routes/FunctionFlowService.ts';
import { buildFunctionFlow } from '../shared/functionFlow.ts';
import type { WorkspaceAnalysisResult } from '../src/analysis/types.ts';

let cached: WorkspaceAnalysisResult | undefined;
function service(): FunctionFlowService {
  cached ??= analyzeFixture('class-flow');
  return new FunctionFlowService({
    workspaceRoot: cached.workspaceRoot,
    files: cached.files,
    tsconfigs: cached.tsconfigs,
  });
}

const root = () => fixtureRoot('class-flow');
const file = (rel: string) => join(root(), rel);

function traceOf(rel: string, name: string) {
  return service().trace({ filePath: file(rel), functionName: name });
}

describe('class methods: function list', () => {
  it('lists class methods by qualified name with their definition line', () => {
    const catalog = service().catalog();
    const login = catalog.find((e) => e.name === 'AuthController.loginUser');
    assert.ok(login, 'AuthController.loginUser listed');
    assert.equal(login!.kind, 'Method');
    assert.equal(login!.line, 8);
    for (const name of [
      'AuthController.validate',
      'AuthController.create',
      'AuthController.handler',
      'AuthService.login',
      'AuthService.issueToken',
      'UserRepository.query',
      'MailService.send',
      'Logger.write',
    ]) {
      assert.ok(catalog.some((e) => e.name === name), `missing ${name}`);
    }
  });

  it('does not list interface members', () => {
    assert.ok(!service().catalog().some((e) => e.name.startsWith('Hasher.')));
  });
});

describe('class methods: tracing', () => {
  it('follows this.x(), injected services, fields, locals and default imports', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.loginUser');
    assert.equal(t.error, undefined);
    const byName = new Map(t.nodes.map((n) => [n.functionName, n]));
    for (const name of [
      'AuthController.loginUser',
      'Logger.info',
      'Logger.write',
      'AuthController.validate',
      'AuthService.login',
      'UserRepository.findByEmail',
      'UserRepository.query',
      'AuthService.issueToken',
      'MailService.send',
    ]) {
      assert.equal(byName.get(name)?.resolution, 'resolved', `${name} resolved`);
    }
    assert.ok(byName.get('AuthService.login')!.filePath.endsWith('services/AuthService.ts'));
    assert.equal(byName.get('AuthService.login')!.line, 9, 'definition line');
    assert.equal(byName.get('MailService.send')!.line, 2);
  });

  it('reports calls through an interface as unresolved, not as nodes', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.loginUser');
    assert.ok(!t.nodes.some((n) => n.functionName.startsWith('Hasher.')));
    const u = t.unresolved.find((x) => x.displayName === 'Hasher.verify');
    assert.equal(u?.reason, 'missing-symbol');
  });

  it('reports this-calls to members that do not exist', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.callsMissing');
    const u = t.unresolved.find((x) => x.displayName === 'AuthController.notThere');
    assert.equal(u?.reason, 'missing-symbol');
    assert.equal(t.nodes.length, 1);
  });

  it('follows an imported singleton instance to its class', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.viaSingleton');
    assert.ok(t.nodes.some((n) => n.functionName === 'AuthService.login' && n.resolution === 'resolved'));
  });

  it('follows typed locals and static calls from a plain function', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'route');
    const names = t.nodes.map((n) => n.functionName);
    assert.ok(names.includes('AuthController.create'));
    assert.ok(names.includes('AuthController.loginUser'));
  });

  it('traces arrow-function class properties', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.handler');
    assert.ok(t.nodes.some((n) => n.functionName === 'AuthController.loginUser'));
  });

  it('gives each method one stable node id', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.loginUser');
    const ids = t.nodes.filter((n) => n.functionName === 'AuthService.login').map((n) => n.id);
    assert.equal(ids.length, 1);
    assert.ok(!ids[0]!.includes(':1'), 'id does not depend on depth');
  });

  it('rejects an unknown method', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.nope');
    assert.match(t.error ?? '', /not found/i);
  });
});

describe('class methods: flow layout', () => {
  it('draws controller → service → repository as the main flow', () => {
    const t = traceOf('src/controllers/AuthController.ts', 'AuthController.loginUser');
    const layout = buildFunctionFlow(t, { workspaceRoot: root() });
    const main = layout.nodes
      .filter((n) => n.row === 0)
      .sort((a, b) => a.col - b.col)
      .map((n) => n.name);
    assert.deepEqual(main, [
      'AuthController.loginUser',
      'AuthService.login',
      'UserRepository.findByEmail',
      'UserRepository.query',
    ]);
    const node = (name: string) => layout.nodes.find((n) => n.name === name);
    assert.equal(node('Logger.info')?.category, 'utility');
    assert.equal(node('Logger.info')?.role, 'branch');
    assert.equal(node('AuthController.validate')?.role, 'branch');
    assert.equal(node('AuthService.issueToken')?.role, 'branch');
  });
});
