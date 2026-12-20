/**
 * Integration: webview messages → SymbolIndexController → ExplorerService +
 * IndexService (SQLite) → messages posted back (validated against the wire
 * schema) + editor open requests.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExplorerService } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { IndexService } from '../src/index/IndexService.ts';
import { SymbolIndexController } from '../src/extension/symbolIndexController.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { safeParseExtensionToWebview, type ExtensionToWebview } from '../shared/messages.ts';
import { symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

const pool = {
  parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) => parseFile(i.workspaceRoot, i.file, i.tsconfigs),
  parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string; content?: string }[]; tsconfigs: [] }) => parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
  parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => parseSymbolsOnly(i.file),
  resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) => resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
} as unknown as WorkerPool;

describe('SymbolIndexController: search, reveal, clean', () => {
  let root: string;
  let index: IndexService;
  let explorer: ExplorerService;
  let posted: ExtensionToWebview[];
  let opened: Array<{ filePath: string; line?: number }>;
  let controller: SymbolIndexController;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  const last = <T extends ExtensionToWebview['type']>(type: T) =>
    posted.filter((m) => m.type === type).at(-1) as Extract<ExtensionToWebview, { type: T }> | undefined;

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-ctrl-')));
    write('src/a/deep/users.ts', 'export function getUser(id: string) {}\nexport class Repo { save(u: unknown) {} }\n');
    write('src/b.ts', 'export function getAll() {}\n');
    index = IndexService.open(undefined);
    posted = [];
    opened = [];
    explorer = new ExplorerService(pool, () => undefined, { fileCache: new FileCache(index.parseStore()), index });
    await explorer.bootstrap(root);
    await explorer.startIndexing();
    controller = new SymbolIndexController({
      index,
      explorer,
      workspaceRoot: root,
      post: (m) => {
        assert.ok(safeParseExtensionToWebview(m).success, `invalid wire message ${m.type}`);
        posted.push(m);
      },
      openEditor: async (filePath, line) => {
        opened.push({ filePath, line });
      },
      exclusive: (fn) => fn(),
      reindex: (paths) => paths.forEach((x) => explorer.enqueueIndex(x)),
    });
  });

  afterEach(async () => {
    await explorer.dispose();
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('index:search returns ranked results with workspace-relative paths', async () => {
    await controller.handle({ type: 'index:search', payload: { query: 'get' } });
    const msg = last('index:results')!;
    assert.equal(msg.payload.query, 'get');
    assert.deepEqual(msg.payload.results.map((r) => r.qualifiedName), ['getAll', 'getUser']);
    const getUser = msg.payload.results.find((r) => r.name === 'getUser')!;
    assert.equal(getUser.relativePath, 'src/a/deep/users.ts');
    assert.deepEqual(getUser.parameters, ['id']);
  });

  it('finds methods by qualified name', async () => {
    await controller.handle({ type: 'index:search', payload: { query: 'Repo.save' } });
    assert.deepEqual(last('index:results')!.payload.results.map((r) => r.kind), ['Method']);
  });

  it('symbol:reveal expands the graph, focuses the node and opens the editor at the line', async () => {
    await controller.handle({
      type: 'symbol:reveal',
      payload: { filePath: p('src/a/deep/users.ts'), qualifiedName: 'getUser', kind: 'Function', line: 1 },
    });
    assert.equal(last('graph:focus')!.payload.nodeId, symbolNodeId(p('src/a/deep/users.ts'), 'getUser', 'Function'));
    assert.deepEqual(opened, [{ filePath: p('src/a/deep/users.ts'), line: 1 }]);
  });

  it('symbol:reveal refuses paths outside the workspace (no editor opened)', async () => {
    await controller.handle({
      type: 'symbol:reveal',
      payload: { filePath: normalizePath(join(tmpdir(), 'evil.ts')), qualifiedName: 'x', kind: 'Function', line: 1 },
    });
    assert.deepEqual(opened, []);
    assert.equal(last('graph:focus'), undefined);
  });

  it('symbol:reveal of a stale result uses the current line from the index', async () => {
    write('src/b.ts', '\n\n\nexport function getAll() {}\n');
    await explorer.applyFsChanges([{ path: p('src/b.ts'), type: 'changed' }]);
    await explorer.indexIdle();
    await controller.handle({
      type: 'symbol:reveal',
      payload: { filePath: p('src/b.ts'), qualifiedName: 'getAll', kind: 'Function', line: 1 },
    });
    assert.deepEqual(opened, [{ filePath: p('src/b.ts'), line: 4 }]);
  });

  it('index:clean removes history and deleted files, reports, and re-indexes changed files', async () => {
    write('src/b.ts', 'export function getAll(x: number) {}\n');
    await explorer.applyFsChanges([{ path: p('src/b.ts'), type: 'changed' }]);
    await explorer.indexIdle();
    unlinkSync(join(root, 'src', 'a', 'deep', 'users.ts'));
    await controller.handle({ type: 'index:clean' });
    const msg = last('index:cleaned')!;
    assert.equal(msg.payload.removedHistory, 1, 'getAll v1');
    assert.equal(msg.payload.removedMissingFiles, 1);
    await controller.handle({ type: 'index:search', payload: { query: 'getUser' } });
    assert.deepEqual(last('index:results')!.payload.results, []);
  });

  it('with the index unavailable, search answers with no results and status says why', async () => {
    const disabled = IndexService.disabled('no sqlite');
    const c = new SymbolIndexController({
      index: disabled,
      explorer,
      workspaceRoot: root,
      post: (m) => posted.push(m),
      openEditor: async () => undefined,
      exclusive: (fn) => fn(),
      reindex: () => undefined,
    });
    await c.handle({ type: 'index:search', payload: { query: 'get' } });
    assert.deepEqual(last('index:results')!.payload.results, []);
    await c.handle({ type: 'index:clean' });
    assert.equal(last('index:cleaned')!.payload.removedHistory, 0);
  });
});
