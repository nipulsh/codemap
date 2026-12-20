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

/**
 * Git status of workspace files (`git:status`), shown as node borders in
 * VS Code's own Git colours. Persistent until committed, unlike the live
 * marks above (which mean "changed since you last looked").
 */
export const GIT_FILE_STATUSES = [
  'untracked',
  'added',
  'modified',
  'staged',
  'renamed',
  'deleted',
  'conflicted',
] as const;
export type GitFileStatus = (typeof GIT_FILE_STATUSES)[number];

/** Most files sent in one `git:status` (a repo without .gitignore can list 100k). */
export const MAX_GIT_FILES = 5000;

export const GitStatusPayloadSchema = z.object({
  /** False: not a Git repository, git not installed, or workspace not trusted. */
  available: z.boolean(),
  files: z
    .array(z.object({ path: z.string().max(4096), status: z.enum(GIT_FILE_STATUSES) }))
    .max(MAX_GIT_FILES),
  truncated: z.boolean().optional(),
});
export type GitStatusPayload = z.infer<typeof GitStatusPayloadSchema>;
export type GitStatusFile = GitStatusPayload['files'][number];

/** Which status a folder shows when its files differ (highest wins). */
const GIT_STATUS_RANK: Record<GitFileStatus, number> = {
  untracked: 1,
  added: 2,
  renamed: 3,
  staged: 4,
  deleted: 5,
  modified: 6,
  conflicted: 7,
};

export function strongerGitStatus(a: GitFileStatus | undefined, b: GitFileStatus): GitFileStatus {
  return !a || GIT_STATUS_RANK[b] > GIT_STATUS_RANK[a] ? b : a;
}

/** Path key for status lookups: `/` separators; Windows paths compared case-insensitively. */
export function gitKey(path: string): string {
  const s = path.replace(/\\/g, '/');
  return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
}

/**
 * Folder colours, like VS Code's error colours: a folder on the graph gets the
 * strongest status below it while it is closed; once open, its children carry
 * the colour, so it keeps one only for changes whose next step down is not on
 * the graph (hidden files). Folders not on the graph and the root get none.
 * `view` holds gitKeys of the file / folder nodes shown and the open folders.
 */
export function folderGitStatuses(
  files: readonly GitStatusFile[],
  workspaceRoot: string,
  view: { shown: ReadonlySet<string>; expanded: ReadonlySet<string> },
): Map<string, GitFileStatus> {
  const root = gitKey(workspaceRoot).replace(/\/$/, '');
  const out = new Map<string, GitFileStatus>();
  for (const f of files) {
    // Walk up from the file: `child` is the next step down toward it.
    let child = gitKey(f.path);
    let dir = child.slice(0, child.lastIndexOf('/'));
    while (dir.length > root.length && dir.startsWith(`${root}/`)) {
      if (view.shown.has(dir) && (!view.expanded.has(dir) || !view.shown.has(child))) {
        out.set(dir, strongerGitStatus(out.get(dir), f.status));
      }
      child = dir;
      dir = dir.slice(0, dir.lastIndexOf('/'));
    }
  }
  return out;
}
