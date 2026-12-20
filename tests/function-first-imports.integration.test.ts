/**
 * Integration: import edges are "function first". Each end is the most
 * specific visible node: the function that uses the import (importer side),
 * the exported function (exporter side); files otherwise.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExplorerService } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

const pool = {
  parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) =>
    parseFile(i.workspaceRoot, i.file, i.tsconfigs),
  parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
    parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
  resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
    resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
} as unknown as WorkerPool;

describe('function-first import edges', () => {
  let root: string;
  let ex: ExplorerService;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const F = () => p('src', 'index.ts');
  const E = () => p('src', 'routes.ts');
  const fn = (file: string, name: string) => symbolNodeId(file, name, 'Function');

  /** Import edges as "source → target [names]" with short labels. */
  const importEdges = () => {
    const snap = ex.snapshot();
    const label = (id: string) => {
      const n = snap.nodes.find((x) => x.id === id);
      return n ? (n.kind === 'File' ? n.label : `${n.filePath!.split('/').pop()}#${n.label}`) : `MISSING(${id})`;
    };
    return snap.edges
      .filter((e) => e.kind === 'imports' || e.kind === 'dynamicImport')
      .map((e) => `${label(e.source)} → ${label(e.target)} [${((e.metadata?.names as string[]) ?? []).join(', ')}]`)
      .sort();
  };

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-ff-')));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'index.ts'),
      [
        "import { getUser, listUsers, LIMIT, type User } from './routes'; // inline `type`",
        "import { unusedThing } from './routes';",
        "export * from './barrel';",
        'router.get("/u", getUser);',
        'export function main(u: User) { listUsers(LIMIT); getUser(); }',
        'export function other() { listUsers(); }',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'src', 'routes.ts'),
      [
        'export interface User { id: string }',
        'export const LIMIT = 3;',
        'export function getUser() {}',
        'export function listUsers(n?: number) {}',
        'export function unusedThing() {}',
      ].join('\n'),
    );
    writeFileSync(join(root, 'src', 'barrel.ts'), 'export const x = 1;\n');
    ex = new ExplorerService(pool, () => {}, { fileCache: new FileCache() });
    await ex.bootstrap(root);
    await ex.expandFolder(p('src'));
  });

  afterEach(async () => {
    await ex.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('importer open, exporter collapsed: arrows leave from the functions that use the import', async () => {
    await ex.expandFile(F());
    assert.deepEqual(importEdges(), [
      'index.ts → barrel.ts []', // re-export: no names, file level
      'index.ts → routes.ts [getUser, unusedThing]', // module-level use + unused import stay on the file
      'index.ts#main() → routes.ts [getUser, listUsers, LIMIT, type User]', // names in import order
      'index.ts#other() → routes.ts [listUsers]',
    ]);
  });

  it('exporter opened too: arrows land on the exported functions; non-functions keep a file arrow', async () => {
    await ex.expandFile(F());
    await ex.expandFile(E());
    assert.deepEqual(importEdges(), [
      'index.ts → barrel.ts []',
      'index.ts → routes.ts#getUser() [getUser]', // module-level use
      'index.ts → routes.ts#unusedThing() [unusedThing]', // unused import: file → function
      'index.ts#main() → routes.ts [LIMIT, type User]', // leftovers: no function node, land on the file
      'index.ts#main() → routes.ts#getUser() [getUser]',
      'index.ts#main() → routes.ts#listUsers() [listUsers]',
      'index.ts#other() → routes.ts#listUsers() [listUsers]',
    ]);
  });

  it('order does not matter: exporter opened first gives the same arrows', async () => {
    await ex.expandFile(E());
    await ex.expandFile(F());
    assert.ok(importEdges().includes('index.ts#main() → routes.ts#listUsers() [listUsers]'));
  });

  it('collapsing the exporter sends the arrows back to its file; no dangling edges', async () => {
    await ex.expandFile(F());
    await ex.expandFile(E());
    await ex.collapseFile(E());
    assert.deepEqual(importEdges(), [
      'index.ts → barrel.ts []',
      'index.ts → routes.ts [getUser, unusedThing]',
      'index.ts#main() → routes.ts [getUser, listUsers, LIMIT, type User]',
      'index.ts#other() → routes.ts [listUsers]',
    ]);
  });

  it('collapsing the importer removes all of its import arrows (function ones too)', async () => {
    await ex.expandFile(F());
    await ex.expandFile(E());
    await ex.collapseFile(F());
    assert.deepEqual(importEdges(), []);
    assert.equal(ex.snapshot().nodes.some((n) => n.id === fn(F(), 'main')), false);
  });

  it('live edit: a function that stops using an import loses its arrow', async () => {
    await ex.expandFile(F());
    await ex.expandFile(E());
    writeFileSync(
      join(root, 'src', 'index.ts'),
      "import { getUser, listUsers } from './routes';\nexport function main() { getUser(); }\nexport function other() { listUsers(); }\n",
    );
    await ex.applyFsChanges([{ path: F(), type: 'changed' }]);
    assert.deepEqual(importEdges(), [
      'index.ts#main() → routes.ts#getUser() [getUser]',
      'index.ts#other() → routes.ts#listUsers() [listUsers]',
    ]);
  });

  it('live edit of the exporter (function renamed) re-routes its importers', async () => {
    await ex.expandFile(F());
    await ex.expandFile(E());
    writeFileSync(
      join(root, 'src', 'routes.ts'),
      'export interface User { id: string }\nexport const LIMIT = 3;\nexport function getUser() {}\nexport const listUsers = (n?: number) => n;\nexport function unusedThing() {}\n',
    );
    await ex.applyFsChanges([{ path: E(), type: 'changed' }]);
    // listUsers is still a function (arrow const), so arrows still land on it.
    assert.ok(importEdges().includes('index.ts#other() → routes.ts#listUsers() [listUsers]'));
    assert.equal(importEdges().some((e) => e.includes('MISSING')), false);
  });

  it('default and renamed imports map to the exporter\'s real function', async () => {
    writeFileSync(join(root, 'src', 'svc.ts'), 'export default function createSvc() {}\nexport function helper() {}\n');
    writeFileSync(join(root, 'src', 'app.ts'), "import make, { helper as h } from './svc';\nexport function boot() { make(); h(); }\n");
    await ex.expandFolder(p('src'));
    await ex.expandFile(p('src', 'app.ts'));
    await ex.expandFile(p('src', 'svc.ts'));
    const edges = importEdges().filter((e) => e.startsWith('app.ts'));
    assert.deepEqual(edges, [
      'app.ts#boot() → svc.ts#createSvc() [default as make]',
      'app.ts#boot() → svc.ts#helper() [helper as h]',
    ]);
  });
});
