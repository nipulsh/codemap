import { z } from 'zod';

/**
 * Live-update change marks: which graph nodes were created or modified by
 * file-system changes since the user last looked at them.
 *
 * The extension host computes a `LiveChanges` batch per debounced FS burst
 * (`graph:changes`); the webview folds batches into a `ChangeMarks` map and
 * renders `added` with a neon-green border and `modified` with amber.
 * A mark lasts until the node is clicked, removed, or "Clear" is pressed.
 */
export const LiveChangesSchema = z.object({
  added: z.array(z.string()).default([]),
  modified: z.array(z.string()).default([]),
});
export type LiveChanges = z.infer<typeof LiveChangesSchema>;

export type ChangeMark = 'added' | 'modified';
export type ChangeMarks = ReadonlyMap<string, ChangeMark>;

export const EMPTY_LIVE_CHANGES: LiveChanges = { added: [], modified: [] };

export function isEmptyLiveChanges(c: LiveChanges): boolean {
  return c.added.length === 0 && c.modified.length === 0;
}

/** Fold a batch into existing marks. `added` always wins over `modified`. */
export function mergeChangeMarks(
  marks: ChangeMarks,
  changes: LiveChanges,
): Map<string, ChangeMark> {
  const next = new Map(marks);
  for (const id of changes.modified) {
    if (!next.has(id)) {
      next.set(id, 'modified');
    }
  }
  for (const id of changes.added) {
    next.set(id, 'added');
  }
  return next;
}

/** Drop marks whose nodes are gone. Returns the same instance if unchanged. */
export function pruneChangeMarks<M extends ChangeMarks>(
  marks: M,
  liveIds: ReadonlySet<string>,
): M | Map<string, ChangeMark> {
  let stale = false;
  for (const id of marks.keys()) {
    if (!liveIds.has(id)) {
      stale = true;
      break;
    }
  }
  if (!stale) {
    return marks;
  }
  const next = new Map<string, ChangeMark>();
  for (const [id, mark] of marks) {
    if (liveIds.has(id)) {
      next.set(id, mark);
    }
  }
  return next;
}

export function removeChangeMarks(
  marks: ChangeMarks,
  ids: Iterable<string>,
): Map<string, ChangeMark> {
  const next = new Map(marks);
  for (const id of ids) {
    next.delete(id);
  }
  return next;
}

/** Clear one node's mark. Returns the same instance if it had none. */
export function clearChangeMark<M extends ChangeMarks>(
  marks: M,
  id: string,
): M | Map<string, ChangeMark> {
  if (!marks.has(id)) {
    return marks;
  }
  return removeChangeMarks(marks, [id]);
}

export function countChangeMarks(marks: ChangeMarks): {
  added: number;
  modified: number;
} {
  let added = 0;
  let modified = 0;
  for (const m of marks.values()) {
    if (m === 'added') {
      added++;
    } else {
      modified++;
    }
  }
  return { added, modified };
}
