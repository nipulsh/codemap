/**
 * Integration: a single click on a folder / file node in the webview
 * → nodeGestureAction → WebviewToExtension wire message (schema-validated)
 * → the same ExplorerService calls ArchitecturePanel makes
 * → graph:patch back to a webview model.
 *
 * Real temp workspace, real TypeScript parser in-process (fake WorkerPool shim).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExplorerService, type ExplorerEmit } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { applyGraphPatch, type GraphSnapshot } from '../shared/graph.ts';
import { WebviewToExtensionSchema, type WebviewToExtension } from '../shared/messages.ts';
import { fileNodeId, folderNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';
import { nodeGestureAction } from '../src/webview/nodeGesture.ts';

function fakePool(): WorkerPool {
  return {
    parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) =>
      parseFile(i.workspaceRoot, i.file, i.tsconfigs),
    parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => parseSymbolsOnly(i.file),
    parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
      parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
    resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
      resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
  } as unknown as WorkerPool;
}

describe('single click expands folders and files end to end', () => {
  let root: string;
  let snapshot: GraphSnapshot | null;
  let explorer: ExplorerService;
  let opened: { filePath: string; line?: number }[];

  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const node = (id: string) => snapshot?.nodes.find((n) => n.id === id);
  const has = (id: string) => !!node(id);

  function emit(msg: ExplorerEmit): void {
    if (msg.full) {
      snapshot = msg.full;
    }
    if (msg.patch) {
      assert.ok(snapshot);
      snapshot = applyGraphPatch(snapshot, msg.patch);
    }
  }

  /** Mirrors ArchitecturePanel's handling of the messages a click can produce. */
  async function dispatch(raw: WebviewToExtension): Promise<void> {
    const msg = WebviewToExtensionSchema.parse(raw);
    switch (msg.type) {
      case 'folder:expand':
        return explorer.expandFolder(msg.payload.path);
      case 'folder:collapse':
        return explorer.collapseFolder(msg.payload.path);
      case 'file:expand':
        return explorer.expandFile(msg.payload.path);
      case 'file:collapse':
        return explorer.collapseFile(msg.payload.path);
      case 'node:open':
        opened.push(msg.payload);
        return;
      default:
        assert.fail(`unexpected message ${msg.type}`);
    }
  }

  /** What ArchitectureGraph does for one mouse event on a node, reading data from the current snapshot. */
  async function gesture(
    id: string,
    g: 'click' | 'dblclick',
    opts: { clickCount?: number; modifier?: boolean } = {},
  ): Promise<void> {
    const n = node(id);
    assert.ok(n, `node ${id} visible`);
    const message = nodeGestureAction({
      gesture: g,
      nodeId: n.id,
      kind: n.kind,
      filePath: n.filePath,
      line: n.line,
      expanded: !!n.metadata?.expanded,
      traceMode: false,
      modifier: opts.modifier ?? false,
      clickCount: opts.clickCount ?? 1,
    });
    if (message) {
      await dispatch(message);
    }
  }

  /** A real double-click: click (detail 1), click (detail 2), dblclick. */
  async function doubleClick(id: string): Promise<void> {
    await gesture(id, 'click', { clickCount: 1 });
    await gesture(id, 'click', { clickCount: 2 });
    await gesture(id, 'dblclick', { clickCount: 2 });
  }

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-click-')));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    mkdirSync(join(root, 'src', 'api'), { recursive: true });
    writeFileSync(join(root, 'src', 'auth.ts'), 'export function login() {\n  return true;\n}\n');
    writeFileSync(join(root, 'src', 'api', 'users.ts'), 'export const x = 1;\n');
    snapshot = null;
    opened = [];
    explorer = new ExplorerService(fakePool(), emit, { fileCache: new FileCache() });
    await explorer.bootstrap(root);
  });

  afterEach(async () => {
    await explorer.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('one click on a folder reveals its children; another click hides them', async () => {
    const src = folderNodeId(p('src'));
    assert.ok(has(src));
    assert.equal(has(fileNodeId(p('src', 'auth.ts'))), false);

    await gesture(src, 'click');
    assert.ok(has(fileNodeId(p('src', 'auth.ts'))), 'file child visible after one click');
    assert.ok(has(folderNodeId(p('src', 'api'))), 'folder child visible after one click');

    await gesture(src, 'click');
    assert.equal(has(fileNodeId(p('src', 'auth.ts'))), false, 'collapsed by the next click');
  });

  it('one click on a file lists its functions; another click hides them', async () => {
    await gesture(folderNodeId(p('src')), 'click');
    const file = fileNodeId(p('src', 'auth.ts'));
    const fn = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');

    await gesture(file, 'click');
    assert.ok(has(fn), 'function listed after one click');

    await gesture(file, 'click');
    assert.equal(has(fn), false, 'functions hidden by the next click');
  });

  it('a double-click (old habit) leaves the folder expanded instead of toggling it back', async () => {
    const src = folderNodeId(p('src'));
    await doubleClick(src);
    assert.ok(has(fileNodeId(p('src', 'auth.ts'))));
    assert.equal(node(src)?.metadata?.expanded, true);
  });

  it('nested folders open with one click each', async () => {
    await gesture(folderNodeId(p('src')), 'click');
    await gesture(folderNodeId(p('src', 'api')), 'click');
    assert.ok(has(fileNodeId(p('src', 'api', 'users.ts'))));
  });

  it('Ctrl/Cmd + click on a file opens it once and does not expand it', async () => {
    await gesture(folderNodeId(p('src')), 'click');
    const file = fileNodeId(p('src', 'auth.ts'));
    await gesture(file, 'click', { modifier: true });
    await gesture(file, 'click', { modifier: true, clickCount: 2 });
    await gesture(file, 'dblclick', { modifier: true, clickCount: 2 });
    assert.deepEqual(opened.map((o) => o.filePath), [p('src', 'auth.ts')]);
    assert.equal(has(symbolNodeId(p('src', 'auth.ts'), 'login', 'Function')), false);
  });
});
