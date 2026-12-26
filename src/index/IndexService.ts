import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { DiskCache } from '../cache/diskCache';
import type { Declaration } from '../parser/extractDeclarations';
import type { CalleeRef } from '../parser/types';
import { SqliteParseStore } from './SqliteParseStore';
import { loadSqlite, SymbolIndex, type CleanResult, type IndexStats, type SymbolRecord } from './SymbolIndex';

export const INDEX_DB_FILE = 'codemap-index.sqlite';

export interface IndexCleanResult extends CleanResult {
  /** Existing files whose mtime differs from the indexed one: re-index them. */
  changedFiles: string[];
}

export interface IndexServiceOptions {
  /** Called once, on the first failure after opening. */
  onError?: (message: string) => void;
  maxVersions?: number;
}

const EMPTY_CLEAN: IndexCleanResult = { removedHistory: 0, removedMissingFiles: 0, removedRecords: 0, changedFiles: [] };

/**
 * The extension's handle on the symbol index. Never throws: if SQLite is
 * missing or the database fails, the index goes quiet and graph exploration
 * carries on without it.
 */
export class IndexService {
  private failed = false;

  private constructor(
    private index: SymbolIndex | undefined,
    readonly unavailableReason: string | undefined,
    private readonly options: IndexServiceOptions = {},
  ) {}

  /** `storageDir`: VS Code workspace storage; undefined → in-memory (no persistence). */
  static open(storageDir: string | undefined, options: IndexServiceOptions = {}): IndexService {
    if (!loadSqlite()) {
      return IndexService.disabled('node:sqlite is not available (needs VS Code 1.101+ / Node 22.13+)');
    }
    try {
      const index = SymbolIndex.open(storageDir ? join(storageDir, INDEX_DB_FILE) : ':memory:', {
        maxVersions: options.maxVersions,
      });
      return new IndexService(index, undefined, options);
    } catch (err) {
      return IndexService.disabled(`could not open the symbol index: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  static disabled(reason: string): IndexService {
    return new IndexService(undefined, reason);
  }

  get available(): boolean {
    return !!this.index && !this.failed;
  }

  private run<T>(fallback: T, fn: (index: SymbolIndex) => T): T {
    if (!this.index || this.failed) {
      return fallback;
    }
    try {
      return fn(this.index);
    } catch (err) {
      this.failed = true;
      this.options.onError?.(`Symbol index disabled: ${err instanceof Error ? err.message : String(err)}`);
      return fallback;
    }
  }

  /** Parse cache backed by the same database, or undefined (memory-only cache). */
  parseStore(): DiskCache | undefined {
    return this.index && !this.failed ? new SqliteParseStore(this.index) : undefined;
  }

  record(filePath: string, contentHash: string, declarations: Declaration[] | undefined, mtimeMs?: number): void {
    if (!declarations) {
      return;
    }
    this.run(undefined, (i) => i.syncFile(filePath, contentHash, declarations, mtimeMs));
  }

  markPathDeleted(path: string): void {
    this.run(0, (i) => i.markPathDeleted(path));
  }

  search(query: string, options?: { limit?: number; kinds?: string[] }): SymbolRecord[] {
    return this.run([], (i) => i.search(query, options));
  }

  findInFile(filePath: string, qualifiedName: string, kind?: string): SymbolRecord | undefined {
    return this.run(undefined, (i) => i.findInFile(filePath, qualifiedName, kind));
  }

  getFile(path: string): { path: string; symbolsHash?: string; mtimeMs?: number } | undefined {
    return this.run(undefined, (i) => i.getFile(path));
  }

  getCallees(symbolId: string): CalleeRef[] | undefined {
    return this.run(undefined, (i) => i.getCallees(symbolId));
  }

  setCallees(symbolId: string, callees: CalleeRef[]): void {
    this.run(undefined, (i) => i.setCallees(symbolId, callees));
  }

  stats(): IndexStats {
    return this.run({ files: 0, active: 0, stale: 0, deleted: 0 }, (i) => i.stats());
  }

  /**
   * Remove history and records of deleted files; report files whose mtime
   * changed since indexing (`mtimeOf` → undefined when unknown).
   */
  clean(fileExists: (path: string) => boolean, mtimeOf: (path: string) => number | undefined): IndexCleanResult {
    return this.run(EMPTY_CLEAN, (i) => {
      const base = i.clean(fileExists);
      const changedFiles = i
        .indexedFiles()
        .filter((f) => {
          const m = mtimeOf(f.path);
          return m !== undefined && m !== f.mtimeMs;
        })
        .map((f) => f.path);
      return { ...base, changedFiles };
    });
  }

  indexedFiles(): ReturnType<SymbolIndex['indexedFiles']> {
    return this.run([], i => i.indexedFiles());
  }

  /** Recheck only missing candidates in case an editor replaced a file mid-scan. */
  compact(missing: ReadonlySet<string>): void {
    this.run(undefined, i => {
      i.clean(path => {
        if (!missing.has(path)) { return true; }
        try {
          return !!lstatSync(path, { throwIfNoEntry: false });
        } catch {
          return true;
        }
      });
    });
  }

  close(): void {
    this.index?.close();
    this.index = undefined;
  }
}
