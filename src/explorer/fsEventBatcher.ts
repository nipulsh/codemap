import { shouldIgnoreDirectory } from '../scanner/ignore';

export type FsEventType = 'created' | 'changed' | 'deleted';

export interface FsEvent {
  path: string;
  type: FsEventType;
}

export interface BatcherClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: BatcherClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface FsEventBatcherOptions {
  /** Quiet period after the last event before flushing. */
  delayMs?: number;
  /** Upper bound from the first queued event to a flush, so a continuous stream still renders. */
  maxWaitMs?: number;
  onFlush: (events: FsEvent[]) => void;
  isIgnored?: (path: string) => boolean;
  clock?: BatcherClock;
}

/**
 * Combine two events for the same path inside one batch.
 * `undefined` means the path should be dropped (created then deleted).
 */
export function coalesceFsEvent(
  prev: FsEventType | undefined,
  next: FsEventType,
): FsEventType | undefined {
  if (!prev) {
    return next;
  }
  if (prev === 'created') {
    return next === 'deleted' ? undefined : 'created';
  }
  if (prev === 'deleted') {
    // Atomic save (unlink + write / rename over) — the path still exists.
    return next === 'created' || next === 'changed' ? 'changed' : 'deleted';
  }
  // prev === 'changed'
  return next === 'deleted' ? 'deleted' : 'changed';
}

/**
 * Debounces watcher events into batches so an AI agent writing many files
 * produces one graph update instead of N collapse/expand cycles.
 */
export class FsEventBatcher {
  private readonly pending = new Map<string, FsEventType>();
  private readonly delayMs: number;
  private readonly maxWaitMs: number;
  private readonly clock: BatcherClock;
  private timer: unknown;
  private firstAt: number | undefined;
  private disposed = false;

  constructor(private readonly opts: FsEventBatcherOptions) {
    this.delayMs = opts.delayMs ?? 300;
    this.maxWaitMs = opts.maxWaitMs ?? 2000;
    this.clock = opts.clock ?? realClock;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  push(path: string, type: FsEventType): void {
    if (this.disposed || this.opts.isIgnored?.(path)) {
      return;
    }
    const merged = coalesceFsEvent(this.pending.get(path), type);
    if (merged) {
      this.pending.set(path, merged);
    } else {
      this.pending.delete(path);
    }
    if (this.pending.size === 0) {
      this.cancelTimer();
      this.firstAt = undefined;
      return;
    }
    if (this.firstAt === undefined) {
      this.firstAt = this.clock.now();
    }
    this.schedule();
  }

  flush(): void {
    this.cancelTimer();
    this.firstAt = undefined;
    if (this.disposed || this.pending.size === 0) {
      return;
    }
    const events = [...this.pending].map(([path, type]) => ({ path, type }));
    this.pending.clear();
    this.opts.onFlush(events);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    this.pending.clear();
  }

  private schedule(): void {
    this.cancelTimer();
    const elapsed = this.clock.now() - (this.firstAt ?? this.clock.now());
    const wait = Math.max(0, Math.min(this.delayMs, this.maxWaitMs - elapsed));
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

const TEMP_FILE_RE = /(\.swp|\.swx|\.swo|~|\.tmp|\.crswap)$/i;

function slashes(p: string): string {
  let s = p.replace(/\\/g, '/');
  while (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * True when a watcher path should not reach the explorer: outside the
 * workspace, the workspace root itself, inside an ignored directory
 * (node_modules, .git, dist, …) or an editor temp/swap file.
 */
export function isIgnoredFsPath(absPath: string, workspaceRoot: string): boolean {
  const path = slashes(absPath);
  const root = slashes(workspaceRoot);
  const caseInsensitive = /^[a-z]:\//i.test(root) || process.platform === 'win32';
  const cmpPath = caseInsensitive ? path.toLowerCase() : path;
  const cmpRoot = caseInsensitive ? root.toLowerCase() : root;
  if (!cmpPath.startsWith(cmpRoot + '/')) {
    return true;
  }
  const rel = path.slice(root.length + 1);
  const segments = rel.split('/');
  const name = segments[segments.length - 1];
  for (const seg of segments.slice(0, -1)) {
    if (shouldIgnoreDirectory(seg)) {
      return true;
    }
  }
  if (shouldIgnoreDirectory(name)) {
    return true;
  }
  if (TEMP_FILE_RE.test(name) || name === '4913') {
    return true;
  }
  return false;
}
