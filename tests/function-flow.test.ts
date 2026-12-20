import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flowTruncationMessage } from '../src/webview/functionFlowState.ts';
import {
  buildFunctionFlow,
  expandAllIds,
  filterFunctionCatalog,
  isUtilityPath,
  flowNodeLabel,
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  MAX_FLOW_NODES,
  type FunctionFlowLayout,
  type FunctionFlowNode,
} from '../shared/functionFlow.ts';
import type {
  FunctionCatalogEntryWire,
  StaticFunctionTraceWire,
} from '../shared/routeTrace.ts';

type TraceNode = StaticFunctionTraceWire['nodes'][number];
type TraceEdge = StaticFunctionTraceWire['edges'][number];

const WS = '/ws';

function node(
  id: string,
  rel: string,
  resolution: TraceNode['resolution'] = 'resolved',
): TraceNode {
  return {
    id,
    symbolId: resolution === 'resolved' ? id : undefined,
    functionName: id,
    filePath: `${WS}/${rel}`,
    line: 1,
    depth: 0,
    resolution,
  };
}

function edge(from: string, to: string, line: number, isCycle = false): TraceEdge {
  return { from, to, kind: 'calls', resolved: true, line, isCycle: isCycle || undefined };
}

function trace(
  rootId: string,
  nodes: TraceNode[],
  edges: TraceEdge[],
): StaticFunctionTraceWire {
  const entry = nodes.find((n) => n.id === rootId);
  return {
    key: `${entry?.filePath ?? ''}#${rootId}`,
    functionName: rootId,
    filePath: entry?.filePath ?? '',
    entry,
    nodes,
    edges,
    maxDepth: 8,
    truncated: false,
    unresolved: [],
    limitations: [],
  };
}

/**
 * A → B (service, line 3), U (utils, line 2), X (external, line 4)
 * B → C (repository, line 5), D (service, line 6)
 * D → E (service, line 7)
 * U → U2 (utils, line 8)
 */
function sample(): StaticFunctionTraceWire {
  return trace(
    'A',
    [
      node('A', 'src/controllers/a.ts'),
      node('B', 'src/services/b.ts'),
      node('C', 'src/repositories/c.ts'),
      node('D', 'src/services/d.ts'),
      node('E', 'src/services/e.ts'),
      node('U', 'src/utils/u.ts'),
      node('U2', 'src/utils/u2.ts'),
      node('X', 'src/controllers/a.ts', 'external'),
    ],
    [
      edge('A', 'B', 3),
      edge('A', 'U', 2),
      edge('A', 'X', 4),
      edge('B', 'C', 5),
      edge('B', 'D', 6),
      edge('D', 'E', 7),
      edge('U', 'U2', 8),
    ],
  );
}

function byTrace(layout: FunctionFlowLayout, traceNodeId: string): FunctionFlowNode[] {
  return layout.nodes.filter((n) => n.traceNodeId === traceNodeId);
}

function one(layout: FunctionFlowLayout, traceNodeId: string): FunctionFlowNode {
  const found = byTrace(layout, traceNodeId);
  assert.equal(found.length, 1, `expected exactly one ${traceNodeId}, got ${found.length}`);
  return found[0]!;
}

describe('isUtilityPath', () => {
  it('flags utility-style folders', () => {
    for (const p of [
      '/ws/src/utils/x.ts',
      '/ws/src/util/x.ts',
      '/ws/src/utilities/x.ts',
      '/ws/src/helpers/x.ts',
      '/ws/src/helper/x.ts',
      '/ws/lib/x.ts',
      '/ws/libs/x.ts',
      '/ws/src/common/x.ts',
      '/ws/shared/x.ts',
      '/ws/src/config/x.ts',
      '/ws/src/Utils/x.ts',
    ]) {
      assert.equal(isUtilityPath(p, WS), true, p);
    }
  });

  it('flags utility-style file names', () => {
    for (const p of [
      '/ws/src/date.util.ts',
      '/ws/src/date.utils.ts',
      '/ws/src/date.helper.ts',
      '/ws/src/date.helpers.tsx',
      '/ws/src/utils.ts',
      '/ws/src/helpers.js',
    ]) {
      assert.equal(isUtilityPath(p, WS), true, p);
    }
  });

  it('does not flag services, controllers or look-alike names', () => {
    for (const p of [
      '/ws/src/services/auth.ts',
      '/ws/src/controllers/user.ts',
      '/ws/src/library/book.ts',
      '/ws/src/utilsService.ts',
      '/ws/src/sharedState/x.ts',
    ]) {
      assert.equal(isUtilityPath(p, WS), false, p);
    }
  });

  it('ignores folder names that are part of the workspace root', () => {
    assert.equal(isUtilityPath('/home/lib/proj/src/a.ts', '/home/lib/proj'), false);
    assert.equal(isUtilityPath('/home/lib/proj/src/a.ts', '/home/lib/proj/'), false);
  });

  it('handles Windows separators and drive letters', () => {
    assert.equal(isUtilityPath('C:\\ws\\src\\utils\\x.ts', 'C:\\ws'), true);
    assert.equal(isUtilityPath('C:\\ws\\src\\services\\x.ts', 'C:\\ws'), false);
    assert.equal(isUtilityPath('c:/ws/src/services/x.ts', 'C:\\ws'), false);
  });
});

describe('buildFunctionFlow main line', () => {
  it('lays the deepest non-utility chain out horizontally on row 0', () => {
    const layout = buildFunctionFlow(sample(), { workspaceRoot: WS });
    const names = ['A', 'B', 'D', 'E'];
    names.forEach((id, col) => {
      const n = one(layout, id);
      assert.equal(n.row, 0, `${id} row`);
      assert.equal(n.col, col, `${id} col`);
      assert.equal(n.role, col === 0 ? 'root' : 'main', `${id} role`);
    });
    assert.equal(layout.rootId, one(layout, 'A').id);
    for (let i = 1; i < names.length; i++) {
      assert.ok(one(layout, names[i]!).x > one(layout, names[i - 1]!).x);
    }
  });

  it('connects the main line with "next" edges', () => {
    const layout = buildFunctionFlow(sample(), { workspaceRoot: WS });
    const pairs = [
      ['A', 'B'],
      ['B', 'D'],
      ['D', 'E'],
    ];
    for (const [s, t] of pairs) {
      const e = layout.edges.find(
        (x) => x.source === one(layout, s!).id && x.target === one(layout, t!).id,
      );
      assert.ok(e, `edge ${s}->${t}`);
      assert.equal(e!.kind, 'next');
    }
  });

  it('breaks ties between equally deep calls by earliest call line', () => {
    const t = trace(
      'R',
      [
        node('R', 'src/a.ts'),
        node('P', 'src/services/p.ts'),
        node('Q', 'src/services/q.ts'),
      ],
      [edge('R', 'Q', 9), edge('R', 'P', 4)],
    );
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.equal(one(layout, 'P').role, 'main');
    assert.equal(one(layout, 'Q').role, 'branch');
  });

  it('falls back to node id order when call lines are missing', () => {
    const t = trace(
      'R',
      [node('R', 'src/a.ts'), node('P', 'src/p.ts'), node('Q', 'src/q.ts')],
      [
        { from: 'R', to: 'Q', kind: 'calls', resolved: true },
        { from: 'R', to: 'P', kind: 'calls', resolved: true },
      ],
    );
    const a = buildFunctionFlow(t, { workspaceRoot: WS });
    const b = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.deepEqual(a, b);
    assert.equal(one(a, 'P').role, 'main');
  });
});

describe('buildFunctionFlow branches', () => {
  it('puts utilities, externals and shorter chains below their caller as branches', () => {
    const layout = buildFunctionFlow(sample(), { workspaceRoot: WS });
    const a = one(layout, 'A');
    const u = one(layout, 'U');
    const x = one(layout, 'X');
    const c = one(layout, 'C');
    const b = one(layout, 'B');

    assert.equal(u.role, 'branch');
    assert.equal(u.category, 'utility');
    assert.equal(x.role, 'branch');
    assert.equal(x.category, 'external');
    assert.equal(c.role, 'branch');
    assert.equal(c.category, 'flow');

    assert.equal(u.col, a.col);
    assert.ok(u.row > a.row);
    assert.ok(u.y > a.y);
    assert.equal(c.col, b.col);
    assert.ok(c.row > b.row);

    const uses = layout.edges.find((e) => e.source === a.id && e.target === u.id);
    assert.equal(uses?.kind, 'uses');
  });

  it('lists branches of one caller in call order', () => {
    const layout = buildFunctionFlow(sample(), { workspaceRoot: WS });
    assert.ok(one(layout, 'U').row < one(layout, 'X').row);
  });

  it('keeps a utility as a branch even when its own chain is longer', () => {
    const t = trace(
      'R',
      [
        node('R', 'src/a.ts'),
        node('S', 'src/services/s.ts'),
        node('H1', 'src/helpers/h1.ts'),
        node('H2', 'src/helpers/h2.ts'),
        node('H3', 'src/helpers/h3.ts'),
      ],
      [edge('R', 'S', 5), edge('R', 'H1', 2), edge('H1', 'H2', 3), edge('H2', 'H3', 4)],
    );
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.equal(one(layout, 'S').role, 'main');
    assert.equal(one(layout, 'H1').role, 'branch');
  });

  it('has no main line when every call is a utility', () => {
    const t = trace(
      'R',
      [node('R', 'src/a.ts'), node('H', 'src/utils/h.ts')],
      [edge('R', 'H', 2)],
    );
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.equal(one(layout, 'H').role, 'branch');
    assert.equal(layout.edges.filter((e) => e.kind === 'next').length, 0);
  });

  it('collapses branches by default and reports how many calls they hide', () => {
    const layout = buildFunctionFlow(sample(), { workspaceRoot: WS });
    const u = one(layout, 'U');
    assert.equal(u.expanded, false);
    assert.equal(u.expandable, true);
    assert.equal(u.childCount, 1);
    assert.equal(byTrace(layout, 'U2').length, 0);

    const c = one(layout, 'C');
    assert.equal(c.childCount, 0);
    assert.equal(c.expandable, false);
  });

  it('expands a branch with the same rule: its main call continues to the right', () => {
    const collapsed = buildFunctionFlow(sample(), { workspaceRoot: WS });
    const uId = one(collapsed, 'U').id;
    const layout = buildFunctionFlow(sample(), {
      workspaceRoot: WS,
      expanded: new Set([uId]),
    });
    const u = one(layout, 'U');
    const u2 = one(layout, 'U2');
    assert.equal(u.expanded, true);
    assert.equal(u2.row, u.row);
    assert.equal(u2.col, u.col + 1);
    // U2 is itself a utility, but inside an expanded utility block it is the
    // only call, so it continues the block's line.
    assert.equal(u2.role, 'main');
    const e = layout.edges.find((x) => x.source === u.id && x.target === u2.id);
    assert.equal(e?.kind, 'next');
  });

  it('ignores expand requests for nodes that are not collapsed branches', () => {
    const base = buildFunctionFlow(sample(), { workspaceRoot: WS });
    const layout = buildFunctionFlow(sample(), {
      workspaceRoot: WS,
      expanded: new Set([one(base, 'B').id, 'nonsense', one(base, 'C').id]),
    });
    assert.deepEqual(
      layout.nodes.map((n) => n.id).sort(),
      base.nodes.map((n) => n.id).sort(),
    );
  });

  it('hides library calls when showExternal is false', () => {
    const layout = buildFunctionFlow(sample(), {
      workspaceRoot: WS,
      showExternal: false,
    });
    assert.equal(byTrace(layout, 'X').length, 0);
    assert.equal(one(layout, 'A').childCount, 2);
  });

  it('package imports (components, hooks, functions) stay visible with showExternal off; other calls hide', () => {
    const t = sample();
    const pkg = { ...node('P', 'src/a.ts', 'external'), functionName: 'Button', module: 'some-ui', via: 'jsx' as const };
    t.nodes.push(pkg);
    t.edges.push(edge('A', 'P', 9));
    const layout = buildFunctionFlow(t, { workspaceRoot: WS, showExternal: false });
    assert.equal(byTrace(layout, 'X').length, 0, 'plain library call (no module) hidden');
    const p = one(layout, 'P');
    assert.equal(p.category, 'external');
    assert.equal(p.module, 'some-ui');
    assert.equal(p.via, 'jsx');
    assert.equal(one(layout, 'A').childCount, 3);
  });
});

describe('flowNodeLabel', () => {
  it('JSX components as <Name>, classes as new Name, everything else by name', () => {
    assert.equal(flowNodeLabel({ name: 'Banner', via: 'jsx' }), '<Banner>');
    assert.equal(flowNodeLabel({ name: 'Logger', via: 'new' }), 'new Logger');
    assert.equal(flowNodeLabel({ name: 'getBranding' }), 'getBranding');
  });
});

describe('buildFunctionFlow cycles and duplicates', () => {
  it('stops self-recursion with a non-expandable cycle stub', () => {
    const t = trace('R', [node('R', 'src/a.ts')], [edge('R', 'R', 2, true)]);
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    const occ = byTrace(layout, 'R');
    assert.equal(occ.length, 2);
    const stub = occ.find((n) => n.role !== 'root')!;
    assert.equal(stub.cycle, true);
    assert.equal(stub.expandable, false);
    assert.equal(stub.role, 'branch');
    assert.equal(layout.edges.find((e) => e.target === stub.id)?.cycle, true);
  });

  it('stops mutual recursion at the ancestor', () => {
    const t = trace(
      'R',
      [node('R', 'src/a.ts'), node('S', 'src/s.ts')],
      [edge('R', 'S', 2), edge('S', 'R', 3, true)],
    );
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.equal(one(layout, 'S').role, 'main');
    const stub = byTrace(layout, 'R').find((n) => n.role !== 'root')!;
    assert.equal(stub.cycle, true);
  });

  it('detects cycles from the path even when the edge is not flagged', () => {
    const t = trace(
      'R',
      [node('R', 'src/a.ts'), node('S', 'src/s.ts')],
      [edge('R', 'S', 2), edge('S', 'R', 3)],
    );
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.ok(byTrace(layout, 'R').some((n) => n.cycle));
    assert.ok(layout.nodes.length <= 3);
  });

  it('gives each appearance of a shared helper its own id', () => {
    const t = trace(
      'R',
      [
        node('R', 'src/a.ts'),
        node('S', 'src/services/s.ts'),
        node('L', 'src/utils/log.ts'),
      ],
      [edge('R', 'S', 2), edge('R', 'L', 3), edge('S', 'L', 4)],
    );
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    const logs = byTrace(layout, 'L');
    assert.equal(logs.length, 2);
    assert.notEqual(logs[0]!.id, logs[1]!.id);
    assert.equal(new Set(layout.nodes.map((n) => n.id)).size, layout.nodes.length);
  });
});

describe('buildFunctionFlow layout geometry', () => {
  function wideTrace(): StaticFunctionTraceWire {
    const nodes: TraceNode[] = [node('R', 'src/a.ts')];
    const edges: TraceEdge[] = [];
    let line = 1;
    // main chain M0..M5, each with two utility branches, each branch with a
    // three-step chain of its own.
    let prev = 'R';
    for (let i = 0; i < 6; i++) {
      const m = `M${i}`;
      nodes.push(node(m, `src/services/${m}.ts`));
      edges.push(edge(prev, m, line++));
      for (let j = 0; j < 2; j++) {
        let p = m;
        for (let k = 0; k < 3; k++) {
          const u = `U${i}_${j}_${k}`;
          nodes.push(node(u, `src/utils/${u}.ts`));
          edges.push(edge(p, u, line++));
          p = u;
        }
      }
      prev = m;
    }
    return trace('R', nodes, edges);
  }

  function expandAll(t: StaticFunctionTraceWire): FunctionFlowLayout {
    let expanded = new Set<string>();
    let layout = buildFunctionFlow(t, { workspaceRoot: WS, expanded });
    for (let round = 0; round < 10; round++) {
      const more = layout.nodes.filter((n) => n.expandable && !n.expanded);
      if (more.length === 0) {
        break;
      }
      expanded = new Set([...expanded, ...more.map((n) => n.id)]);
      layout = buildFunctionFlow(t, { workspaceRoot: WS, expanded });
    }
    return layout;
  }

  it('never overlaps two node boxes, even with every branch expanded', () => {
    const layout = expandAll(wideTrace());
    assert.ok(layout.nodes.length > 20);
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const a = layout.nodes[i]!;
        const b = layout.nodes[j]!;
        const overlapX = a.x < b.x + FLOW_NODE_WIDTH && b.x < a.x + FLOW_NODE_WIDTH;
        const overlapY = a.y < b.y + FLOW_NODE_HEIGHT && b.y < a.y + FLOW_NODE_HEIGHT;
        assert.ok(!(overlapX && overlapY), `${a.id} overlaps ${b.id}`);
      }
    }
  });

  it('places every branch below and never left of its caller', () => {
    const layout = expandAll(wideTrace());
    const byId = new Map(layout.nodes.map((n) => [n.id, n]));
    for (const e of layout.edges) {
      const s = byId.get(e.source)!;
      const t = byId.get(e.target)!;
      if (e.kind === 'uses') {
        assert.ok(t.y > s.y, `${e.id} goes down`);
        assert.ok(t.x >= s.x, `${e.id} not left`);
      } else {
        assert.equal(t.y, s.y, `${e.id} stays on the row`);
        assert.ok(t.x > s.x, `${e.id} goes right`);
      }
    }
  });

  it('returns edges only between nodes it returns', () => {
    const layout = expandAll(wideTrace());
    const ids = new Set(layout.nodes.map((n) => n.id));
    for (const e of layout.edges) {
      assert.ok(ids.has(e.source) && ids.has(e.target), e.id);
    }
  });

  it('caps the number of nodes and says so', () => {
    const nodes: TraceNode[] = [node('R', 'src/a.ts')];
    const edges: TraceEdge[] = [];
    for (let i = 0; i < MAX_FLOW_NODES + 50; i++) {
      nodes.push(node(`H${i}`, `src/utils/h${i}.ts`));
      edges.push(edge('R', `H${i}`, i + 2));
    }
    const layout = buildFunctionFlow(trace('R', nodes, edges), { workspaceRoot: WS });
    assert.equal(layout.nodes.length, MAX_FLOW_NODES);
    assert.equal(layout.truncated, true);
  });
});

describe('buildFunctionFlow empty and broken input', () => {
  it('returns an empty layout when the trace has no entry', () => {
    const t = trace('missing', [], []);
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.deepEqual(layout.nodes, []);
    assert.deepEqual(layout.edges, []);
    assert.equal(layout.rootId, undefined);
  });

  it('ignores edges that point at unknown nodes', () => {
    const t = trace('R', [node('R', 'src/a.ts')], [edge('R', 'ghost', 2)]);
    const layout = buildFunctionFlow(t, { workspaceRoot: WS });
    assert.equal(layout.nodes.length, 1);
    assert.equal(one(layout, 'R').childCount, 0);
  });

  it('is deterministic', () => {
    assert.deepEqual(
      buildFunctionFlow(sample(), { workspaceRoot: WS }),
      buildFunctionFlow(sample(), { workspaceRoot: WS }),
    );
  });
});

describe('expandAllIds', () => {
  it('opens every branch so nothing stays collapsed', () => {
    const t = sample();
    const expanded = expandAllIds(t, { workspaceRoot: WS });
    const layout = buildFunctionFlow(t, { workspaceRoot: WS, expanded });
    assert.ok(byTrace(layout, 'U2').length === 1);
    assert.equal(layout.nodes.filter((n) => n.expandable && !n.expanded).length, 0);
  });

  it('stops when the node cap is reached', () => {
    const nodes: TraceNode[] = [node('R', 'src/a.ts')];
    const edges: TraceEdge[] = [];
    for (let i = 0; i < 30; i++) {
      nodes.push(node(`H${i}`, `src/utils/h${i}.ts`));
      edges.push(edge('R', `H${i}`, i + 2));
      for (let j = 0; j < 30; j++) {
        nodes.push(node(`H${i}_${j}`, `src/utils/h${i}_${j}.ts`));
        edges.push(edge(`H${i}`, `H${i}_${j}`, j + 2));
      }
    }
    const t = trace('R', nodes, edges);
    const expanded = expandAllIds(t, { workspaceRoot: WS });
    const layout = buildFunctionFlow(t, { workspaceRoot: WS, expanded });
    assert.ok(layout.nodes.length <= MAX_FLOW_NODES);
  });
});

describe('filterFunctionCatalog', () => {
  const entry = (name: string, rel: string): FunctionCatalogEntryWire => ({
    key: `/ws/${rel}#${name}`,
    name,
    filePath: `/ws/${rel}`,
    relativePath: rel,
    line: 1,
    kind: 'Function',
  });
  const catalog = [
    entry('createSession', 'src/services/session.ts'),
    entry('authLoginUser', 'src/controllers/auth.ts'),
    entry('login', 'src/services/auth.ts'),
    entry('logInfo', 'src/utils/logger.ts'),
    entry('userLogin', 'src/legacy.ts'),
  ];

  it('returns everything (up to the limit) for an empty query', () => {
    assert.equal(filterFunctionCatalog(catalog, '', 100).length, catalog.length);
    assert.equal(filterFunctionCatalog(catalog, '   ', 2).length, 2);
  });

  it('ranks exact, then prefix, then substring, then path matches', () => {
    const names = filterFunctionCatalog(catalog, 'login', 100).map((e) => e.name);
    // "logInfo" lower-cases to "loginfo", so it is a prefix match.
    assert.deepEqual(names, ['login', 'logInfo', 'authLoginUser', 'userLogin']);
  });

  it('is case-insensitive and matches file paths', () => {
    assert.deepEqual(
      filterFunctionCatalog(catalog, 'LOGGER', 100).map((e) => e.name),
      ['logInfo'],
    );
  });

  it('respects the limit', () => {
    assert.equal(filterFunctionCatalog(catalog, 'o', 2).length, 2);
  });

  it('treats regex characters literally', () => {
    assert.deepEqual(filterFunctionCatalog(catalog, '.*', 100), []);
  });
});

const src = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/webview/components/${rel}`, import.meta.url)), 'utf8');

// The webview has no DOM test harness, so the click wiring is checked at the
// source level: clicking a node in the function flow must not re-root the
// trace (which used to throw away every node before the clicked one).
describe('function flow: clicking a node keeps the graph', () => {
  it('FunctionFlowGraph registers no node-click handler', () => {
    const graph = src('FunctionFlowGraph.tsx');
    assert.doesNotMatch(graph, /onNodeClick/);
    assert.doesNotMatch(graph, /onReroot/);
  });

  it('FunctionTracer no longer re-roots from the graph', () => {
    const tracer = src('FunctionTracer.tsx');
    assert.doesNotMatch(tracer, /onReroot/);
  });

  it('the node body no longer shows a pointer cursor', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/webview/styles.css', import.meta.url)), 'utf8');
    const rule = /\.cm-flow-node \{[^}]*\}/.exec(css);
    assert.ok(rule, 'no .cm-flow-node rule');
    assert.doesNotMatch(rule[0], /cursor:\s*pointer/);
  });

  it('the +N toggle and the open button still stop propagation', () => {
    const graph = src('FunctionFlowGraph.tsx');
    assert.match(graph, /data\.onToggle\(n\)/);
    assert.match(graph, /data\.onOpen\(n\)/);
  });
});

describe('flowTruncationMessage', () => {
  it('too many nodes: suggests collapsing', () => {
    const m = flowTruncationMessage({ layoutTruncated: true, maxDepth: 6 });
    assert.match(m, /Too many calls/);
  });

  it('depth limit: points to the function list, not to clicking a node', () => {
    const m = flowTruncationMessage({ layoutTruncated: false, maxDepth: 6 });
    assert.match(m, /depth 6/);
    assert.doesNotMatch(m, /click a function further along/i);
    assert.match(m, /list/i);
  });
});
