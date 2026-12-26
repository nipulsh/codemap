import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as ts from 'typescript';
import { extractDeclarations, type Declaration } from '../src/parser/extractDeclarations.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';

function decls(content: string, fileName = '/ws/src/users.ts'): Declaration[] {
  const kind = fileName.endsWith('x') ? ts.ScriptKind.TSX : fileName.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, kind);
  return extractDeclarations(sf);
}

const byQName = (list: Declaration[]) => new Map(list.map((d) => [d.qualifiedName, d]));
const summary = (list: Declaration[]) =>
  list.map((d) => `${d.kind}:${d.qualifiedName}`).sort();

describe('extractDeclarations', () => {
  it('functions with parameters (rest, optional, defaults, destructuring)', () => {
    const d = byQName(decls('export function getUser(id: string, opts?: O, retries = 3, ...rest: unknown[]) {}\nfunction local({ a, b }: P) {}'));
    const g = d.get('getUser')!;
    assert.equal(g.kind, 'Function');
    assert.deepEqual(g.parameters, ['id', 'opts?', 'retries?', '...rest']);
    assert.equal(g.exported, true);
    assert.equal(g.line, 1);
    assert.deepEqual(d.get('local')!.parameters, ['{ a, b }']);
    assert.equal(d.get('local')!.exported, false);
  });

  it('classes with methods, arrow properties, accessors and constructor', () => {
    const list = decls([
      'export class UserService {',
      '  constructor(private db: Db) {}',
      '  getUser(id: string) { return id; }',
      '  save = async (u: User) => {};',
      '  get count() { return 1; }',
      '  private static helper() {}',
      '  name = "x";',
      '}',
    ].join('\n'));
    assert.deepEqual(summary(list), [
      'Class:UserService',
      'Method:UserService.constructor',
      'Method:UserService.count',
      'Method:UserService.getUser',
      'Method:UserService.helper',
      'Method:UserService.save',
    ]);
    const m = byQName(list).get('UserService.getUser')!;
    assert.equal(m.name, 'getUser');
    assert.equal(m.line, 3);
    assert.deepEqual(m.parameters, ['id']);
    assert.equal(m.exported, true, 'methods inherit the class export flag');
  });

  it('objects and their function members', () => {
    const list = decls('export const api = { get() {}, post: (body: B) => 1, del: function () {}, base: "/x", nested: { a() {} } };');
    assert.deepEqual(summary(list), ['Method:api.del', 'Method:api.get', 'Method:api.post', 'Object:api']);
    assert.deepEqual(byQName(list).get('api.post')!.parameters, ['body']);
  });

  it('interfaces, enums, type aliases and top-level variables', () => {
    const list = decls('export interface User { id: string }\nexport enum Role { A }\nexport type Id = string;\ntype Local = number;\nexport const LIMIT = 10;\nlet counter;');
    assert.deepEqual(summary(list), [
      'Enum:Role',
      'Interface:User',
      'TypeAlias:Id',
      'TypeAlias:Local',
      'Variable:LIMIT',
      'Variable:counter',
    ]);
    assert.equal(byQName(list).get('Local')!.exported, false);
  });

  it('React components (function, arrow, memo) in tsx', () => {
    const list = decls('export function App() { return <div/>; }\nexport const Card = () => <span/>;\nexport const Memo = memo(() => <b/>);', '/ws/src/App.tsx');
    assert.deepEqual(summary(list), ['Component:App', 'Component:Card', 'Component:Memo']);
  });

  it('overloads collapse to one declaration (the implementation)', () => {
    const list = decls('export function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a: any) {}');
    assert.equal(list.length, 1);
    assert.equal(list[0].line, 3);
  });

  it('anonymous default exports are named after the file', () => {
    const fn = decls('export default function () {}', '/ws/src/user-service.ts');
    assert.equal(fn[0].qualifiedName, 'user-service');
    assert.equal(fn[0].defaultExport, true);
    const cls = decls('export default class {}', '/ws/src/store.ts');
    assert.equal(cls[0].kind, 'Class');
    assert.equal(cls[0].qualifiedName, 'store');
    const arrow = decls('export default (x: number) => x;', '/ws/src/double.ts');
    assert.equal(arrow[0].kind, 'Function');
    assert.equal(arrow[0].qualifiedName, 'double');
    assert.deepEqual(arrow[0].parameters, ['x']);
  });

  it('named default exports keep their name and are flagged default', () => {
    const d = byQName(decls('export default function getUser() {}\nclass A {}\nexport default A;'));
    assert.equal(d.get('getUser')!.defaultExport, true);
    assert.equal(d.get('A')!.defaultExport, true);
    assert.equal(d.get('A')!.exported, true);
  });

  it('export lists mark local declarations exported', () => {
    const d = byQName(decls('function a() {}\nfunction b() {}\nfunction c() {}\nexport { a, b as bee };'));
    assert.equal(d.get('a')!.exported, true);
    assert.equal(d.get('b')!.exported, true);
    assert.equal(d.get('c')!.exported, false);
  });

  it('CommonJS exports', () => {
    const list = decls([
      'function helper(x) {}',
      'exports.handler = function (event, ctx) {};',
      'module.exports.other = (a) => a;',
      'exports.config = { retries: 3 };',
      'module.exports = { helper, run(job) {}, stop: () => {} };',
    ].join('\n'), '/ws/src/lambda.js');
    const d = byQName(list);
    assert.deepEqual(d.get('handler')!.parameters, ['event', 'ctx']);
    assert.equal(d.get('handler')!.exported, true);
    assert.equal(d.get('other')!.kind, 'Function');
    assert.equal(d.get('config')!.kind, 'Object');
    assert.equal(d.get('run')!.exported, true);
    assert.equal(d.get('stop')!.kind, 'Function');
    assert.equal(d.get('helper')!.exported, true, 'shorthand member marks the local exported');
  });

  it('module.exports = function / identifier is the default export', () => {
    const fn = decls('module.exports = function createApp(opts) {};', '/ws/src/app.js');
    assert.equal(fn[0].qualifiedName, 'createApp');
    assert.equal(fn[0].defaultExport, true);
    const id = byQName(decls('function main() {}\nmodule.exports = main;', '/ws/src/main.js'));
    assert.equal(id.get('main')!.defaultExport, true);
  });

  it('hash ignores whitespace and comments but sees real edits', () => {
    const h = (src: string) => decls(src)[0].hash;
    const base = h('function f(a) { return a + 1; }');
    assert.equal(h('function f(a) {\n  // explain\n  return a  +  1; /* x */\n}'), base);
    assert.notEqual(h('function f(a) { return a + 2; }'), base);
    assert.notEqual(h('function f(a, b) { return a + 1; }'), base, 'parameter change is a definition change');
    assert.notEqual(h('function f(a) { return "a  b"; }'), h('function f(a) { return "a b"; }'), 'whitespace inside strings matters');
  });

  it('hash does not change when only the line moves', () => {
    const one = decls('function f() { return 1; }')[0];
    const moved = decls('\n\n\nfunction f() { return 1; }')[0];
    assert.equal(moved.line, 4);
    assert.equal(moved.hash, one.hash);
  });

  it('parseSymbolsOnly also returns declarations', () => {
    const r = parseSymbolsOnly({ absolutePath: '/ws/a.ts', content: 'export class S { m() {} }' });
    assert.deepEqual(summary(r.declarations ?? []), ['Class:S', 'Method:S.m']);
  });
});
