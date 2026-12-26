/**
 * Git status of the workspace for node borders (`git:status`), read with the
 * `git` CLI: no library, no shell. Only in trusted workspaces, and never with
 * the repo's fsmonitor hook (repo config must not be able to run a program).
 */
import { execFile } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { shouldIgnoreDirectory } from '../scanner/ignore';
import { normalizePath, toPosix } from '../utils/path';
import {
  gitKey,
  MAX_GIT_FILES,
  type GitFileStatus,
  type GitStatusFile,
  type GitStatusPayload,
} from '../../shared/liveChanges';
import type { FileChanges } from '../summary/types';

/** Largest HEAD version read for "what changed" (bigger files get line ranges only). */
const MAX_OLD_TEXT = 2 * 1024 * 1024;

/** Repo-relative entry from `git status --porcelain=v1 -z`. */
export interface GitEntry {
  path: string;
  status: GitFileStatus;
  origPath?: string;
}

/** Runs `git <args>` in `cwd`, resolves stdout. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

/** Prepended to every git call: no fsmonitor hook, no lock taken on the index, raw UTF-8 names. */
/**
 * Files under the repo top level to watch for status changes made outside VS
 * Code. A commit does not always rewrite the index and HEAD only names the
 * branch, so the reflog (logs/HEAD, appended on every commit / checkout /
 * reset) and branch refs are watched too.
 */
export const GIT_WATCH_GLOB = '.git/{index,HEAD,MERGE_HEAD,packed-refs,logs/HEAD,refs/heads/**}';

// --literal-pathspecs: a path such as app/[id]/page.tsx is that file, not a glob.
export const SAFE_GIT_ARGS = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false'];

export const runGit: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });

function classify(x: string, y: string): GitFileStatus | undefined {
  if (x === '?' && y === '?') {
    return 'untracked';
  }
  if (x === '!') {
    return undefined;
  }
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    return 'conflicted';
  }
  if (x === 'D' || y === 'D') {
    return 'deleted';
  }
  if (x === 'A') {
    return 'added';
  }
  if (y === 'M' || y === 'T') {
    return 'modified';
  }
  if (x === 'M' || x === 'T') {
    return 'staged';
  }
  return undefined;
}

/** Parse `git status --porcelain=v1 -z` (NUL-separated; renames carry the old path next). */
export function parseGitPorcelain(out: string): GitEntry[] {
  const parts = out.split('\0');
  const entries: GitEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4 || e[2] !== ' ') {
      continue;
    }
    const x = e[0]!;
    const y = e[1]!;
    const path = e.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = parts[++i];
      entries.push(
        x === 'C' || y === 'C'
          ? { path, status: 'added' }
          : { path, status: 'renamed', ...(origPath ? { origPath } : {}) },
      );
      continue;
    }
    const status = classify(x, y);
    if (status) {
      entries.push({ path, status });
    }
  }
  return entries;
}

/**
 * Repo-relative entries → absolute workspace paths. `prefix` is the workspace
 * folder relative to the repo top level ('' when they are the same). Files
 * outside the workspace or under ignored folders (node_modules, dist, …) are
 * dropped; at most MAX_GIT_FILES are kept.
 */
export function toWorkspaceFiles(
  entries: readonly GitEntry[],
  prefix: string,
  workspaceRoot: string,
): { files: GitStatusFile[]; truncated: boolean } {
  const root = workspaceRoot.replace(/\/$/, '');
  const pre = prefix ? `${gitKey(prefix)}/` : '';
  const files: GitStatusFile[] = [];
  let truncated = false;
  for (const e of entries) {
    if (pre && !gitKey(e.path).startsWith(pre)) {
      continue;
    }
    const rest = e.path.slice(pre.length);
    const dirs = rest.split('/').slice(0, -1);
    if (dirs.some((d) => shouldIgnoreDirectory(d))) {
      continue;
    }
    if (files.length >= MAX_GIT_FILES) {
      truncated = true;
      break;
    }
    files.push({ path: `${root}/${rest}`, status: e.status });
  }
  return { files, truncated };
}

/**
 * Changed line ranges on the new side of `git diff -U0`, 1-based inclusive.
 * A pure deletion (`+c,0`) marks line c (the line it follows), at least 1.
 */
export function parseDiffRanges(diff: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) {
      const at = Math.max(1, start);
      out.push([at, at]);
    } else {
      out.push([start, start + count - 1]);
    }
  }
  return out;
}

export interface GitStatusOptions {
  run?: GitRunner;
  /** VS Code workspace trust; git is never run while this is false. */
  isTrusted?: () => boolean;
  /** Debounce for requestRefresh (ms). */
  delayMs?: number;
  /** Called after a debounced refresh when the result changed (and the first time). */
  onChange?: (payload: GitStatusPayload) => void;
  /**
   * Called once, the first time the repository top level is found — also when
   * the folder becomes a repo after opening (`git init`), so `.git` can be watched.
   */
  onRepoFound?: (top: string) => void;
}

const UNAVAILABLE: GitStatusPayload = { available: false, files: [] };

export class GitStatusService {
  private readonly root: string;
  private readonly run: GitRunner;
  private top: string | undefined;
  private statuses = new Map<string, GitFileStatus>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading: Promise<GitStatusPayload> | undefined;
  private again = false;
  private last: string | undefined;
  private disposed = false;
  private repoReported = false;

  constructor(workspaceRoot: string, private readonly opts: GitStatusOptions = {}) {
    this.root = normalizePath(workspaceRoot).replace(/\/$/, '');
    this.run = opts.run ?? runGit;
  }

  /** Run git with the safe flags. */
  git(args: string[]): Promise<string> {
    return this.run([...SAFE_GIT_ARGS, ...args], this.root);
  }

  /** Repository top level, or undefined (not a repo / git missing). Re-checked until found. */
  async topLevel(): Promise<string | undefined> {
    if (this.top) {
      return this.top;
    }
    try {
      // Git expands Windows 8.3 paths. Keep the spelling used by the editor
      // and graph by walking up from the workspace using Git's relative depth.
      const out = await this.git(['rev-parse', '--show-toplevel', '--show-cdup']);
      const [top, up] = out.split(/\r?\n/);
      if (top) {
        this.top = up !== undefined && /^(?:\.\.\/)*$/.test(up)
          ? normalizePath(resolve(this.root, up))
          : normalizePath(top);
      }
    } catch {
      this.top = undefined;
    }
    if (this.top && !this.repoReported) {
      this.repoReported = true;
      try {
        this.opts.onRepoFound?.(this.top);
      } catch {
        // A failing listener must not break status reads.
      }
    }
    return this.top;
  }

  /** Read the status now. Never throws. */
  async read(): Promise<GitStatusPayload> {
    if (this.opts.isTrusted && !this.opts.isTrusted()) {
      this.statuses = new Map();
      return UNAVAILABLE;
    }
    const top = await this.topLevel();
    if (!top) {
      this.statuses = new Map();
      return UNAVAILABLE;
    }
    const prefix = toPosix(relative(top, this.root));
    if (prefix.startsWith('..')) {
      this.statuses = new Map();
      return UNAVAILABLE;
    }
    try {
      const out = await this.git(['status', '--porcelain=v1', '-z', '-uall']);
      const { files, truncated } = toWorkspaceFiles(parseGitPorcelain(out), prefix, this.root);
      this.statuses = new Map(files.map((f) => [gitKey(f.path), f.status]));
      return truncated ? { available: true, files, truncated } : { available: true, files };
    } catch {
      this.statuses = new Map();
      return UNAVAILABLE;
    }
  }

  /**
   * Git change of one file for its summary: status, changed line ranges and
   * the HEAD version (modified / staged / renamed / conflicted). Undefined:
   * clean, outside the repo, not trusted, or git failed. Diffs run without
   * external diff tools or textconv filters (repo config cannot run a program).
   */
  async fileChanges(path: string): Promise<FileChanges | undefined> {
    if (this.opts.isTrusted && !this.opts.isTrusted()) {
      return undefined;
    }
    const top = await this.topLevel();
    if (!top) {
      return undefined;
    }
    const file = normalizePath(path);
    const fromRoot = toPosix(relative(this.root, file));
    if (!fromRoot || fromRoot.startsWith('..') || toPosix(relative(top, file)).startsWith('..')) {
      return undefined;
    }
    try {
      const [entry] = parseGitPorcelain(await this.git(['status', '--porcelain=v1', '-z', '-uall', '--', fromRoot]));
      if (!entry) {
        return undefined;
      }
      if (entry.status === 'untracked' || entry.status === 'added' || entry.status === 'deleted') {
        return { status: entry.status };
      }
      const diff = await this.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', 'HEAD', '--', fromRoot]);
      const changes: FileChanges = { status: entry.status, changedLines: parseDiffRanges(diff) };
      try {
        const old = await this.git(['cat-file', '-p', `HEAD:${entry.origPath ?? entry.path}`]);
        if (old.length <= MAX_OLD_TEXT) {
          changes.oldText = old;
        }
      } catch {
        // Not in HEAD (e.g. first commit pending): ranges only.
      }
      return changes;
    } catch {
      return undefined;
    }
  }

  /** Status of one file from the last read. */
  statusOf(path: string): GitFileStatus | undefined {
    return this.statuses.get(gitKey(normalizePath(path)));
  }

  /** Debounced read; bursts (an agent writing 50 files, a commit) become one git call. */
  requestRefresh(): void {
    if (this.disposed) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refreshNow();
    }, this.opts.delayMs ?? 400);
  }

  /** Read now (queued behind a running read) and report a changed result. */
  async refreshNow(): Promise<GitStatusPayload> {
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = this.read();
    try {
      const payload = await this.reading;
      const json = JSON.stringify(payload);
      if (!this.disposed && json !== this.last) {
        this.last = json;
        this.opts.onChange?.(payload);
      }
      return payload;
    } finally {
      this.reading = undefined;
      if (this.again && !this.disposed) {
        this.again = false;
        this.requestRefresh();
      }
    }
  }

  /** Forget the last reported result, so the next refresh reports even if unchanged (webview reload). */
  resetReported(): void {
    this.last = undefined;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
