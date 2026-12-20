import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as ts from 'typescript';
import { extractBindingUses } from '../src/parser/bindingUses.ts';
import { extractSymbols } from '../src/parser/extractSymbols.ts';
import type { ImportSpec } from '../src/parser/types.ts';

function uses(code: string, locals: string[], file = '/ws/f.ts') {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.ES2022, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const imports: ImportSpec[] = [
    {
      specifier: './m',
      resolvedPath: '/ws/m.ts',
      kind: 'static',
      isTypeOnly: false,
      names: locals,
      bindings: locals.map((l) => ({ local: l, imported: l })),
    },
  ];
  const result = extractBindingUses(sf, imports, extractSymbols(sf));
  return Object.fromEntries(
    result.map((u) => [u.local, { users: u.users.map((x) => `${x.kind}:${x.name}`).sort(), topLevel: u.topLevel }]),
  );
}

describe('extractBindingUses', () => {
  it('records which function calls an imported name', () => {
    const r = uses("import { a, b } from './m';\nexport function one() { a(); }\nexport function two() { a(); b(); }\n", ['a', 'b']);
    assert.deepEqual(r.a, { users: ['Function:one', 'Function:two'], topLevel: false });
    assert.deepEqual(r.b, { users: ['Function:two'], topLevel: false });
  });

  it('a reference without a call counts (handler passed to a router), at module level = topLevel', () => {
    const r = uses("import { getUser } from './m';\nrouter.get('/u', getUser);\nexport const mount = () => router.use(getUser);\n", ['getUser']);
    assert.equal(r.getUser.topLevel, true);
    assert.deepEqual(r.getUser.users, ['Function:mount']);
  });

  it('ignores property names, object keys and the import itself; shorthand properties count', () => {
    const r = uses(
      "import { a, b, c } from './m';\nexport function f() { return { a: 1, b }; }\nexport function g() { x.c(); }\n",
      ['a', 'b', 'c'],
    );
    assert.equal(r.a, undefined, '`a:` key and the import are not uses');
    assert.deepEqual(r.b.users, ['Function:f']);
    assert.equal(r.c, undefined, '`x.c` is a property, not the binding');
  });

  it('namespace member use counts for the namespace binding; JSX use counts for components', () => {
    const r = uses("import * as api from './m';\nimport { Button } from './m';\nexport function App() { api.load(); return <Button />; }\n", ['api', 'Button'], '/ws/f.tsx');
    assert.deepEqual(r.api.users, ['Component:App']);
    assert.deepEqual(r.Button.users, ['Component:App']);
  });

  it('nested arrow inside a function is attributed to the enclosing top-level function', () => {
    const r = uses("import { a } from './m';\nexport function outer() { [1].map(() => a()); }\n", ['a']);
    assert.deepEqual(r.a.users, ['Function:outer']);
  });

  it('unused imports are absent; no imports → empty', () => {
    assert.deepEqual(uses("import { a } from './m';\nexport function f() {}\n", ['a']), {});
    assert.deepEqual(uses('export function f() {}\n', []), {});
  });
});

describe('inline type-only import bindings', () => {
  it('`import { a, type T }` marks only T as type-only; labels say "type T"', async () => {
    const { parseFile } = await import('../src/parser/extractImports.ts');
    const { bindingLabel } = await import('../src/explorer/importFlow.ts');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'codemap-bt-'));
    try {
      writeFileSync(join(dir, 'm.ts'), 'export const a = 1; export interface T {}\n');
      const file = join(dir, 'f.ts');
      writeFileSync(file, "import { a, type T } from './m';\nexport const x: T | number = a;\n");
      const r = parseFile(dir, { absolutePath: file }, []);
      const b = r.imports[0]!.bindings!;
      assert.deepEqual(b.map((x) => bindingLabel(x, r.imports[0]!.isTypeOnly)), ['a', 'type T']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
