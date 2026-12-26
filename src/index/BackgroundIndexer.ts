import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import { isSourceFile, shouldIgnoreDirectory, shouldIgnoreFile } from '../scanner/ignore';
import { normalizePath, toPosix } from '../utils/path';

export interface IndexerStatus {
  indexed: number;
  total: number;
  running: boolean;
}

export interface IndexerDeps {
  listSourceFiles(signal: AbortSignal): Promise<string[]>;
  /** False when the index already matches the file (cheap: mtime check first). */
  needsIndex(path: string): Promise<boolean>;
  /** Parse at low priority and record into the index + parse cache. */
  parseChunk(paths: string[]): Promise<void>;
  /** True while user work or a live-update batch is running. */
  isBusy(): boolean;
  onStatus(status: IndexerStatus): void;
  chunkSize?: number;
  /** Pause between chunks so the extension host stays responsive. */
  pauseMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Files above this size (bundles, generated code) are skipped by idle indexing. */
export const MAX_INDEXED_FILE_BYTES = 512 * 1024;

const MINIFIED_RE = /\.min\.[cm]?js$/i;

/**
 * Recursive source-file listing with CodeMap's ignore rules; never follows
 * links. Skips minified and oversized files (they are noise for search and
 * slow to parse); a file the user expands is still indexed.
 */
export async function listSourceFiles(
  root: string,
  signal?: AbortSignal,
  maxBytes = MAX_INDEXED_FILE_BYTES,
): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    if (signal?.aborted) {
      return [];
    }
    const dir = stack.pop()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = normalizePath(join(dir, e.name));
      if (e.isDirectory()) {
        if (!shouldIgnoreDirectory(e.name)) {
          stack.push(full);
        }
      } else if (
        e.isFile() &&
        isSourceFile(e.name) &&
        !MINIFIED_RE.test(e.name) &&
        !shouldIgnoreFile(toPosix(relative(root, full)))
      ) {
        try {
          if ((await fs.stat(full)).size <= maxBytes) {
            out.push(full);
          }
        } catch {
          // vanished
        }
      }
    }
  }
  return out;
}

/**
 * Idle, low-priority indexing of the whole workspace so search can find
 * symbols in files the user never expanded. One chunk in flight at a time
 * (so it occupies at most one parse worker), paused while the user is busy.
 */
export class BackgroundIndexer {
  private readonly abort = new AbortController();
  private readonly pending: string[] = [];
  private readonly pendingSet = new Set<string>();
  private running: Promise<void> | undefined;
  private indexed = 0;
  private total = 0;
  private readonly chunkSize: number;
  private readonly pauseMs: number;

  constructor(private readonly deps: IndexerDeps) {
    this.chunkSize = deps.chunkSize ?? 8;
    this.pauseMs = deps.pauseMs ?? 20;
  }

  status(): IndexerStatus {
    return { indexed: this.indexed, total: this.total, running: !!this.running };
  }

  /** Full pass over the workspace. Calling it again while running joins the same pass. */
  start(): Promise<void> {
    if (!this.running) {
      this.running = this.fullPass().finally(() => {
        this.running = undefined;
        this.report();
        if (this.pending.length > 0 && !this.abort.signal.aborted) {
          void this.drain();
        }
      });
    }
    return this.running;
  }

  /** Re-index one file (created/changed while the panel is open). */
  enqueue(path: string): void {
    if (this.abort.signal.aborted || this.pendingSet.has(path)) {
      return;
    }
    this.pendingSet.add(path);
    this.pending.push(path);
    if (!this.running) {
      void this.drain();
    }
  }

  /** Resolves when no pass or queued work is running. */
  async idle(): Promise<void> {
    while (!this.abort.signal.aborted && (this.running || this.pending.length > 0)) {
      await (this.running ?? sleep(5));
    }
  }

  cancel(): void {
    this.abort.abort();
  }

  private drain(): Promise<void> {
    if (!this.running) {
      // Defer a tick so enqueues made together (one FS batch) are deduplicated.
      this.running = sleep(0).then(() => this.processQueue()).finally(() => {
        this.running = undefined;
        this.report();
      });
    }
    return this.running;
  }

  private async fullPass(): Promise<void> {
    const files = await this.deps.listSourceFiles(this.abort.signal);
    this.total = files.length;
    this.indexed = 0;
    for (const f of files) {
      if (this.abort.signal.aborted) {
        return;
      }
      if (await this.deps.needsIndex(f)) {
        if (!this.pendingSet.has(f)) {
          this.pendingSet.add(f);
          this.pending.push(f);
        }
      } else {
        this.indexed++;
      }
    }
    this.report();
    await this.processQueue();
  }

  private async processQueue(): Promise<void> {
    while (this.pending.length > 0) {
      if (this.abort.signal.aborted) {
        return;
      }
      while (this.deps.isBusy()) {
        if (this.abort.signal.aborted) {
          return;
        }
        await sleep(Math.max(this.pauseMs, 10));
      }
      const chunk = this.pending.splice(0, this.chunkSize);
      for (const p of chunk) {
        this.pendingSet.delete(p);
      }
      try {
        await this.deps.parseChunk(chunk);
        this.indexed = Math.min(this.total || Number.MAX_SAFE_INTEGER, this.indexed + chunk.length);
      } catch {
        // Skip this chunk; the next pass (or a file event) retries it.
      }
      this.report(true);
      if (this.pauseMs > 0) {
        await sleep(this.pauseMs);
      }
    }
  }

  private report(running = false): void {
    this.deps.onStatus({ indexed: this.indexed, total: this.total, running: running || !!this.running });
  }
}
