import { useCallback, useMemo, useState, type ReactNode } from 'react';
import {
  ACCESS_KINDS,
  buildVariableFlow,
  describeVariableCatalog,
  filterVariableCatalog,
  VARIABLE_GROUP_LABELS,
  VARIABLE_GROUPS,
  VARIABLE_KIND_LABELS,
  type AccessKind,
  type VariableFlowLayoutNode,
  type VariableGroup,
} from '../../../shared/variableFlow';
import { useVariableFlow } from '../hooks/useVariableFlow';
import { postToExtension } from '../hooks/useExtensionMessages';
import { VariableFlowGraph } from './VariableFlowGraph';

const LIST_LIMIT = 300;

const ACCESS_LABELS: Record<AccessKind, string> = {
  create: 'Create',
  read: 'Read',
  update: 'Update',
  delete: 'Delete',
};

interface Props {
  /** Sidebar header + "trace by" tabs, owned by RouteTraceView. */
  header: ReactNode;
}

/** Route tracer, "Variables" mode: pick a variable, see where it is created, read, updated and deleted. */
export function VariableTracer({ header }: Props) {
  const { catalog, catalogLoading, catalogError, refreshCatalog, trace, loading, request } = useVariableFlow();
  const [query, setQuery] = useState('');
  const [groups, setGroups] = useState<ReadonlySet<VariableGroup>>(new Set(VARIABLE_GROUPS));
  const [hidden, setHidden] = useState<ReadonlySet<AccessKind>>(new Set());
  const [current, setCurrent] = useState<string>();
  const [selectedId, setSelectedId] = useState<string>();

  const matches = useMemo(
    () => (catalog ? filterVariableCatalog(catalog, query, groups, LIST_LIMIT) : []),
    [catalog, query, groups],
  );
  const status = describeVariableCatalog(catalog, {
    loading: catalogLoading,
    error: catalogError,
    matchCount: matches.length,
    limit: LIST_LIMIT,
  });
  const currentEntry = catalog?.find((e) => e.key === current);

  const pick = useCallback(
    (key: string) => {
      setCurrent(key);
      setSelectedId(undefined);
      request(key);
    },
    [request],
  );

  const shownTrace = trace && current && trace.key === current ? trace : null;
  const layout = useMemo(
    () => (shownTrace && !shownTrace.error ? buildVariableFlow(shownTrace, { hiddenKinds: hidden }) : null),
    [shownTrace, hidden],
  );
  const selected = layout?.nodes.find((n) => n.id === selectedId);

  const toggleGroup = (g: VariableGroup) =>
    setGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) {
        next.delete(g);
      } else {
        next.add(g);
      }
      return next;
    });

  const toggleKind = (k: AccessKind) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(k)) {
        next.delete(k);
      } else {
        next.add(k);
      }
      return next;
    });

  const open = useCallback((filePath: string | undefined, line: number | undefined) => {
    if (filePath) {
      postToExtension({ type: 'node:open', payload: { filePath, line } });
    }
  }, []);
  const onOpen = useCallback((n: VariableFlowLayoutNode) => open(n.filePath, n.line), [open]);
  const onSelect = useCallback((n: VariableFlowLayoutNode) => setSelectedId(n.id), []);

  const totals = useMemo(() => {
    const t: Record<AccessKind, number> = { create: 0, read: 0, update: 0, delete: 0 };
    for (const n of shownTrace?.nodes ?? []) {
      for (const a of n.accesses) {
        t[a.kind] += 1;
      }
    }
    return t;
  }, [shownTrace]);

  return (
    <div className="cm-route-trace">
      <aside className="cm-route-sidebar">
        {header}
        <div className="cm-route-filters">
          <label className="cm-route-filter cm-fn-search">
            Variable
            <input
              type="search"
              placeholder="Search variables, owners, files…"
              value={query}
              maxLength={200}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search variables"
            />
          </label>
        </div>
        <div className="cm-var-groups" role="group" aria-label="Variable kinds">
          {VARIABLE_GROUPS.map((g) => (
            <button
              key={g}
              type="button"
              className={`cm-var-chip${groups.has(g) ? ' cm-var-chip-on' : ''}`}
              aria-pressed={groups.has(g)}
              onClick={() => toggleGroup(g)}
            >
              {VARIABLE_GROUP_LABELS[g]}
            </button>
          ))}
          <button
            type="button"
            className="cm-link-btn cm-var-refresh"
            onClick={refreshCatalog}
            disabled={catalogLoading}
            title="Scan the workspace again"
          >
            ↻ Refresh
          </button>
        </div>
        <p
          className={`cm-fn-count${status.state === 'error' || status.state === 'empty' ? ' cm-fn-count-problem' : ''}`}
          role={status.state === 'error' ? 'alert' : 'status'}
          data-state={status.state}
        >
          {status.message}
        </p>
        <ul className="cm-route-list" role="listbox" aria-label="Variables">
          {matches.map((v) => (
            <li key={v.key}>
              <button
                type="button"
                role="option"
                aria-selected={v.key === current}
                className={`cm-fn-item ${v.key === current ? 'cm-route-item-active' : ''}`}
                onClick={() => pick(v.key)}
                title={`${v.relativePath}:${v.line}`}
              >
                <span className="cm-fn-name">
                  <span className={`cm-var-kind-tag cm-var-group-${v.group}`}>{VARIABLE_KIND_LABELS[v.kind]}</span>{' '}
                  {v.name}
                  {v.owner && !v.name.startsWith(`${v.owner}.`) ? <span className="cm-var-owner"> in {v.owner}</span> : null}
                </span>
                <span className="cm-fn-path">{v.relativePath}</span>
              </button>
            </li>
          ))}
          {catalog && catalog.length > 0 && matches.length === 0 ? (
            <li className="cm-route-empty">No variables match.</li>
          ) : null}
        </ul>
      </aside>

      <section className="cm-route-detail">
        <div className="cm-static-banner" role="note">
          <strong>STATIC ANALYSIS</strong>
          <span>
            Where a variable is created, read, updated and deleted, inferred from source code. The declaration is on
            the left; the value flows right through imports, arguments, props, returns, store actions and requests.
          </span>
        </div>

        {current ? (
          <div className="cm-fn-toolbar">
            <span className="cm-var-title">
              {currentEntry ? (
                <>
                  <strong>{currentEntry.name}</strong> · {VARIABLE_KIND_LABELS[currentEntry.kind]} ·{' '}
                  {currentEntry.relativePath}:{currentEntry.line}
                </>
              ) : null}
            </span>
            <span className="cm-fn-spacer" />
            <span className="cm-var-kinds" role="group" aria-label="Show accesses">
              {ACCESS_KINDS.map((k) => (
                <label key={k} className={`cm-fn-check cm-var-kind-toggle cm-var-kind-${k}`}>
                  <input type="checkbox" checked={!hidden.has(k)} onChange={() => toggleKind(k)} /> {ACCESS_LABELS[k]}{' '}
                  <span className="cm-var-total">{totals[k]}</span>
                </label>
              ))}
            </span>
          </div>
        ) : null}

        {!current ? (
          <div className="cm-empty">Pick a variable on the left to see where its value is created, read, updated and deleted.</div>
        ) : loading && !shownTrace ? (
          <div className="cm-empty" role="status">
            Tracing {currentEntry?.name ?? 'variable'}…
          </div>
        ) : shownTrace?.error ? (
          <div className="cm-empty cm-fn-error" role="alert">
            Could not trace {currentEntry?.name ?? 'this variable'}: {shownTrace.error}
          </div>
        ) : layout && shownTrace ? (
          <>
            {shownTrace.truncated ? (
              <p className="cm-trace-truncated" role="status">
                Trace stops at {shownTrace.maxDepth} hops or {layout.nodes.length} places; some paths are not drawn.
              </p>
            ) : null}
            <div className="cm-fn-legend" aria-hidden>
              <span><i className="cm-var-dot cm-var-kind-create" /> create</span>
              <span><i className="cm-var-dot cm-var-kind-read" /> read</span>
              <span><i className="cm-var-dot cm-var-kind-update" /> update</span>
              <span><i className="cm-var-dot cm-var-kind-delete" /> delete</span>
              <span><i className="cm-var-dot cm-var-role-source" /> ⇣ backend source</span>
              <span><i className="cm-var-dot cm-var-role-route" /> ⇄ API route</span>
              <span>dashed = maybe / conditional</span>
            </div>
            <details className="cm-unresolved-panel">
              <summary>Limits of this trace ({shownTrace.notes.length})</summary>
              <ul>
                {shownTrace.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </details>
            {layout.nodes.length <= 1 ? (
              <p className="cm-fn-note" role="status">
                No other place in the workspace uses this variable.
              </p>
            ) : null}
            <div className="cm-var-body">
              <div className="cm-trace-graph">
                <VariableFlowGraph
                  layout={layout}
                  rootKey={current}
                  selectedId={selectedId}
                  onSelect={onSelect}
                  onOpen={onOpen}
                />
              </div>
              {selected ? (
                <aside className="cm-var-details" aria-label={`Accesses in ${selected.name}`}>
                  <div className="cm-var-details-head">
                    <strong>{selected.name}</strong>
                    <button type="button" className="cm-link-btn" onClick={() => setSelectedId(undefined)} aria-label="Close details">
                      ✕
                    </button>
                  </div>
                  <p className="cm-fn-path">
                    {selected.relativePath}
                    {selected.line !== undefined ? `:${selected.line}` : ''}
                    {selected.alias ? ` · as ${selected.alias}` : ''}
                  </p>
                  {selected.accesses.length === 0 ? (
                    <p className="cm-fn-note">
                      {selected.role === 'route'
                        ? 'Backend route the value is sent to or received from.'
                        : selected.role === 'source'
                          ? 'Where the value comes from (HTTP call or database query).'
                          : 'Nothing visible with the current filters.'}
                    </p>
                  ) : (
                    <ul className="cm-var-access-list">
                      {selected.accesses.map((a, i) => (
                        <li key={`${a.line}:${a.kind}:${i}`}>
                          <button
                            type="button"
                            className="cm-var-access"
                            onClick={() => open(selected.filePath, a.line)}
                            title="Open this line"
                          >
                            <span className={`cm-var-kind-tag cm-var-kind-${a.kind}`}>{a.kind}</span>
                            <span className="cm-var-access-line">:{a.line}</span>
                            {a.path ? <span className="cm-var-access-path">{a.path}</span> : null}
                            {a.conditional ? <span className="cm-var-flag" title="Only on some paths (if / ?: / && …)">if</span> : null}
                            {a.maybe ? <span className="cm-var-flag" title="Static analysis is not sure">?</span> : null}
                            <code className="cm-var-access-text">{a.text}</code>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </aside>
              ) : null}
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
