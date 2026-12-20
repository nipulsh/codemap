/**
 * Integration: "Trace imports & exports" on a map that is barely explored.
 * ExplorerService.traceImports (real parser, whole-workspace scan) →
 * schema-validated `trace:result` → webview rows merged with graph lines.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExplorerService } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { safeParseExtensionToWebview, safeParseWebviewToExtension } from '../shared/messages.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';
import { mergeTraceRows, traceRows } from '../src/webview/importTrace.ts';
import { TracePanel } from '../src/webview/components/TracePanel.tsx';

(globalThis as { React?: unknown }).React ??= React;

let parseCalls = 0;
const pool = {
  parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) => {
    parseCalls++;
    return parseFile(i.workspaceRoot, i.file, i.tsconfigs);
  },
  parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) => {
    parseCalls += i.files.length;
    return parseFiles(i.workspaceRoot, i.files, i.tsconfigs);
  },
  resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
    resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
} as unknown as WorkerPool;

describe('trace imports & exports without exploring the map', () => {
  let root: string;
  let ex: ExplorerService;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-tq-')));
    write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx' } }));
    write('src/services/users.ts', "import { query } from '../db/db';\nimport express from 'express';\nexport function findUser() { return query(); }\nexport class UserStore {}\nexport const app = express;\n");
    write('src/db/db.ts', 'export function query() { return 1; }\n');
    write('src/services/index.ts', "export { findUser as lookup, UserStore } from './users';\n");
    write('src/routes/users.ts', "import { findUser } from '../services/users';\nexport function handler() { return findUser(); }\n");
    write('src/api/get.ts', "import { lookup, UserStore } from '../services';\nexport function get() { return lookup(); }\nexport const s = new UserStore();\n");
    write('node_modules/x/index.ts', "import { findUser } from '../../src/services/users';\n");
    ex = new ExplorerService(pool, () => {}, { fileCache: new FileCache() });
    await ex.bootstrap(root);
    parseCalls = 0;
  });

  afterEach(async () => {
    await ex.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  /** Round-trip through the wire schemas like the panel does. */
  const query = async (nodeId: string) => {
    const req = safeParseWebviewToExtension({ type: 'trace:query', payload: { nodeId, requestId: 7 } });
    assert.ok(req.success, 'valid trace:query');
    const result = await ex.traceImports(nodeId);
    const msg = safeParseExtensionToWebview({ type: 'trace:result', payload: { ...result, requestId: 7 } });
    assert.ok(msg.success, 'valid trace:result');
    assert.equal(msg.data.type, 'trace:result');
    return msg.data.payload as Awaited<ReturnType<ExplorerService['traceImports']>> & { requestId: number };
  };
  const rel = (path: string) => path.replace(`${root}/`, '');

  it('a file node on an unexplored map: its real imports and every importer in the workspace', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'services'));
    const r = await query(fileNodeId(p('src', 'services', 'users.ts')));
    assert.deepEqual(r.imports.map((x) => `${x.external ? x.path : rel(x.path)} [${x.names.join(', ')}]`), [
      'src/db/db.ts [query]',
      'express [default as express]',
    ]);
    assert.deepEqual(r.importedBy.map((x) => `${rel(x.path)} [${x.names.join(', ')}]${x.via ? ` via ${rel(x.via)}` : ''}`), [
      'src/api/get.ts [lookup, UserStore] via src/services/index.ts',
      'src/routes/users.ts [findUser]',
      'src/services/index.ts [findUser as lookup, UserStore]',
    ]);
    assert.equal(r.partial, false);
    assert.ok(r.scanned >= 5, 'whole workspace scanned (node_modules ignored)');
  });

  it('a class or function symbol: only its own importers and imports', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'services'));
    await ex.expandFile(p('src', 'services', 'users.ts'));
    const fn = await query(symbolNodeId(p('src', 'services', 'users.ts'), 'findUser', 'Function'));
    assert.deepEqual(fn.imports.map((x) => rel(x.path)), ['src/db/db.ts']);
    assert.deepEqual(fn.importedBy.map((x) => `${rel(x.path)} ${x.users.join(',')}`), [
      'src/api/get.ts get()',
      'src/routes/users.ts handler()',
      'src/services/index.ts ',
    ]);
  });

  it('the second trace reuses cached parses (no re-parse of the workspace)', async () => {
    const id = fileNodeId(p('src', 'db', 'db.ts'));
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'db'));
    await query(id);
    const first = parseCalls;
    assert.ok(first > 0);
    const r = await query(id);
    assert.equal(parseCalls, first, 'no new parses');
    assert.deepEqual(r.importedBy.map((x) => rel(x.path)), ['src/services/users.ts']);
  });

  it('an unknown node gives an empty result, not a crash', async () => {
    const r = await query('file:/nope.ts');
    assert.deepEqual([r.imports, r.importedBy], [[], []]);
  });

  it('webview: rows not on the graph are listed (no line to show), graph lines still attach', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'services'));
    await ex.expandFile(p('src', 'services', 'users.ts'));
    const target = fileNodeId(p('src', 'services', 'users.ts'));
    const snap = ex.snapshot();
    const graphRows = traceRows(snap.nodes.find((n) => n.id === target)!, snap, root);
    const r = await query(target);
    const rows = mergeTraceRows(graphRows, r, root);
    const routes = rows.find((x) => x.otherLabel === 'src/routes/users.ts')!;
    assert.equal(routes.direction, 'exports');
    assert.deepEqual(routes.edgeIds, [], 'importer is not on the graph');
    assert.deepEqual(routes.users, ['handler()']);
    const db = rows.find((x) => x.otherLabel === 'src/db/db.ts')!;
    assert.ok(db.edgeIds.length > 0, 'the import line on the graph is attached to the row');
    assert.ok(rows.some((x) => x.otherLabel === 'express' && x.external));

    const html = renderToStaticMarkup(
      createElement(TracePanel, {
        title: 'users.ts',
        kind: 'File',
        rows,
        selected: new Set<string>(),
        pending: false,
        scanned: r.scanned,
        onToggle: () => {},
        onToggleAll: () => {},
        onClose: () => {},
        onOpen: () => {},
      }),
    );
    assert.match(html, /src\/routes\/users\.ts/);
    assert.match(html, /handler\(\)/);
    assert.match(html, /via src\/services\/index\.ts/);
    assert.match(html, /Searched \d+ files/);
    assert.doesNotMatch(html, /Only files open on the graph/);
  });
});
