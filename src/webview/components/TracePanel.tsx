import { useEffect, useRef } from 'react';
import { selectableRows, selectionState, type TraceRow } from '../importTrace';

interface Props {
  /** Label of the traced node (file name or function name). */
  title: string;
  kind: string;
  rows: TraceRow[];
  selected: ReadonlySet<string>;
  /** The workspace search has not answered yet. */
  pending: boolean;
  /** Source files the search looked at. */
  scanned?: number;
  /** The workspace was larger than the search limit. */
  partial?: boolean;
  error?: string;
  onToggle: (key: string) => void;
  onToggleAll: () => void;
  onClose: () => void;
  /** Open the other file in the editor. */
  onOpen: (path: string) => void;
}

/** Right-side list of a node's imports and exports; checked rows show their lines on the graph. */
export function TracePanel({
  title,
  kind,
  rows,
  selected,
  pending,
  scanned,
  partial,
  error,
  onToggle,
  onToggleAll,
  onClose,
  onOpen,
}: Props) {
  const selectable = selectableRows(rows).length;
  const allRef = useRef<HTMLInputElement>(null);
  const state = selectionState(rows, selected);
  useEffect(() => {
    if (allRef.current) {
      allRef.current.indeterminate = state === 'some';
    }
  }, [state]);

  const imports = rows.filter((r) => r.direction === 'imports');
  const exports = rows.filter((r) => r.direction === 'exports');

  return (
    <aside className="cm-trace-panel" aria-label={`Imports and exports of ${title}`}>
      <div className="cm-trace-head">
        <div className="cm-trace-title">
          <span className="cm-trace-kind">{kind}</span>
          <bdi title={title}>{title}</bdi>
        </div>
        <button type="button" className="cm-trace-close" aria-label="Close trace" onClick={onClose}>
          ×
        </button>
      </div>
      {selectable > 0 ? (
        <label className="cm-trace-all">
          <input ref={allRef} type="checkbox" checked={state === 'all'} onChange={onToggleAll} />
          All lines on the graph ({selectable})
        </label>
      ) : null}
      {error ? <p className="cm-trace-error">Search failed: {error}</p> : null}
      <TraceSection heading="Imports" empty={pending ? 'Searching…' : 'No imports'} rows={imports} selected={selected} onToggle={onToggle} onOpen={onOpen} />
      <TraceSection
        heading="Exports (imported by)"
        empty={pending ? 'Searching the workspace…' : 'Nothing in the workspace imports this'}
        rows={exports}
        selected={selected}
        onToggle={onToggle}
        onOpen={onOpen}
      />
      <p className="cm-trace-note">
        {pending
          ? 'Searching every source file in the workspace…'
          : scanned !== undefined
            ? `Searched ${scanned} files${partial ? ' (workspace too large: only the first part)' : ''}. Tick a row to draw its line; rows without a box are not on the graph.`
            : 'Tick a row to draw its line on the graph.'}
      </p>
    </aside>
  );
}

function TraceSection({
  heading,
  empty,
  rows,
  selected,
  onToggle,
  onOpen,
}: {
  heading: string;
  empty: string;
  rows: TraceRow[];
  selected: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onOpen: (path: string) => void;
}) {
  return (
    <section className="cm-trace-section">
      <h3>
        {heading} <span className="cm-trace-count">{rows.length}</span>
      </h3>
      {rows.length === 0 ? <p className="cm-trace-empty">{empty}</p> : null}
      <ul>
        {rows.map((r) => (
          <li key={r.key}>
            <label title={r.otherPath}>
              {r.edgeIds.length > 0 ? (
                <input type="checkbox" checked={selected.has(r.key)} onChange={() => onToggle(r.key)} />
              ) : (
                <span className="cm-trace-nobox" title="Not on the graph: open its folder to draw the line" />
              )}
              <span className="cm-trace-path">
                <bdi>{r.otherLabel}</bdi>
              </span>
              {r.kind === 'dynamicImport' ? <span className="cm-trace-tag">dynamic</span> : null}
              {r.external ? <span className="cm-trace-tag">package</span> : null}
              {r.reExport ? <span className="cm-trace-tag">re-export</span> : null}
            </label>
            {!r.external ? (
              <button type="button" className="cm-trace-open" title="Open in the editor" onClick={() => onOpen(r.otherPath)}>
                open
              </button>
            ) : null}
            {r.names.length > 0 ? <div className="cm-trace-names">{r.names.join(', ')}</div> : null}
            {r.users && r.users.length > 0 ? <div className="cm-trace-users">used by {r.users.join(', ')}</div> : null}
            {r.via ? <div className="cm-trace-via">via {r.via}</div> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
