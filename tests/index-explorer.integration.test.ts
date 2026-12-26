/**
 * Integration: ExplorerService ↔ IndexService (SQLite) ↔ parsers (in-process
 * fake WorkerPool) on a real temp workspace. Covers progressive indexing,
 * live updates, resolver-backed call edges, callee caching, idle background
 * indexing and search-result reveal.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExplorerService, type ExplorerEmit } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { IndexService } from '../src/index/IndexService.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

interface Calls { parseFile: number; parseFiles: number; parseSymbols: number; resolveCalls: number }

function fakePool(calls: Calls): WorkerPool {
  return {
    parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string; content?: string }; tsconfigs: [] }) => {
      calls.parseFile++;
      return parseFile(i.workspaceRoot, i.file, i.tsconfigs);
    },
    parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string; content?: string }[]; tsconfigs: [] }) => {
      calls.parseFiles++;
      return parseFiles(i.workspaceRoot, i.files, i.tsconfigs);
    },
    parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => {
      calls.parseSymbols++;
      return parseSymbolsOnly(i.file);
    },
    resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) => {
      calls.resolveCalls++;
      return resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs);
    },
    stats: () => ({ workers: 1, inFlight: 0, queuedHigh: 0, queuedLow: 0, workersReplaced: 0, disposed: false }),
  } as unknown as WorkerPool;
}

describe('symbol index wired into the explorer', () => {
  let root: string;
  let index: IndexService;
  let calls: Calls;
  let emitted: ExplorerEmit[];
  let explorer: ExplorerService;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  const newExplorer = () =>
    new ExplorerService(fakePool(calls), (m) => emitted.push(m), {
      fileCache: new FileCache(index.parseStore()),
      index,
    });
  const waitFor = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) {
        throw new Error('timed out');
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-idx-int-')));
    write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }));
    write('src/auth.ts', [
      "import { getUser } from './utils';",
      "import build from './utils/service';",
      "import { missing } from './nowhere';",
      '',
      'export function login(id: string) {',
      '  getUser(id);',
      '  missing();',
      '  return build();',
      '}',
      'export class Session { refresh(token: string) {} }',
    ].join('\n'));
    write('src/utils/index.ts', "export { getUser } from './users';\n");
    write('src/utils/users.ts', 'export function getUser(id: string) { return id; }\n');
    write('src/utils/service.ts', 'export default function createService() { return 1; }\n');
    write('src/deep/nested/far.ts', 'export function farAway(a: number, b: number) {}\nexport const api = { ping() {} };\n');
    index = IndexService.open(undefined);
    calls = { parseFile: 0, parseFiles: 0, parseSymbols: 0, resolveCalls: 0 };
    emitted = [];
    explorer = newExplorer();
    await explorer.bootstrap(root);
  });

  afterEach(async () => {
    await explorer.dispose();
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('automatically reconciles missing files, functions, objects and methods every 30 seconds', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    await explorer.bootstrap(root);
    await explorer.startIndexing();
    const file = p('src', 'deep', 'nested', 'far.ts');
    const removed = p('src', 'auth.ts');
    assert.ok(index.findInFile(file, 'api'));
    assert.ok(index.findInFile(file, 'api.ping'));
    const before = calls.parseFiles;
    unlinkSync(removed);
    write('src/deep/nested/far.ts', 'export const newer = { pong() {} };');
    t.mock.timers.tick(29_999);
    assert.ok(index.findInFile(file, 'farAway'));
    t.mock.timers.tick(1);
    await waitFor(() => !!index.findInFile(file, 'newer.pong') && !index.getFile(removed));
    assert.equal(index.findInFile(removed, 'login'), undefined);
    for (const name of ['farAway', 'api', 'api.ping']) {
      assert.equal(index.findInFile(file, name), undefined);
    }
    assert.equal(index.stats().deleted, 0);
    assert.equal(calls.parseFiles, before + 1);
    write('src/deep/nested/far.ts', 'export const last = 1;');
    t.mock.timers.tick(30_000);
    await waitFor(() => !!index.findInFile(file, 'last') && index.stats().deleted === 0);
    const completed = emitted.filter(m => m.indexStatus && !m.indexStatus.running).length;
    const parses = calls.parseFiles;
    t.mock.timers.tick(30_000);
    await waitFor(() => emitted.filter(m => m.indexStatus && !m.indexStatus.running).length > completed);
    assert.equal(calls.parseFiles, parses);
    await explorer.dispose();
    t.mock.timers.tick(30_000);
    assert.equal(index.findInFile(file, 'newer'), undefined);
  });

  it('expanding a file indexes every declaration, even ones the graph hides', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    assert.ok(index.findInFile(p('src', 'auth.ts'), 'login'));
    assert.ok(index.findInFile(p('src', 'auth.ts'), 'Session'), 'class indexed');
    assert.deepEqual(index.findInFile(p('src', 'auth.ts'), 'Session.refresh')?.parameters, ['token']);
    const nodeIds = new Set(explorer.snapshot().nodes.map((n) => n.id));
    assert.equal(nodeIds.has(symbolNodeId(p('src', 'auth.ts'), 'Session', 'Class')), false, 'graph still hides classes');
  });

  it('background prefetch of a folder indexes its files', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFolder(p('src', 'utils'));
    await waitFor(() => !!index.findInFile(p('src', 'utils', 'users.ts'), 'getUser'));
  });

  it('live edits version records; removed functions and deleted files become deleted', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    write('src/auth.ts', 'export function login(id: string, otp: string) { return id; }\n');
    await explorer.applyFsChanges([{ path: p('src', 'auth.ts'), type: 'changed' }]);
    const login = index.findInFile(p('src', 'auth.ts'), 'login')!;
    assert.equal(login.version, 2);
    assert.deepEqual(login.parameters, ['id', 'otp']);
    assert.equal(index.findInFile(p('src', 'auth.ts'), 'Session'), undefined, 'Session now deleted');

    unlinkSync(join(root, 'src', 'auth.ts'));
    await explorer.applyFsChanges([{ path: p('src', 'auth.ts'), type: 'deleted' }]);
    assert.equal(index.findInFile(p('src', 'auth.ts'), 'login'), undefined);
  });

  it('a change to a file that is not expanded is re-indexed in the background', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.startIndexing();
    write('src/utils/users.ts', 'export function getUser(id: string) { return id; }\nexport function addUser() {}\n');
    await explorer.applyFsChanges([{ path: p('src', 'utils', 'users.ts'), type: 'changed' }]);
    await waitFor(() => !!index.findInFile(p('src', 'utils', 'users.ts'), 'addUser'));
  });

  it('call edges follow barrels and default imports to the declaring file; unresolved is marked, not guessed', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const loginId = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');
    await explorer.expandFunction(loginId);
    const edges = explorer.snapshot().edges.filter((e) => e.source === loginId && e.kind === 'calls');

    const toUsers = edges.find((e) => e.metadata?.calleeName === 'getUser')!;
    assert.equal(toUsers.target, fileNodeId(p('src', 'utils', 'users.ts')), 'barrel skipped: points at users.ts');
    assert.equal(toUsers.metadata?.resolvedSymbol, 'getUser');
    assert.equal(toUsers.metadata?.resolvedLine, 1);

    const toService = edges.find((e) => e.metadata?.resolvedSymbol === 'createService');
    assert.ok(toService, 'renamed default import resolved to the declaration');
    assert.equal(toService.target, fileNodeId(p('src', 'utils', 'service.ts')));

    const unresolved = explorer.snapshot().edges.find((e) => e.metadata?.calleeName === 'missing');
    assert.equal(unresolved, undefined, 'a call into a module that cannot be found gets no edge');
  });

  it('call edge lands on the function node when the declaring file is expanded', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFolder(p('src', 'utils'));
    await explorer.expandFile(p('src', 'utils', 'users.ts'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const loginId = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');
    await explorer.expandFunction(loginId);
    const target = symbolNodeId(p('src', 'utils', 'users.ts'), 'getUser', 'Function');
    assert.ok(explorer.snapshot().edges.some((e) => e.source === loginId && e.target === target));
  });

  it('callees are reused from the index across sessions until the function changes', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const loginId = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');
    await explorer.expandFunction(loginId);
    assert.equal(calls.resolveCalls, 1);

    await explorer.dispose();
    explorer = newExplorer(); // VS Code restart (same database)
    await explorer.bootstrap(root);
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    await explorer.expandFunction(loginId);
    assert.equal(calls.resolveCalls, 1, 'served from the index');

    await explorer.collapseFunction(loginId);
    write('src/auth.ts', "import { getUser } from './utils';\nexport function login(id: string) { return getUser(id + '!'); }\n");
    await explorer.applyFsChanges([{ path: p('src', 'auth.ts'), type: 'changed' }]);
    await explorer.expandFunction(loginId);
    assert.equal(calls.resolveCalls, 2, 'changed function re-resolved');
  });

  it('idle background indexing makes never-expanded files searchable and reports coverage', async () => {
    assert.equal(index.search('farAway').length, 0);
    await explorer.startIndexing();
    const hit = index.search('farAway')[0];
    assert.equal(hit.filePath, p('src', 'deep', 'nested', 'far.ts'));
    assert.deepEqual(hit.parameters, ['a', 'b']);
    assert.ok(index.search('api.ping').length === 1, 'object members indexed');
    const statuses = emitted.filter((m) => m.indexStatus).map((m) => m.indexStatus!);
    const last = statuses.at(-1)!;
    assert.equal(last.running, false);
    assert.equal(last.available, true);
    assert.equal(last.indexed, last.total);
    assert.equal(last.total, 5);
  });

  it('a second startup skips files whose mtime is unchanged', async () => {
    await explorer.startIndexing();
    const before = calls.parseFiles;
    await explorer.dispose();
    explorer = newExplorer();
    await explorer.bootstrap(root);
    await explorer.startIndexing();
    assert.equal(calls.parseFiles, before, 'nothing re-parsed');
  });

  it('revealSymbol expands the path to a function and returns its node', async () => {
    const r = await explorer.revealSymbol(p('src', 'deep', 'nested', 'far.ts'), 'farAway', 'Function');
    const id = symbolNodeId(p('src', 'deep', 'nested', 'far.ts'), 'farAway', 'Function');
    assert.equal(r, id);
    assert.ok(explorer.snapshot().nodes.some((n) => n.id === id));
  });

  it('revealSymbol for a hidden kind (method) reveals and returns the file node', async () => {
    const r = await explorer.revealSymbol(p('src', 'auth.ts'), 'Session.refresh', 'Method');
    assert.equal(r, fileNodeId(p('src', 'auth.ts')));
  });

  it('revealSymbol for a file that no longer exists returns undefined', async () => {
    assert.equal(await explorer.revealSymbol(p('src', 'ghost.ts'), 'x', 'Function'), undefined);
  });

  it('without an index the explorer behaves as before', async () => {
    await explorer.dispose();
    index.close();
    index = IndexService.disabled('test');
    explorer = newExplorer();
    await explorer.bootstrap(root);
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const loginId = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');
    await assert.doesNotReject(explorer.expandFunction(loginId));
    await explorer.startIndexing();
    const status = emitted.filter((m) => m.indexStatus).at(-1)?.indexStatus;
    assert.equal(status?.available, false);
  });
});
