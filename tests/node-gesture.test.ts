import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  autoSummaryKey,
  GRAPH_SELECTION_PROPS,
  canvasDragProps,
  graphKeyAction,
  nodeGestureAction,
  selectNodes,
  type NodeGestureInput,
} from '../src/webview/nodeGesture.ts';

const base = (over: Partial<NodeGestureInput>): NodeGestureInput => ({
  gesture: 'click',
  nodeId: 'n1',
  kind: 'Folder',
  filePath: '/ws/src',
  expanded: false,
  traceMode: false,
  modifier: false,
  clickCount: 1,
  ...over,
});

describe('nodeGestureAction — single click opens folders and files', () => {
  it('single click on a collapsed folder expands it', () => {
    assert.deepEqual(nodeGestureAction(base({})), { type: 'folder:expand', payload: { path: '/ws/src' } });
  });

  it('single click on an expanded folder collapses it', () => {
    assert.deepEqual(nodeGestureAction(base({ expanded: true })), {
      type: 'folder:collapse',
      payload: { path: '/ws/src' },
    });
  });

  it('single click on the workspace node toggles it like a folder', () => {
    assert.deepEqual(nodeGestureAction(base({ kind: 'Workspace', filePath: '/ws' })), {
      type: 'folder:expand',
      payload: { path: '/ws' },
    });
  });

  it('single click on a file expands / collapses it (collapse also cancels a parse)', () => {
    const file = { kind: 'File', filePath: '/ws/a.ts' };
    assert.deepEqual(nodeGestureAction(base(file)), { type: 'file:expand', payload: { path: '/ws/a.ts' } });
    assert.deepEqual(nodeGestureAction(base({ ...file, expanded: true })), {
      type: 'file:collapse',
      payload: { path: '/ws/a.ts' },
    });
  });

  it('ignores the 2nd/3rd click of a fast multi-click so a double-click does not expand then collapse', () => {
    assert.equal(nodeGestureAction(base({ clickCount: 2 })), null);
    assert.equal(nodeGestureAction(base({ clickCount: 3 })), null);
  });

  it('double-click on a folder or file does nothing (the first click already toggled it)', () => {
    assert.equal(nodeGestureAction(base({ gesture: 'dblclick', clickCount: 2 })), null);
    assert.equal(nodeGestureAction(base({ gesture: 'dblclick', kind: 'File', filePath: '/ws/a.ts' })), null);
  });

  it('Ctrl/Cmd + click on a file opens it in the editor instead of expanding', () => {
    assert.deepEqual(nodeGestureAction(base({ kind: 'File', filePath: '/ws/a.ts', modifier: true })), {
      type: 'node:open',
      payload: { filePath: '/ws/a.ts', line: undefined },
    });
  });

  it('Ctrl/Cmd + double-click on a file does not open it a second time', () => {
    assert.equal(
      nodeGestureAction(base({ gesture: 'dblclick', kind: 'File', filePath: '/ws/a.ts', modifier: true })),
      null,
    );
  });

  it('a folder or file without a path does nothing', () => {
    assert.equal(nodeGestureAction(base({ filePath: undefined })), null);
    assert.equal(nodeGestureAction(base({ kind: 'File', filePath: undefined, modifier: true })), null);
  });
});

describe('nodeGestureAction — functions keep double-click', () => {
  const fn = { kind: 'Function', filePath: '/ws/a.ts', line: 12, nodeId: 'fn:a' };

  it('single click on a function does nothing', () => {
    assert.equal(nodeGestureAction(base(fn)), null);
    assert.equal(nodeGestureAction(base({ ...fn, modifier: true })), null);
  });

  it('double-click expands / collapses Function, Component and Class', () => {
    for (const kind of ['Function', 'Component', 'Class']) {
      assert.deepEqual(nodeGestureAction(base({ ...fn, kind, gesture: 'dblclick' })), {
        type: 'function:expand',
        payload: { nodeId: 'fn:a' },
      });
    }
    assert.deepEqual(nodeGestureAction(base({ ...fn, gesture: 'dblclick', expanded: true })), {
      type: 'function:collapse',
      payload: { nodeId: 'fn:a' },
    });
  });

  it('Ctrl/Cmd + double-click on a function opens it at its line', () => {
    assert.deepEqual(nodeGestureAction(base({ ...fn, gesture: 'dblclick', modifier: true })), {
      type: 'node:open',
      payload: { filePath: '/ws/a.ts', line: 12 },
    });
  });

  it('double-click on an Interface / Enum does nothing', () => {
    assert.equal(nodeGestureAction(base({ ...fn, kind: 'Interface', gesture: 'dblclick' })), null);
  });
});

describe('nodeGestureAction — Route Trace mode is unchanged', () => {
  const t = { traceMode: true, kind: 'File', filePath: '/ws/a.ts', line: 3 };

  it('single click does nothing in trace mode', () => {
    assert.equal(nodeGestureAction(base(t)), null);
  });

  it('double-click opens the node; external / unresolved nodes are ignored', () => {
    assert.deepEqual(nodeGestureAction(base({ ...t, gesture: 'dblclick' })), {
      type: 'node:open',
      payload: { filePath: '/ws/a.ts', line: 3 },
    });
    assert.equal(nodeGestureAction(base({ ...t, gesture: 'dblclick', traceResolution: 'external' })), null);
    assert.equal(nodeGestureAction(base({ ...t, gesture: 'dblclick', traceResolution: 'unresolved' })), null);
  });
});

describe('autoSummaryKey: first click on a new / changed file opens its summary', () => {
  it('a file with a Git change gets a key (once per file and status)', () => {
    assert.equal(autoSummaryKey({ kind: 'File', filePath: 'D:/ws/a.ts', gitStatus: 'untracked', modifier: false }), 'd:/ws/a.ts|untracked');
    assert.equal(autoSummaryKey({ kind: 'File', filePath: 'd:/ws/a.ts', gitStatus: 'modified', modifier: false }), 'd:/ws/a.ts|modified');
    for (const s of ['added', 'staged', 'renamed', 'conflicted'] as const) {
      assert.ok(autoSummaryKey({ kind: 'File', filePath: '/ws/a.ts', gitStatus: s, modifier: false }));
    }
  });

  it('no key: clean files, deleted files, folders, symbols, Ctrl/Cmd+click (opens the editor)', () => {
    assert.equal(autoSummaryKey({ kind: 'File', filePath: '/ws/a.ts', gitStatus: undefined, modifier: false }), undefined);
    assert.equal(autoSummaryKey({ kind: 'File', filePath: '/ws/a.ts', gitStatus: 'deleted', modifier: false }), undefined);
    assert.equal(autoSummaryKey({ kind: 'Folder', filePath: '/ws/src', gitStatus: 'modified', modifier: false }), undefined);
    assert.equal(autoSummaryKey({ kind: 'Function', filePath: '/ws/a.ts', gitStatus: 'modified', modifier: false }), undefined);
    assert.equal(autoSummaryKey({ kind: 'File', filePath: '/ws/a.ts', gitStatus: 'modified', modifier: true }), undefined);
    assert.equal(autoSummaryKey({ kind: 'File', filePath: undefined, gitStatus: 'modified', modifier: false }), undefined);
  });
});

describe('multi-select: Shift + click selects, it does not expand or open', () => {
  it('ignores Shift + click on folders and files', () => {
    assert.equal(nodeGestureAction(base({ selecting: true })), null);
    assert.equal(nodeGestureAction(base({ selecting: true, kind: 'File', filePath: '/ws/a.ts' })), null);
  });

  it('ignores Shift + double-click on functions, with or without Ctrl/Cmd', () => {
    const fn = { gesture: 'dblclick' as const, kind: 'Function', filePath: '/ws/a.ts', line: 3 };
    assert.equal(nodeGestureAction(base({ ...fn, selecting: true })), null);
    assert.equal(nodeGestureAction(base({ ...fn, selecting: true, modifier: true })), null);
  });

  it('ignores Shift + double-click in Route Trace mode', () => {
    assert.equal(
      nodeGestureAction(base({ gesture: 'dblclick', traceMode: true, kind: 'Function', selecting: true })),
      null,
    );
  });

  it('still opens on a plain Ctrl/Cmd + click (Ctrl is not the multi-select key)', () => {
    assert.deepEqual(nodeGestureAction(base({ kind: 'File', filePath: '/ws/a.ts', modifier: true })), {
      type: 'node:open',
      payload: { filePath: '/ws/a.ts', line: undefined },
    });
  });
});

describe('canvasDragProps: drag pans, Shift + drag draws a selection box', () => {
  it('without Shift: every mouse button pans, no selection box', () => {
    const p = canvasDragProps(false);
    assert.equal(p.selectionOnDrag, false);
    assert.deepEqual(p.panOnDrag, [0, 1, 2]);
  });

  it('with Shift: left-drag on empty canvas draws the box; middle / right still pan', () => {
    const p = canvasDragProps(true);
    assert.equal(p.selectionOnDrag, true);
    assert.deepEqual(p.panOnDrag, [1, 2]);
  });

  it("React Flow's own selection key is off: it would also grab Shift + click on nodes", () => {
    assert.equal(GRAPH_SELECTION_PROPS.selectionKeyCode, null);
    assert.equal('selectionOnDrag' in GRAPH_SELECTION_PROPS, false, 'comes from canvasDragProps');
    assert.equal('panOnDrag' in GRAPH_SELECTION_PROPS, false, 'comes from canvasDragProps');
  });
});

describe('GRAPH_SELECTION_PROPS', () => {
  it('selects nodes the box touches, adds with Shift, and never deletes on Backspace/Delete', () => {
    assert.equal(GRAPH_SELECTION_PROPS.selectionMode, 'partial');
    assert.equal(GRAPH_SELECTION_PROPS.multiSelectionKeyCode, 'Shift');
    assert.equal(GRAPH_SELECTION_PROPS.deleteKeyCode, null);
  });
});

describe('graphKeyAction', () => {
  const key = (over: Partial<Parameters<typeof graphKeyAction>[0]>) =>
    graphKeyAction({ key: 'a', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, editable: false, ...over });

  it('Ctrl+A / Cmd+A selects all, in either letter case', () => {
    assert.equal(key({ ctrlKey: true }), 'select-all');
    assert.equal(key({ metaKey: true }), 'select-all');
    assert.equal(key({ ctrlKey: true, key: 'A' }), 'select-all');
  });

  it('Escape clears the selection', () => {
    assert.equal(key({ key: 'Escape' }), 'clear-selection');
  });

  it('leaves typing in inputs alone', () => {
    assert.equal(key({ ctrlKey: true, editable: true }), null);
    assert.equal(key({ key: 'Escape', editable: true }), null);
  });

  it('ignores plain keys and other chords', () => {
    assert.equal(key({}), null);
    assert.equal(key({ ctrlKey: true, shiftKey: true }), null);
    assert.equal(key({ ctrlKey: true, altKey: true }), null);
    assert.equal(key({ key: 'b', ctrlKey: true }), null);
  });
});

describe('selectNodes', () => {
  const nodes = [
    { id: 'a', selected: false },
    { id: 'b', selected: true },
    { id: 'c' },
  ];

  it('selects exactly the given ids', () => {
    const out = selectNodes(nodes, new Set(['a', 'c']));
    assert.deepEqual(
      out.map((n) => [n.id, !!n.selected]),
      [['a', true], ['b', false], ['c', true]],
    );
  });

  it('clears every selection with an empty set', () => {
    assert.ok(selectNodes(nodes, new Set()).every((n) => !n.selected));
  });

  it('keeps unchanged nodes as the same objects and returns the input when nothing changes', () => {
    const out = selectNodes(nodes, new Set(['b']));
    assert.equal(out[1], nodes[1]);
    const none = [{ id: 'x' }, { id: 'y', selected: false }];
    assert.equal(selectNodes(none, new Set()), none);
  });
});
