/**
 * Unit: import/export trace panel model (src/webview/importTrace.ts).
 * Import lines are hidden by default; "Trace" on a node lists its imports and
 * exports, and the checked rows bring their lines back.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyImportVisibility,
  autoTracePlan,
  summarizeTarget,
  MAX_AUTO_REVEAL,
  MAX_SAVED_AUTO_SEEN,
  parseSavedView,
  rememberAutoSeen,
  savedViewOf,
  canTrace,
  selectionState,
  shownImportEdgeIds,
  toggleAllRows,
  traceRows,
  type TraceGraph,
} from '../src/webview/importTrace.ts';

const R = 'd:/ws';
const file = (rel: string) => ({ id: `file:${R}/${rel}`, kind: 'File', label: rel.split('/').pop()!, filePath: `${R}/${rel}` });
const fn = (rel: string, name: string) => ({ id: `fn:${R}/${rel}#${name}`, kind: 'Function', label: name, filePath: `${R}/${rel}` });
const edge = (kind: string, source: string, target: string, names?: string[]) => ({
  id: `${kind}:${source}->${target}`,
  kind,
  source,
  target,
  metadata: names ? { names } : undefined,
});

const index = file('src/index.ts');
const main = fn('src/index.ts', 'main');
const users = file('src/users.ts');
const findUser = fn('src/users.ts', 'findUser');
const side = file('src/side.ts');
const lazy = file('src/lazy.ts');
const other = file('src/other.ts');
const folder = { id: `folder:${R}/src`, kind: 'Folder', label: 'src', filePath: `${R}/src` };

function graph(): TraceGraph {
  return {
    nodes: [folder, index, main, users, findUser, side, lazy, other],
    edges: [
      edge('hierarchy', folder.id, index.id),
      edge('hierarchy', folder.id, other.id),
      edge('contains', index.id, main.id),
      edge('contains', users.id, findUser.id),
      edge('imports', main.id, findUser.id, ['findUser']),
      edge('imports', index.id, side.id, []),
      edge('dynamicImport', index.id, lazy.id, []),
      edge('imports', other.id, users.id, ['findUser', 'type User']),
    ],
  };
}

describe('canTrace', () => {
  it('files and symbols can be traced; workspace, folders and routes cannot', () => {
    assert.equal(canTrace('File', '/a.ts'), true);
    assert.equal(canTrace('Function', '/a.ts'), true);
    assert.equal(canTrace('Component', '/a.tsx'), true);
    assert.equal(canTrace('Class', '/a.ts'), true);
    assert.equal(canTrace('Folder', '/a'), false);
    assert.equal(canTrace('Workspace', '/a'), false);
    assert.equal(canTrace('Route', '/a.ts'), false);
    assert.equal(canTrace('File', undefined), false);
  });
});

describe('autoTracePlan (first click on a changed file shows its arrows)', () => {
  const row = (key: string, direction: 'imports' | 'exports', otherPath: string, edgeIds: string[], external = false) => ({
    key,
    direction,
    kind: 'imports' as const,
    otherPath,
    otherLabel: otherPath,
    names: [],
    edgeIds,
    ...(external ? { external: true } : {}),
  });

  it('ticks every workspace row (lines appear as files open) and reveals importers not on the graph', () => {
    const plan = autoTracePlan([
      row('i1', 'imports', '/ws/src/util.ts', ['e1']),
      row('i2', 'imports', 'react', [], true),
      row('x1', 'exports', '/ws/src/page.tsx', []),
      row('x2', 'exports', '/ws/src/shown.ts', ['e2']),
      row('x3', 'exports', '/ws/src/page.tsx', []),
    ]);
    assert.deepEqual([...plan.selected].sort(), ['i1', 'x1', 'x2', 'x3']);
    assert.deepEqual(plan.reveal, ['/ws/src/page.tsx'], 'each hidden importer once; packages never');
  });

  it('reveals at most MAX_AUTO_REVEAL importers (a shared util can have hundreds)', () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(`x${i}`, 'exports', `/ws/f${i}.ts`, []));
    const plan = autoTracePlan(rows);
    assert.equal(plan.reveal.length, MAX_AUTO_REVEAL);
    assert.equal(plan.selected.size, 50);
  });
});

describe('saved view (survives a webview reload: trace + first-click memory)', () => {
  it('round trip: the open trace (ticked rows, auto flag) and the auto-opened files come back', () => {
    const saved = savedViewOf({ nodeId: 'file:/ws/a.ts', selected: new Set(['i1', 'x2']), auto: true }, ['/ws/a.ts|modified']);
    const json = JSON.parse(JSON.stringify(saved)); // what VS Code stores
    assert.deepEqual(parseSavedView(json), {
      trace: { nodeId: 'file:/ws/a.ts', selected: ['i1', 'x2'], auto: true },
      autoSeen: ['/ws/a.ts|modified'],
    });
    assert.deepEqual(parseSavedView(savedViewOf(null, [])), { autoSeen: [] });
  });

  it('garbage or old state is ignored, never thrown on', () => {
    for (const raw of [undefined, null, 42, 'x', [], { trace: 5 }, { trace: { nodeId: 7 } }, { autoSeen: 'x' }, { autoSeen: [1, 'a|modified'] }]) {
      const v = parseSavedView(raw);
      assert.ok(Array.isArray(v.autoSeen));
    }
    assert.deepEqual(parseSavedView({ autoSeen: [1, 'a|modified'], trace: { nodeId: '', selected: [] } }), { autoSeen: ['a|modified'] });
    assert.deepEqual(parseSavedView({ trace: { nodeId: 'n', selected: ['a', 3, 'b'] } }).trace, { nodeId: 'n', selected: ['a', 'b'] });
  });

  it('caps sizes: oldest first-click keys drop out', () => {
    let seen: string[] = [];
    for (let i = 0; i < MAX_SAVED_AUTO_SEEN + 10; i++) {
      seen = rememberAutoSeen(seen, `k${i}`);
    }
    assert.equal(seen.length, MAX_SAVED_AUTO_SEEN);
    assert.equal(seen[0], 'k10');
    assert.deepEqual(rememberAutoSeen(['a', 'b'], 'a'), ['a', 'b'], 'no duplicates');
    const huge = { autoSeen: Array.from({ length: 5000 }, (_, i) => `k${i}`), trace: { nodeId: 'n', selected: Array.from({ length: 9000 }, (_, i) => `r${i}`) } };
    const v = parseSavedView(huge);
    assert.equal(v.autoSeen.length, MAX_SAVED_AUTO_SEEN);
    assert.ok(v.trace!.selected.length <= 2000);
  });
});

describe('summarizeTarget (right-click → Summarize)', () => {
  it('files: the path; functions, components, classes and methods: the path and the symbol', () => {
    assert.deepEqual(summarizeTarget({ id: 'file:d:/ws/a.ts', kind: 'File', filePath: 'd:/ws/a.ts' }), { filePath: 'd:/ws/a.ts' });
    assert.deepEqual(
      summarizeTarget({ id: 'symbol:d:/ws/a.ts:Function:UserService.load', kind: 'Function', filePath: 'd:/ws/a.ts', line: 12 }),
      { filePath: 'd:/ws/a.ts', symbol: { name: 'UserService.load', line: 12 } },
    );
    assert.deepEqual(
      summarizeTarget({ id: 'symbol:d:/ws/App.tsx:Component:App', kind: 'Component', filePath: 'd:/ws/App.tsx' }),
      { filePath: 'd:/ws/App.tsx', symbol: { name: 'App' } },
    );
    assert.deepEqual(summarizeTarget({ id: 'symbol:/ws/a.ts:Class:Svc', kind: 'Class', filePath: '/ws/a.ts', line: 3 })?.symbol, { name: 'Svc', line: 3 });
  });

  it('any file kind with a path (README, package.json, code); never the workspace or a file without a path', () => {
    for (const f of ['/ws/README.md', '/ws/package.json', '/ws/src/a.ts']) {
      assert.deepEqual(summarizeTarget({ id: `file:${f}`, kind: 'File', filePath: f }), { filePath: f });
    }
    assert.equal(summarizeTarget({ id: 'file:x', kind: 'File' }), undefined);
    assert.equal(summarizeTarget({ id: 'workspace:/ws', kind: 'Workspace', filePath: '/ws' }), undefined);
  });

  it('nothing for folders, routes, interfaces, external / unresolved nodes, or an id without a name', () => {
    assert.equal(summarizeTarget({ id: 'folder:/ws/src', kind: 'Folder', filePath: '/ws/src' }), undefined);
    assert.equal(summarizeTarget({ id: 'route:GET /x', kind: 'Route', filePath: '/ws/a.ts' }), undefined);
    assert.equal(summarizeTarget({ id: 'symbol:/ws/a.ts:Interface:I', kind: 'Interface', filePath: '/ws/a.ts' }), undefined);
    assert.equal(summarizeTarget({ id: 'symbol:/ws/a.ts:Function:f', kind: 'Function' }), undefined);
    assert.equal(summarizeTarget({ id: 'weird', kind: 'Function', filePath: '/ws/a.ts' }), undefined);
  });
});

describe('traceRows', () => {
  it('a file lists its imports, including those drawn from its functions', () => {
    const rows = traceRows(index, graph(), R);
    const imports = rows.filter((r) => r.direction === 'imports');
    assert.deepEqual(
      imports.map((r) => [r.kind, r.otherLabel, r.names]),
      [
        ['dynamicImport', 'src/lazy.ts', []],
        ['imports', 'src/side.ts', []],
        ['imports', 'src/users.ts', ['findUser']],
      ],
    );
    assert.deepEqual(imports.find((r) => r.otherLabel === 'src/users.ts')!.edgeIds, [`imports:${main.id}->${findUser.id}`]);
    assert.equal(rows.filter((r) => r.direction === 'exports').length, 0);
  });

  it('a file lists who imports it (its exports), merging edges to the file and its functions', () => {
    const rows = traceRows(users, graph(), R);
    assert.deepEqual(
      rows.map((r) => [r.direction, r.otherLabel, r.names, r.edgeIds.length]),
      [
        ['exports', 'src/index.ts', ['findUser'], 1],
        ['exports', 'src/other.ts', ['findUser', 'type User'], 1],
      ],
    );
  });

  it('a function lists only the lines that touch it', () => {
    assert.deepEqual(
      traceRows(main, graph(), R).map((r) => [r.direction, r.otherLabel]),
      [['imports', 'src/users.ts']],
    );
    assert.deepEqual(
      traceRows(findUser, graph(), R).map((r) => [r.direction, r.otherLabel]),
      [['exports', 'src/index.ts']],
    );
  });

  it('several edges to the same file are one row; names are merged without duplicates', () => {
    const g = graph();
    g.edges.push(edge('imports', index.id, users.id, ['findUser', 'default as Users']));
    const row = traceRows(index, g, R).find((r) => r.otherLabel === 'src/users.ts')!;
    assert.equal(row.edgeIds.length, 2);
    assert.deepEqual(row.names, ['findUser', 'default as Users']);
  });

  it('static and dynamic imports of the same file are separate rows', () => {
    const g = graph();
    g.edges.push(edge('imports', index.id, lazy.id, ['x']));
    const rows = traceRows(index, g, R).filter((r) => r.otherLabel === 'src/lazy.ts');
    assert.deepEqual(rows.map((r) => r.kind).sort(), ['dynamicImport', 'imports']);
    assert.notEqual(rows[0].key, rows[1].key);
  });

  it('row keys do not depend on which node draws the line (file or function)', () => {
    const before = traceRows(index, graph(), R).find((r) => r.otherLabel === 'src/users.ts')!;
    const g = graph();
    // main collapsed: the line is drawn from the file to the file instead.
    g.nodes = g.nodes.filter((n) => n.id !== main.id && n.id !== findUser.id);
    g.edges = g.edges.filter((e) => e.source !== main.id && e.target !== findUser.id);
    g.edges.push(edge('imports', index.id, users.id, ['findUser']));
    const after = traceRows(index, g, R).find((r) => r.otherLabel === 'src/users.ts')!;
    assert.equal(after.key, before.key);
    assert.notDeepEqual(after.edgeIds, before.edgeIds);
  });

  it('ignores non-import edges, edges inside the traced file, and edges to nodes not on the graph', () => {
    const g = graph();
    g.edges.push(edge('calls', main.id, findUser.id));
    g.edges.push(edge('imports', main.id, index.id, ['self']));
    g.edges.push(edge('imports', index.id, `file:${R}/gone.ts`, ['gone']));
    const labels = traceRows(index, g, R).map((r) => `${r.kind}:${r.otherLabel}`);
    assert.deepEqual(labels, ['dynamicImport:src/lazy.ts', 'imports:src/side.ts', 'imports:src/users.ts']);
  });

  it('uses the other file path as the label when there is no workspace root or it is outside it', () => {
    const outside = { id: 'file:e:/lib/x.ts', kind: 'File', label: 'x.ts', filePath: 'e:/lib/x.ts' };
    const g: TraceGraph = { nodes: [index, outside], edges: [edge('imports', index.id, outside.id, ['x'])] };
    assert.equal(traceRows(index, g, R)[0].otherLabel, 'e:/lib/x.ts');
    assert.equal(traceRows(index, g)[0].otherLabel, 'e:/lib/x.ts');
  });

  it('a workspace root with a trailing slash or a prefix-sharing sibling path is handled', () => {
    const sib = { id: 'file:d:/ws2/y.ts', kind: 'File', label: 'y.ts', filePath: 'd:/ws2/y.ts' };
    const g: TraceGraph = { nodes: [index, sib, users], edges: [edge('imports', index.id, sib.id), edge('imports', index.id, users.id)] };
    const labels = traceRows(index, g, `${R}/`).map((r) => r.otherLabel);
    assert.deepEqual(labels, ['d:/ws2/y.ts', 'src/users.ts']);
  });
});

describe('selection', () => {
  it('nothing is selected at first; toggle all selects every row, again clears', () => {
    const rows = traceRows(index, graph(), R);
    assert.equal(selectionState(rows, new Set()), 'none');
    const all = toggleAllRows(rows, new Set());
    assert.equal(all.size, rows.length);
    assert.equal(selectionState(rows, all), 'all');
    assert.equal(toggleAllRows(rows, all).size, 0);
    assert.equal(selectionState(rows, new Set([rows[0].key])), 'some');
  });

  it('toggle all with some selected selects all; stale keys do not count', () => {
    const rows = traceRows(index, graph(), R);
    assert.equal(toggleAllRows(rows, new Set([rows[0].key])).size, rows.length);
    assert.equal(selectionState(rows, new Set(['stale'])), 'none');
    assert.equal(selectionState([], new Set()), 'none');
  });

  it('shown edge ids are the edges of the selected rows only', () => {
    const rows = traceRows(index, graph(), R);
    const users = rows.find((r) => r.otherLabel === 'src/users.ts')!;
    assert.deepEqual([...shownImportEdgeIds(rows, new Set([users.key]))], users.edgeIds);
    assert.equal(shownImportEdgeIds(rows, new Set()).size, 0);
  });
});

describe('applyImportVisibility', () => {
  const rf = () => {
    const g = graph();
    return {
      nodes: g.nodes.map((n) => ({ id: n.id })),
      edges: g.edges.map((e) => ({ id: e.id, source: e.source, target: e.target, data: { kind: e.kind } })),
    };
  };

  it('hides every import line by default, and nodes that only those lines kept on screen', () => {
    const { nodes, edges } = rf();
    const out = applyImportVisibility(nodes, edges, new Set(), false);
    assert.equal(out.edges.some((e) => e.data.kind === 'imports' || e.data.kind === 'dynamicImport'), false);
    const ids = out.nodes.map((n) => n.id);
    assert.equal(ids.includes(side.id), false, 'import stub hidden');
    assert.equal(ids.includes(lazy.id), false, 'dynamic import stub hidden');
    assert.ok(ids.includes(index.id) && ids.includes(main.id) && ids.includes(users.id) && ids.includes(findUser.id));
    assert.ok(ids.includes(other.id), 'kept by its hierarchy edge');
  });

  it('shows the chosen lines and the nodes at their ends', () => {
    const { nodes, edges } = rf();
    const shown = new Set([`imports:${index.id}->${side.id}`]);
    const out = applyImportVisibility(nodes, edges, shown, false);
    assert.deepEqual(
      out.edges.filter((e) => e.data.kind === 'imports').map((e) => e.id),
      [...shown],
    );
    assert.ok(out.nodes.some((n) => n.id === side.id));
    assert.equal(out.nodes.some((n) => n.id === lazy.id), false);
  });

  it('showAll (Imports filter) keeps everything', () => {
    const { nodes, edges } = rf();
    const out = applyImportVisibility(nodes, edges, new Set(), true);
    assert.equal(out.edges.length, edges.length);
    assert.equal(out.nodes.length, nodes.length);
  });

  it('a node with no edges at all (the workspace at start) stays', () => {
    const out = applyImportVisibility([{ id: 'ws' }], [], new Set(), false);
    assert.deepEqual(out.nodes.map((n) => n.id), ['ws']);
  });

  it('reads the kind from edge.kind when there is no data (snapshot edges)', () => {
    const g = graph();
    const out = applyImportVisibility(g.nodes, g.edges, new Set(), false);
    assert.equal(out.edges.some((e) => e.kind === 'imports'), false);
  });
});

describe('shortcuts help', () => {
  it('lists right-click → Trace, and says import lines are hidden until traced', async () => {
    const { SHORTCUT_SECTIONS } = await import('../src/webview/shortcutsHelp.ts');
    const graph = SHORTCUT_SECTIONS.find((s) => s.id === 'graph')!;
    const item = graph.items.find((i) => /right-click/i.test(i.keys));
    assert.ok(item, 'right-click item');
    assert.match(item.action, /trace/i);
    assert.match(item.action, /hidden/i);
  });
});
