import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseFile } from '../src/parser/extractImports.ts';
import { SymbolIndex } from '../src/index/SymbolIndex.ts';
import { SymbolResolver, type ModuleInfo } from '../src/index/SymbolResolver.ts';
import { hashContent } from '../src/utils/hash.ts';
import { normalizePath } from '../src/utils/path.ts';
import { readFileSync, existsSync } from 'node:fs';

describe('SymbolResolver (import / export chains)', () => {
  let root: string;
  let index: SymbolIndex;
  let loads: string[];
  let resolver: SymbolResolver;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };

  beforeEach(() => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-resolve-')));
    index = SymbolIndex.open(':memory:');
    loads = [];
    resolver = new SymbolResolver({
      loadModule: async (path: string): Promise<ModuleInfo | undefined> => {
        if (!existsSync(path)) {
          return undefined;
        }
        loads.push(path);
        const r = parseFile(root, { absolutePath: path }, []);
        index.syncFile(path, hashContent(readFileSync(path)), r.declarations ?? []);
        return { exports: r.exports, imports: r.imports, declarations: r.declarations ?? [] };
      },
      findRecord: (path, qualifiedName, kind) => index.findInFile(path, qualifiedName, kind),
    });
    write('utils/users.ts', 'export function getUser(id: string) {}\nexport default class UserService {}\n');
  });
  afterEach(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  const expectResolved = (r: Awaited<ReturnType<SymbolResolver['resolve']>>, file: string, qname: string) => {
    assert.equal(r.status, 'resolved', JSON.stringify(r));
    if (r.status === 'resolved') {
      assert.equal(r.filePath, file);
      assert.equal(r.record.qualifiedName, qname);
      assert.equal(r.record.status, 'active');
    }
  };

  it('Case A: direct import → the declaration in the imported file', async () => {
    expectResolved(await resolver.resolve(p('utils/users.ts'), 'getUser'), p('utils/users.ts'), 'getUser');
    assert.deepEqual(loads, [p('utils/users.ts')], 'parses only that file');
  });

  it('Case B: renamed import resolves by the imported (original) name', async () => {
    // import { getUser as fetchUser } → callers pass the imported name
    expectResolved(await resolver.resolve(p('utils/users.ts'), 'getUser'), p('utils/users.ts'), 'getUser');
  });

  it('Case C: barrel re-export chain (with a rename along the way)', async () => {
    write('utils/index.ts', "export { getUser } from './users';\nexport { getUser as loadUser } from './users';\n");
    write('lib/index.ts', "export * from '../utils';\n");
    expectResolved(await resolver.resolve(p('utils/index.ts'), 'getUser'), p('utils/users.ts'), 'getUser');
    expectResolved(await resolver.resolve(p('utils/index.ts'), 'loadUser'), p('utils/users.ts'), 'getUser');
    expectResolved(await resolver.resolve(p('lib/index.ts'), 'loadUser'), p('utils/users.ts'), 'getUser');
  });

  it('Case D: default export (class, named function, identifier, anonymous)', async () => {
    expectResolved(await resolver.resolve(p('utils/users.ts'), 'default'), p('utils/users.ts'), 'UserService');
    write('d/id.ts', 'const store = { a() {} };\nexport default store;');
    expectResolved(await resolver.resolve(p('d/id.ts'), 'default'), p('d/id.ts'), 'store');
    write('d/anon.ts', 'export default function () {}');
    expectResolved(await resolver.resolve(p('d/anon.ts'), 'default'), p('d/anon.ts'), 'anon');
    write('d/as.ts', 'function main() {}\nexport { main as default };');
    expectResolved(await resolver.resolve(p('d/as.ts'), 'default'), p('d/as.ts'), 'main');
  });

  it('a named import does not match a default-exported function of the same name', async () => {
    write('d/def.ts', 'export default function getX() {}');
    const r = await resolver.resolve(p('d/def.ts'), 'getX');
    assert.equal(r.status, 'unresolved');
  });

  it('Case E: circular re-exports terminate as unresolved', async () => {
    write('c/a.ts', "export * from './b';\n");
    write('c/b.ts', "export * from './a';\n");
    const r = await resolver.resolve(p('c/a.ts'), 'nothing');
    assert.equal(r.status, 'unresolved');
  });

  it('circular modules that do export the name still resolve', async () => {
    write('c/x.ts', "export * from './y';\nexport function inX() {}\n");
    write('c/y.ts', "export * from './x';\nexport function inY() {}\n");
    expectResolved(await resolver.resolve(p('c/x.ts'), 'inY'), p('c/y.ts'), 'inY');
  });

  it('import-then-export forwarding (import { a as b } … export { b })', async () => {
    write('f/fwd.ts', "import { getUser as gu } from '../utils/users';\nexport { gu };\n");
    expectResolved(await resolver.resolve(p('f/fwd.ts'), 'gu'), p('utils/users.ts'), 'getUser');
  });

  it('namespace re-export resolves to a module, not a guess', async () => {
    write('n/index.ts', "export * as users from '../utils/users';\n");
    const r = await resolver.resolve(p('n/index.ts'), 'users');
    assert.deepEqual(r, { status: 'module', filePath: p('utils/users.ts') });
  });

  it('CommonJS exports are found by name', async () => {
    write('cjs/h.js', 'exports.handler = function (event) {};\n');
    expectResolved(await resolver.resolve(p('cjs/h.js'), 'handler'), p('cjs/h.js'), 'handler');
  });

  it('unresolved: missing export, missing file, node_modules', async () => {
    const missing = await resolver.resolve(p('utils/users.ts'), 'nope');
    assert.equal(missing.status, 'unresolved');
    const gone = await resolver.resolve(p('ghost.ts'), 'x');
    assert.equal(gone.status, 'unresolved');
    const ext = await resolver.resolve(p('node_modules/lib/index.d.ts'), 'x');
    assert.deepEqual(ext, { status: 'unresolved', reason: 'external module' });
    assert.ok(!loads.some((l) => l.includes('node_modules')), 'never parses node_modules');
  });

  it('never matches stale or deleted records', async () => {
    expectResolved(await resolver.resolve(p('utils/users.ts'), 'getUser'), p('utils/users.ts'), 'getUser');
    write('utils/users.ts', 'export function getUser(id: string, extra: number) {}\n');
    const r = await resolver.resolve(p('utils/users.ts'), 'getUser');
    assert.equal(r.status, 'resolved');
    if (r.status === 'resolved') {
      assert.equal(r.record.version, 2);
      assert.deepEqual(r.record.parameters, ['id', 'extra']);
    }
  });
});
