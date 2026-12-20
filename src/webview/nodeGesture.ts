import type { WebviewToExtension } from '../../shared/messages';
import { gitKey, type GitFileStatus } from '../../shared/liveChanges';

export interface NodeGestureInput {
  gesture: 'click' | 'dblclick';
  nodeId: string;
  kind: string;
  filePath?: string;
  line?: number;
  expanded?: boolean;
  traceMode: boolean;
  /** Ctrl (Windows/Linux) or Cmd (macOS) held. */
  modifier: boolean;
  /** MouseEvent.detail: 1 for a single click, 2+ for the later clicks of a fast multi-click. */
  clickCount: number;
  traceResolution?: string;
  /** Shift held: the click adds to / removes from the selection, nothing else. */
  selecting?: boolean;
}

const FOLDER_KINDS = new Set(['Workspace', 'Folder']);
const EXPANDABLE_SYMBOL_KINDS = new Set(['Function', 'Component', 'Class']);

function openMessage(input: NodeGestureInput): WebviewToExtension | null {
  if (!input.filePath) {
    return null;
  }
  return { type: 'node:open', payload: { filePath: input.filePath, line: input.line } };
}

/**
 * Maps a click / double-click on a graph node to the message to post.
 *
 * - Workspace, Folder, File: a single click toggles expand/collapse; Ctrl/Cmd + click opens.
 *   Later clicks of a multi-click and the double-click event itself are ignored, so a
 *   double-click does not expand and then collapse the node.
 * - Function, Component, Class: double-click toggles; Ctrl/Cmd + double-click opens.
 * - Route Trace mode: double-click opens (not external / unresolved nodes); clicks do nothing.
 */
export function nodeGestureAction(input: NodeGestureInput): WebviewToExtension | null {
  if (input.selecting) {
    return null;
  }
  if (input.traceMode) {
    if (input.gesture !== 'dblclick') {
      return null;
    }
    if (input.traceResolution === 'external' || input.traceResolution === 'unresolved') {
      return null;
    }
    return openMessage(input);
  }

  const isFolder = FOLDER_KINDS.has(input.kind);
  const isFile = input.kind === 'File';

  if (isFolder || isFile) {
    if (input.gesture !== 'click' || input.clickCount > 1) {
      return null;
    }
    if (input.modifier) {
      return openMessage(input);
    }
    if (!input.filePath) {
      return null;
    }
    const path = input.filePath;
    if (isFolder) {
      return { type: input.expanded ? 'folder:collapse' : 'folder:expand', payload: { path } };
    }
    return { type: input.expanded ? 'file:collapse' : 'file:expand', payload: { path } };
  }

  if (input.gesture !== 'dblclick') {
    return null;
  }
  if (input.modifier) {
    return openMessage(input);
  }
  if (EXPANDABLE_SYMBOL_KINDS.has(input.kind)) {
    return {
      type: input.expanded ? 'function:collapse' : 'function:expand',
      payload: { nodeId: input.nodeId },
    };
  }
  return null;
}

/** Git statuses whose first click opens the file's summary (deleted files are not on disk). */
const AUTO_SUMMARY_STATUSES = new Set<GitFileStatus>(['untracked', 'added', 'modified', 'staged', 'renamed', 'conflicted']);

/**
 * First click on a new / changed file opens its summary (and traces its
 * imports). Returns the "already done" key for this file + status, or
 * undefined when the click should not do that (clean file, folder, symbol,
 * Ctrl/Cmd+click which opens the editor). A new status (changed again after
 * a commit) gives a new key, so the summary opens again once.
 */
export function autoSummaryKey(input: {
  kind: string;
  filePath?: string;
  gitStatus?: GitFileStatus;
  modifier: boolean;
}): string | undefined {
  if (input.kind !== 'File' || !input.filePath || input.modifier || !input.gitStatus) {
    return undefined;
  }
  if (!AUTO_SUMMARY_STATUSES.has(input.gitStatus)) {
    return undefined;
  }
  return `${gitKey(input.filePath)}|${input.gitStatus}`;
}

/**
 * Canvas mouse / key setup for multi-select (spread onto <ReactFlow>, with
 * canvasDragProps for the drag behaviour):
 * - drag on empty canvas moves the canvas; Shift + drag draws a selection box
 *   (nodes it touches are selected);
 * - drag any selected node to move the whole selection (React Flow default);
 * - Shift + click adds / removes one node (Ctrl/Cmd + click still opens);
 * - scroll zooms;
 * - Backspace / Delete never remove nodes (the graph mirrors the code).
 * React Flow's own `selectionKeyCode` stays off: while it is held, its pane
 * grabs pointer-down on nodes too, so Shift + click would start a box (and a
 * tiny jitter would clear the selection) instead of adding the node.
 */
export const GRAPH_SELECTION_PROPS = {
  selectionKeyCode: null,
  panActivationKeyCode: 'Space',
  selectionMode: 'partial',
  multiSelectionKeyCode: 'Shift',
  deleteKeyCode: null,
} as const;

export interface GraphKeyInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  /** Focus is in an input, textarea, select or contenteditable element. */
  editable: boolean;
}

/** Graph-wide keys: Ctrl/Cmd + A selects every shown node, Esc clears the selection. */
export function graphKeyAction(input: GraphKeyInput): 'select-all' | 'clear-selection' | null {
  if (input.editable) {
    return null;
  }
  if (input.key === 'Escape') {
    return 'clear-selection';
  }
  if (
    input.key.toLowerCase() === 'a' &&
    (input.ctrlKey || input.metaKey) &&
    !input.shiftKey &&
    !input.altKey
  ) {
    return 'select-all';
  }
  return null;
}

/**
 * Select exactly `ids`. Nodes whose state does not change keep their object
 * (so React Flow does not re-render them); returns `nodes` itself when
 * nothing changes.
 */
export function selectNodes<T extends { id: string; selected?: boolean }>(
  nodes: T[],
  ids: ReadonlySet<string>,
): T[] {
  let changed = false;
  const out = nodes.map((n) => {
    const want = ids.has(n.id);
    if (!!n.selected === want) {
      return n;
    }
    changed = true;
    return { ...n, selected: want };
  });
  return changed ? out : nodes;
}

/**
 * Drag behaviour for the current Shift state: without Shift any mouse button
 * pans; with Shift a left-drag on the empty canvas draws the selection box
 * (on nodes it still drags them), and middle / right keep panning.
 */
export function canvasDragProps(shiftHeld: boolean): { selectionOnDrag: boolean; panOnDrag: number[] } {
  return shiftHeld ? { selectionOnDrag: true, panOnDrag: [1, 2] } : { selectionOnDrag: false, panOnDrag: [0, 1, 2] };
}

