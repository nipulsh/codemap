import { isSourceFile } from '../scanner/ignore';
import type { WorkerPool } from '../parser/workerPool';
import type { FileCache } from '../cache/fileCache';
import type { TsConfigInfo } from '../scanner/types';
import type { FileParseResult } from '../parser/types';
import { fileMtimeMs, hashContent } from '../utils/hash';
import { readFileSync } from 'node:fs';
import { normalizePath, toPosix } from '../utils/path';
import { relative } from 'node:path';
import { basename } from 'node:path';

/**
 * Low-priority background parsing of files after a folder expands.
 * Never posts graph patches — only fills FileCache.
 */
export class BackgroundPrefetch {
  private readonly queued = new Set<string>();
  private cancelled = false;

  constructor(
    private readonly pool: WorkerPool,
    private readonly fileCache: FileCache,
    private readonly getTsconfigs: () => TsConfigInfo[],
    private readonly workspaceRoot: string,
    /** Called after each file is cached (the explorer records it in the symbol index). */
    private readonly onParsed?: (path: string, hash: string, mtimeMs: number, result: FileParseResult) => void,
  ) {}

  async enqueueFiles(absolutePaths: string[]): Promise<void> {
    const sourceFiles = absolutePaths.filter((p) =>
      isSourceFile(basename(p)),
    );
    if (sourceFiles.length === 0) {
      return;
    }

    const toParse = await Promise.all(sourceFiles.map(async (p) => {
      const norm = normalizePath(p);
      const queued = this.queued.has(norm);
      const cached = await this.fileCache.hasAsync(norm);
      if (queued || cached) {
        return null;
      }
      this.queued.add(norm);
      return p;
    })).then(arr => arr.filter((p): p is string => p !== null));

    if (toParse.length === 0) {
      return;
    }

    void this.run(toParse);
  }

  private async run(paths: string[]): Promise<void> {
    if (this.cancelled) {
      return;
    }

    // Batch in small chunks so user expands stay responsive
    const chunkSize = 8;
    for (let i = 0; i < paths.length; i += chunkSize) {
      if (this.cancelled) {
        return;
      }
      const chunk = paths.slice(i, i + chunkSize);
      // Hash and parse the SAME bytes: re-reading after the parse lets a write
      // in between store old symbols under the new hash (stale live updates).
      const hashByPath = new Map<string, string>();
      const files: Array<{ absolutePath: string; content: string }> = [];
      for (const absolutePath of chunk) {
        try {
          const buf = readFileSync(absolutePath);
          hashByPath.set(normalizePath(absolutePath), hashContent(buf));
          files.push({
            absolutePath,
            content: buf.toString('utf8').replace(/^\uFEFF/, ''),
          });
        } catch {
          this.queued.delete(normalizePath(absolutePath));
        }
      }
      if (files.length === 0) {
        continue;
      }
      try {
        const results = await this.pool.parseFiles({
          workspaceRoot: this.workspaceRoot,
          files,
          tsconfigs: this.getTsconfigs(),
          priority: 'low',
        });

        for (const r of results) {
          const path = normalizePath(r.filePath);
          this.queued.delete(path);
          const hash = hashByPath.get(path);
          const hasCached = await this.fileCache.hasAsync(path);
          if (hasCached || !hash) {
            continue;
          }
          try {
            const mtimeMs = fileMtimeMs(path);
            await this.fileCache.setAsync({
              absolutePath: path,
              relativePath: toPosix(relative(this.workspaceRoot, path)),
              contentHash: hash,
              mtimeMs,
              imports: r.imports,
              exports: r.exports,
              symbols: r.symbols ?? [],
              declarations: r.declarations,
              dependencyPaths: r.dependencyPaths,
              bindingUses: r.bindingUses,
              dynamicImportPaths: r.dynamicImportPaths,
              parseError: r.error,
            });
            this.onParsed?.(path, hash, mtimeMs, r);
          } catch {
            // file may have been deleted
          }
        }
      } catch {
        for (const p of chunk) {
          this.queued.delete(normalizePath(p));
        }
      }
    }
  }

  cancel(): void {
    this.cancelled = true;
  }
}
