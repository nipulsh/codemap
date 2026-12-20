import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFile } from '../src/parser/extractImports.ts';
import { normalizePath } from '../src/utils/path.ts';

describe('export specs carry what symbol resolution needs', () => {
  let root: string;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const parse = (rel: string, content: string) => {
    writeFileSync(join(root, rel), content);
    return parseFile(root, { absolutePath: p(rel) }, []);
  };

  before(() => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-exports-')));
    mkdirSync(join(root, 'utils'));
    writeFileSync(join(root, 'utils', 'users.ts'), 'export function getUser() {}\n');
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it('local rename: export { a as b }', () => {
    const r = parse('rename.ts', 'function a() {}\nexport { a as b };');
    const spec = r.exports.find((e) => e.name === 'b')!;
    assert.equal(spec.localName, 'a');
    assert.equal(spec.isReExport, false);
  });

  it('re-export rename keeps the source name and resolved path', () => {
    const r = parse('barrel.ts', "export { getUser as fetchUser } from './utils/users';");
    const spec = r.exports.find((e) => e.name === 'fetchUser')!;
    assert.equal(spec.sourceName, 'getUser');
    assert.equal(spec.fromPath, p('utils', 'users.ts'));
  });

  it('export * as ns is a namespace re-export, export * is not', () => {
    const r = parse('ns.ts', "export * as users from './utils/users';\nexport * from './utils/users';");
    const ns = r.exports.find((e) => e.namespace)!;
    assert.equal(ns.name, 'users');
    assert.ok(r.exports.some((e) => e.name === '*' && !e.namespace));
  });

  it('default exports are flagged and point at their local declaration', () => {
    const fn = parse('d1.ts', 'export default function getX() {}');
    assert.deepEqual(
      fn.exports.map((e) => [e.name, e.isDefault, e.localName]),
      [['getX', true, 'getX']],
      'name stays getX so existing docs/graph output does not change',
    );
    const anon = parse('d2.ts', 'export default class {}');
    assert.deepEqual(anon.exports.map((e) => [e.name, e.isDefault]), [['default', true]]);
    const id = parse('d3.ts', 'const store = {};\nexport default store;');
    assert.deepEqual(id.exports.map((e) => [e.name, e.isDefault, e.localName]), [['default', true, 'store']]);
  });

  it('full parse returns declarations too', () => {
    const r = parse('decl.ts', 'export class S { m() {} }');
    assert.deepEqual(r.declarations?.map((d) => d.qualifiedName).sort(), ['S', 'S.m']);
  });
});
