import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as ts from 'typescript';
import {
  extractSymbols,
  instanceOwners,
  resolveFunctionCallees,
} from '../src/parser/extractSymbols.ts';
import type { CalleeRef } from '../src/parser/types.ts';

function sf(src: string): ts.SourceFile {
  return ts.createSourceFile('/ws/a.ts', src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
}

function callees(src: string, fn: string): CalleeRef[] {
  const file = sf(src);
  return resolveFunctionCallees(file, fn, [], extractSymbols(file));
}

function names(src: string, fn: string): string[] {
  return callees(src, fn).map((c) => c.name);
}

const B = `
class B {
  go() { return 1; }
  static make() { return new B(); }
}
`;

describe('resolveFunctionCallees: method bodies', () => {
  it('finds a class method by its qualified name', () => {
    const src = `class A { run() { this.helper(); } helper() {} }`;
    const c = callees(src, 'A.run');
    assert.equal(c.length, 1);
    assert.equal(c[0]!.name, 'A.helper');
    assert.equal(c[0]!.local, true);
    assert.equal(c[0]!.line, 1);
  });

  it('finds arrow-function properties and constructors', () => {
    const src = `class A {
  constructor() { this.init(); }
  h = () => this.run();
  run() {}
  init() {}
}`;
    assert.deepEqual(names(src, 'A.h'), ['A.run']);
    assert.deepEqual(names(src, 'A.constructor'), ['A.init']);
  });

  it('finds getters and static methods', () => {
    const src = `class A {
  get value() { return this.compute(); }
  static build() { return A.other(); }
  static other() {}
  compute() {}
}`;
    assert.deepEqual(names(src, 'A.value'), ['A.compute']);
    assert.deepEqual(names(src, 'A.build'), ['A.other']);
  });

  it('returns nothing for an unknown class or member', () => {
    assert.deepEqual(names(`class A { run() {} }`, 'A.missing'), []);
    assert.deepEqual(names(`class A { run() {} }`, 'Z.run'), []);
  });

  it('keeps an unknown this-call qualified to the class so it can be reported', () => {
    const c = callees(`class A { run() { this.nope(); } }`, 'A.run');
    assert.equal(c[0]!.name, 'A.nope');
    assert.equal(c[0]!.local, true);
  });
});

describe('resolveFunctionCallees: receiver types', () => {
  it('follows constructor parameter properties', () => {
    const src = `${B}
class A {
  constructor(private readonly dep: B) {}
  run() { this.dep.go(); }
}`;
    assert.deepEqual(names(src, 'A.run'), ['B.go']);
  });

  it('follows typed fields and fields initialised with new', () => {
    const src = `${B}
class A {
  private typed!: B;
  private made = new B();
  run() { this.typed.go(); this.made.go(); }
}`;
    const c = callees(src, 'A.run');
    assert.deepEqual(c.map((x) => x.name), ['B.go']);
  });

  it('follows fields assigned in the constructor', () => {
    const src = `${B}
class A {
  private dep;
  constructor() { this.dep = new B(); }
  run() { this.dep.go(); }
}`;
    assert.deepEqual(names(src, 'A.run'), ['B.go']);
  });

  it('follows typed parameters, typed locals and new-ed locals', () => {
    const src = `${B}
function viaParam(b: B) { b.go(); }
function viaLocal() { const b = new B(); b.go(); }
function viaAnnotation() { const b: B = B.make(); b.go(); }
const viaArrow = (b: B) => b.go();`;
    assert.deepEqual(names(src, 'viaParam'), ['B.go']);
    assert.deepEqual(names(src, 'viaLocal'), ['B', 'B.go'], 'new B() is a use of the class');
    assert.deepEqual(names(src, 'viaAnnotation'), ['B.make', 'B.go']);
    assert.deepEqual(names(src, 'viaArrow'), ['B.go']);
  });

  it('follows new X().method() and static calls on a local class', () => {
    const src = `${B}
function run() { new B().go(); B.make(); }`;
    assert.deepEqual(names(src, 'run'), ['B.go', 'B', 'B.make']);
  });

  it('uses the type name of generic and optional-chained receivers', () => {
    const src = `${B}
class Box<T> { open() {} }
class A {
  constructor(private box: Box<string>, private maybe?: B) {}
  run() { this.box.open(); this.maybe?.go(); }
}`;
    assert.deepEqual(names(src, 'A.run'), ['Box.open', 'B.go']);
  });

  it('leaves receivers it cannot type unresolved', () => {
    const src = `${B}
function run(x: any, y) { x.go(); y.go(); const z = make(); z.go(); }`;
    const c = callees(src, 'run');
    assert.ok(!c.some((x) => x.name === 'B.go'));
  });

  it('does not treat a nested function as a method body', () => {
    const src = `class A { run() { [1].forEach(function () { this.zap(); }); } zap() {} }`;
    assert.ok(!names(src, 'A.run').includes('A.zap'));
  });
});

describe('instanceOwners', () => {
  it('maps top-level instances and default exports to their class', () => {
    const owners = instanceOwners(
      sf(`
class S { run() {} }
export const svc = new S();
export const typed: S = make();
export default new S();
`),
    );
    assert.equal(owners.get('svc'), 'S');
    assert.equal(owners.get('typed'), 'S');
    assert.equal(owners.get('default'), 'S');
  });

  it('maps a default-exported class to its own name', () => {
    assert.equal(instanceOwners(sf(`export default class Mail { send() {} }`)).get('default'), 'Mail');
  });

  it('maps an exported identifier default to what it holds', () => {
    const owners = instanceOwners(sf(`class S {}\nconst s = new S();\nexport default s;`));
    assert.equal(owners.get('default'), 'S');
  });
});

describe('resolveFunctionCallees: JSX components, new, and package imports', () => {
  const tsx = (src: string, fn: string) => {
    const file = ts.createSourceFile('/ws/page.tsx', src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
    return resolveFunctionCallees(file, fn, [], extractSymbols(file));
  };
  const pick = (c: CalleeRef) => ({ name: c.name, local: c.local, via: c.via, module: c.module });

  it('components used as JSX count as uses (once each); HTML tags do not', () => {
    const out = tsx(
      `import { Button } from 'some-ui';
import { Banner } from './Banner';
import * as UI from './ui';
function Card() { return null; }
export function Page() {
  return <div><Banner /><Button>x</Button><Card /><Button /><UI.Item /><span /><motion.div /></div>;
}`,
      'Page',
    ).map(pick);
    assert.deepEqual(out, [
      { name: 'Banner', local: false, via: 'jsx', module: './Banner' },
      { name: 'Button', local: false, via: 'jsx', module: 'some-ui' },
      { name: 'Card', local: true, via: 'jsx', module: undefined },
      { name: 'Item', local: false, via: 'jsx', module: './ui' },
      { name: 'motion.div', local: false, via: 'jsx', module: undefined },
    ]);
  });

  it('new X() counts as using the class: imported, local, or a global', () => {
    const out = tsx(
      `import { Logger } from './Logger';
class Local {}
export function make() {
  const a = new Logger('a');
  const b = new Local();
  const m = new Map();
  return [a, b, m];
}`,
      'make',
    ).map(pick);
    assert.deepEqual(out, [
      { name: 'Logger', local: false, via: 'new', module: './Logger' },
      { name: 'Local', local: true, via: 'new', module: undefined },
      { name: 'Map', local: false, via: 'new', module: undefined },
    ]);
  });

  it('calls to imported names carry their module (so package functions can be labelled)', () => {
    const out = tsx(`import { useRouter } from 'next/navigation';\nexport function f() { const r = useRouter(); r.push('/'); }`, 'f').map(pick);
    assert.deepEqual(out, [
      { name: 'useRouter', local: false, via: undefined, module: 'next/navigation' },
      { name: 'push', local: false, via: undefined, module: undefined },
    ]);
  });
});
