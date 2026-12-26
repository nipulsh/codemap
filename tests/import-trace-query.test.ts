import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { traceImportsOf, type ParsedFile } from '../src/explorer/importTraceQuery.ts';
import type { ExportSpec, ImportSpec } from '../src/parser/types.ts';

const R = '/ws/src';
const imp = (resolvedPath: string | undefined, bindings: Array<[string, string]>, o: Partial<ImportSpec> = {}): ImportSpec => ({
  specifier: resolvedPath ? `./${resolvedPath.split('/').pop()}` : 'express',
  resolvedPath,
  kind: 'static',
  isTypeOnly: false,
  names: bindings.map(([l]) => l),
  bindings: bindings.map(([local, imported]) => ({ local, imported })),
  ...o,
});
const exp = (name: string, o: Partial<ExportSpec> = {}): ExportSpec => ({ name, isReExport: false, isTypeOnly: false, localName: name, ...o });
const file = (o: Partial<ParsedFile>): ParsedFile => ({ imports: [], exports: [], bindingUses: [], symbols: [], ...o });

/**
 * users.ts exports findUser + default createUser + type User.
 * routes.ts imports { findUser } and uses it in handler().
 * app.ts imports default (as make) + a namespace.
 * index.ts (barrel) re-exports findUser as lookup; api.ts imports { lookup } from the barrel.
 * other.ts imports nothing relevant.
 */
function workspace(): Map<string, ParsedFile> {
  return new Map<string, ParsedFile>([
    [
      `${R}/users.ts`,
      file({
        imports: [imp(`${R}/db.ts`, [['query', 'query']]), imp(undefined, [['express', 'default']])],
        exports: [exp('findUser'), exp('default', { isDefault: true, localName: 'createUser' }), exp('User', { isTypeOnly: true })],
        bindingUses: [
          { local: 'query', users: [{ name: 'findUser', kind: 'Function' }], topLevel: false },
          { local: 'express', users: [], topLevel: true },
        ],
      }),
    ],
    [`${R}/db.ts`, file({ exports: [exp('query')] })],
    [
      `${R}/routes.ts`,
      file({
        imports: [imp(`${R}/users.ts`, [['findUser', 'findUser']])],
        bindingUses: [{ local: 'findUser', users: [{ name: 'handler', kind: 'Function' }], topLevel: false }],
      }),
    ],
    [
      `${R}/app.ts`,
      file({
        imports: [imp(`${R}/users.ts`, [['make', 'default']]), imp(`${R}/users.ts`, [['U', '*']])],
        bindingUses: [
          { local: 'make', users: [{ name: 'boot', kind: 'Function' }], topLevel: false },
          { local: 'U', users: [], topLevel: true },
        ],
      }),
    ],
    [
      `${R}/index.ts`,
      file({
        exports: [exp('lookup', { isReExport: true, fromPath: `${R}/users.ts`, sourceName: 'findUser', localName: undefined })],
      }),
    ],
    [
      `${R}/api.ts`,
      file({
        imports: [imp(`${R}/index.ts`, [['lookup', 'lookup']])],
        bindingUses: [{ local: 'lookup', users: [{ name: 'get', kind: 'Function' }], topLevel: false }],
      }),
    ],
    [`${R}/other.ts`, file({ imports: [imp(`${R}/db.ts`, [['query', 'query']])] })],
  ]);
}

const brief = (refs: ReturnType<typeof traceImportsOf>['imports']) =>
  refs.map((r) => `${r.path.replace(`${R}/`, '')} [${r.names.join(', ')}]${r.users.length ? ` used by ${r.users.join(', ')}` : ''}${r.via ? ` via ${r.via.replace(`${R}/`, '')}` : ''}${r.reExport ? ' (re-export)' : ''}${r.external ? ' (package)' : ''}`);

describe('traceImportsOf — file', () => {
  it('imports: every import of the file, packages included, with the functions that use them', () => {
    const t = traceImportsOf({ path: `${R}/users.ts` }, workspace());
    assert.deepEqual(brief(t.imports), ['db.ts [query] used by findUser()', 'express [default as express] used by (top level) (package)']);
  });

  it('imported by: every workspace file that imports it, directly or through a barrel', () => {
    const t = traceImportsOf({ path: `${R}/users.ts` }, workspace());
    assert.deepEqual(brief(t.importedBy), [
      'api.ts [lookup] used by get() via index.ts',
      'app.ts [default as make, * as U] used by boot(), (top level)',
      'index.ts [findUser as lookup] (re-export)',
      'routes.ts [findUser] used by handler()',
    ]);
  });

  it('works for a file nothing imports / that imports nothing', () => {
    const t = traceImportsOf({ path: `${R}/other.ts` }, workspace());
    assert.deepEqual(t.importedBy, []);
    assert.deepEqual(brief(t.imports), ['db.ts [query]']);
    assert.deepEqual(traceImportsOf({ path: `${R}/db.ts` }, workspace()).imports, []);
  });
});

describe('traceImportsOf — symbol', () => {
  it('imports: only what the function itself uses', () => {
    const t = traceImportsOf({ path: `${R}/users.ts`, symbol: 'findUser' }, workspace());
    assert.deepEqual(brief(t.imports), ['db.ts [query]']);
  });

  it('imported by: files that import that export (by name, through barrels, namespace imports)', () => {
    const t = traceImportsOf({ path: `${R}/users.ts`, symbol: 'findUser' }, workspace());
    assert.deepEqual(brief(t.importedBy), [
      'api.ts [lookup] used by get() via index.ts',
      'app.ts [* as U] used by (top level)',
      'index.ts [findUser as lookup] (re-export)',
      'routes.ts [findUser] used by handler()',
    ]);
  });

  it('a default export is found through the default import', () => {
    const t = traceImportsOf({ path: `${R}/users.ts`, symbol: 'createUser' }, workspace());
    assert.deepEqual(brief(t.importedBy), ['app.ts [default as make, * as U] used by boot(), (top level)']);
  });

  it('a symbol that is not exported has no importers', () => {
    const ws = workspace();
    ws.get(`${R}/users.ts`)!.symbols = [{ name: 'helper', kind: 'Function', line: 9, exported: false, start: 0, end: 1 }];
    assert.deepEqual(traceImportsOf({ path: `${R}/users.ts`, symbol: 'helper' }, ws).importedBy, []);
  });

  it('export * barrels and re-export cycles terminate', () => {
    const ws = workspace();
    ws.set(`${R}/all.ts`, file({ exports: [exp('*', { isReExport: true, fromPath: `${R}/users.ts`, localName: undefined }), exp('*', { isReExport: true, fromPath: `${R}/loop.ts`, localName: undefined })] }));
    ws.set(`${R}/loop.ts`, file({ exports: [exp('*', { isReExport: true, fromPath: `${R}/all.ts`, localName: undefined })] }));
    ws.set(`${R}/web.ts`, file({ imports: [imp(`${R}/loop.ts`, [['findUser', 'findUser']])] }));
    const t = traceImportsOf({ path: `${R}/users.ts`, symbol: 'findUser' }, ws);
    assert.ok(brief(t.importedBy).includes('web.ts [findUser] via loop.ts'), brief(t.importedBy).join('\n'));
  });
});
