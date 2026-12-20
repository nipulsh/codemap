/**
 * Integration: import trace on the real graph. Explorer (real parser,
 * in-process pool) → schema-validated wire patches → webview snapshot →
 * trace rows / import visibility (src/webview/importTrace.ts).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExplorerService, type ExplorerEmit } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { applyGraphPatch, type GraphSnapshot } from '../shared/graph.ts';
import { safeParseExtensionToWebview } from '../shared/messages.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';
import {
  applyImportVisibility,
  shownImportEdgeIds,
  toggleAllRows,
  traceRows,
} from '../src/webview/importTrace.ts';

const pool = {
  parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string; content?: string }; tsconfigs: [] }) =>
    parseFile(i.workspaceRoot, i.file, i.tsconfigs),
  parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
    parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
  parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => parseSymbolsOnly(i.file),
  resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
    resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
  stats: () => ({ workers: 1, inFlight: 0, queuedHigh: 0, queuedLow: 0, workersReplaced: 0, disposed: false }),
} as unknown as WorkerPool;

describe('import trace on the explorer graph', () => {
  let root: string;
  let ex: ExplorerService;
  let ui: GraphSnapshot | null;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const wire = (m: ExplorerEmit) => {
    for (const raw of [
      m.full && { type: 'graph:full', payload: m.full },
      m.patch && { type: 'graph:patch', payload: m.patch },
    ]) {
      if (!raw) {
        continue;
      }
      const parsed = safeParseExtensionToWebview(raw);
      assert.ok(parsed.success, 'valid wire message');
      const msg = parsed.data;
      if (msg.type === 'graph:full') {
        ui = msg.payload;
      } else if (msg.type === 'graph:patch') {
        ui = applyGraphPatch(ui!, msg.payload);
      }
    }
  };
  const node = (id: string) => {
    const n = ui!.nodes.find((x) => x.id === id);
    assert.ok(n, `node ${id} on the webview graph`);
    return n;
  };
  const rowsOf = (id: string) => traceRows(node(id), ui!, ui!.workspaceRoot);

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-trace-')));
    write('tsconfig.json', '{"compilerOptions":{"strict":true}}');
    write(
      'src/index.ts',
      "import { findUser } from './users';\nimport './side';\n" +
        "export function main() { return findUser('a'); }\n" +
        "export function load() { return import('./lazy'); }\n",
    );
    write('src/users.ts', 'export function findUser(e: string) { return e; }\n');
    write('src/side.ts', 'console.log(1);\n');
    write('src/lazy.ts', 'export const x = 1;\n');
    write('src/other.ts', "import { findUser } from './users';\nexport function other() { return findUser('b'); }\n");
    ui = null;
    ex = new ExplorerService(pool, wire, { fileCache: new FileCache() });
    await ex.bootstrap(root);
    await ex.expandFolder(p('src'));
  });

  afterEach(async () => {
    await ex.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it("an open file's trace lists every import it has", async () => {
    await ex.expandFile(p('src', 'index.ts'));
    const rows = rowsOf(fileNodeId(p('src', 'index.ts')));
    assert.deepEqual(
      rows.map((r) => [r.direction, r.kind, r.otherLabel, r.names]),
      [
        ['imports', 'dynamicImport', 'src/lazy.ts', []],
        ['imports', 'imports', 'src/side.ts', []],
        ['imports', 'imports', 'src/users.ts', ['findUser']],
      ],
    );
  });

  it('a file lists the open files that import it as exports', async () => {
    await ex.expandFile(p('src', 'index.ts'));
    await ex.expandFile(p('src', 'other.ts'));
    const rows = rowsOf(fileNodeId(p('src', 'users.ts')));
    assert.deepEqual(
      rows.map((r) => [r.direction, r.otherLabel]),
      [
        ['exports', 'src/index.ts'],
        ['exports', 'src/other.ts'],
      ],
    );
  });

  it('by default no import line is visible; checking a row shows exactly its lines', async () => {
    await ex.expandFile(p('src', 'index.ts'));
    const snap = ui!;
    const hidden = applyImportVisibility(snap.nodes, snap.edges, new Set(), false);
    assert.equal(hidden.edges.some((e) => e.kind === 'imports' || e.kind === 'dynamicImport'), false);
    // Every non-import edge survives.
    assert.equal(
      hidden.edges.length,
      snap.edges.filter((e) => e.kind !== 'imports' && e.kind !== 'dynamicImport').length,
    );

    const rows = rowsOf(fileNodeId(p('src', 'index.ts')));
    const side = rows.find((r) => r.otherLabel === 'src/side.ts')!;
    const shown = applyImportVisibility(snap.nodes, snap.edges, shownImportEdgeIds(rows, new Set([side.key])), false);
    const importEdges = shown.edges.filter((e) => e.kind === 'imports' || e.kind === 'dynamicImport');
    assert.deepEqual(importEdges.map((e) => e.id), side.edgeIds);
    const ids = new Set(shown.nodes.map((n) => n.id));
    for (const e of shown.edges) {
      assert.ok(ids.has(e.source) && ids.has(e.target), `edge ${e.id} has both ends visible`);
    }
  });

  it('"all" shows every import line of the traced file', async () => {
    await ex.expandFile(p('src', 'index.ts'));
    const rows = rowsOf(fileNodeId(p('src', 'index.ts')));
    const all = shownImportEdgeIds(rows, toggleAllRows(rows, new Set()));
    const fid = fileNodeId(p('src', 'index.ts'));
    const mine = ui!.edges.filter(
      (e) =>
        (e.kind === 'imports' || e.kind === 'dynamicImport') &&
        (e.source === fid || ui!.nodes.find((n) => n.id === e.source)?.filePath === p('src', 'index.ts')),
    );
    assert.deepEqual([...all].sort(), mine.map((e) => e.id).sort());
  });

  it('a checked row keeps its key when the line moves between file and function', async () => {
    await ex.expandFile(p('src', 'index.ts'));
    const fid = fileNodeId(p('src', 'index.ts'));
    const before = rowsOf(fid).find((r) => r.otherLabel === 'src/users.ts')!;
    // Opening users.ts moves the line's end to its exported findUser function.
    await ex.expandFile(p('src', 'users.ts'));
    const after = rowsOf(fid).find((r) => r.otherLabel === 'src/users.ts')!;
    assert.equal(after.key, before.key);
    const target = ui!.edges.find((e) => e.id === after.edgeIds[0])!.target;
    assert.equal(target, symbolNodeId(p('src', 'users.ts'), 'findUser', 'Function'));
    assert.deepEqual([...shownImportEdgeIds(rowsOf(fid), new Set([before.key]))], after.edgeIds);
  });

  it('a collapsed file has no imports to list until it is opened', async () => {
    assert.deepEqual(rowsOf(fileNodeId(p('src', 'index.ts'))), []);
  });
});
