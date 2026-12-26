/**
 * Variable flow: the route tracer's "Variables" tab.
 *
 * Wire schemas (host ↔ webview) for the variable catalog and a variable's
 * static flow trace, plus the pure layout the webview draws: the declaration
 * on the left, every place the value travels to on the right, one column per
 * hop. Each node is a place in the code (a function, or module scope) with
 * the accesses that happen there: create / read / update / delete.
 *
 * Pure: no DOM, no React, no Node APIs. Analysis lives in
 * src/routes/VariableFlowService.ts.
 */
import { z } from 'zod';

export const VARIABLE_KINDS = [
  'react-state',
  'reducer-state',
  'redux-slice',
  'zustand-store',
  'context',
  'atom',
  'signal',
  'observable',
  'store',
  'query-key',
  'class-field',
  'module',
] as const;
export type VariableKind = (typeof VARIABLE_KINDS)[number];

export const VARIABLE_GROUPS = ['state', 'module', 'class', 'query'] as const;
export type VariableGroup = (typeof VARIABLE_GROUPS)[number];

export const VARIABLE_GROUP_LABELS: Record<VariableGroup, string> = {
  state: 'State',
  module: 'Module',
  class: 'Class fields',
  query: 'Query keys',
};

export const VARIABLE_KIND_LABELS: Record<VariableKind, string> = {
  'react-state': 'useState',
  'reducer-state': 'useReducer',
  'redux-slice': 'Redux slice',
  'zustand-store': 'Zustand store',
  context: 'Context',
  atom: 'atom',
  signal: 'signal',
  observable: 'observable',
  store: 'store',
  'query-key': 'query key',
  'class-field': 'class field',
  module: 'module',
};

export function groupOfKind(kind: VariableKind): VariableGroup {
  if (kind === 'module') {
    return 'module';
  }
  if (kind === 'class-field') {
    return 'class';
  }
  if (kind === 'query-key') {
    return 'query';
  }
  return 'state';
}

export const ACCESS_KINDS = ['create', 'read', 'update', 'delete'] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];

/** Default number of hops a variable trace follows. */
export const DEFAULT_VARIABLE_TRACE_DEPTH = 6;
/** Upper bound for a requested variable trace depth. */
export const MAX_VARIABLE_TRACE_DEPTH = 20;
/** Node cap per trace; the trace is marked truncated beyond it. */
export const MAX_VARIABLE_FLOW_NODES = 200;
/** Longest catalog key the host accepts (path + position + name). */
export const MAX_VARIABLE_KEY_LENGTH = 4096 + 600;

export const VariableCatalogEntrySchema = z.object({
  /** `${filePath}#${line}:${column}:${name}` or `query:${key}`. */
  key: z.string(),
  name: z.string(),
  kind: z.enum(VARIABLE_KINDS),
  group: z.enum(VARIABLE_GROUPS),
  filePath: z.string(),
  relativePath: z.string(),
  line: z.number(),
  /** Component / hook / class that owns it (useState, class fields). */
  owner: z.string().optional(),
  exported: z.boolean(),
});

export const VariableAccessSchema = z.object({
  kind: z.enum(ACCESS_KINDS),
  line: z.number(),
  /** Source snippet, one line, trimmed. */
  text: z.string(),
  /** Property path below the value (`items`, `[].qty`, `[*]`). */
  path: z.string().optional(),
  /** Inside if / ?: / && / || / ?? / switch / catch / optional chain. */
  conditional: z.boolean().optional(),
  /** Static analysis cannot be sure (dynamic key, loose selector match…). */
  maybe: z.boolean().optional(),
});

export const VARIABLE_NODE_ROLES = ['declaration', 'site', 'source', 'route'] as const;
export const VARIABLE_EDGE_KINDS = [
  'use',
  'alias',
  'import',
  'argument',
  'prop',
  'return',
  'dispatch',
  'selector',
  'request',
  'response',
  'source',
  'reducer',
] as const;
export type VariableEdgeKind = (typeof VARIABLE_EDGE_KINDS)[number];

export const VariableFlowNodeSchema = z.object({
  id: z.string(),
  role: z.enum(VARIABLE_NODE_ROLES),
  /** Enclosing function, `(module)`, a route (`GET /x → handler`) or a source. */
  name: z.string(),
  /** The value's local name at this place (`items`, `state`, `req.body`). */
  alias: z.string().optional(),
  filePath: z.string().optional(),
  relativePath: z.string().optional(),
  line: z.number().optional(),
  /** Hops from the declaration (drives the column). */
  depth: z.number().int().nonnegative(),
  accesses: z.array(VariableAccessSchema),
});

export const VariableFlowEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  kind: z.enum(VARIABLE_EDGE_KINDS),
  label: z.string().optional(),
  maybe: z.boolean().optional(),
});

export const VariableFlowTraceSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.enum(VARIABLE_KINDS),
  filePath: z.string().optional(),
  nodes: z.array(VariableFlowNodeSchema),
  edges: z.array(VariableFlowEdgeSchema),
  maxDepth: z.number(),
  truncated: z.boolean(),
  /** What static analysis could not follow for this trace. */
  notes: z.array(z.string()),
  error: z.string().optional(),
});

export type VariableCatalogEntryWire = z.infer<typeof VariableCatalogEntrySchema>;
export type VariableAccessWire = z.infer<typeof VariableAccessSchema>;
export type VariableFlowNodeWire = z.infer<typeof VariableFlowNodeSchema>;
export type VariableFlowEdgeWire = z.infer<typeof VariableFlowEdgeSchema>;
export type VariableFlowTraceWire = z.infer<typeof VariableFlowTraceSchema>;

/** Always shown on a variable trace. */
export const VARIABLE_TRACE_LIMITATIONS: readonly string[] = [
  'Static analysis: order between places follows the code, not time (async updates may run in any order).',
  'Method calls on objects (obj.method(x)) and dynamic dispatch are not followed.',
  'Class instances are not told apart: every instance shares one trace.',
];

const ACCESS_RANK: Record<AccessKind, number> = { read: 1, create: 2, update: 3, delete: 4 };

/** A node's most significant access: delete > update > create > read. */
export function summaryKind(node: { accesses: Array<{ kind: AccessKind }> }): AccessKind | 'none' {
  let best: AccessKind | 'none' = 'none';
  let rank = 0;
  for (const a of node.accesses) {
    const r = ACCESS_RANK[a.kind];
    if (r > rank) {
      rank = r;
      best = a.kind;
    }
  }
  return best;
}

export const VAR_NODE_WIDTH = 240;
export const VAR_NODE_HEIGHT = 64;
const COL_GAP = 90;
const ROW_GAP = 22;

export interface VariableFlowLayoutNode extends VariableFlowNodeWire {
  col: number;
  row: number;
  x: number;
  y: number;
  summary: AccessKind | 'none';
  /** Count of accesses per kind (after nothing is hidden). */
  counts: Record<AccessKind, number>;
}

export interface VariableFlowLayoutEdge extends VariableFlowEdgeWire {
  /** Target sits in an earlier column (a value flowing in from a source / route). */
  backward: boolean;
}

export interface VariableFlowLayout {
  nodes: VariableFlowLayoutNode[];
  edges: VariableFlowLayoutEdge[];
  rootId?: string;
}

export interface VariableFlowLayoutOptions {
  /** Access kinds to hide; nodes left with nothing visible are dropped. */
  hiddenKinds?: ReadonlySet<AccessKind>;
}

/**
 * Column layout: depth → column, order of discovery → row. Hidden kinds drop
 * nodes that have nothing else to show, unless a visible node is reached
 * through them (the path stays readable).
 */
export function buildVariableFlow(
  trace: VariableFlowTraceWire,
  options: VariableFlowLayoutOptions = {},
): VariableFlowLayout {
  const hidden = options.hiddenKinds ?? new Set<AccessKind>();
  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  const shows = (n: VariableFlowNodeWire) =>
    n.role !== 'site' || n.accesses.some((a) => !hidden.has(a.kind));

  // Keep visible nodes plus every node on a path from the root to one.
  const out = new Map<string, string[]>();
  for (const e of trace.edges) {
    if (byId.has(e.source) && byId.has(e.target)) {
      const list = out.get(e.source) ?? [];
      list.push(e.target);
      out.set(e.source, list);
    }
  }
  const keep = new Set<string>();
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const reaches = (id: string): boolean => {
    const known = memo.get(id);
    if (known !== undefined) {
      return known;
    }
    if (visiting.has(id)) {
      return false;
    }
    visiting.add(id);
    const n = byId.get(id)!;
    let result = shows(n);
    for (const t of out.get(id) ?? []) {
      if (reaches(t)) {
        result = true;
      }
    }
    visiting.delete(id);
    memo.set(id, result);
    return result;
  };
  for (const n of trace.nodes) {
    if (n.role === 'declaration' || reaches(n.id)) {
      keep.add(n.id);
    }
  }

  const rowsPerCol = new Map<number, number>();
  const nodes: VariableFlowLayoutNode[] = [];
  for (const n of trace.nodes) {
    if (!keep.has(n.id)) {
      continue;
    }
    const col = n.depth;
    const row = rowsPerCol.get(col) ?? 0;
    rowsPerCol.set(col, row + 1);
    const counts: Record<AccessKind, number> = { create: 0, read: 0, update: 0, delete: 0 };
    for (const a of n.accesses) {
      counts[a.kind] += 1;
    }
    const visible = { ...n, accesses: n.accesses.filter((a) => !hidden.has(a.kind)) };
    nodes.push({
      ...visible,
      col,
      row,
      x: col * (VAR_NODE_WIDTH + COL_GAP),
      y: row * (VAR_NODE_HEIGHT + ROW_GAP),
      summary: summaryKind(n.role === 'site' ? visible : n),
      counts,
    });
  }
  const colOf = new Map(nodes.map((n) => [n.id, n.col]));
  const edges = trace.edges
    .filter((e) => keep.has(e.source) && keep.has(e.target))
    .map((e) => ({ ...e, backward: (colOf.get(e.source) ?? 0) > (colOf.get(e.target) ?? 0) }));
  const root = trace.nodes.find((n) => n.role === 'declaration');
  return { nodes, edges, rootId: root && keep.has(root.id) ? root.id : undefined };
}

/** Sidebar search: name, owner or path (case-insensitive), optional group filter. */
export function filterVariableCatalog(
  entries: readonly VariableCatalogEntryWire[],
  query: string,
  groups: ReadonlySet<VariableGroup> | undefined,
  limit: number,
): VariableCatalogEntryWire[] {
  const q = query.trim().toLowerCase();
  const out: VariableCatalogEntryWire[] = [];
  for (const e of entries) {
    if (groups && !groups.has(e.group)) {
      continue;
    }
    if (
      q &&
      !e.name.toLowerCase().includes(q) &&
      !e.relativePath.toLowerCase().includes(q) &&
      !(e.owner ?? '').toLowerCase().includes(q)
    ) {
      continue;
    }
    out.push(e);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

/** One-line status under the sidebar search box. */
export function describeVariableCatalog(
  catalog: readonly VariableCatalogEntryWire[] | undefined,
  info: { loading: boolean; error?: string; matchCount: number; limit: number },
): { state: 'loading' | 'error' | 'empty' | 'ok'; message: string } {
  if (info.error) {
    return { state: 'error', message: `Could not list variables: ${info.error}` };
  }
  if (!catalog) {
    return { state: 'loading', message: info.loading ? 'Scanning variables…' : 'Variables not loaded yet.' };
  }
  if (catalog.length === 0) {
    return {
      state: 'empty',
      message: 'No state or module-level variables found in TS/JS files.',
    };
  }
  const shown =
    info.matchCount >= info.limit
      ? `first ${info.limit} of ${catalog.length}`
      : `${info.matchCount} of ${catalog.length}`;
  return { state: 'ok', message: `${shown} variables` };
}
