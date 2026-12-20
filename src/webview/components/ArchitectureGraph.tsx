import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  useEdgesState,
  useNodesState,
  useReactFlow,
  ReactFlowProvider,
  type Edge,
  type Node,
  type NodeTypes,
  SelectionMode,
} from '@xyflow/react';
import type { GraphPatch, GraphSnapshot } from '../../../shared/graph';
import { layoutGraph, layoutNewNodes, nodeSize } from '../layout/autoLayout';
import type { NodeSize } from '../layout/nodeSizes';
import { filterEdges, filterNodes, type EdgeFilter } from '../edgeFilter';
import { applySearchToNodes } from '../nodeSearch';
import {
  ClassNode,
  ComponentNode,
  EnumNode,
  FileNode,
  FolderNode,
  FunctionNode,
  InterfaceNode,
  RouteNode,
  WorkspaceNode,
  kindToNodeType,
  type ArchitectureNodeData,
} from './Nodes';
import { postToExtension, type LiveChangeBatch } from '../hooks/useExtensionMessages';
import { gitKey, type ChangeMarks, type GitStatusFile } from '../../../shared/liveChanges';
import {
  applyChangeMarkClasses,
  applyGitStatusClasses,
  gitLegendItems,
  planIncrementalLayout,
  summarizeChangeBatch,
} from '../liveChangeMarks';
import type { TraceLayoutNode } from '../routeTrace/layoutTraceByDepth';
import type { FocusRequest } from '../hooks/useSymbolIndex';
import { importFlowDecor } from '../importFlow';
import { autoSummaryKey, canvasDragProps, nodeGestureAction, GRAPH_SELECTION_PROPS, graphKeyAction, selectNodes } from '../nodeGesture';
import { applyImportVisibility, canTrace, summarizeTarget } from '../importTrace';

const nodeTypes: NodeTypes = {
  workspace: WorkspaceNode,
  folder: FolderNode,
  file: FileNode,
  function: FunctionNode,
  class: ClassNode,
  interface: InterfaceNode,
  enum: EnumNode,
  component: ComponentNode,
  route: RouteNode,
};

interface Props {
  snapshot: GraphSnapshot;
  lastPatch: GraphPatch | null;
  fullVersion: number;
  onLayoutEngine?: (engine: string) => void;
  clearLastPatch?: () => void;
  traceMode?: boolean;
  overlayMode?: boolean;
  traceLayout?: { nodes: TraceLayoutNode[]; edges: GraphSnapshot['edges'] } | null;
  onNodeSelect?: (nodeId: string) => void;
  nodeSize?: NodeSize;
  edgeFilter?: EdgeFilter;
  searchQuery?: string;
  /** Live-update marks: added → neon green border, modified → amber. */
  changeMarks?: ChangeMarks;
  /** Git status of workspace files: node border colours (until committed). */
  gitFiles?: readonly GitStatusFile[];
  /**
   * Click on a new / changed file; `key` = file + Git status. Returns true when
   * this was the first such click (the app opened its summary and traced its
   * imports & exports); the app remembers keys across webview reloads.
   */
  onChangedFileFirstClick?: (nodeId: string, filePath: string, key: string) => boolean;
  /** Latest live batch, shown as a "N new — Jump" toast. */
  changeBatch?: LiveChangeBatch | null;
  /** Clicking a marked node clears its mark. */
  onNodeSeen?: (nodeId: string) => void;
  onDismissChangeBatch?: () => void;
  /** Center on this node once it is laid out (search result reveal). */
  focusRequest?: FocusRequest | null;
  /** Export → import flow on import edges (toolbar "Flow" toggle). */
  importFlow?: boolean;
  /** Pointer entered (id) or left (null) a node: the toolbar shows its full name. */
  onNodeHover?: (nodeId: string | null) => void;
  /**
   * Import lines to show. Import lines are hidden unless listed here (the
   * trace panel's checked rows) or the edge filter is Imports / Dynamic Imports.
   */
  shownImportEdgeIds?: ReadonlySet<string>;
  /** Right-click → "Trace imports & exports" on a file or symbol node. */
  onNodeTrace?: (nodeId: string) => void;
  /** The node the trace panel is open for (outlined). */
  tracedNodeId?: string | null;
}

const NO_EDGE_IDS: ReadonlySet<string> = new Set();

const NO_MARKS: ChangeMarks = new Map();

const NO_GIT_FILES: readonly GitStatusFile[] = [];

function ArchitectureGraphInner({
  snapshot,
  lastPatch,
  fullVersion,
  onLayoutEngine,
  clearLastPatch,
  traceMode = false,
  overlayMode = false,
  traceLayout = null,
  onNodeSelect,
  nodeSize: nodeSizeProp = 'medium',
  edgeFilter = 'all',
  searchQuery = '',
  changeMarks = NO_MARKS,
  gitFiles = NO_GIT_FILES,
  onChangedFileFirstClick,
  changeBatch = null,
  onNodeSeen,
  onDismissChangeBatch,
  focusRequest = null,
  importFlow = false,
  onNodeHover,
  shownImportEdgeIds = NO_EDGE_IDS,
  onNodeTrace,
  tracedNodeId = null,
}: Props) {
  const [layoutNodes, setLayoutNodes, onNodesChange] = useNodesState<Node>([]);
  const [layoutEdges, setLayoutEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const positionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const nodesRef = useRef<Node[]>([]);
  const layoutFullVersionRef = useRef(-1);
  const { fitView } = useReactFlow();

  useEffect(() => {
    nodesRef.current = layoutNodes;
  }, [layoutNodes]);

  const toRfNode = useCallback((n: {
    id: string;
    kind: ArchitectureNodeData['kind'];
    label: string;
    filePath?: string;
    line?: number;
    metadata?: Record<string, unknown>;
    position: { x: number; y: number };
    width: number;
    height: number;
  }): Node => ({
    id: n.id,
    type: kindToNodeType(n.kind),
    position: n.position,
    data: {
      label: n.label,
      kind: n.kind,
      filePath: n.filePath,
      line: n.line,
      cycle: !!n.metadata?.cycle || !!n.metadata?.isCycle,
      expanded: !!n.metadata?.expanded,
      lazy: !!n.metadata?.lazy,
      traceDepth: n.metadata?.traceDepth as number | undefined,
      traceResolution: n.metadata?.traceResolution as ArchitectureNodeData['traceResolution'],
      relativePath: n.metadata?.relativePath as string | undefined,
      emptyNote: n.metadata?.emptyNote as string | undefined,
      parsing: n.metadata?.parsing === true,
      staticTrace: !!n.metadata?.staticTrace || n.kind === 'Route',
      overlayObservation: n.metadata?.overlayObservation as ArchitectureNodeData['overlayObservation'],
      overlayMetricsLabel: n.metadata?.overlayMetricsLabel as string | undefined,
      overlayError: n.metadata?.overlayError as ArchitectureNodeData['overlayError'],
      runtimeOnly: !!n.metadata?.runtimeOnly,
    } satisfies ArchitectureNodeData,
    style: { width: n.width, height: n.height },
  }), []);

  const toRfEdges = useCallback((graphEdges: GraphSnapshot['edges']): Edge[] => {
    return graphEdges.map((e) => {
      const asyncFlow = !!e.metadata?.async;
      const isCycle = !!e.metadata?.cycle || !!e.metadata?.isCycle;
      const overlayObservation = e.metadata?.overlayObservation as string | undefined;
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        animated: e.kind === 'dynamicImport' || asyncFlow,
        className: [
          `cm-edge-${e.kind}`,
          asyncFlow ? 'cm-edge-async' : '',
          isCycle ? 'cm-edge-cycle' : '',
          overlayObservation ? `cm-edge-overlay-${overlayObservation}` : '',
        ]
          .filter(Boolean)
          .join(' '),
        label:
          overlayObservation === 'observed'
            ? '✓'
            : overlayObservation === 'unobserved'
              ? '○'
              : overlayObservation === 'runtime-only'
                ? '⚡'
                : isCycle
                  ? 'cycle'
                  : e.kind === 'dynamicImport'
                    ? 'dynamic'
                    : asyncFlow
                      ? 'async'
                      : undefined,
        style: edgeStyle(e.kind, asyncFlow, isCycle),
        data: { kind: e.kind, names: Array.isArray(e.metadata?.names) ? (e.metadata.names as string[]) : undefined },
      };
    });
  }, []);

  // Trace layout — depth-based, no ELK
  useEffect(() => {
    if (!traceMode || !traceLayout) {
      return;
    }
    let cancelled = false;
    void (async () => {
      if (cancelled) {
        return;
      }
      onLayoutEngine?.('trace-depth');
      const pos = new Map<string, { x: number; y: number }>();
      for (const n of traceLayout.nodes) {
        pos.set(n.id, n.position);
      }
      positionsRef.current = pos;
      setLayoutNodes(traceLayout.nodes.map(toRfNode));
      setLayoutEdges(toRfEdges(traceLayout.edges));
      layoutFullVersionRef.current = fullVersion;
      requestAnimationFrame(() => {
        void fitView({ padding: 0.2, duration: 200 });
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [
    traceMode,
    traceLayout,
    fullVersion,
    onLayoutEngine,
    setLayoutNodes,
    setLayoutEdges,
    toRfNode,
    toRfEdges,
    fitView,
  ]);

  // Initial / full-refresh layout only
  useEffect(() => {
    if (traceMode) {
      return;
    }
    if (layoutFullVersionRef.current === fullVersion) {
      return;
    }
    let cancelled = false;

    void (async () => {
      const result = await layoutGraph(snapshot, nodeSizeProp);
      if (cancelled) {
        return;
      }
      onLayoutEngine?.(result.engine);
      const pos = new Map<string, { x: number; y: number }>();
      for (const n of result.nodes) {
        pos.set(n.id, n.position);
      }
      positionsRef.current = pos;
      setLayoutNodes(result.nodes.map(toRfNode));
      setLayoutEdges(toRfEdges(result.edges));
      layoutFullVersionRef.current = fullVersion;
      requestAnimationFrame(() => {
        void fitView({ padding: 0.15, duration: 200 });
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    fullVersion,
    snapshot,
    nodeSizeProp,
    onLayoutEngine,
    setLayoutNodes,
    setLayoutEdges,
    toRfNode,
    toRfEdges,
    fitView,
    traceMode,
  ]);

  // Incremental patch layout — never moves existing nodes
  useEffect(() => {
    if (traceMode) {
      return;
    }
    if (!lastPatch || layoutFullVersionRef.current !== fullVersion) {
      return;
    }

    // Whole-snapshot diff: several patches can land in one React batch.
    const { newIds: newNodeIds, staleIds } = planIncrementalLayout(
      positionsRef.current,
      snapshot.nodes.map((n) => n.id),
    );
    const newNodes = snapshot.nodes.filter((n) => newNodeIds.has(n.id));

    const updatedPositions = layoutNewNodes(
      positionsRef.current,
      newNodes,
      snapshot.edges,
      undefined,
      nodeSizeProp,
    );

    for (const id of staleIds) {
      updatedPositions.delete(id);
    }

    // Keep dragged positions for existing nodes
    for (const n of nodesRef.current) {
      if (!newNodeIds.has(n.id) && updatedPositions.has(n.id)) {
        updatedPositions.set(n.id, n.position);
      }
    }

    positionsRef.current = updatedPositions;

    const rfNodes: Node[] = snapshot.nodes.map((n) => {
      const dim = nodeSize(n.kind, nodeSizeProp);
      const position = updatedPositions.get(n.id) ?? { x: 0, y: 0 };
      return toRfNode({
        ...n,
        position,
        width: dim.width,
        height: dim.height,
      });
    });

    setLayoutNodes(rfNodes);
    setLayoutEdges(toRfEdges(snapshot.edges));
    clearLastPatch?.();
  }, [
    lastPatch,
    fullVersion,
    snapshot,
    nodeSizeProp,
    setLayoutNodes,
    setLayoutEdges,
    toRfNode,
    toRfEdges,
    clearLastPatch,
    traceMode,
  ]);

  const onNodeMouseEnter = useCallback((_: React.MouseEvent, node: Node) => {
    setHoveredNodeId(node.id);
    onNodeHover?.(node.id);
  }, [onNodeHover]);

  const onNodeMouseLeave = useCallback(() => {
    setHoveredNodeId(null);
    onNodeHover?.(null);
  }, [onNodeHover]);

  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const onEdgeMouseEnter = useCallback((_e: React.MouseEvent, edge: Edge) => setHoveredEdgeId(edge.id), []);
  const onEdgeMouseLeave = useCallback(() => setHoveredEdgeId(null), []);

  // Import lines are hidden unless traced (or the Imports filter is on).
  const importVisible = useMemo(() => {
    if (traceMode) {
      return { nodes: layoutNodes, edges: layoutEdges };
    }
    const showAll = edgeFilter === 'imports' || edgeFilter === 'dynamicImport';
    return applyImportVisibility(layoutNodes, layoutEdges, shownImportEdgeIds, showAll);
  }, [layoutNodes, layoutEdges, shownImportEdgeIds, edgeFilter, traceMode]);

  const visibleEdges = useMemo(() => {
    if (traceMode) {
      return layoutEdges;
    }
    return filterEdges(importVisible.edges, edgeFilter);
  }, [layoutEdges, importVisible, edgeFilter, traceMode]);

  const visibleNodes = useMemo(() => {
    if (traceMode) {
      return layoutNodes;
    }
    return filterNodes(importVisible.nodes, visibleEdges, edgeFilter);
  }, [layoutNodes, importVisible, visibleEdges, edgeFilter, traceMode]);

  const hoveredNodes = useMemo(() => {
    if (!hoveredNodeId || traceMode) {
      return visibleNodes;
    }

    const neighborIds = new Set<string>();
    for (const edge of visibleEdges) {
      if (edge.source === hoveredNodeId) {
        neighborIds.add(edge.target);
      } else if (edge.target === hoveredNodeId) {
        neighborIds.add(edge.source);
      }
    }

    return visibleNodes.map((node) => {
      if (node.id === hoveredNodeId) {
        const className = node.className
          ? `${node.className} cm-hovered`
          : 'cm-hovered';
        return { ...node, className };
      }
      if (neighborIds.has(node.id)) {
        const className = node.className
          ? `${node.className} cm-neighbor`
          : 'cm-neighbor';
        return { ...node, className };
      }
      return node;
    });
  }, [visibleNodes, visibleEdges, hoveredNodeId, traceMode]);

  const nodes = useMemo(() => {
    if (traceMode) {
      return hoveredNodes;
    }
    const marked = applyGitStatusClasses(
      applyChangeMarkClasses(applySearchToNodes(hoveredNodes, searchQuery), changeMarks),
      gitFiles,
      snapshot.workspaceRoot,
    );
    if (!tracedNodeId) {
      return marked;
    }
    return marked.map((n) =>
      n.id === tracedNodeId ? { ...n, className: `${n.className ?? ''} cm-traced`.trim() } : n,
    );
  }, [hoveredNodes, searchQuery, traceMode, changeMarks, gitFiles, snapshot.workspaceRoot, tracedNodeId]);

  useEffect(() => {
    shownIdsRef.current = new Set(nodes.map((n) => n.id));
  }, [nodes]);

  const highlightedEdges = useMemo(() => {
    if (!hoveredNodeId || traceMode) {
      return visibleEdges;
    }

    return visibleEdges.map((edge) => {
      if (edge.source !== hoveredNodeId && edge.target !== hoveredNodeId) {
        return edge;
      }
      const className = edge.className
        ? `${edge.className} cm-edge-highlighted`
        : 'cm-edge-highlighted';
      return { ...edge, className };
    });
  }, [visibleEdges, hoveredNodeId, traceMode]);

  // Export → import flow + hover names; applied after layout, so toggling never re-lays out.
  const edges = useMemo(() => {
    if (traceMode) {
      return highlightedEdges;
    }
    return highlightedEdges.map((edge) => {
      const data = edge.data as { kind?: string; names?: string[] } | undefined;
      const decor = importFlowDecor(data?.kind ?? '', importFlow, data?.names, edge.id === hoveredEdgeId);
      if (!decor.flow && decor.label === undefined) {
        return edge;
      }
      return {
        ...edge,
        ...(decor.flow
          ? {
              className: `${edge.className ?? ''} ${decor.className}`.trim(),
              markerStart: decor.markerStart,
              animated: decor.animated,
            }
          : {}),
        ...(decor.label !== undefined ? { label: decor.label } : {}),
      };
    });
  }, [highlightedEdges, importFlow, hoveredEdgeId, traceMode]);

  // Folders and files toggle on a single click; functions on double-click (see nodeGesture.ts).
  const postGesture = useCallback(
    (gesture: 'click' | 'dblclick', event: React.MouseEvent, node: Node) => {
      const data = node.data as ArchitectureNodeData;
      const message = nodeGestureAction({
        gesture,
        nodeId: node.id,
        kind: data.kind,
        filePath: data.filePath,
        line: data.line,
        expanded: !!data.expanded,
        traceMode,
        modifier: event.ctrlKey || event.metaKey,
        clickCount: event.detail || 1,
        traceResolution: data.traceResolution,
        selecting: event.shiftKey,
      });
      if (message) {
        postToExtension(message);
      }
    },
    [traceMode],
  );

  // Plain drag pans; holding Shift turns a drag on the empty canvas into a selection box.
  const [shiftHeld, setShiftHeld] = useState(false);
  useEffect(() => {
    const sync = (e: KeyboardEvent) => setShiftHeld(e.shiftKey);
    const release = () => setShiftHeld(false);
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', release);
    };
  }, []);
  const dragProps = useMemo(() => canvasDragProps(shiftHeld), [shiftHeld]);

  const onNodeDoubleClick = useCallback(
    (event: React.MouseEvent, node: Node) => postGesture('dblclick', event, node),
    [postGesture],
  );

  const gitFileStatus = useMemo(() => new Map(gitFiles.map((f) => [gitKey(f.path), f.status])), [gitFiles]);
  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (event.shiftKey) {
        return; // Shift + click only changes the selection (React Flow handles it)
      }
      if (overlayMode && onNodeSelect) {
        onNodeSelect(node.id);
      }
      if (!traceMode) {
        onNodeSeen?.(node.id);
        const data = node.data as ArchitectureNodeData;
        const key =
          (event.detail || 1) <= 1
            ? autoSummaryKey({
                kind: data.kind,
                filePath: data.filePath,
                gitStatus: data.filePath ? gitFileStatus.get(gitKey(data.filePath)) : undefined,
                modifier: event.ctrlKey || event.metaKey,
              })
            : undefined;
        if (key && data.filePath && onChangedFileFirstClick?.(node.id, data.filePath, key) && data.expanded) {
          return; // already open: this click shows what changed, it does not collapse the file
        }
      }
      postGesture('click', event, node);
    },
    [overlayMode, onNodeSelect, traceMode, onNodeSeen, postGesture, gitFileStatus, onChangedFileFirstClick],
  );

  // Right-click menu: "Trace imports & exports" (files and symbols) and
  // "Summarize" (files).
  const wrapRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    nodeId: string;
    label: string;
    /** Set when the node can be traced. */
    trace: boolean;
    /** Set when the node can be summarized: a file, or one function / component / class in it. */
    summarize?: { filePath: string; symbol?: { name: string; line?: number } };
  } | null>(null);
  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault();
      const data = node.data as ArchitectureNodeData;
      const trace = !!onNodeTrace && canTrace(data.kind, data.filePath);
      const summarize = summarizeTarget({ id: node.id, kind: data.kind, filePath: data.filePath, line: data.line });
      if (traceMode || (!trace && !summarize)) {
        setMenu(null);
        return;
      }
      const box = wrapRef.current?.getBoundingClientRect();
      setMenu({
        x: event.clientX - (box?.left ?? 0),
        y: event.clientY - (box?.top ?? 0),
        nodeId: node.id,
        label: data.label,
        trace,
        summarize,
      });
    },
    [traceMode, onNodeTrace],
  );
  const closeMenu = useCallback(() => setMenu(null), []);

  // Ctrl/Cmd + A selects every node shown; Esc clears the selection.
  const shownIdsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const action = graphKeyAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        editable:
          !!target &&
          (target.isContentEditable || !!target.closest('input, textarea, select, [contenteditable="true"]')),
      });
      if (!action) {
        return;
      }
      if (action === 'select-all') {
        e.preventDefault(); // not the browser's select-all-text
        setLayoutNodes((ns) => selectNodes(ns, shownIdsRef.current));
      } else {
        setLayoutNodes((ns) => selectNodes(ns, new Set()));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setLayoutNodes]);
  useEffect(() => {
    if (!menu) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenu(null);
      }
    };
    // Any press outside the menu (a node, the toolbar, the panel) closes it.
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.cm-context-menu')) {
        setMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [menu]);
  // The node under the menu left the graph (collapsed elsewhere): drop the menu.
  useEffect(() => {
    if (menu && !layoutNodes.some((n) => n.id === menu.nodeId)) {
      setMenu(null);
    }
  }, [menu, layoutNodes]);

  // Search reveal: the node may arrive in a later patch, so wait for it.
  const handledFocus = useRef(0);
  useEffect(() => {
    if (!focusRequest || handledFocus.current === focusRequest.seq) {
      return;
    }
    if (!layoutNodes.some((n) => n.id === focusRequest.nodeId)) {
      return;
    }
    handledFocus.current = focusRequest.seq;
    void fitView({ nodes: [{ id: focusRequest.nodeId }], padding: 0.4, duration: 300, maxZoom: 1.2 });
  }, [focusRequest, layoutNodes, fitView]);

  // Live-update toast: never moves the camera on its own; "Jump" does.
  const batchIds = useMemo(() => {
    if (!changeBatch) {
      return [];
    }
    const visible = new Set(layoutNodes.map((n) => n.id));
    return [...changeBatch.changes.added, ...changeBatch.changes.modified].filter(
      (id) => visible.has(id),
    );
  }, [changeBatch, layoutNodes]);

  const onJumpToChanges = useCallback(() => {
    if (batchIds.length === 0) {
      return;
    }
    void fitView({
      nodes: batchIds.map((id) => ({ id })),
      padding: 0.3,
      duration: 300,
      maxZoom: 1.2,
    });
  }, [batchIds, fitView]);

  const gitLegend = useMemo(() => gitLegendItems(gitFiles), [gitFiles]);
  const legend = useMemo(
    () => (
      <div className="cm-legend">
        {traceMode && overlayMode ? (
          <>
            <span className="cm-legend-item cm-legend-overlay-observed">observed</span>
            <span className="cm-legend-item cm-legend-overlay-unobserved">unobserved</span>
            <span className="cm-legend-item cm-legend-overlay-runtime">runtime-only</span>
            <span className="cm-legend-item cm-legend-overlay-unresolved">unresolved</span>
          </>
        ) : traceMode ? (
          <>
            <span className="cm-legend-item cm-legend-route">route</span>
            <span className="cm-legend-item cm-legend-calls">static calls</span>
            <span className="cm-legend-item cm-legend-cycle">cycle</span>
            <span className="cm-legend-item cm-legend-external">external</span>
          </>
        ) : (
          <>
            <span className="cm-legend-item cm-legend-hierarchy">hierarchy</span>
            <span className="cm-legend-item cm-legend-contains">contains</span>
            <span className="cm-legend-item cm-legend-calls">calls</span>
            <span className="cm-legend-item cm-legend-imports">imports</span>
            <span className="cm-legend-item cm-legend-dynamic">dynamic</span>
            <span className="cm-legend-item cm-legend-async">async</span>
            <span className="cm-legend-item cm-legend-change-added" title="Created since you opened the graph (click to clear)">
              just added
            </span>
            <span className="cm-legend-item cm-legend-change-modified" title="Changed since you opened the graph (click to clear)">
              just changed
            </span>
            {gitLegend.map((g) => (
              <span key={g.status} className={`cm-legend-item cm-legend-git cm-legend-git-${g.status}`} title="Git status (until committed). A closed folder shows the strongest status inside it; open it to see which files.">
                {g.label}
              </span>
            ))}
          </>
        )}
      </div>
    ),
    [traceMode, overlayMode, gitLegend],
  );

  return (
    <div className="cm-graph-wrap" ref={wrapRef}>
      {legend}
      {menu ? (
        <div
          className="cm-context-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.trace ? (
            <button
              type="button"
              role="menuitem"
              autoFocus
              onClick={() => {
                onNodeTrace?.(menu.nodeId);
                setMenu(null);
              }}
            >
              Trace imports &amp; exports
              <span className="cm-context-menu-sub">{menu.label}</span>
            </button>
          ) : null}
          {menu.summarize ? (
            <button
              type="button"
              role="menuitem"
              autoFocus={!menu.trace}
              onClick={() => {
                postToExtension({ type: 'file:summarize', payload: menu.summarize! });
                setMenu(null);
              }}
            >
              Summarize
              <span className="cm-context-menu-sub">
                {menu.summarize.symbol ? 'What this function does, calls and is used by' : 'Opens a summary panel on the right'}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
      {!traceMode && changeBatch && batchIds.length > 0 ? (
        <div className="cm-live-toast" role="status" aria-live="polite">
          <span className="cm-live-dot" aria-hidden />
          <span>{summarizeChangeBatch(changeBatch.changes)}</span>
          <button type="button" className="cm-btn" onClick={onJumpToChanges}>
            Jump
          </button>
          <button
            type="button"
            className="cm-live-toast-close"
            aria-label="Dismiss"
            onClick={onDismissChangeBatch}
          >
            ×
          </button>
        </div>
      ) : null}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeMouseEnter={onNodeMouseEnter}
        onNodeMouseLeave={onNodeMouseLeave}
        onEdgeMouseEnter={onEdgeMouseEnter}
        onEdgeMouseLeave={onEdgeMouseLeave}
        onNodeDoubleClick={onNodeDoubleClick}
        onNodeClick={onNodeClick}
        onNodeContextMenu={onNodeContextMenu}
        onPaneClick={closeMenu}
        onPaneContextMenu={(e) => {
          e.preventDefault();
          closeMenu();
        }}
        onMoveStart={closeMenu}
        {...GRAPH_SELECTION_PROPS}
        {...dragProps}
        selectionMode={SelectionMode.Partial}
        nodeTypes={nodeTypes}
        fitView={false}
        minZoom={0.05}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
        <MiniMap
          nodeColor={(n) => {
            switch (n.type) {
              case 'workspace':
                return 'var(--cm-workspace)';
              case 'folder':
                return 'var(--cm-folder)';
              case 'function':
                return 'var(--cm-function)';
              case 'component':
                return 'var(--cm-component)';
              case 'class':
                return 'var(--cm-class)';
              case 'interface':
                return 'var(--cm-interface)';
              case 'enum':
                return 'var(--cm-enum)';
              default:
                return 'var(--cm-file)';
            }
          }}
          maskColor="rgba(0,0,0,0.45)"
        />
      </ReactFlow>
    </div>
  );
}

function edgeStyle(
  kind: string,
  asyncFlow: boolean,
  isCycle = false,
): React.CSSProperties | undefined {
  if (isCycle) {
    return { stroke: '#c678dd', strokeWidth: 2, strokeDasharray: '4 4' };
  }
  if (asyncFlow) {
    return { stroke: '#e2a66e', strokeWidth: 2 };
  }
  switch (kind) {
    case 'hierarchy':
      return { stroke: '#8a8a8a', strokeWidth: 2 };
    case 'contains':
      return { stroke: '#6a6a6a', strokeWidth: 1 };
    case 'calls':
      return { stroke: '#5b9bd5', strokeWidth: 2 };
    case 'imports':
      return { stroke: '#9b59b6', strokeDasharray: '6 4', strokeWidth: 1.5 };
    case 'dynamicImport':
      return { stroke: '#f1c40f', strokeDasharray: '2 3', strokeWidth: 1.5 };
    case 'handles':
      return { stroke: '#56b6c2', strokeWidth: 2 };
    case 'servedBy':
      return { stroke: '#6a6a6a', strokeWidth: 1, strokeDasharray: '2 4' };
    case 'exports':
      return { stroke: '#c3e88d', strokeWidth: 1.5 };
    default:
      return undefined;
  }
}

export function ArchitectureGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <ArchitectureGraphInner {...props} />
    </ReactFlowProvider>
  );
}
