import type { IndexSearchResult, IndexStatusWire } from '../../shared/symbolIndex';
import { MAX_INDEX_QUERY } from '../../shared/symbolIndex';

const CALLABLE = new Set(['Function', 'Component', 'Method']);

const BADGES: Record<string, string> = {
  Function: 'ƒ',
  Component: 'C',
  Class: 'K',
  Method: 'm',
  Interface: 'I',
  Enum: 'E',
  Object: 'O',
  TypeAlias: 'T',
  Variable: 'v',
};

export function kindBadge(kind: string): string {
  return BADGES[kind] ?? '?';
}

/** `getUser(id, opts?)`, `S.save()`, `Store`. */
export function resultLabel(r: Pick<IndexSearchResult, 'qualifiedName' | 'kind' | 'parameters'>): string {
  if (!CALLABLE.has(r.kind)) {
    return r.qualifiedName;
  }
  let params = r.parameters.join(', ');
  if (params.length > 40) {
    params = `${params.slice(0, 38).replace(/,?\s*[^,]*$/, '')}, …`;
  }
  return `${r.qualifiedName}(${params})`;
}

/** Keyboard navigation in the results list (wraps; -1 = nothing selected). */
export function moveSelection(current: number, delta: number, length: number): number {
  if (length <= 0) {
    return -1;
  }
  if (current < 0) {
    return delta > 0 ? 0 : length - 1;
  }
  return (((current + delta) % length) + length) % length;
}

export function shouldQueryIndex(query: string): boolean {
  return query.trim().length > 0 && query.length <= MAX_INDEX_QUERY;
}

export function coverageText(status: IndexStatusWire | null): string {
  if (!status) {
    return '';
  }
  if (!status.available) {
    return `Symbol index unavailable: ${status.reason ?? 'unknown reason'}`;
  }
  if (status.running) {
    return `Indexing… ${status.indexed} of ${status.total} files`;
  }
  return `${status.indexed} files indexed`;
}

export { cleanSummary } from '../../shared/symbolIndex';
