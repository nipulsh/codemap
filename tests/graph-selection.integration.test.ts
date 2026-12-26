import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyNodeChanges, type Edge, type Node, type NodeChange } from '@xyflow/react';
import { graphKeyAction, selectNodes } from '../src/webview/nodeGesture.ts';
import { applySearchToNodes } from '../src/webview/nodeSearch.ts';
import { filterEdges, filterNodes } from '../src/webview/edgeFilter.ts';
import { applyChangeMarkClasses } from '../src/webview/liveChangeMarks.ts';

// Integration: keyboard → selection helper → the graph's node pipeline
// (search, live marks, edge filter) → React Flow's own change reducer for a
// group drag. Mirrors what ArchitectureGraph does with its node state.

function node(id: string, x: number, y: number, label = id): Node {
  return { id, type: 'file', position: { x, y }, data: { label, kind: 'File' } };
}

const layout: Node[] = [
  node('a', 0, 0, 'auth.ts'),
  node('b', 300, 0, 'login.ts'),
  node('c', 600, 0, 'db.ts'),
  node('lonely', 900, 0, 'readme.ts'),
];
const edges: Edge[] = [
  { id: 'e1', source: 'a', target: 'b', className: 'cm-edge-calls' },
  { id: 'e2', source: 'b', target: 'c', className: 'cm-edge-calls' },
];

/** The part of ArchitectureGraph's memo chain that decides what React Flow gets. */
function shown(nodes: Node[], filter: 'all' | 'calls', query = ''): Node[] {
  const visible = filterNodes(nodes, filterEdges(edges, filter), filter);
  return applyChangeMarkClasses(applySearchToNodes(visible, query), new Map([['a', 'modified']]) as never);
}

const ctrlA = { key: 'a', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, editable: false };

describe('graph multi-select (integration)', () => {
  it('Ctrl+A selects every node shown, and the selection survives search and live marks', () => {
    assert.equal(graphKeyAction(ctrlA), 'select-all');
    const ids = new Set(shown(layout, 'all').map((n) => n.id));
    const state = selectNodes(layout, ids);
    const out = shown(state, 'all', 'login');
    assert.deepEqual(out.filter((n) => n.selected).map((n) => n.id), ['a', 'b', 'c', 'lonely']);
    assert.match(out.find((n) => n.id === 'b')!.className ?? '', /cm-search-match/);
  });

  it('Ctrl+A does not select nodes hidden by the edge filter', () => {
    const ids = new Set(shown(layout, 'calls').map((n) => n.id));
    const state = selectNodes(layout, ids);
    assert.ok(!state.find((n) => n.id === 'lonely')!.selected);
    assert.deepEqual(state.filter((n) => n.selected).map((n) => n.id), ['a', 'b', 'c']);
  });

  it('dragging one selected node moves the whole selection; the rest stay put', () => {
    let state = selectNodes(layout, new Set(['a', 'b']));
    // React Flow emits one position change per selected node while dragging.
    const dx = 40;
    const dy = 25;
    const changes: NodeChange[] = state
      .filter((n) => n.selected)
      .map((n) => ({
        type: 'position',
        id: n.id,
        position: { x: n.position.x + dx, y: n.position.y + dy },
        dragging: false,
      }));
    state = applyNodeChanges(changes, state);
    const pos = Object.fromEntries(state.map((n) => [n.id, n.position]));
    assert.deepEqual(pos.a, { x: 40, y: 25 });
    assert.deepEqual(pos.b, { x: 340, y: 25 });
    assert.deepEqual(pos.c, { x: 600, y: 0 });
    assert.ok(state.find((n) => n.id === 'a')!.selected, 'still selected after the move');
  });

  it('Escape clears the selection without moving anything', () => {
    assert.equal(graphKeyAction({ ...ctrlA, key: 'Escape', ctrlKey: false }), 'clear-selection');
    const moved = selectNodes(layout, new Set(['a', 'b']));
    const cleared = selectNodes(moved, new Set());
    assert.ok(cleared.every((n) => !n.selected));
    assert.deepEqual(
      cleared.map((n) => n.position),
      layout.map((n) => n.position),
    );
  });

  it('React Flow select changes (box select) and selectNodes agree', () => {
    const viaBox = applyNodeChanges(
      [
        { type: 'select', id: 'b', selected: true },
        { type: 'select', id: 'c', selected: true },
      ],
      layout,
    );
    const viaHelper = selectNodes(layout, new Set(['b', 'c']));
    assert.deepEqual(
      viaBox.map((n) => !!n.selected),
      viaHelper.map((n) => !!n.selected),
    );
  });
});
