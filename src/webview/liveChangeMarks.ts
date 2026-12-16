import type { ChangeMark, ChangeMarks, LiveChanges } from '../../shared/liveChanges';

/** CSS classes for live-update marks (see liveChanges.css). */
export const CHANGE_MARK_CLASS: Record<ChangeMark, string> = {
  added: 'cm-change-added',
  modified: 'cm-change-modified',
};

/**
 * Append the change-mark class to marked React Flow nodes. Returns the input
 * array (and untouched node objects) when nothing applies, so memoized
 * renders don't churn.
 */
export function applyChangeMarkClasses<T extends { id: string; className?: string }>(
  nodes: T[],
  marks: ChangeMarks,
): T[] {
  if (marks.size === 0) {
    return nodes;
  }
  let touched = false;
  const out = nodes.map((node) => {
    const mark = marks.get(node.id);
    if (!mark) {
      return node;
    }
    touched = true;
    const cls = CHANGE_MARK_CLASS[mark];
    return {
      ...node,
      className: node.className ? `${node.className} ${cls}` : cls,
    };
  });
  return touched ? out : nodes;
}

/**
 * Which nodes need a fresh incremental position and which positions are
 * stale. Uses the whole snapshot, not only the last patch, so several patches
 * landing in one React batch never leave nodes stacked at (0, 0).
 */
export function planIncrementalLayout(
  positions: ReadonlyMap<string, unknown>,
  snapshotNodeIds: Iterable<string>,
): { newIds: Set<string>; staleIds: string[] } {
  const live = new Set(snapshotNodeIds);
  const newIds = new Set<string>();
  for (const id of live) {
    if (!positions.has(id)) {
      newIds.add(id);
    }
  }
  const staleIds: string[] = [];
  for (const id of positions.keys()) {
    if (!live.has(id)) {
      staleIds.push(id);
    }
  }
  return { newIds, staleIds };
}

export function summarizeChangeBatch(changes: LiveChanges): string {
  const parts: string[] = [];
  if (changes.added.length) {
    parts.push(`${changes.added.length} new`);
  }
  if (changes.modified.length) {
    parts.push(`${changes.modified.length} modified`);
  }
  return parts.join(' · ');
}
