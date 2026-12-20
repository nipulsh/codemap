import {
  folderGitStatuses,
  gitKey,
  type ChangeMark,
  type ChangeMarks,
  GIT_FILE_STATUSES,
  type GitFileStatus,
  type GitStatusFile,
  type LiveChanges,
} from '../../shared/liveChanges';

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

export const GIT_STATUS_LABEL: Record<GitFileStatus, string> = {
  untracked: 'new (untracked)',
  added: 'added (staged)',
  modified: 'modified',
  staged: 'staged change',
  renamed: 'renamed',
  deleted: 'deleted',
  conflicted: 'conflict',
};

/** Legend entries for the Git statuses on screen, in a fixed order. */
export function gitLegendItems(files: readonly GitStatusFile[]): { status: GitFileStatus; label: string }[] {
  const present = new Set(files.map((f) => f.status));
  return GIT_FILE_STATUSES.filter((s) => present.has(s)).map((status) => ({ status, label: GIT_STATUS_LABEL[status] }));
}

/**
 * Append Git status border classes (`cm-git cm-git-<status>`). Every changed
 * file on the graph shows its own status. A closed folder (`cm-git-dir`,
 * dashed) shows the strongest status below it; an open one only for changes
 * the graph does not show under it (hidden files), like VS Code's error
 * colours. Symbols and the workspace root are not decorated. Returns the
 * input array when nothing applies.
 */
export function applyGitStatusClasses<
  T extends { id: string; className?: string; data: Record<string, unknown> },
>(nodes: T[], files: readonly GitStatusFile[], workspaceRoot: string | undefined): T[] {
  if (files.length === 0 || !workspaceRoot) {
    return nodes;
  }
  const fileStatus = new Map(files.map((f) => [gitKey(f.path), f.status]));
  // What the graph shows: open folders pass their colour to visible children (like VS Code's error colours).
  const shown = new Set<string>();
  const expanded = new Set<string>();
  for (const n of nodes) {
    const path = n.data.filePath;
    if (typeof path === 'string' && (n.data.kind === 'File' || n.data.kind === 'Folder')) {
      shown.add(gitKey(path));
      if (n.data.kind === 'Folder' && n.data.expanded === true) {
        expanded.add(gitKey(path));
      }
    }
  }
  const folderStatus = folderGitStatuses(files, workspaceRoot, { shown, expanded });
  let touched = false;
  const out = nodes.map((node) => {
    const kind = node.data.kind;
    const path = node.data.filePath;
    if (typeof path !== 'string' || (kind !== 'File' && kind !== 'Folder')) {
      return node;
    }
    const status = kind === 'File' ? fileStatus.get(gitKey(path)) : folderStatus.get(gitKey(path));
    if (!status) {
      return node;
    }
    touched = true;
    const cls = kind === 'File' ? `cm-git cm-git-${status}` : `cm-git cm-git-dir cm-git-${status}`;
    return { ...node, className: node.className ? `${node.className} ${cls}` : cls };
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
