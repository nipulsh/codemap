import { useState, type KeyboardEvent } from 'react';
import type { IndexSearchResult, IndexStatusWire } from '../../../shared/symbolIndex';
import { coverageText, kindBadge, moveSelection, resultLabel } from '../symbolSearch';

interface Props {
  query: string;
  onQueryChange: (q: string) => void;
  results: IndexSearchResult[];
  resultsQuery: string;
  status: IndexStatusWire | null;
  onPick: (r: IndexSearchResult) => void;
}

/**
 * Toolbar search: typing highlights matching nodes on the canvas and lists
 * matching symbols from the whole-workspace index; picking one reveals it in
 * the graph and opens it in the editor.
 */
export function SymbolSearch({ query, onQueryChange, results, resultsQuery, status, onPick }: Props) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(-1);
  const showList = open && query.trim().length > 0;
  const stale = resultsQuery !== query;

  const pick = (r: IndexSearchResult | undefined) => {
    if (!r) {
      return;
    }
    onPick(r);
    setOpen(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      setSelected((s) => moveSelection(s, e.key === 'ArrowDown' ? 1 : -1, results.length));
    } else if (e.key === 'Enter') {
      pick(results[selected >= 0 ? selected : 0]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div className="cm-symsearch">
      <label className="cm-search-label">
        Search
        <input
          type="search"
          className="cm-search-input"
          value={query}
          placeholder="Function, class, file…"
          maxLength={200}
          role="combobox"
          aria-expanded={showList}
          aria-controls="cm-symsearch-list"
          aria-autocomplete="list"
          onChange={(e) => {
            onQueryChange(e.currentTarget.value);
            setSelected(-1);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={onKeyDown}
        />
        {query ? (
          <button type="button" className="cm-search-clear" aria-label="Clear search" onClick={() => onQueryChange('')}>
            ×
          </button>
        ) : null}
      </label>
      {showList ? (
        <div className="cm-symsearch-panel">
          <ul id="cm-symsearch-list" role="listbox" className="cm-symsearch-list">
            {results.length === 0 ? (
              <li className="cm-symsearch-empty">{stale ? 'Searching…' : 'No symbols found'}</li>
            ) : (
              results.map((r, i) => (
                <li
                  key={r.key}
                  role="option"
                  aria-selected={i === selected}
                  className={`cm-symsearch-item${i === selected ? ' cm-symsearch-item-active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(r);
                  }}
                  onMouseEnter={() => setSelected(i)}
                  title={`${r.kind} · ${r.relativePath}:${r.line}`}
                >
                  <span className={`cm-symsearch-badge cm-symsearch-kind-${r.kind}`}>{kindBadge(r.kind)}</span>
                  <span className="cm-symsearch-label">{resultLabel(r)}</span>
                  <span className="cm-symsearch-path">
                    {r.relativePath}:{r.line}
                  </span>
                </li>
              ))
            )}
          </ul>
          <div className="cm-symsearch-footer">{coverageText(status)}</div>
        </div>
      ) : null}
    </div>
  );
}
