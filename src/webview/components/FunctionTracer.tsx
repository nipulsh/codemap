import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { FunctionCatalogEntryWire } from '../../../shared/routeTrace';
import { UNRESOLVED_REASON_LABELS } from '../../../shared/routeTrace';
import {
  buildFunctionFlow,
  describeFunctionCatalog,
  expandAllIds,
  filterFunctionCatalog,
  type FunctionFlowNode,
} from '../../../shared/functionFlow';
import { useFunctionFlow } from '../hooks/useFunctionFlow';
import { postToExtension } from '../hooks/useExtensionMessages';
import { flowHistoryBack, flowHistoryPush, flowTruncationMessage } from '../functionFlowState';
import { FunctionFlowGraph } from './FunctionFlowGraph';

const LIST_LIMIT = 200;

const NO_FUNCTIONS: FunctionCatalogEntryWire[] = [];

interface Props {
  /** Undefined when the host is older than this view and sent no list. */
  functions: FunctionCatalogEntryWire[] | undefined;
  workspaceRoot?: string;
  /** Sidebar header + "trace by" tabs, owned by RouteTraceView. */
  header: ReactNode;
}

function splitKey(key: string): { filePath: string; functionName: string } {
  const at = key.lastIndexOf('#');
  return { filePath: key.slice(0, at), functionName: key.slice(at + 1) };
}

function keyOf(filePath: string, functionName: string): string {
  return `${filePath.replace(/\\/g, '/')}#${functionName}`;
}

function nameOf(key: string): string {
  return splitKey(key).functionName;
}

/** Route tracer, "by function" mode: pick a function, see its call flow. */
export function FunctionTracer({ functions: catalog, workspaceRoot, header }: Props) {
  const functions = catalog ?? NO_FUNCTIONS;
  const { trace, loading, request } = useFunctionFlow();
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // Methods on values and globals (items.map, new Map) swamp real code; opt-in.
  // Imported components, classes and package functions always show.
  const [showExternal, setShowExternal] = useState(false);

  const current = history[history.length - 1];
  const matches = useMemo(
    () => filterFunctionCatalog(functions, query, LIST_LIMIT),
    [functions, query],
  );
  const status = describeFunctionCatalog(catalog, {
    matchCount: matches.length,
    limit: LIST_LIMIT,
    workspaceRoot,
  });
  const statusIsProblem = status.state === 'host-outdated' || status.state === 'empty';

  const goTo = useCallback(
    (filePath: string, functionName: string) => {
      const key = keyOf(filePath, functionName);
      setHistory((h) => flowHistoryPush(h, key));
      setExpanded(new Set());
      request(filePath, functionName);
    },
    [request],
  );

  const jumpTo = useCallback(
    (index: number) => {
      const key = history[index];
      if (!key || index === history.length - 1) {
        return;
      }
      setHistory(history.slice(0, index + 1));
      setExpanded(new Set());
      const { filePath, functionName } = splitKey(key);
      request(filePath, functionName);
    },
    [history, request],
  );

  const back = useCallback(() => {
    const { history: next, current: key } = flowHistoryBack(history);
    if (!key || key === current) {
      return;
    }
    setHistory(next);
    setExpanded(new Set());
    const { filePath, functionName } = splitKey(key);
    request(filePath, functionName);
  }, [history, current, request]);

  // Only draw the trace that belongs to the current root (ignore a stale one
  // still on screen while the next request is in flight).
  const shownTrace = trace && current && trace.key === current ? trace : null;

  const layout = useMemo(
    () =>
      shownTrace
        ? buildFunctionFlow(shownTrace, { workspaceRoot, expanded, showExternal })
        : null,
    [shownTrace, workspaceRoot, expanded, showExternal],
  );

  const onToggle = useCallback((node: FunctionFlowNode) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(node.id)) {
        // Collapse the branch and everything opened inside it.
        for (const id of prev) {
          if (id === node.id || id.startsWith(`${node.id}>`)) {
            next.delete(id);
          }
        }
      } else {
        next.add(node.id);
      }
      return next;
    });
  }, []);

  const onOpen = useCallback((node: FunctionFlowNode) => {
    postToExtension({
      type: 'node:open',
      payload: { filePath: node.filePath, line: node.line },
    });
  }, []);

  const expandAll = useCallback(() => {
    if (shownTrace) {
      setExpanded(expandAllIds(shownTrace, { workspaceRoot, showExternal }));
    }
  }, [shownTrace, workspaceRoot, showExternal]);

  const root = layout?.nodes.find((n) => n.id === layout.rootId);

  return (
    <div className="cm-route-trace">
      <aside className="cm-route-sidebar">
        {header}
        <div className="cm-route-filters">
          <label className="cm-route-filter cm-fn-search">
            Function
            <input
              type="search"
              placeholder="Search functions…"
              value={query}
              maxLength={200}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search functions"
            />
          </label>
        </div>
        <p
          className={`cm-fn-count${statusIsProblem ? ' cm-fn-count-problem' : ''}`}
          role={status.state === 'host-outdated' ? 'alert' : 'status'}
          data-state={status.state}
        >
          {status.message}
        </p>
        <ul className="cm-route-list" role="listbox" aria-label="Functions">
          {matches.map((fn) => (
            <li key={fn.key}>
              <button
                type="button"
                role="option"
                aria-selected={fn.key === current}
                className={`cm-fn-item ${fn.key === current ? 'cm-route-item-active' : ''}`}
                onClick={() => goTo(fn.filePath, fn.name)}
                title={`${fn.relativePath}:${fn.line}`}
              >
                <span className="cm-fn-name">
                  <span className="cm-node-icon" aria-hidden>
                    ƒ
                  </span>{' '}
                  {fn.name}
                </span>
                <span className="cm-fn-path">{fn.relativePath}</span>
              </button>
            </li>
          ))}
          {functions.length > 0 && matches.length === 0 ? (
            <li className="cm-route-empty">No functions match.</li>
          ) : null}
        </ul>
      </aside>

      <section className="cm-route-detail">
        <div className="cm-static-banner" role="note">
          <strong>STATIC ANALYSIS</strong>
          <span>
            Function flow is inferred from source code. Main flow runs left to right;
            utilities, components, classes, packages and side calls branch downward.
          </span>
        </div>

        {history.length > 0 ? (
          <div className="cm-fn-toolbar">
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              onClick={back}
              disabled={history.length <= 1}
              title="Back to the previous function"
            >
              ← Back
            </button>
            <nav className="cm-fn-breadcrumb" aria-label="Function trail">
              {history.map((key, i) => (
                <span key={`${key}:${i}`}>
                  {i > 0 ? <span className="cm-fn-crumb-sep"> › </span> : null}
                  <button
                    type="button"
                    className="cm-link-btn"
                    aria-current={i === history.length - 1 ? 'page' : undefined}
                    onClick={() => jumpTo(i)}
                  >
                    {nameOf(key)}
                  </button>
                </span>
              ))}
            </nav>
            <span className="cm-fn-spacer" />
            <label className="cm-fn-check">
              <input
                type="checkbox"
                checked={showExternal}
                onChange={(e) => setShowExternal(e.target.checked)}
              />{' '}
              <span title="Method calls on values (items.map, router.push) and globals (new Map). Imported components, classes and package functions always show.">
                Other calls
              </span>
            </label>
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              onClick={expandAll}
              disabled={!layout}
            >
              Expand all
            </button>
            <button
              type="button"
              className="cm-btn cm-btn-secondary"
              onClick={() => setExpanded(new Set())}
              disabled={expanded.size === 0}
            >
              Collapse all
            </button>
          </div>
        ) : null}

        {history.length > 0 ? (
          <div className="cm-fn-legend" aria-hidden>
            <span>
              <i className="cm-fn-legend-next" /> main flow
            </span>
            <span>
              <i className="cm-fn-legend-uses" /> uses (branch)
            </span>
            <span>
              <b className="cm-flow-badge">util</b> utility folder
            </span>
            <span>
              <b className="cm-flow-badge">lib</b> package / library · <code>&lt;X&gt;</code> component · <code>new X</code> class
            </span>
            <span>
              <b className="cm-flow-badge">+N</b> collapsed calls
            </span>
          </div>
        ) : null}

        {!current ? (
          <div className="cm-empty">Pick a function on the left to see its flow.</div>
        ) : loading && !shownTrace ? (
          <div className="cm-empty" role="status">
            Tracing {nameOf(current)}…
          </div>
        ) : shownTrace?.error ? (
          <div className="cm-empty cm-fn-error" role="alert">
            Could not trace {nameOf(current)}: {shownTrace.error}
          </div>
        ) : layout && root ? (
          <>
            {shownTrace && (shownTrace.truncated || layout.truncated) ? (
              <p className="cm-trace-truncated" role="status">
                {flowTruncationMessage({
                  layoutTruncated: layout.truncated,
                  maxDepth: shownTrace.maxDepth,
                })}
              </p>
            ) : null}
            {shownTrace && shownTrace.unresolved.length > 0 ? (
              <details className="cm-unresolved-panel">
                <summary>Unresolved calls ({shownTrace.unresolved.length})</summary>
                <ul>
                  {shownTrace.unresolved.map((u, i) => (
                    <li key={`${u.fromNodeId}:${u.displayName}:${i}`}>
                      <span className="cm-unresolved-icon" aria-hidden>
                        ⚠
                      </span>
                      {UNRESOLVED_REASON_LABELS[u.reason]}: {u.displayName}
                      {u.line !== undefined ? ` (line ${u.line})` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {layout.nodes.length === 1 ? (
              <p className="cm-fn-note" role="status">
                {root.name} makes no calls CodeMap can follow.
              </p>
            ) : null}
            <div className="cm-trace-graph">
              <FunctionFlowGraph
                layout={layout}
                rootKey={current}
                onToggle={onToggle}
                onOpen={onOpen}
              />
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
