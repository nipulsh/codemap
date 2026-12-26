import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArchitectureGraph } from './components/ArchitectureGraph';
import { RouteTraceView } from './components/RouteTraceView';
import {
  getSavedWebviewState,
  postToExtension,
  setSavedWebviewState,
  useExtensionMessages,
} from './hooks/useExtensionMessages';
import { NODE_SIZES, type NodeSize } from './layout/nodeSizes';
import { EDGE_FILTER_OPTIONS, type EdgeFilter } from './edgeFilter';
import { NodeLegend } from './components/NodeLegend';
import { SymbolSearch } from './components/SymbolSearch';
import { ShortcutsHelp } from './components/ShortcutsHelp';
import { hoverName } from './hoverName';
import { useSymbolIndex } from './hooks/useSymbolIndex';
import { TracePanel } from './components/TracePanel';
import { autoTracePlan, parseSavedView, rememberAutoSeen, savedViewOf, mergeTraceRows, shownImportEdgeIds, toggleAllRows, traceRows, type TraceRefLike } from './importTrace';

const NO_IMPORT_EDGES: ReadonlySet<string> = new Set();

export function App() {
  const {
    snapshot,
    lastPatch,
    fullVersion,
    progress,
    error,
    layoutEngine,
    setLayoutEngine,
    clearLastPatch,
    viewMode,
    setViewMode,
    routeTraceData,
    routeTraceLoading,
    requestRouteTraces,
    runtimeTraces,
    runtimeOverlay,
    runtimeOverlayError,
    refreshRuntimeTraces,
    selectRuntimeTrace,
    clearRuntimeOverlay,
    changeMarks,
    lastChangeBatch,
    markNodeSeen,
    clearChangeMarks,
    dismissChangeBatch,
    gitStatus,
  } = useExtensionMessages();
  const markedCount = changeMarks.size;
  const symbolIndex = useSymbolIndex();

  const [nodeSize, setNodeSize] = useState<NodeSize>('medium');
  const [importFlow, setImportFlow] = useState(true);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const hoveredNode = hoveredNodeId ? snapshot?.nodes.find((n) => n.id === hoveredNodeId) : undefined;
  const hoveredText = hoveredNode ? hoverName(hoveredNode, snapshot?.workspaceRoot) : '';
  const [edgeFilter, setEdgeFilter] = useState<EdgeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const { search: searchIndex } = symbolIndex;
  const onSearchChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      searchIndex(q);
    },
    [searchIndex],
  );

  // Import trace: import lines stay hidden until a node is traced and rows are checked.
  // `auto`: opened by the first click on a changed file — tick every row once the search answers.
  const [trace, setTrace] = useState<{ nodeId: string; selected: ReadonlySet<string>; auto?: boolean } | null>(null);
  const tracedNode = trace ? snapshot?.nodes.find((n) => n.id === trace.nodeId) : undefined;
  // The real imports / importers come from a whole-workspace search in the extension (trace:query).
  const traceRequest = useRef(0);
  const [traceResult, setTraceResult] = useState<TraceResult | null>(null);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as { type?: string; payload?: TraceResult } | undefined;
      if (msg?.type === 'trace:result' && msg.payload && msg.payload.requestId === traceRequest.current) {
        setTraceResult(msg.payload);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  const rows = useMemo(() => {
    if (!tracedNode || !snapshot) {
      return [];
    }
    const graphRows = traceRows(tracedNode, snapshot, snapshot.workspaceRoot);
    const result = traceResult && traceResult.nodeId === tracedNode.id ? traceResult : undefined;
    return mergeTraceRows(graphRows, result, snapshot.workspaceRoot);
  }, [tracedNode, snapshot, traceResult]);
  const shownImportEdges = useMemo(
    () => (trace ? shownImportEdgeIds(rows, trace.selected) : NO_IMPORT_EDGES),
    [trace, rows],
  );
  // The traced node left the graph (its file or folder was closed): close the panel.
  useEffect(() => {
    if (trace && snapshot && !tracedNode) {
      setTrace(null);
    }
  }, [trace, snapshot, tracedNode]);
  const onNodeTrace = useCallback(
    (nodeId: string, auto = false, selected: ReadonlySet<string> = new Set()) => {
      const node = snapshot?.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return;
      }
      setTrace({ nodeId, selected, ...(auto ? { auto: true } : {}) });
      setTraceResult(null);
      traceRequest.current += 1;
      postToExtension({ type: 'trace:query', payload: { nodeId, requestId: traceRequest.current } });
      // A closed file has no import lines yet: open it so its imports are parsed.
      if (node.kind === 'File' && node.filePath && !node.metadata?.expanded) {
        postToExtension({ type: 'file:expand', payload: { path: node.filePath } });
      }
    },
    [snapshot],
  );
  // Auto trace: once the workspace search has answered, tick everything and
  // open the importers that are not on the graph (their arrows need them).
  useEffect(() => {
    if (!trace?.auto || !traceResult || traceResult.nodeId !== trace.nodeId) {
      return;
    }
    const plan = autoTracePlan(rows);
    setTrace({ nodeId: trace.nodeId, selected: plan.selected });
    if (plan.reveal.length) {
      postToExtension({ type: 'files:reveal', payload: { paths: plan.reveal } });
    }
  }, [trace, traceResult, rows]);
  // Kept in VS Code's webview state: opening the Summary panel beside the graph
  // can reload this webview, which would lose the trace and the first-click memory.
  const savedView = useRef(parseSavedView(getSavedWebviewState()));
  const autoSeen = useRef(savedView.current.autoSeen);
  const pendingRestore = useRef(savedView.current.trace);
  useEffect(() => {
    setSavedWebviewState(savedViewOf(trace, autoSeen.current));
  }, [trace]);
  // After a reload: re-open the saved trace once its node is back on the graph
  // (re-queried; an auto trace still ticks everything and reveals importers).
  useEffect(() => {
    const saved = pendingRestore.current;
    if (!saved || !snapshot) {
      return;
    }
    pendingRestore.current = undefined;
    if (snapshot.nodes.some((n) => n.id === saved.nodeId)) {
      onNodeTrace(saved.nodeId, !!saved.auto, new Set(saved.selected));
    }
  }, [snapshot, onNodeTrace]);
  const onChangedFileFirstClick = useCallback(
    (nodeId: string, filePath: string, key: string) => {
      if (autoSeen.current.includes(key)) {
        return false;
      }
      autoSeen.current = rememberAutoSeen(autoSeen.current, key);
      // Save before posting: the summary may reload this webview before React's effects run.
      setSavedWebviewState(savedViewOf({ nodeId, selected: new Set(), auto: true }, autoSeen.current));
      onNodeTrace(nodeId, true);
      postToExtension({ type: 'file:summarize', payload: { filePath } });
      return true;
    },
    [onNodeTrace],
  );
  const onTraceToggle = useCallback((key: string) => {
    setTrace((t) => {
      if (!t) {
        return t;
      }
      const selected = new Set(t.selected);
      if (!selected.delete(key)) {
        selected.add(key);
      }
      return { ...t, selected };
    });
  }, []);
  const onTraceToggleAll = useCallback(() => {
    setTrace((t) => (t ? { ...t, selected: toggleAllRows(rows, t.selected) } : t));
  }, [rows]);
  const onTraceClose = useCallback(() => {
    setTrace(null);
    setTraceResult(null);
    traceRequest.current += 1; // a late answer for the closed trace is ignored
  }, []);
  const onTraceOpen = useCallback((filePath: string) => {
    postToExtension({ type: 'node:open', payload: { filePath } });
  }, []);
  const tracePending = !!tracedNode && (!traceResult || traceResult.nodeId !== tracedNode.id);
  const showTracePanel = viewMode !== 'route-trace' && !!tracedNode;

  const onRefresh = useCallback(() => {
    postToExtension({ type: 'graph:refresh' });
  }, []);

  const onOpenRouteTrace = useCallback(() => {
    requestRouteTraces();
  }, [requestRouteTraces]);

  const onBackToArchitecture = useCallback(() => {
    setViewMode('architecture');
    postToExtension({
      type: 'viewMode:set',
      payload: { mode: 'architecture' },
    });
  }, [setViewMode]);

  return (
    <div className="cm-app">
      <header className="cm-toolbar">
        <div className="cm-brand">CodeMap</div>
        <button type="button" className="cm-btn" onClick={onRefresh}>
          Refresh
        </button>
        <button
          type="button"
          className={`cm-btn ${viewMode === 'route-trace' ? 'cm-btn-active' : 'cm-btn-secondary'}`}
          onClick={onOpenRouteTrace}
          disabled={routeTraceLoading}
        >
          {routeTraceLoading ? 'Loading routes…' : 'Route Trace'}
        </button>
        {viewMode === 'architecture' && markedCount > 0 ? (
          <button
            type="button"
            className="cm-btn cm-btn-secondary cm-btn-live-clear"
            onClick={clearChangeMarks}
            title="Remove the new / modified highlights"
          >
            Clear highlights ({markedCount})
          </button>
        ) : null}
        {viewMode === 'architecture' ? (
          <>
            <div className="cm-size-group" role="group" aria-label="Node size">
              {NODE_SIZES.map((size) => (
                <button
                  key={size}
                  type="button"
                  className={
                    nodeSize === size ? 'cm-btn cm-btn-active' : 'cm-btn cm-btn-secondary'
                  }
                  onClick={() => setNodeSize(size)}
                >
                  {size.charAt(0).toUpperCase() + size.slice(1)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={importFlow ? 'cm-btn cm-btn-active' : 'cm-btn cm-btn-secondary'}
              aria-pressed={importFlow}
              onClick={() => setImportFlow((v) => !v)}
              title="Arrows and moving dashes on import edges, from the exporting file to the importing file"
            >
              Flow
            </button>
            <label className="cm-filter-label">
              Filter
              <select
                className="cm-select"
                value={edgeFilter}
                onChange={(e) => setEdgeFilter(e.target.value as EdgeFilter)}
              >
                {EDGE_FILTER_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <SymbolSearch
              query={searchQuery}
              onQueryChange={onSearchChange}
              results={symbolIndex.results}
              resultsQuery={symbolIndex.resultsQuery}
              status={symbolIndex.status}
              onPick={symbolIndex.reveal}
            />
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              onClick={symbolIndex.clean}
              disabled={symbolIndex.status?.available === false}
              title="Remove old versions and deleted files from the symbol index"
            >
              Clean index
            </button>
            {symbolIndex.cleanMessage ? (
              <span className="cm-index-toast" role="status">{symbolIndex.cleanMessage}</span>
            ) : null}
            <NodeLegend />
          </>
        ) : null}
        {layoutEngine ? (
          <span className="cm-meta">layout: {layoutEngine}</span>
        ) : null}
        {progress ? <span className="cm-progress">{progress}</span> : null}
        <HoverNameSlot text={hoveredText} />
        <ShortcutsHelp />
      </header>

      {error ? <div className="cm-error">{error}</div> : null}

      <main className={showTracePanel ? 'cm-main cm-main-with-panel' : 'cm-main'}>
        {viewMode === 'route-trace' && routeTraceData ? (
          <RouteTraceView
            data={routeTraceData}
            workspaceRoot={snapshot?.workspaceRoot}
            runtimeTraces={runtimeTraces}
            runtimeOverlay={runtimeOverlay}
            runtimeOverlayError={runtimeOverlayError}
            onBackToArchitecture={onBackToArchitecture}
            onRefreshRuntimeTraces={refreshRuntimeTraces}
            onSelectRuntimeTrace={selectRuntimeTrace}
            onClearRuntimeOverlay={clearRuntimeOverlay}
          />
        ) : snapshot ? (
          <ArchitectureGraph
            snapshot={snapshot}
            lastPatch={lastPatch}
            fullVersion={fullVersion}
            onLayoutEngine={setLayoutEngine}
            clearLastPatch={clearLastPatch}
            nodeSize={nodeSize}
            edgeFilter={edgeFilter}
            searchQuery={searchQuery}
            changeMarks={changeMarks}
            gitFiles={gitStatus.files}
            onChangedFileFirstClick={onChangedFileFirstClick}
            changeBatch={lastChangeBatch}
            onNodeSeen={markNodeSeen}
            onDismissChangeBatch={dismissChangeBatch}
            focusRequest={symbolIndex.focusRequest}
            importFlow={importFlow}
            onNodeHover={setHoveredNodeId}
            shownImportEdgeIds={shownImportEdges}
            onNodeTrace={onNodeTrace}
            tracedNodeId={showTracePanel ? trace?.nodeId : null}
          />
        ) : (
          <div className="cm-empty">
            {progress ?? 'Waiting for workspace…'}
          </div>
        )}
        {showTracePanel && tracedNode ? (
          <TracePanel
            title={tracedNode.label}
            kind={tracedNode.kind}
            rows={rows}
            selected={trace!.selected}
            pending={tracePending}
            scanned={traceResult?.scanned}
            partial={traceResult?.partial}
            error={traceResult?.error}
            onToggle={onTraceToggle}
            onToggleAll={onTraceToggleAll}
            onClose={onTraceClose}
            onOpen={onTraceOpen}
          />
        ) : null}
      </main>
    </div>
  );
}

/**
 * Toolbar slot with the full name of the node under the pointer. Always
 * rendered (empty when nothing is hovered) so the toolbar never jumps; long
 * paths are cut at the start so the name itself stays visible.
 */
function HoverNameSlot({ text }: { text: string }) {
  return (
    <span className="cm-hover-name" title={text || undefined}>
      {text ? <bdi>{text}</bdi> : null}
    </span>
  );
}

interface TraceResult {
  requestId: number;
  nodeId: string;
  imports: TraceRefLike[];
  importedBy: TraceRefLike[];
  scanned: number;
  partial: boolean;
  error?: string;
}
