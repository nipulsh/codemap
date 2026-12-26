import { afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkerType } from '@xyflow/react';
import { importNamesByPath } from '../src/explorer/importFlow.ts';
import { importFlowDecor, IMPORT_FLOW_MAX_NAMES } from '../src/webview/importFlow.ts';
import { ExplorerService } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import type { ImportSpec } from '../src/parser/types.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

const spec = (s: Partial<ImportSpec>): ImportSpec => ({
  specifier: './x',
  kind: 'static',
  isTypeOnly: false,
  names: [],
  ...s,
});

describe('importNamesByPath (host)', () => {
  it('lists what each resolved file provides, readable', () => {
    const m = importNamesByPath([
      spec({ resolvedPath: '/ws/a.ts', bindings: [{ local: 'route', imported: 'route' }, { local: 'b', imported: 'beta' }] }),
      spec({ resolvedPath: '/ws/c.ts', bindings: [{ local: 'Svc', imported: 'default' }] }),
      spec({ resolvedPath: '/ws/d.ts', bindings: [{ local: 'util', imported: '*' }] }),
    ]);
    assert.deepEqual(m.get('/ws/a.ts'), ['route', 'beta as b']);
    assert.deepEqual(m.get('/ws/c.ts'), ['default as Svc']);
    assert.deepEqual(m.get('/ws/d.ts'), ['* as util']);
  });

  it('merges several imports of one file, dedupes, marks type-only, skips unresolved', () => {
    const m = importNamesByPath([
      spec({ resolvedPath: '/ws/a.ts', bindings: [{ local: 'x', imported: 'x' }] }),
      spec({ resolvedPath: '/ws/a.ts', isTypeOnly: true, bindings: [{ local: 'T', imported: 'T' }, { local: 'x', imported: 'x' }] }),
      spec({ specifier: 'express', bindings: [{ local: 'express', imported: 'default' }] }),
    ]);
    assert.deepEqual(m.get('/ws/a.ts'), ['x', 'type T']);
    assert.equal(m.size, 1);
  });

  it('falls back to `names` without bindings; side-effect / dynamic imports give an empty list', () => {
    const m = importNamesByPath([
      spec({ resolvedPath: '/ws/a.ts', names: ['a', 'b'] }),
      spec({ resolvedPath: '/ws/side.ts' }),
      spec({ resolvedPath: '/ws/lazy.ts', kind: 'dynamic' }),
    ]);
    assert.deepEqual(m.get('/ws/a.ts'), ['a', 'b']);
    assert.deepEqual(m.get('/ws/side.ts'), []);
    assert.deepEqual(m.get('/ws/lazy.ts'), []);
  });
});

describe('importFlowDecor (webview)', () => {
  it('import edges get an arrowhead at the importer end and a reversed flow animation', () => {
    const d = importFlowDecor('imports', true, ['route'], false);
    assert.equal(d.flow, true);
    assert.equal(d.markerStart?.type, MarkerType.ArrowClosed, 'edge runs importer → imported, so the start is the importer');
    assert.match(d.className ?? '', /cm-edge-flow/);
    assert.equal(d.animated, false, 'own reversed animation, not React Flow\'s forward one');
    assert.equal(d.label, undefined, 'names only on hover');
  });

  it('dynamic imports flow too, with their own colour', () => {
    const d = importFlowDecor('dynamicImport', true, [], false);
    assert.equal(d.flow, true);
    assert.notEqual(d.markerStart?.color, importFlowDecor('imports', true, [], false).markerStart?.color);
  });

  it('hover shows the names, capped with "+N more"', () => {
    assert.equal(importFlowDecor('imports', true, ['a', 'b'], true).label, 'a, b');
    const many = Array.from({ length: IMPORT_FLOW_MAX_NAMES + 3 }, (_, i) => `n${i}`);
    assert.match(importFlowDecor('imports', true, many, true).label!, /, \+3 more$/);
    assert.equal(importFlowDecor('imports', true, [], true).label, undefined, 'side-effect import: nothing to show');
  });

  it('names show on hover even when the flow toggle is off; other edge kinds are untouched', () => {
    const off = importFlowDecor('imports', false, ['a'], true);
    assert.equal(off.flow, false);
    assert.equal(off.markerStart, undefined);
    assert.equal(off.label, 'a');
    assert.deepEqual(importFlowDecor('calls', true, ['a'], true), { flow: false });
  });
});

describe('import edges carry names (integration: ExplorerService → edge metadata)', () => {
  let root: string;
  let explorer: ExplorerService;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const pool = {
    parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) =>
      parseFile(i.workspaceRoot, i.file, i.tsconfigs),
    parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
      parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
    resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
      resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
  } as unknown as WorkerPool;

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-flow-')));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'index.ts'),
      "import { route, other as o } from './routes';\nimport svc from './svc';\nexport function main() { route(); o(); svc(); import('./lazy'); }\n",
    );
    writeFileSync(join(root, 'src', 'routes.ts'), 'export function route() {}\nexport function other() {}\n');
    writeFileSync(join(root, 'src', 'svc.ts'), 'export default function svc() {}\n');
    writeFileSync(join(root, 'src', 'lazy.ts'), 'export const x = 1;\n');
    explorer = new ExplorerService(pool, () => {}, { fileCache: new FileCache() });
    await explorer.bootstrap(root);
    await explorer.expandFolder(p('src'));
  });

  afterEach(async () => {
    await explorer.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  // Function-first: these imports are used inside main(), so the edges start there.
  const edgeTo = (kind: string, target: string, source = symbolNodeId(p('src', 'index.ts'), 'main', 'Function')) =>
    explorer.snapshot().edges.find((e) => e.kind === kind && e.source === source && e.target === fileNodeId(target));

  it('expanding a file puts the imported names on each import edge', async () => {
    await explorer.expandFile(p('src', 'index.ts'));
    assert.deepEqual(edgeTo('imports', p('src', 'routes.ts'))?.metadata?.names, ['route', 'other as o']);
    assert.deepEqual(edgeTo('imports', p('src', 'svc.ts'))?.metadata?.names, ['default as svc']);
    // Dynamic imports stay file-level.
    assert.deepEqual(edgeTo('dynamicImport', p('src', 'lazy.ts'), fileNodeId(p('src', 'index.ts')))?.metadata?.names, []);
  });

  it('a live edit that changes the imported names updates the edge', async () => {
    await explorer.expandFile(p('src', 'index.ts'));
    writeFileSync(join(root, 'src', 'index.ts'), "import { route } from './routes';\nexport function main() { route(); }\n");
    await explorer.applyFsChanges([{ path: p('src', 'index.ts'), type: 'changed' }]);
    assert.deepEqual(edgeTo('imports', p('src', 'routes.ts'))?.metadata?.names, ['route']);
  });
});

describe('Flow toggle in the toolbar (integration: App)', () => {
  let App: typeof import('../src/webview/App.tsx').App;

  before(async () => {
    (globalThis as { window?: unknown }).window ??= {};
    createRequire(import.meta.url).extensions['.css'] = (mod) => {
      mod.exports = {};
    };
    (globalThis as { React?: unknown }).React ??= React;
    ({ App } = await import('../src/webview/App.tsx'));
  });

  it('renders a pressed "Flow" toggle (on by default) in architecture mode', () => {
    const html = renderToStaticMarkup(createElement(App));
    const toolbar = /<header class="cm-toolbar"[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';
    assert.match(toolbar, /<button[^>]*aria-pressed="true"[^>]*>Flow<\/button>/);
  });
});
