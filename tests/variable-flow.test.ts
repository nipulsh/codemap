import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceFileInfo } from '../src/analysis/types.ts';
import { VariableFlowService } from '../src/routes/VariableFlowService.ts';
import {
  buildVariableFlow,
  filterVariableCatalog,
  summaryKind,
  type VariableFlowTraceWire,
} from '../shared/variableFlow.ts';

const ROOT = '/w';
const FILE = '/w/src/a.tsx';

function fileInfo(absolutePath: string): SourceFileInfo {
  return {
    absolutePath,
    relativePath: absolutePath.slice(ROOT.length + 1),
    contentHash: '0',
    mtimeMs: 0,
    imports: [],
    exports: [],
    symbols: [],
    dependencyPaths: [],
    dynamicImportPaths: [],
  };
}

function service(code: string): VariableFlowService {
  return new VariableFlowService({
    workspaceRoot: ROOT,
    files: [fileInfo(FILE)],
    textReader: { read: () => code },
  });
}

function traceOf(code: string, name: string, maxDepth?: number): VariableFlowTraceWire {
  const svc = service(code);
  const entry = svc.catalog().find((e) => e.name === name);
  assert.ok(entry, `catalog lists ${name}: ${svc.catalog().map((e) => e.name).join(', ')}`);
  const trace = svc.trace({ key: entry!.key, maxDepth });
  assert.equal(trace.error, undefined, trace.error);
  return trace;
}

interface FlatAccess {
  site: string;
  alias?: string;
  kind: string;
  path?: string;
  text: string;
  conditional?: boolean;
  maybe?: boolean;
}

function flat(trace: VariableFlowTraceWire): FlatAccess[] {
  return trace.nodes.flatMap((n) =>
    n.accesses.map((a) => ({
      site: n.name,
      alias: n.alias,
      kind: a.kind,
      path: a.path,
      text: a.text,
      conditional: a.conditional,
      maybe: a.maybe,
    })),
  );
}

function kindsAt(trace: VariableFlowTraceWire, site: string): string[] {
  return flat(trace)
    .filter((a) => a.site === site)
    .map((a) => a.kind)
    .sort();
}

describe('variable catalog', () => {
  const code = `
    import { useState, useReducer, createContext } from 'react';
    import { createSlice } from '@reduxjs/toolkit';
    import { create } from 'zustand';
    import { atom } from 'jotai';
    export const MAX = 20;
    const NAME = 'x';
    const DONE = true;
    export let items = [];
    const config = { a: 1 };
    var legacy = new Map();
    const handler = () => 1;
    function fn() {}
    const Klass = class {};
    export const slice = createSlice({ name: 'todos', initialState: [], reducers: {} });
    export const useStore = create(() => ({ n: 0 }));
    export const Ctx = createContext(null);
    export const countAtom = atom(0);
    export const { addTodo, removeTodo } = slice.actions;
    export const todosReducer = slice.reducer;
    export function Comp() {
      const [open, setOpen] = useState(false);
      const [state, dispatch] = useReducer((s) => s, {});
      const local = [];
      return null;
    }
    export class Store { list = []; static shared = 1; private readonly id: string = 'a'; m() {} }
  `;

  it('lists state, module-level values and class fields; skips functions and primitive constants', () => {
    const names = service(code).catalog().map((e) => `${e.name}:${e.kind}`);
    for (const expected of [
      'items:module',
      'config:module',
      'legacy:module',
      'slice:redux-slice',
      'useStore:zustand-store',
      'Ctx:context',
      'countAtom:atom',
      'open:react-state',
      'state:reducer-state',
      'Store.list:class-field',
      'Store.shared:class-field',
      'Store.id:class-field',
    ]) {
      assert.ok(names.includes(expected), `${expected} in ${names.join(', ')}`);
    }
    for (const absent of ['MAX', 'NAME', 'DONE', 'handler', 'fn', 'Klass', 'local', 'setOpen', 'dispatch', 'Store.m', 'addTodo', 'removeTodo', 'todosReducer']) {
      assert.ok(!names.some((n) => n.startsWith(`${absent}:`)), `${absent} not listed`);
    }
  });

  it('records owner, export flag, line and a unique key per entry', () => {
    const catalog = service(code).catalog();
    const open = catalog.find((e) => e.name === 'open')!;
    assert.equal(open.owner, 'Comp');
    assert.equal(open.group, 'state');
    assert.equal(open.exported, false);
    assert.equal(catalog.find((e) => e.name === 'items')!.exported, true);
    assert.equal(catalog.find((e) => e.name === 'items')!.line, 9);
    assert.equal(new Set(catalog.map((e) => e.key)).size, catalog.length);
  });

  it('lists React Query and SWR keys once per key', () => {
    const catalog = service(`
      import { useQuery } from '@tanstack/react-query';
      import useSWR from 'swr';
      export const a = () => useQuery({ queryKey: ['todos', 1], queryFn: () => 1 });
      export const b = () => useQuery({ queryKey: ['todos'] });
      export const c = () => useSWR('/api/me', fetch);
    `).catalog();
    const keys = catalog.filter((e) => e.kind === 'query-key').map((e) => e.name);
    assert.deepEqual(keys.sort(), ["['/api/me']", "['todos']"]);
  });

  it('survives syntax errors and empty files', () => {
    assert.doesNotThrow(() => service('export let = ;; {').catalog());
    assert.deepEqual(service('').catalog(), []);
  });
});

describe('variable access classification', () => {
  it('classifies array and object mutations', () => {
    const trace = traceOf(
      `
      let list: number[] = [];
      const obj: any = {};
      export function mutate(key: string) {
        list.push(1);
        list.unshift(0);
        list.sort();
        list.splice(0, 0, 5);
        list.pop();
        list.splice(1, 1);
        obj.a = 1;
        obj.b.c = 2;
        delete obj.a;
        list[0] = 3;
        list += [];
        list.length++;
        Object.assign(obj, { z: 1 });
      }
      export function readOnly() {
        const doubled = list.map((x) => x * 2);
        const copy = [...list];
        return list.length + doubled.length + copy.length;
      }
      export function reset() { list = null as any; }
      export function prune() { list = list.filter((x) => x > 0); }
      export function replace() { list = [1, 2]; }
      `,
      'list',
    );
    const mutate = flat(trace).filter((a) => a.site === 'mutate');
    const byText = (t: string) => mutate.find((a) => a.text.includes(t));
    assert.equal(byText('list.push')?.kind, 'update');
    assert.equal(byText('list.unshift')?.kind, 'update');
    assert.equal(byText('list.sort')?.kind, 'update');
    assert.equal(byText('list.splice(0, 0')?.kind, 'update');
    assert.equal(byText('list.pop')?.kind, 'delete');
    assert.equal(byText('list.splice(1, 1')?.kind, 'delete');
    assert.equal(byText('list[0] = 3')?.kind, 'update');
    assert.equal(byText('list += []')?.kind, 'update');
    assert.equal(byText('list.length++')?.kind, 'update');
    assert.deepEqual(kindsAt(trace, 'readOnly'), ['read', 'read', 'read']);
    assert.deepEqual(kindsAt(trace, 'reset'), ['delete']);
    assert.deepEqual(kindsAt(trace, 'prune'), ['delete']);
    assert.deepEqual(kindsAt(trace, 'replace'), ['update']);
    assert.ok(flat(trace).some((a) => a.kind === 'create' && a.text.includes('let list')));

    const objTrace = traceOf(
      `const obj: any = {};
       export function mutate() { obj.a = 1; obj.b.c = 2; delete obj.a; Object.assign(obj, { z: 1 }); }`,
      'obj',
    );
    const objAcc = flat(objTrace).filter((a) => a.site === 'mutate');
    assert.deepEqual(
      objAcc.map((a) => [a.kind, a.path]),
      [
        ['update', 'a'],
        ['update', 'b.c'],
        ['delete', 'a'],
        ['update', undefined],
      ],
    );
  });

  it('ignores shadowing locals and parameters with the same name', () => {
    const trace = traceOf(
      `
      export let products: number[] = [];
      function f(products: number[]) { products.push(1); }
      function g() { const products = [1]; products.pop(); }
      function h() { products.push(2); }
      `,
      'products',
    );
    assert.deepEqual(kindsAt(trace, 'f'), []);
    assert.deepEqual(kindsAt(trace, 'g'), []);
    assert.deepEqual(kindsAt(trace, 'h'), ['update']);
  });

  it('follows aliases but not copies', () => {
    const trace = traceOf(
      `
      const items: number[] = [];
      export function run() {
        const same = items;
        same.push(1);
        const copy = [...items];
        copy.push(2);
        const sliced = items.slice();
        sliced.pop();
      }
      `,
      'items',
    );
    const run = flat(trace).filter((a) => a.site === 'run');
    assert.ok(run.some((a) => a.kind === 'update' && a.text.includes('same.push')));
    assert.ok(!run.some((a) => a.text.includes('copy.push')));
    assert.ok(!run.some((a) => a.text.includes('sliced.pop')));
  });

  it('treats element changes inside iteration callbacks and find() results as updates', () => {
    const trace = traceOf(
      `
      const rows: Array<{ id: number; qty: number }> = [];
      export function bump() { rows.forEach((r) => { r.qty += 1; }); }
      export function pick() { const r = rows.find((x) => x.id === 1); if (r) r.qty = 0; }
      `,
      'rows',
    );
    const bump = flat(trace).find((a) => a.site === 'bump' && a.kind === 'update');
    assert.equal(bump?.path, '[].qty');
    const pick = flat(trace).find((a) => a.site === 'pick' && a.kind === 'update');
    assert.equal(pick?.path, '[].qty');
    assert.equal(pick?.conditional, true);
  });

  it('catches writes through chained find() / get() results', () => {
    const trace = traceOf(
      `
      const rows: Array<{ id: number; q: number; tags: string[] }> = [];
      export function chained() { rows.find((r) => r.id === 1)!.q = 2; }
      export function chainedPush() { rows.find((r) => r.id === 1)!.tags.push('x'); }
      export function chainedRead() { return rows.find((r) => r.id === 1)!.q; }
      `,
      'rows',
    );
    const at = (site: string) => flat(trace).filter((a) => a.site === site).map((a) => [a.kind, a.path]);
    assert.deepEqual(at('chained'), [['update', '[].q']]);
    assert.deepEqual(at('chainedPush'), [['update', '[].tags']]);
    assert.deepEqual(at('chainedRead'), [['read', '[].q']]);

    const map = traceOf(
      `
      const groups = new Map<string, number[]>();
      export function add() { groups.get('a')!.push(1); }
      export function drop() { groups.get('a')?.pop(); }
      export function peek() { return groups.get('a')!.length; }
      `,
      'groups',
    );
    assert.deepEqual(kindsAt(map, 'add'), ['update']);
    assert.deepEqual(kindsAt(map, 'drop'), ['delete']);
    assert.deepEqual(kindsAt(map, 'peek'), ['read']);
  });

  it('treats element changes in for-of loops as updates of the collection', () => {
    const trace = traceOf(
      `
      const rows: Array<{ q: number; tags: string[] }> = [];
      export function reset() { for (const r of rows) { r.q = 0; } }
      export function total() { let n = 0; for (const r of rows) { n += r.q; } return n; }
      export function tag() { for (const { tags } of rows) { tags.push('x'); } }
      export function other() { const rows = [{ q: 1 }]; for (const r of rows) { r.q = 2; } }
      `,
      'rows',
    );
    const reset = flat(trace).filter((a) => a.site === 'reset');
    assert.deepEqual(reset.map((a) => a.kind).sort(), ['read', 'update']);
    assert.equal(reset.find((a) => a.kind === 'update')?.path, '[].q');
    assert.deepEqual(kindsAt(trace, 'total'), ['read'], 'reading elements is the loop read');
    assert.equal(flat(trace).find((a) => a.site === 'tag' && a.kind === 'update')?.path, '[].tags');
    assert.deepEqual(kindsAt(trace, 'other'), [], 'a shadowing local is not the variable');
  });

  it('treats destructuring assignment targets as writes', () => {
    const trace = traceOf(
      `
      const pair: number[] = [1, 2];
      const box: any = {};
      export function swap() { [pair[0], pair[1]] = [pair[1], pair[0]]; }
      export function fill(src: any) { ({ a: box.a, b: { c: box.c } } = src); }
      export function spread(src: number[]) { [, ...box.rest] = src; }
      `,
      'pair',
    );
    assert.deepEqual(
      flat(trace).filter((a) => a.site === 'swap').map((a) => [a.kind, a.path]),
      [['update', '[]']],
      'the swapped reads compute the write itself',
    );
    const box = traceOf(
      `
      const box: any = {};
      export function fill(src: any) { ({ a: box.a, b: { c: box.c } } = src); }
      export function spread(src: number[]) { [, ...box.rest] = src; }
      `,
      'box',
    );
    assert.deepEqual(
      flat(box).filter((a) => a.site === 'fill').map((a) => [a.kind, a.path]),
      [['update', 'a'], ['update', 'c']],
    );
    assert.deepEqual(flat(box).filter((a) => a.site === 'spread').map((a) => [a.kind, a.path]), [['update', 'rest']]);
  });

  it('treats arr.length = 0 as emptying the array', () => {
    const trace = traceOf(
      `
      const list: number[] = [];
      export function empty() { list.length = 0; }
      export function shrink() { list.length = 1; }
      `,
      'list',
    );
    const at = (site: string) => flat(trace).filter((a) => a.site === site).map((a) => [a.kind, a.path]);
    assert.deepEqual(at('empty'), [['delete', undefined]]);
    assert.deepEqual(at('shrink'), [['update', 'length']]);
  });

  it('follows the value into a called function and back out of a return', () => {
    const trace = traceOf(
      `
      const queue: number[] = [];
      function add(target: number[], v: number) { target.push(v); }
      function getQueue() { return queue; }
      export function main() {
        add(queue, 1);
        const q = getQueue();
        q.pop();
      }
      `,
      'queue',
    );
    const add = trace.nodes.find((n) => n.name === 'add');
    assert.ok(add, 'add() is a node');
    assert.equal(add!.alias, 'target');
    assert.deepEqual(kindsAt(trace, 'add'), ['update']);
    assert.ok(trace.edges.some((e) => e.target === add!.id && e.kind === 'argument'));
    assert.ok(flat(trace).some((a) => a.site === 'main' && a.kind === 'delete' && a.text.includes('q.pop')));
    assert.ok(trace.edges.some((e) => e.kind === 'return'));
  });

  it('marks conditional and dynamic writes', () => {
    const trace = traceOf(
      `
      const map: Record<string, number> = {};
      export function set(k: string, on: boolean) {
        map[k] = 1;
        if (on) { map.x = 2; }
        on && (map.y = 3);
        map.z = 4;
      }
      `,
      'map',
    );
    const set = flat(trace).filter((a) => a.site === 'set');
    const at = (t: string) => set.find((a) => a.text.includes(t))!;
    assert.equal(at('map[k]').maybe, true);
    assert.equal(at('map[k]').path, '[*]');
    assert.equal(at('map.x').conditional, true);
    assert.equal(at('map.y').conditional, true);
    assert.equal(at('map.z').conditional, undefined);
  });

  it('attributes accesses inside anonymous callbacks to the named enclosing function', () => {
    const trace = traceOf(
      `
      const log: string[] = [];
      export function Widget() {
        useEffect(() => { log.push('mount'); }, []);
        return null;
      }
      declare function useEffect(f: () => void, d: unknown[]): void;
      `,
      'log',
    );
    assert.deepEqual(kindsAt(trace, 'Widget'), ['update']);
  });

  it('treats module-level code as the (module) site', () => {
    const trace = traceOf(`export const reg: string[] = []; reg.push('boot');`, 'reg');
    assert.deepEqual(kindsAt(trace, '(module)'), ['create', 'update']);
  });
});

describe('React state', () => {
  const code = `
    import { useState } from 'react';
    export function List() {
      const [products, setProducts] = useState<number[]>([]);
      async function load() {
        const res = await fetch('/api/products');
        const data = await res.json();
        setProducts(data);
      }
      const clear = () => setProducts([]);
      const drop = (id: number) => setProducts((prev) => prev.filter((p) => p !== id));
      const add = (id: number) => setProducts((prev) => [...prev, id]);
      return <Table rows={products} onReset={setProducts} />;
    }
    function Table({ rows, onReset }: { rows: number[]; onReset: (v: number[]) => void }) {
      rows.reverse();
      return <button onClick={() => onReset([])}>{rows.length}</button>;
    }
  `;

  it('turns setter calls into updates and deletes', () => {
    const trace = traceOf(code, 'products');
    const list = flat(trace).filter((a) => a.site === 'List' || a.site === 'load');
    assert.ok(list.some((a) => a.kind === 'create' && a.text.includes('useState')));
    assert.ok(list.some((a) => a.kind === 'update' && a.text.includes('setProducts(data)')));
    assert.ok(list.some((a) => a.kind === 'delete' && a.text.includes('setProducts([])')));
    assert.ok(list.some((a) => a.kind === 'delete' && a.text.includes('prev.filter')));
    assert.ok(list.some((a) => a.kind === 'update' && a.text.includes('[...prev, id]')));
  });

  it('follows the value and the setter into a child component through props', () => {
    const trace = traceOf(code, 'products');
    const table = trace.nodes.find((n) => n.name === 'Table');
    assert.ok(table, 'Table is a node');
    const kinds = kindsAt(trace, 'Table');
    assert.ok(kinds.includes('update'), 'rows.reverse() mutates the state array');
    assert.ok(kinds.includes('delete'), 'onReset([]) clears it through the setter');
    assert.ok(trace.edges.some((e) => e.target === table!.id && e.kind === 'prop'));
  });

  it('links a setter value fetched from the backend to a source node', () => {
    const trace = traceOf(code, 'products');
    const source = trace.nodes.find((n) => n.role === 'source');
    assert.ok(source, 'source node');
    assert.equal(source!.name, 'GET /api/products');
    assert.ok(trace.edges.some((e) => e.source === source!.id && e.kind === 'source'));
  });
});

describe('class fields', () => {
  it('tracks this.field inside its own class only', () => {
    const trace = traceOf(
      `
      export class A {
        items: number[] = [];
        add(n: number) { this.items.push(n); }
        clear() { this.items = []; }
        size() { return this.items.length; }
        later() { setTimeout(() => this.items.pop()); }
      }
      export class B { items: number[] = []; add() { this.items.push(1); } }
      `,
      'A.items',
    );
    assert.deepEqual(kindsAt(trace, 'A.add'), ['update']);
    assert.deepEqual(kindsAt(trace, 'A.clear'), ['delete']);
    assert.deepEqual(kindsAt(trace, 'A.size'), ['read']);
    assert.deepEqual(kindsAt(trace, 'A.later'), ['delete']);
    assert.deepEqual(kindsAt(trace, 'B.add'), []);
  });
});

describe('trace limits and errors', () => {
  it('returns an error trace for an unknown key instead of throwing', () => {
    const trace = service('export let a = [];').trace({ key: '/w/src/a.tsx#99:1:nope' });
    assert.ok(trace.error);
    assert.deepEqual(trace.nodes, []);
  });

  it('stops at maxDepth and reports truncation', () => {
    const trace = traceOf(
      `
      const v: number[] = [];
      function a(x: number[]) { b(x); }
      function b(y: number[]) { c(y); }
      function c(z: number[]) { z.push(1); }
      export function start() { a(v); }
      `,
      'v',
      1,
    );
    assert.equal(trace.truncated, true);
    assert.ok(!trace.nodes.some((n) => n.name === 'c'));
  });

  it('does not loop forever on recursion', () => {
    const trace = traceOf(
      `
      const v: number[] = [];
      function walk(x: number[]): void { x.push(1); walk(x); }
      export function start() { walk(v); }
      `,
      'v',
    );
    assert.equal(trace.nodes.filter((n) => n.name === 'walk').length, 1);
  });
});

describe('variable flow layout', () => {
  const trace: VariableFlowTraceWire = {
    key: 'k',
    name: 'v',
    kind: 'module',
    filePath: '/w/a.ts',
    maxDepth: 6,
    truncated: false,
    notes: [],
    nodes: [
      { id: 'd', role: 'declaration', name: '(module)', depth: 0, accesses: [{ kind: 'create', line: 1, text: 'let v' }] },
      { id: 'r', role: 'site', name: 'reader', depth: 1, accesses: [{ kind: 'read', line: 2, text: 'v.length' }] },
      { id: 'p', role: 'site', name: 'passer', depth: 1, accesses: [{ kind: 'read', line: 3, text: 'f(v)' }] },
      { id: 'u', role: 'site', name: 'f', depth: 2, accesses: [{ kind: 'read', line: 4, text: 'x' }, { kind: 'update', line: 5, text: 'x.push()' }] },
      { id: 'x', role: 'site', name: 'killer', depth: 1, accesses: [{ kind: 'update', line: 6, text: 'v.push' }, { kind: 'delete', line: 7, text: 'v.pop' }] },
    ],
    edges: [
      { id: 'e1', source: 'd', target: 'r', kind: 'alias' },
      { id: 'e2', source: 'd', target: 'p', kind: 'alias' },
      { id: 'e3', source: 'p', target: 'u', kind: 'argument' },
      { id: 'e4', source: 'd', target: 'x', kind: 'alias' },
    ],
  };

  it('ranks a node by its most significant access', () => {
    assert.equal(summaryKind(trace.nodes[3]), 'update');
    assert.equal(summaryKind(trace.nodes[4]), 'delete');
    assert.equal(summaryKind(trace.nodes[0]), 'create');
    assert.equal(summaryKind({ accesses: [] }), 'none');
  });

  it('lays nodes out in columns by depth, declaration first', () => {
    const layout = buildVariableFlow(trace);
    const at = (id: string) => layout.nodes.find((n) => n.id === id)!;
    assert.equal(at('d').col, 0);
    assert.equal(at('r').col, 1);
    assert.equal(at('u').col, 2);
    assert.ok(at('r').x < at('u').x);
    const col1 = layout.nodes.filter((n) => n.col === 1).map((n) => n.y);
    assert.equal(new Set(col1).size, col1.length, 'no overlap within a column');
    assert.equal(layout.edges.length, 4);
  });

  it('marks edges that point back to an earlier column (data flowing in from a source)', () => {
    const withSource: VariableFlowTraceWire = {
      ...trace,
      nodes: [...trace.nodes, { id: 's', role: 'source', name: 'GET /x', depth: 2, accesses: [] }],
      edges: [...trace.edges, { id: 'e5', source: 's', target: 'x', kind: 'source' }],
    };
    const layout = buildVariableFlow(withSource);
    assert.equal(layout.edges.find((e) => e.id === 'e5')?.backward, true);
    assert.equal(layout.edges.find((e) => e.id === 'e1')?.backward, false);
  });

  it('hides read-only nodes but keeps the path to visible ones', () => {
    const layout = buildVariableFlow(trace, { hiddenKinds: new Set(['read']) });
    const ids = layout.nodes.map((n) => n.id).sort();
    assert.deepEqual(ids, ['d', 'p', 'u', 'x']);
    assert.ok(!layout.edges.some((e) => e.target === 'r'));
  });

  it('filters the catalog by text and group', () => {
    const entries = [
      { key: '1', name: 'products', kind: 'react-state' as const, group: 'state' as const, filePath: '/w/a', relativePath: 'a', line: 1, exported: false },
      { key: '2', name: 'cart', kind: 'module' as const, group: 'module' as const, filePath: '/w/b', relativePath: 'b', line: 1, exported: true },
    ];
    assert.deepEqual(filterVariableCatalog(entries, 'PROD', undefined, 10).map((e) => e.key), ['1']);
    assert.deepEqual(filterVariableCatalog(entries, '', new Set(['module']), 10).map((e) => e.key), ['2']);
    assert.deepEqual(filterVariableCatalog(entries, 'b', undefined, 10).map((e) => e.key), ['2'], 'matches path');
    assert.equal(filterVariableCatalog(entries, '', undefined, 1).length, 1);
  });
});
