/**
 * Function flow layout for the route tracer's "by function" mode.
 *
 * Turns a StaticFunctionTrace (a call graph from one function) into a tree
 * laid out as:
 *   - the main flow runs left → right on one row;
 *   - every other call (utilities, library calls, shorter side chains) hangs
 *     below its caller as a branch;
 *   - branches start collapsed; an expanded branch becomes its own small flow
 *     (main call to the right, side calls below) using the same rule.
 *
 * Main-flow rule, per caller: library (external) calls and calls into
 * utility folders always branch; of the remaining calls, the one leading to
 * the longest onward chain continues the flow (ties: earliest call line).
 * Inside a utility block, utility-to-utility calls may continue the line.
 *
 * Pure and deterministic: no DOM, no React, safe to unit test.
 */
import type {
  FunctionCatalogEntryWire,
  StaticFunctionTraceWire,
} from './routeTrace';

export type FlowRole = 'root' | 'main' | 'branch';
export type FlowCategory = 'flow' | 'utility' | 'external';

export interface FunctionFlowNode {
  /** Occurrence id: unique per appearance in the tree (path-based). */
  id: string;
  /** Node id in the underlying trace (one function may appear many times). */
  traceNodeId: string;
  name: string;
  filePath: string;
  relativePath: string;
  line?: number;
  resolution: 'resolved' | 'unresolved' | 'external';
  role: FlowRole;
  category: FlowCategory;
  /** Grid cell and pixel position (top-left). */
  col: number;
  row: number;
  x: number;
  y: number;
  /** How many branch hops from the root (drives the indent). */
  level: number;
  /** Calls this function makes (after the external filter). */
  childCount: number;
  /** A collapsed or expanded branch that has calls of its own. */
  expandable: boolean;
  expanded: boolean;
  /** Recursion back to a function already on this path; never expands. */
  cycle: boolean;
  /** Rendered as `<Name />` (jsx) or created with `new Name()` (new). */
  via?: 'jsx' | 'new';
  /** Package an external node was imported from (`'react'`, `'some-ui'`). */
  module?: string;
}

export interface FunctionFlowEdge {
  id: string;
  source: string;
  target: string;
  /** next = main flow (horizontal); uses = branch (down). */
  kind: 'next' | 'uses';
  cycle: boolean;
}

export interface FunctionFlowLayout {
  nodes: FunctionFlowNode[];
  edges: FunctionFlowEdge[];
  rootId?: string;
  /** True when MAX_FLOW_NODES was hit and some calls are not drawn. */
  truncated: boolean;
}

export interface FunctionFlowOptions {
  workspaceRoot?: string;
  /** Occurrence ids of branches the user expanded. */
  expanded?: ReadonlySet<string>;
  /**
   * Show every library call (methods on values such as `items.map`, globals
   * such as `new Map()`); default true. Imported package functions,
   * components and classes (external nodes with a `module`) always show.
   */
  showExternal?: boolean;
}

export const FLOW_NODE_WIDTH = 220;
export const FLOW_NODE_HEIGHT = 48;
export const FLOW_GAP_X = 96;
export const FLOW_GAP_Y = 28;
/** Branch blocks shift right so the parent's down-rail runs left of them. */
export const FLOW_BRANCH_INDENT = 28;
/** Indent stops growing here; keeps nodes inside their column (2 × 28 < FLOW_GAP_X). */
const MAX_INDENT_LEVELS = 2;
export const MAX_FLOW_NODES = 400;

const UTILITY_DIRS = new Set([
  'utils',
  'util',
  'utilities',
  'helpers',
  'helper',
  'lib',
  'libs',
  'common',
  'shared',
  'config',
]);
const UTILITY_STEMS = new Set(['utils', 'util', 'utilities', 'helpers', 'helper']);
const SOURCE_EXT = /\.[cm]?[jt]sx?$/i;
const UTILITY_SUFFIX = /\.(utils?|helpers?)$/i;

function toSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Path relative to the workspace root (forward slashes), else the path itself. */
export function relativeToRoot(filePath: string, workspaceRoot?: string): string {
  const path = toSlash(filePath);
  if (!workspaceRoot) {
    return path;
  }
  const root = toSlash(workspaceRoot).replace(/\/+$/, '');
  const caseInsensitive = /^[a-z]:\//i.test(path);
  const a = caseInsensitive ? path.toLowerCase() : path;
  const b = caseInsensitive ? root.toLowerCase() : root;
  if (b && a.startsWith(`${b}/`)) {
    return path.slice(root.length + 1);
  }
  return path;
}

/** True for files in utility-style folders (utils, helpers, lib, …) or named like one. */
export function isUtilityPath(filePath: string, workspaceRoot?: string): boolean {
  const segments = relativeToRoot(filePath, workspaceRoot)
    .split('/')
    .filter((s) => s.length > 0);
  if (segments.length === 0) {
    return false;
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  const dirs = segments.slice(0, -1).map((s) => s.toLowerCase());
  if (dirs.some((d) => UTILITY_DIRS.has(d))) {
    return true;
  }
  const stem = base.replace(SOURCE_EXT, '');
  return UTILITY_STEMS.has(stem) || UTILITY_SUFFIX.test(stem);
}

type TraceNode = StaticFunctionTraceWire['nodes'][number];

interface Call {
  to: string;
  line?: number;
  cycle: boolean;
}

interface Occ {
  id: string;
  node: TraceNode;
  role: FlowRole;
  category: FlowCategory;
  cycle: boolean;
  childCount: number;
  expandable: boolean;
  expanded: boolean;
  main?: Occ;
  branches: Occ[];
  col: number;
  row: number;
  level: number;
}

export function buildFunctionFlow(
  trace: StaticFunctionTraceWire,
  options: FunctionFlowOptions = {},
): FunctionFlowLayout {
  const entry = trace.entry;
  if (!entry) {
    return { nodes: [], edges: [], truncated: false };
  }
  const workspaceRoot = options.workspaceRoot;
  const expandedSet = options.expanded ?? new Set<string>();
  const showExternal = options.showExternal !== false;

  const byId = new Map<string, TraceNode>(trace.nodes.map((n) => [n.id, n]));
  if (!byId.has(entry.id)) {
    byId.set(entry.id, entry);
  }

  const calls = new Map<string, Call[]>();
  for (const e of trace.edges) {
    const target = byId.get(e.to);
    if (!byId.has(e.from) || !target) {
      continue;
    }
    if (!showExternal && target.resolution === 'external' && !target.module) {
      continue;
    }
    const list = calls.get(e.from) ?? [];
    list.push({ to: e.to, line: e.line, cycle: e.isCycle === true });
    calls.set(e.from, list);
  }
  for (const list of calls.values()) {
    list.sort((a, b) => {
      const la = a.line ?? Number.POSITIVE_INFINITY;
      const lb = b.line ?? Number.POSITIVE_INFINITY;
      if (la !== lb) {
        return la - lb;
      }
      return a.to.localeCompare(b.to);
    });
  }

  const categoryCache = new Map<string, FlowCategory>();
  const categoryOf = (id: string): FlowCategory => {
    let c = categoryCache.get(id);
    if (!c) {
      const n = byId.get(id)!;
      c =
        n.resolution === 'external'
          ? 'external'
          : isUtilityPath(n.filePath, workspaceRoot)
            ? 'utility'
            : 'flow';
      categoryCache.set(id, c);
    }
    return c;
  };

  const canContinue = (parentId: string, call: Call): boolean => {
    if (call.cycle) {
      return false;
    }
    const child = categoryOf(call.to);
    if (child === 'flow') {
      return true;
    }
    return child === 'utility' && categoryOf(parentId) === 'utility';
  };

  // Longest chain of continuable calls starting at a function.
  const heightMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const height = (id: string): number => {
    const memo = heightMemo.get(id);
    if (memo !== undefined) {
      return memo;
    }
    if (visiting.has(id)) {
      return 0;
    }
    visiting.add(id);
    let best = 0;
    for (const c of calls.get(id) ?? []) {
      if (canContinue(id, c) && !visiting.has(c.to)) {
        best = Math.max(best, height(c.to));
      }
    }
    visiting.delete(id);
    heightMemo.set(id, best + 1);
    return best + 1;
  };

  let count = 0;
  let truncated = false;
  const order: Occ[] = [];
  const edges: FunctionFlowEdge[] = [];

  const makeOcc = (
    id: string,
    node: TraceNode,
    role: FlowRole,
    cycle: boolean,
  ): Occ | undefined => {
    if (count >= MAX_FLOW_NODES) {
      truncated = true;
      return undefined;
    }
    count += 1;
    const childCount = cycle ? 0 : (calls.get(node.id)?.length ?? 0);
    const expandable = role === 'branch' && childCount > 0 && !cycle;
    const occ: Occ = {
      id,
      node,
      role,
      category: categoryOf(node.id),
      cycle,
      childCount,
      expandable,
      expanded: expandable && expandedSet.has(id),
      branches: [],
      col: 0,
      row: 0,
      level: 0,
    };
    order.push(occ);
    return occ;
  };

  const grow = (occ: Occ, path: Set<string>): void => {
    if (occ.cycle || (occ.role === 'branch' && !occ.expanded)) {
      return;
    }
    const list = calls.get(occ.node.id) ?? [];
    let mainCall: Call | undefined;
    let mainHeight = 0;
    for (const c of list) {
      if (!canContinue(occ.node.id, c) || path.has(c.to)) {
        continue;
      }
      const h = height(c.to);
      if (h > mainHeight) {
        mainHeight = h;
        mainCall = c;
      }
    }

    // Main call first so the node cap keeps the flow line intact.
    const ordered = mainCall ? [mainCall, ...list.filter((c) => c !== mainCall)] : list;
    for (const c of ordered) {
      const isMain = c === mainCall;
      const cycle = c.cycle || path.has(c.to);
      const child = makeOcc(
        `${occ.id}>${c.to}`,
        byId.get(c.to)!,
        isMain ? 'main' : 'branch',
        cycle,
      );
      if (!child) {
        return;
      }
      if (isMain) {
        occ.main = child;
      } else {
        occ.branches.push(child);
      }
      edges.push({
        id: `${occ.id}->${child.id}`,
        source: occ.id,
        target: child.id,
        kind: isMain ? 'next' : 'uses',
        cycle,
      });
      if (!cycle) {
        path.add(c.to);
        grow(child, path);
        path.delete(c.to);
      }
    }
  };

  const root = makeOcc(`occ:${entry.id}`, byId.get(entry.id)!, 'root', false)!;
  grow(root, new Set([entry.id]));

  // ---- placement: main chain on one row, branch blocks below (skyline) ----
  const sky = new Map<number, number>();
  const widthMemo = new Map<string, number>();
  const chainOf = (o: Occ): Occ[] => {
    const chain: Occ[] = [];
    for (let c: Occ | undefined = o; c; c = c.main) {
      chain.push(c);
    }
    return chain;
  };
  const width = (o: Occ): number => {
    const memo = widthMemo.get(o.id);
    if (memo !== undefined) {
      return memo;
    }
    let w = 0;
    chainOf(o).forEach((c, j) => {
      let bw = 1;
      for (const b of c.branches) {
        bw = Math.max(bw, width(b));
      }
      w = Math.max(w, j + bw);
    });
    widthMemo.set(o.id, w);
    return w;
  };
  const place = (o: Occ, col: number, row: number, level: number): void => {
    const chain = chainOf(o);
    chain.forEach((c, j) => {
      c.col = col + j;
      c.row = row;
      c.level = level;
      sky.set(col + j, Math.max(sky.get(col + j) ?? -1, row));
    });
    chain.forEach((c, j) => {
      for (const b of c.branches) {
        const w = width(b);
        let r = row + 1;
        for (let k = col + j; k < col + j + w; k++) {
          r = Math.max(r, (sky.get(k) ?? -1) + 1);
        }
        place(b, col + j, r, level + 1);
      }
    });
  };
  place(root, 0, 0, 0);

  const nodes: FunctionFlowNode[] = order.map((o) => ({
    id: o.id,
    traceNodeId: o.node.id,
    name: o.node.functionName,
    filePath: o.node.filePath,
    relativePath: relativeToRoot(o.node.filePath, workspaceRoot),
    line: o.node.line,
    resolution: o.node.resolution,
    role: o.role,
    category: o.category,
    col: o.col,
    row: o.row,
    x:
      o.col * (FLOW_NODE_WIDTH + FLOW_GAP_X) +
      Math.min(o.level, MAX_INDENT_LEVELS) * FLOW_BRANCH_INDENT,
    y: o.row * (FLOW_NODE_HEIGHT + FLOW_GAP_Y),
    level: o.level,
    childCount: o.childCount,
    expandable: o.expandable,
    expanded: o.expanded,
    cycle: o.cycle,
    ...(o.node.via ? { via: o.node.via } : {}),
    ...(o.node.module ? { module: o.node.module } : {}),
  }));

  return { nodes, edges, rootId: root.id, truncated };
}

/** Node text: `<Banner>` for a JSX component, `new Logger` for a class, else the name. */
export function flowNodeLabel(n: { name: string; via?: 'jsx' | 'new' }): string {
  if (n.via === 'jsx') {
    return `<${n.name}>`;
  }
  return n.via === 'new' ? `new ${n.name}` : n.name;
}

/**
 * Filter the function list for the sidebar search. Ranks exact name, then
 * name prefix, then name substring, then path substring; keeps catalog order
 * within a rank. Plain substring matching (no regex).
 */
export function filterFunctionCatalog(
  entries: readonly FunctionCatalogEntryWire[],
  query: string,
  limit: number,
): FunctionCatalogEntryWire[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return entries.slice(0, limit);
  }
  const ranked: Array<{ e: FunctionCatalogEntryWire; rank: number; i: number }> = [];
  entries.forEach((e, i) => {
    const name = e.name.toLowerCase();
    let rank: number;
    if (name === q) {
      rank = 0;
    } else if (name.startsWith(q)) {
      rank = 1;
    } else if (name.includes(q)) {
      rank = 2;
    } else if (e.relativePath.toLowerCase().includes(q)) {
      rank = 3;
    } else {
      return;
    }
    ranked.push({ e, rank, i });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.i - b.i);
  return ranked.slice(0, limit).map((r) => r.e);
}

export type FunctionCatalogState =
  /** The host sent no list: it predates "trace by function" (stale build / window not reloaded). */
  | 'host-outdated'
  /** Analysis ran and found no listable functions. */
  | 'empty'
  /** The search filters every function out. */
  | 'no-match'
  /** More matches than the sidebar shows. */
  | 'limited'
  | 'ok';

export interface FunctionCatalogStatus {
  state: FunctionCatalogState;
  message: string;
}

function folderName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Status line for the function list. Tells "the host sent no list" (an
 * extension host older than this view) apart from "the workspace has no
 * functions", so a stale host is not reported as an empty workspace.
 */
export function describeFunctionCatalog(
  functions: readonly FunctionCatalogEntryWire[] | undefined,
  options: { matchCount: number; limit: number; workspaceRoot?: string },
): FunctionCatalogStatus {
  if (functions === undefined) {
    return {
      state: 'host-outdated',
      message:
        'The CodeMap extension host did not send a function list: it is older than this view. ' +
        'Rebuild (npm run compile) and reload the window (Developer: Reload Window), then reopen Route Trace.',
    };
  }
  if (functions.length === 0) {
    const where = options.workspaceRoot
      ? `“${folderName(options.workspaceRoot)}”`
      : 'this workspace';
    return {
      state: 'empty',
      message:
        `No functions found in ${where}. CodeMap lists top-level functions and components ` +
        'in .ts, .tsx, .js, .jsx, .mts and .cts files of the first workspace folder.',
    };
  }
  if (options.matchCount === 0) {
    return { state: 'no-match', message: `0 of ${functions.length} functions` };
  }
  if (options.matchCount >= options.limit) {
    return {
      state: 'limited',
      message: `Showing first ${options.limit} matches — refine the search`,
    };
  }
  return {
    state: 'ok',
    message: `${options.matchCount} of ${functions.length} functions`,
  };
}

/**
 * Occurrence ids that expand every branch (bounded by MAX_FLOW_NODES and
 * `maxRounds`, since each expansion can reveal new branches).
 */
export function expandAllIds(
  trace: StaticFunctionTraceWire,
  options: Omit<FunctionFlowOptions, 'expanded'> = {},
  maxRounds = 12,
): Set<string> {
  let expanded = new Set<string>();
  for (let round = 0; round < maxRounds; round++) {
    const layout = buildFunctionFlow(trace, { ...options, expanded });
    const more = layout.nodes.filter((n) => n.expandable && !n.expanded);
    if (more.length === 0 || layout.truncated) {
      break;
    }
    expanded = new Set([...expanded, ...more.map((n) => n.id)]);
  }
  return expanded;
}
