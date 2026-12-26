/**
 * Import trace: import lines are hidden on the graph by default. Right-click a
 * file or function → "Trace imports & exports" lists the import lines that
 * touch it in a side panel; the checked rows (or "All") bring them back.
 *
 * Rows are keyed by direction + kind + the other file, not by edge id: the
 * explorer redraws an import line from the file to a function (and back) as
 * nodes open and close, and a checked row must stay checked through that.
 */

export type TraceDirection = 'imports' | 'exports';
export type ImportEdgeKind = 'imports' | 'dynamicImport';

export interface TraceNodeLike {
  id: string;
  kind: string;
  label: string;
  filePath?: string;
}

export interface TraceEdgeLike {
  id: string;
  kind: string;
  source: string;
  target: string;
  metadata?: Record<string, unknown>;
}

export interface TraceGraph {
  nodes: TraceNodeLike[];
  edges: TraceEdgeLike[];
}

export interface TraceRow {
  /** Stable across redraws: `${direction}|${kind}|${otherPath}`. */
  key: string;
  /** `imports`: the traced node imports the other file. `exports`: the other file imports it. */
  direction: TraceDirection;
  kind: ImportEdgeKind;
  otherPath: string;
  /** Workspace-relative path of the other file (full path when outside the workspace). */
  otherLabel: string;
  /** Imported names, merged over the row's lines (empty for side-effect / dynamic imports). */
  names: string[];
  /** Graph edges this row stands for (empty: the other file is not on the graph, nothing to draw). */
  edgeIds: string[];
  /** From the workspace search: functions in the importing file that use the names. */
  users?: string[];
  /** The importer reached the traced file through this barrel. */
  via?: string;
  /** A package (not a workspace file). */
  external?: boolean;
  /** The other file re-exports the traced one. */
  reExport?: boolean;
}

/** Shape of a `trace:result` reference (shared/messages.ts TraceRefSchema). */
export interface TraceRefLike {
  path: string;
  external: boolean;
  kind: ImportEdgeKind;
  names: string[];
  users: string[];
  via?: string;
  reExport?: boolean;
}

/**
 * Rows for the panel: the workspace search result (what the file / symbol
 * really imports and who imports it) with the graph's lines attached, plus
 * graph rows the search did not report. Rows whose other file is not on the
 * graph have no lines (`edgeIds` empty) but are still listed.
 */
export function mergeTraceRows(
  graphRows: TraceRow[],
  result: { imports: TraceRefLike[]; importedBy: TraceRefLike[] } | undefined,
  workspaceRoot?: string,
): TraceRow[] {
  if (!result) {
    return graphRows;
  }
  const out: TraceRow[] = [];
  const add = (direction: TraceDirection, r: TraceRefLike) => {
    const base = `${direction}|${r.kind}|${r.path}`;
    out.push({
      key: `${base}${r.via ? `|via:${r.via}` : ''}${r.reExport ? '|re' : ''}`,
      direction,
      kind: r.kind,
      otherPath: r.path,
      otherLabel: r.external ? r.path : relativeLabel(r.path, workspaceRoot),
      names: [...r.names],
      edgeIds: [],
      users: r.users,
      ...(r.via ? { via: relativeLabel(r.via, workspaceRoot) } : {}),
      ...(r.external ? { external: true } : {}),
      ...(r.reExport ? { reExport: true } : {}),
    });
  };
  result.imports.forEach((r) => add('imports', r));
  result.importedBy.forEach((r) => add('exports', r));
  for (const g of graphRows) {
    // Graph row keys are `${direction}|${kind}|${otherPath}`: attach its lines to the first matching row.
    const match = out.find((r) => r.key === g.key) ?? out.find((r) => r.key.startsWith(`${g.key}|`));
    if (match) {
      match.edgeIds.push(...g.edgeIds);
      for (const n of g.names) {
        if (!match.names.includes(n)) {
          match.names.push(n);
        }
      }
    } else {
      out.push(g);
    }
  }
  return out;
}

/** Rows that have lines to show (others are listed only). */
export function selectableRows(rows: TraceRow[]): TraceRow[] {
  return rows.filter((r) => r.edgeIds.length > 0);
}

const NOT_TRACEABLE = new Set(['Workspace', 'Folder', 'Route']);

export function isImportEdgeKind(kind: string | undefined): kind is ImportEdgeKind {
  return kind === 'imports' || kind === 'dynamicImport';
}

/** Files and symbols (functions, components, classes, …) can be traced. */
export function canTrace(kind: string, filePath: string | undefined): boolean {
  return !!filePath && !NOT_TRACEABLE.has(kind);
}

/** Most importers a first click on a changed file opens (a shared util can have hundreds). */
export const MAX_AUTO_REVEAL = 8;

/**
 * First click on a new / changed file: tick every workspace row (lines show
 * as soon as both ends are on the graph) and reveal importers that are not on
 * the graph yet, so the arrows to the code that uses it can be drawn.
 */
export function autoTracePlan(rows: readonly TraceRow[]): { selected: Set<string>; reveal: string[] } {
  const selected = new Set<string>();
  const reveal: string[] = [];
  for (const r of rows) {
    if (r.external) {
      continue;
    }
    selected.add(r.key);
    if (r.direction === 'exports' && r.edgeIds.length === 0 && !reveal.includes(r.otherPath) && reveal.length < MAX_AUTO_REVEAL) {
      reveal.push(r.otherPath);
    }
  }
  return { selected, reveal };
}

/** First-click keys kept across webview reloads (oldest dropped). */
export const MAX_SAVED_AUTO_SEEN = 500;
const MAX_SAVED_SELECTED = 2000;

/** What the graph webview keeps in VS Code's webview state, so a reload does not lose it. */
export interface SavedView {
  trace?: { nodeId: string; selected: string[]; auto?: boolean };
  autoSeen: string[];
}

export function savedViewOf(
  trace: { nodeId: string; selected: ReadonlySet<string>; auto?: boolean } | null,
  autoSeen: readonly string[],
): SavedView {
  return {
    ...(trace ? { trace: { nodeId: trace.nodeId, selected: [...trace.selected], ...(trace.auto ? { auto: true } : {}) } } : {}),
    autoSeen: [...autoSeen],
  };
}

const strings = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 8192).slice(-max) : [];

/** Read saved webview state; anything malformed or from an older version is dropped. */
export function parseSavedView(raw: unknown): SavedView {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const view: SavedView = { autoSeen: strings(o.autoSeen, MAX_SAVED_AUTO_SEEN) };
  const t = o.trace && typeof o.trace === 'object' ? (o.trace as Record<string, unknown>) : undefined;
  if (t && typeof t.nodeId === 'string' && t.nodeId.length > 0 && t.nodeId.length <= 8192) {
    view.trace = { nodeId: t.nodeId, selected: strings(t.selected, MAX_SAVED_SELECTED), ...(t.auto === true ? { auto: true } : {}) };
  }
  return view;
}

/** Add a first-click key, keeping the newest MAX_SAVED_AUTO_SEEN. */
export function rememberAutoSeen(seen: readonly string[], key: string): string[] {
  if (seen.includes(key)) {
    return [...seen];
  }
  return [...seen, key].slice(-MAX_SAVED_AUTO_SEEN);
}

/** Node kinds whose Summarize shows one declaration (symbol ids: `symbol:<path>:<kind>:<qualifiedName>`). */
const SUMMARY_SYMBOL_KINDS = new Set(['Function', 'Component', 'Class']);

/**
 * What right-click → Summarize summarizes for a node: a file, or one
 * function / component / class / method in its file. Undefined: not offered.
 */
export function summarizeTarget(node: {
  id: string;
  kind: string;
  filePath?: string;
  line?: number;
}): { filePath: string; symbol?: { name: string; line?: number } } | undefined {
  if (!node.filePath) {
    return undefined;
  }
  if (node.kind === 'File') {
    return { filePath: node.filePath };
  }
  if (!SUMMARY_SYMBOL_KINDS.has(node.kind) || !node.id.startsWith('symbol:')) {
    return undefined;
  }
  const marker = `:${node.kind}:`;
  const at = node.id.lastIndexOf(marker);
  const name = at > 0 ? node.id.slice(at + marker.length) : '';
  if (!name || name.length > 512) {
    return undefined;
  }
  const line = Number.isInteger(node.line) && node.line! > 0 ? node.line : undefined;
  return { filePath: node.filePath, symbol: { name, ...(line ? { line } : {}) } };
}

function relativeLabel(path: string, workspaceRoot: string | undefined): string {
  if (!workspaceRoot) {
    return path;
  }
  const rootSlash = workspaceRoot.endsWith('/') ? workspaceRoot : `${workspaceRoot}/`;
  return path.startsWith(rootSlash) ? path.slice(rootSlash.length) : path;
}

/**
 * The import lines that touch `root`. A file covers lines drawn from or to
 * the file node and any of its functions; a symbol covers its own lines only.
 * Lines inside the traced file and lines to nodes not on the graph are skipped.
 */
export function traceRows(root: TraceNodeLike, graph: TraceGraph, workspaceRoot?: string): TraceRow[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const isFile = root.kind === 'File';
  const inRoot = (n: TraceNodeLike): boolean =>
    isFile ? n.id === root.id || (!!root.filePath && n.filePath === root.filePath) : n.id === root.id;

  const rows = new Map<string, TraceRow>();
  for (const e of graph.edges) {
    if (!isImportEdgeKind(e.kind)) {
      continue;
    }
    const source = byId.get(e.source);
    const target = byId.get(e.target);
    if (!source || !target) {
      continue;
    }
    const fromRoot = inRoot(source);
    const toRoot = inRoot(target);
    if (fromRoot === toRoot) {
      continue; // unrelated, or inside the traced file
    }
    const other = fromRoot ? target : source;
    const otherPath = other.filePath ?? other.id;
    const direction: TraceDirection = fromRoot ? 'imports' : 'exports';
    const key = `${direction}|${e.kind}|${otherPath}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        direction,
        kind: e.kind,
        otherPath,
        otherLabel: relativeLabel(otherPath, workspaceRoot),
        names: [],
        edgeIds: [],
      };
      rows.set(key, row);
    }
    row.edgeIds.push(e.id);
    const names = Array.isArray(e.metadata?.names) ? (e.metadata.names as unknown[]) : [];
    for (const n of names) {
      if (typeof n === 'string' && !row.names.includes(n)) {
        row.names.push(n);
      }
    }
  }

  return [...rows.values()].sort(
    (a, b) =>
      (a.direction === b.direction ? 0 : a.direction === 'imports' ? -1 : 1) ||
      a.otherLabel.localeCompare(b.otherLabel) ||
      a.kind.localeCompare(b.kind),
  );
}

/** Edge ids of the selected rows. */
export function shownImportEdgeIds(rows: TraceRow[], selected: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (selected.has(r.key)) {
      for (const id of r.edgeIds) {
        out.add(id);
      }
    }
  }
  return out;
}

export function selectionState(rows: TraceRow[], selected: ReadonlySet<string>): 'all' | 'some' | 'none' {
  const selectable = selectableRows(rows);
  const n = selectable.filter((r) => selected.has(r.key)).length;
  if (n === 0) {
    return 'none';
  }
  return n === selectable.length ? 'all' : 'some';
}

/** "All" checkbox: everything selected → clear; otherwise select every row that has lines. */
export function toggleAllRows(rows: TraceRow[], selected: ReadonlySet<string>): Set<string> {
  return selectionState(rows, selected) === 'all' ? new Set() : new Set(selectableRows(rows).map((r) => r.key));
}

interface VisEdge {
  id: string;
  source: string;
  target: string;
  kind?: string;
  data?: unknown;
}

function edgeKind(e: VisEdge): string | undefined {
  const data = e.data as { kind?: unknown } | undefined;
  return typeof data?.kind === 'string' ? data.kind : e.kind;
}

/**
 * Hides import lines except `shown` (all of them stay when `showAll`), and
 * nodes that only hidden import lines kept on screen (import-target stubs).
 * Nodes with no edges at all (the workspace at start) stay.
 */
export function applyImportVisibility<N extends { id: string }, E extends VisEdge>(
  nodes: N[],
  edges: E[],
  shown: ReadonlySet<string>,
  showAll: boolean,
): { nodes: N[]; edges: E[] } {
  if (showAll) {
    return { nodes, edges };
  }
  const visibleEdges = edges.filter((e) => !isImportEdgeKind(edgeKind(e)) || shown.has(e.id));
  if (visibleEdges.length === edges.length) {
    return { nodes, edges };
  }
  const touched = new Set<string>();
  for (const e of edges) {
    touched.add(e.source);
    touched.add(e.target);
  }
  const visible = new Set<string>();
  for (const e of visibleEdges) {
    visible.add(e.source);
    visible.add(e.target);
  }
  return {
    nodes: nodes.filter((n) => !touched.has(n.id) || visible.has(n.id)),
    edges: visibleEdges,
  };
}
