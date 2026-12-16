/**
 * Integration: FS events → FsEventBatcher → ExplorerService.applyFsChanges
 * → emitted graph:patch / graph:changes (validated against the wire schema)
 * → webview state (applyGraphPatch + change marks).
 *
 * Uses the real TypeScript parser in-process (fake WorkerPool shim) and a
 * real temp workspace on disk.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExplorerService, type ExplorerEmit } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { FileSystemDiskCache } from '../src/cache/fsDiskCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { FsEventBatcher, type FsEvent } from '../src/explorer/fsEventBatcher.ts';
import { applyGraphPatch, type GraphSnapshot } from '../shared/graph.ts';
import { safeParseExtensionToWebview } from '../shared/messages.ts';
import {
  mergeChangeMarks,
  pruneChangeMarks,
  type ChangeMark,
} from '../shared/liveChanges.ts';
import {
  fileNodeId,
  folderNodeId,
  symbolNodeId,
} from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

function fakePool(calls: { parseFile: number; parseSymbols: number } = { parseFile: 0, parseSymbols: 0 }): WorkerPool {
  return {
    parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) => {
      calls.parseFile++;
      return parseFile(i.workspaceRoot, i.file, i.tsconfigs);
    },
    parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => {
      calls.parseSymbols++;
      return parseSymbolsOnly(i.file);
    },
    parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
      parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
    resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
      resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
  } as unknown as WorkerPool;
}

/** Simulates the webview: applies wire messages exactly like useExtensionMessages. */
class WebviewModel {
  snapshot: GraphSnapshot | null = null;
  marks: Map<string, ChangeMark> = new Map();
  messages: unknown[] = [];
  patchCount = 0;

  receive(raw: unknown): void {
    this.messages.push(raw);
    const parsed = safeParseExtensionToWebview(raw);
    assert.ok(parsed.success, `invalid wire message: ${JSON.stringify(raw).slice(0, 200)}`);
    const msg = parsed.data;
    if (msg.type === 'graph:full') {
      this.snapshot = msg.payload;
      this.marks = pruneChangeMarks(this.marks, new Set(msg.payload.nodes.map((n) => n.id)));
    } else if (msg.type === 'graph:patch') {
      this.patchCount++;
      assert.ok(this.snapshot);
      this.snapshot = applyGraphPatch(this.snapshot, msg.payload);
      this.marks = pruneChangeMarks(this.marks, new Set(this.snapshot.nodes.map((n) => n.id)));
    } else if (msg.type === 'graph:changes') {
      this.marks = mergeChangeMarks(this.marks, msg.payload);
    }
  }
  has(id: string): boolean {
    return !!this.snapshot?.nodes.some((n) => n.id === id);
  }
  node(id: string) {
    return this.snapshot?.nodes.find((n) => n.id === id);
  }
  hasEdge(source: string, target: string, kind?: string): boolean {
    return !!this.snapshot?.edges.some(
      (e) => e.source === source && e.target === target && (!kind || e.kind === kind),
    );
  }
}

describe('live updates: explorer + batcher + webview model', () => {
  let root: string;
  let cacheDir: string;
  let ui: WebviewModel;
  let explorer: ExplorerService;

  const p = (...parts: string[]) => normalizePath(join(root, ...parts));

  function wireEmit(msg: ExplorerEmit): void {
    if (msg.full) {
      ui.receive({ type: 'graph:full', payload: msg.full });
    }
    if (msg.patch) {
      ui.receive({ type: 'graph:patch', payload: msg.patch });
    }
    if (msg.changes) {
      ui.receive({ type: 'graph:changes', payload: msg.changes });
    }
  }

  async function fire(events: FsEvent[]) {
    return explorer.applyFsChanges(events);
  }

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-live-')));
    cacheDir = mkdtempSync(join(tmpdir(), 'codemap-live-cache-'));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    mkdirSync(join(root, 'src', 'api'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'auth.ts'),
      'export function login() {\n  return validate();\n}\nexport function validate() {\n  return true;\n}\n',
    );
    writeFileSync(join(root, 'src', 'api', 'existing.ts'), 'export const x = 1;\n');
    ui = new WebviewModel();
    explorer = new ExplorerService(fakePool(), wireEmit, {
      fileCache: new FileCache(new FileSystemDiskCache(cacheDir)),
    });
    await explorer.bootstrap(root);
  });

  afterEach(async () => {
    await explorer.dispose();
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it('new file in a collapsed nested folder auto-reveals ancestors and marks file + symbols added', async () => {
    assert.equal(ui.has(folderNodeId(p('src', 'api'))), false, 'src/api starts hidden');

    writeFileSync(join(root, 'src', 'api', 'users.ts'), 'export function getUsers() {\n  return [];\n}\n');
    const changes = await fire([{ path: p('src', 'api', 'users.ts'), type: 'created' }]);

    const fid = fileNodeId(p('src', 'api', 'users.ts'));
    const sid = symbolNodeId(p('src', 'api', 'users.ts'), 'getUsers', 'Function');
    assert.ok(ui.has(folderNodeId(p('src'))));
    assert.ok(ui.has(folderNodeId(p('src', 'api'))), 'ancestor revealed');
    assert.ok(ui.has(fid), 'new file visible');
    assert.ok(ui.has(sid), 'new function visible (new source file auto-expands)');
    assert.ok(ui.hasEdge(folderNodeId(p('src', 'api')), fid, 'hierarchy'));
    assert.ok(ui.hasEdge(fid, sid, 'contains'));

    assert.equal(ui.marks.get(fid), 'added');
    assert.equal(ui.marks.get(sid), 'added');
    // siblings that merely became visible are NOT marked
    assert.equal(ui.marks.has(fileNodeId(p('src', 'api', 'existing.ts'))), false);
    assert.equal(ui.marks.has(folderNodeId(p('src', 'api'))), false);
    assert.deepEqual([...changes.added].sort(), [fid, sid].sort());
  });

  it('emits exactly one merged graph:patch per batch, followed by graph:changes', async () => {
    writeFileSync(join(root, 'src', 'api', 'a.ts'), 'export function a() {}\n');
    writeFileSync(join(root, 'src', 'api', 'b.ts'), 'export function b() {}\n');
    const before = ui.messages.length;
    await fire([
      { path: p('src', 'api', 'a.ts'), type: 'created' },
      { path: p('src', 'api', 'b.ts'), type: 'created' },
    ]);
    const types = ui.messages.slice(before).map((m) => (m as { type: string }).type);
    assert.deepEqual(types, ['graph:patch', 'graph:changes']);
  });

  it('adding a function to an expanded file marks only the new function as added and the file modified', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const fid = fileNodeId(p('src', 'auth.ts'));
    const login = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');
    const logout = symbolNodeId(p('src', 'auth.ts'), 'logout', 'Function');

    writeFileSync(
      join(root, 'src', 'auth.ts'),
      'export function login() {\n  return validate();\n}\nexport function validate() {\n  return true;\n}\nexport function logout() {}\n',
    );
    await fire([{ path: p('src', 'auth.ts'), type: 'changed' }]);

    assert.ok(ui.has(logout));
    assert.equal(ui.marks.get(logout), 'added');
    assert.equal(ui.marks.has(login), false, 'unchanged function not marked');
    assert.equal(ui.marks.get(fid), 'modified');
  });

  it('editing a function body marks it modified without removing/re-adding it', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const validate = symbolNodeId(p('src', 'auth.ts'), 'validate', 'Function');
    const login = symbolNodeId(p('src', 'auth.ts'), 'login', 'Function');
    const msgStart = ui.messages.length;

    writeFileSync(
      join(root, 'src', 'auth.ts'),
      'export function login() {\n  return validate();\n}\nexport function validate() {\n  return false;\n}\n',
    );
    await fire([{ path: p('src', 'auth.ts'), type: 'changed' }]);

    assert.equal(ui.marks.get(validate), 'modified');
    assert.equal(ui.marks.has(login), false);
    for (const raw of ui.messages.slice(msgStart)) {
      const m = raw as { type: string; payload: { removeNodeIds?: string[] } };
      if (m.type === 'graph:patch') {
        assert.equal(
          (m.payload.removeNodeIds ?? []).includes(validate),
          false,
          'existing node must not be removed (would lose its position)',
        );
      }
    }
  });

  it('saving a file with identical content produces no marks', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const changes = await fire([{ path: p('src', 'auth.ts'), type: 'changed' }]);
    assert.deepEqual(changes, { added: [], modified: [] });
    assert.equal(ui.marks.size, 0);
  });

  it('modifying a visible but collapsed file marks the file modified', async () => {
    await explorer.expandFolder(p('src'));
    const fid = fileNodeId(p('src', 'auth.ts'));
    writeFileSync(join(root, 'src', 'auth.ts'), 'export function login() { return 1; }\n');
    await fire([{ path: p('src', 'auth.ts'), type: 'changed' }]);
    assert.equal(ui.marks.get(fid), 'modified');
    assert.equal(ui.node(fid)?.metadata.expanded, false, 'collapsed file stays collapsed');
  });

  it('removing a function removes its node and its mark', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const validate = symbolNodeId(p('src', 'auth.ts'), 'validate', 'Function');
    ui.marks.set(validate, 'modified');

    writeFileSync(join(root, 'src', 'auth.ts'), 'export function login() {\n  return 1;\n}\n');
    await fire([{ path: p('src', 'auth.ts'), type: 'changed' }]);

    assert.equal(ui.has(validate), false);
    assert.equal(ui.marks.has(validate), false);
  });

  it('deleting a file removes it and its symbols and their edges', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const fid = fileNodeId(p('src', 'auth.ts'));
    unlinkSync(join(root, 'src', 'auth.ts'));
    await fire([{ path: p('src', 'auth.ts'), type: 'deleted' }]);

    assert.equal(ui.has(fid), false);
    assert.equal(ui.has(symbolNodeId(p('src', 'auth.ts'), 'login', 'Function')), false);
    assert.equal(
      ui.snapshot!.edges.some((e) => e.source === fid || e.target === fid),
      false,
      'no dangling edges',
    );
  });

  it('deleting an expanded folder removes the whole subtree', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFolder(p('src', 'api'));
    rmSync(join(root, 'src', 'api'), { recursive: true, force: true });
    await fire([{ path: p('src', 'api'), type: 'deleted' }]);
    assert.equal(ui.has(folderNodeId(p('src', 'api'))), false);
    assert.equal(ui.has(fileNodeId(p('src', 'api', 'existing.ts'))), false);
    const ids = new Set(ui.snapshot!.nodes.map((n) => n.id));
    for (const e of ui.snapshot!.edges) {
      assert.ok(ids.has(e.source) && ids.has(e.target), `dangling edge ${e.id}`);
    }
  });

  it('new folder then file inside it (one batch) reveals both, both marked added', async () => {
    mkdirSync(join(root, 'src', 'features', 'cart'), { recursive: true });
    writeFileSync(join(root, 'src', 'features', 'cart', 'cart.ts'), 'export function addToCart() {}\n');
    await fire([
      { path: p('src', 'features'), type: 'created' },
      { path: p('src', 'features', 'cart'), type: 'created' },
      { path: p('src', 'features', 'cart', 'cart.ts'), type: 'created' },
    ]);
    assert.equal(ui.marks.get(folderNodeId(p('src', 'features'))), 'added');
    assert.equal(ui.marks.get(folderNodeId(p('src', 'features', 'cart'))), 'added');
    assert.equal(ui.marks.get(fileNodeId(p('src', 'features', 'cart', 'cart.ts'))), 'added');
    assert.equal(
      ui.marks.get(symbolNodeId(p('src', 'features', 'cart', 'cart.ts'), 'addToCart', 'Function')),
      'added',
    );
  });

  it('existing expansion state and unrelated nodes survive a batch (no remove/re-add of siblings)', async () => {
    await explorer.expandFolder(p('src'));
    await explorer.expandFile(p('src', 'auth.ts'));
    const msgStart = ui.messages.length;
    writeFileSync(join(root, 'src', 'new.ts'), 'export function fresh() {}\n');
    await fire([{ path: p('src', 'new.ts'), type: 'created' }]);

    for (const raw of ui.messages.slice(msgStart)) {
      const m = raw as { type: string; payload: { removeNodeIds?: string[] } };
      if (m.type === 'graph:patch') {
        assert.deepEqual(m.payload.removeNodeIds ?? [], [], 'nothing removed when only adding');
      }
    }
    assert.equal(ui.node(fileNodeId(p('src', 'auth.ts')))?.metadata.expanded, true);
  });

  it('a create event for a path that vanished before processing is a no-op', async () => {
    const changes = await fire([{ path: p('src', 'ghost.ts'), type: 'created' }]);
    assert.deepEqual(changes, { added: [], modified: [] });
    assert.equal(ui.has(fileNodeId(p('src', 'ghost.ts'))), false);
  });

  it('a file with a syntax error still appears and does not throw', async () => {
    writeFileSync(join(root, 'src', 'broken.ts'), 'export function (( {\n');
    await assert.doesNotReject(fire([{ path: p('src', 'broken.ts'), type: 'created' }]));
    assert.ok(ui.has(fileNodeId(p('src', 'broken.ts'))));
  });

  it('end-to-end through the batcher: a burst becomes one applied batch', async () => {
    const flushed: FsEvent[][] = [];
    let pending: Promise<unknown> = Promise.resolve();
    const batcher = new FsEventBatcher({
      delayMs: 20,
      maxWaitMs: 200,
      onFlush: (events) => {
        flushed.push(events);
        pending = pending.then(() => explorer.applyFsChanges(events));
      },
      isIgnored: (path) => path.includes('/node_modules/'),
    });
    writeFileSync(join(root, 'src', 'one.ts'), 'export function one() {}\n');
    batcher.push(p('src', 'one.ts'), 'created');
    batcher.push(p('src', 'one.ts'), 'changed');
    batcher.push(p('node_modules', 'x.js'), 'created');
    await new Promise((r) => setTimeout(r, 80));
    await pending;
    batcher.dispose();

    assert.equal(flushed.length, 1);
    assert.deepEqual(flushed[0], [{ path: p('src', 'one.ts'), type: 'created' }]);
    assert.equal(ui.marks.get(fileNodeId(p('src', 'one.ts'))), 'added');
  });
});

describe('file expand shows function names only (default)', () => {
  let root: string;
  let cacheDir: string;
  let ui: WebviewModel;
  let explorer: ExplorerService;
  let calls: { parseFile: number; parseSymbols: number };
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));

  function wireEmit(msg: ExplorerEmit): void {
    if (msg.full) {ui.receive({ type: 'graph:full', payload: msg.full });}
    if (msg.patch) {ui.receive({ type: 'graph:patch', payload: msg.patch });}
    if (msg.changes) {ui.receive({ type: 'graph:changes', payload: msg.changes });}
  }

  const SOURCE = [
    "import { helper } from './util';",
    "import { lazy } from './lazy';",
    '',
    'export function login() {',
    '  return helper();',
    '}',
    'export const Button = () => null;',
    'export class Store {}',
    'export interface User { id: string }',
    'export enum Role { Admin }',
    'async function load() { await import(\'./lazy\'); }',
  ].join('\n');

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-names-')));
    cacheDir = mkdtempSync(join(tmpdir(), 'codemap-names-cache-'));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } }));
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'auth.ts'), SOURCE);
    writeFileSync(join(root, 'src', 'util.ts'), 'export function helper() { return 1; }\n');
    writeFileSync(join(root, 'src', 'lazy.ts'), 'export const lazy = 1;\n');
    ui = new WebviewModel();
    calls = { parseFile: 0, parseSymbols: 0 };
    explorer = new ExplorerService(fakePool(calls), wireEmit, {
      fileCache: new FileCache(new FileSystemDiskCache(cacheDir)),
    });
    await explorer.bootstrap(root);
    await explorer.expandFolder(p('src'));
  });

  afterEach(async () => {
    await explorer.dispose();
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const kindsUnder = (fid: string) =>
    ui.snapshot!.edges
      .filter((e) => e.source === fid && e.kind === 'contains')
      .map((e) => ui.node(e.target)!)
      .map((n) => `${n.kind}:${n.label}`)
      .sort();

  it('lists only functions and components, each with its line for Ctrl+double-click', async () => {
    await explorer.expandFile(p('src', 'auth.ts'));
    const fid = fileNodeId(p('src', 'auth.ts'));

    assert.deepEqual(kindsUnder(fid), ['Function:Button()', 'Function:load()', 'Function:login()']);
    const login = ui.node(symbolNodeId(p('src', 'auth.ts'), 'login', 'Function'))!;
    assert.equal(login.line, 4);
    assert.equal(login.filePath, p('src', 'auth.ts'));
    assert.equal(ui.has(symbolNodeId(p('src', 'auth.ts'), 'Store', 'Class')), false);
    assert.equal(ui.has(symbolNodeId(p('src', 'auth.ts'), 'User', 'Interface')), false);
  });

  it('adds no import edges and no stub file nodes', async () => {
    await explorer.expandFile(p('src', 'auth.ts'));
    const fid = fileNodeId(p('src', 'auth.ts'));
    const importish = ui.snapshot!.edges.filter(
      (e) => e.source === fid && (e.kind === 'imports' || e.kind === 'dynamicImport'),
    );
    assert.deepEqual(importish, []);
    assert.equal(
      ui.snapshot!.nodes.some((n) => n.metadata.lazy === true),
      false,
      'no lazy import-stub file nodes',
    );
  });

  it('uses the fast symbols-only parse, not the full parse with import resolution', async () => {
    await explorer.expandFile(p('src', 'auth.ts'));
    assert.equal(calls.parseFile, 0);
    assert.equal(calls.parseSymbols, 1);
  });

  it('clears the "Parsing …" progress once the names are shown', async () => {
    const progress: string[] = [];
    const ex = new ExplorerService(fakePool(), (m) => {
      wireEmit(m);
      if (m.progress) {progress.push(m.progress.message);}
    }, { fileCache: new FileCache(new FileSystemDiskCache(cacheDir)) });
    try {
      await ex.bootstrap(root);
      await ex.expandFolder(p('src'));
      await ex.expandFile(p('src', 'auth.ts'));
      assert.ok(progress.includes('Parsing auth.ts…'));
      assert.equal(progress.at(-1), '');
    } finally {
      await ex.dispose();
    }
  });

  it('live edit: a new function appears, a new import or class does not', async () => {
    await explorer.expandFile(p('src', 'auth.ts'));
    const fid = fileNodeId(p('src', 'auth.ts'));
    writeFileSync(
      join(root, 'src', 'auth.ts'),
      `import { other } from './other';\n${SOURCE}\nexport function logout() {}\nexport class Extra {}\n`,
    );
    writeFileSync(join(root, 'src', 'other.ts'), 'export const other = 1;\n');
    await explorer.applyFsChanges([{ path: p('src', 'auth.ts'), type: 'changed' }]);

    const logout = symbolNodeId(p('src', 'auth.ts'), 'logout', 'Function');
    assert.ok(ui.has(logout));
    assert.equal(ui.marks.get(logout), 'added');
    assert.equal(ui.has(symbolNodeId(p('src', 'auth.ts'), 'Extra', 'Class')), false);
    assert.equal(
      ui.snapshot!.edges.some((e) => e.source === fid && e.kind === 'imports'),
      false,
    );
    assert.equal(calls.parseFile, 0, 'live sync also stays on the fast path');
  });

  it('fileDetail "full" keeps the old behaviour (classes + import edges)', async () => {
    const ex = new ExplorerService(fakePool(), wireEmit, {
      fileCache: new FileCache(new FileSystemDiskCache(cacheDir)),
      fileDetail: 'full',
    });
    try {
      await ex.bootstrap(root);
      await ex.expandFolder(p('src'));
      await ex.expandFile(p('src', 'auth.ts'));
      const fid = fileNodeId(p('src', 'auth.ts'));
      assert.ok(ui.has(symbolNodeId(p('src', 'auth.ts'), 'Store', 'Class')));
      assert.ok(ui.hasEdge(fid, fileNodeId(p('src', 'util.ts')), 'imports'));
    } finally {
      await ex.dispose();
    }
  });
});

describe('BackgroundPrefetch hash consistency (live-update regression)', () => {
  it('caches the hash of the bytes it parsed, even if the file changes mid-parse', async () => {
    const { BackgroundPrefetch } = await import('../src/explorer/prefetch.ts');
    const { hashContent } = await import('../src/utils/hash.ts');
    const root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-prefetch-')));
    const cacheDir = mkdtempSync(join(tmpdir(), 'codemap-prefetch-cache-'));
    const file = `${root}/a.ts`;
    const original = 'export function before() {}\n';
    writeFileSync(file, original);
    const pool = {
      parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string; content?: string }[] }) => {
        const r = parseFiles(i.workspaceRoot, i.files, []);
        writeFileSync(file, 'export function after() {}\n'); // agent writes mid-parse
        return r;
      },
    } as unknown as WorkerPool;
    const cache = new FileCache(new FileSystemDiskCache(cacheDir));
    try {
      const prefetch = new BackgroundPrefetch(pool, cache, () => [], root);
      await prefetch.enqueueFiles([file]);
      for (let i = 0; i < 100 && !cache.has(file); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const entry = cache.get(file);
      assert.ok(entry, 'prefetch cached the file');
      assert.deepEqual(entry.symbols.map((s) => s.name), ['before']);
      assert.equal(entry.contentHash, hashContent(original), 'hash matches parsed content');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
