import { lstat, readFile, realpath } from 'node:fs/promises';
import { hashContent } from '../utils/hash';
import { normalizePath } from '../utils/path';
import { MAX_INDEXED_FILE_BYTES, type BackgroundIndexer } from './BackgroundIndexer';
import type { IndexService } from './IndexService';

interface Stamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  hash: string;
}

export function needsVerification(previous: Stamp | undefined, next: Stamp): boolean {
  return !previous || previous.hash !== next.hash || previous.size !== next.size ||
    previous.mtimeMs !== next.mtimeMs || previous.ctimeMs !== next.ctimeMs;
}

/** One timer per live explorer. A slow pass never queues another behind it. */
export class AutoIndexClean {
  private readonly abort = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly check: (signal: AbortSignal) => Promise<void>) {
    this.timer = setInterval(() => void this.tick(), 30_000);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.running || this.abort.signal.aborted) { return; }
    this.running = true;
    try {
      await this.check(this.abort.signal);
    } catch {
      // A disconnected workspace can become available again on the next tick.
    } finally {
      this.running = false;
    }
  }

  dispose(): void {
    clearInterval(this.timer);
    this.abort.abort();
  }
}

export function startAutoClean(root: string, index: IndexService, indexer: BackgroundIndexer, onComplete: () => void) {
  let verified = new Map<string, Stamp>();
  return new AutoIndexClean(async signal => {
    if (!index.available) { return; }
    await indexer.idle();
    if (signal.aborted) { return; }
    const physicalRoot = normalizePath(await realpath(root));
    const next = new Map<string, Stamp>();
    const missing = new Set<string>();
    const rows = index.indexedFiles();
    // Bound concurrent disk reads. Only changed content needs a worker parse.
    for (let i = 0; i < rows.length; i += 8) {
      if (signal.aborted) { return; }
      await Promise.all(rows.slice(i, i + 8).map(async ({ path, symbolsHash }) => {
        if (!path.startsWith(root + '/')) { return; }
        try {
          const stat = await lstat(path);
          if (!stat.isFile()) { return; }
          const { size, mtimeMs, ctimeMs } = stat;
          const stamp = { size, mtimeMs, ctimeMs, hash: symbolsHash };
          if (!needsVerification(verified.get(path), stamp)) {
            next.set(path, stamp);
            return;
          }
          if (size > MAX_INDEXED_FILE_BYTES || !normalizePath(await realpath(path)).startsWith(physicalRoot + '/')) {
            return;
          }
          const hash = hashContent(await readFile(path, { signal }));
          if (signal.aborted) { return; }
          if (hash === symbolsHash) {
            next.set(path, stamp);
          } else {
            indexer.enqueue(path);
          }
        } catch (error) {
          // Permission and transient I/O errors are not evidence of deletion.
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') { missing.add(path); }
        }
      }));
    }
    await indexer.idle();
    if (normalizePath(await realpath(root)) !== physicalRoot || signal.aborted) { return; }
    verified = next;
    index.compact(missing);
    onComplete();
  });
}
