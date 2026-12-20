import type { DiskCache } from '../cache/diskCache';
import { normalizePath } from '../utils/path';
import type { SymbolIndex } from './SymbolIndex';

/**
 * Parse cache backed by the symbol index database (`files.parse_json`).
 * Replaces the old one-JSON-file-per-entry cache in ~/.codemap/cache.
 * Freshness is decided by content hash in FileCache, so there is no TTL.
 */
export class SqliteParseStore implements DiskCache {
  constructor(private readonly index: SymbolIndex) {}

  async load(): Promise<void> {
    // Rows are read on demand.
  }

  async save(): Promise<void> {
    // Every write is committed immediately.
  }

  async get<T = unknown>(absolutePath: string): Promise<T | undefined> {
    return this.index.getParse(normalizePath(absolutePath))?.data as T | undefined;
  }

  async set<T = unknown>(absolutePath: string, data: T): Promise<void> {
    const d = data as { contentHash?: unknown; mtimeMs?: unknown };
    this.index.putParse(
      normalizePath(absolutePath),
      typeof d.contentHash === 'string' ? d.contentHash : '',
      typeof d.mtimeMs === 'number' ? d.mtimeMs : 0,
      data,
    );
  }

  async invalidate(absolutePath: string): Promise<void> {
    this.index.invalidateParse(normalizePath(absolutePath));
  }

  async clear(): Promise<void> {
    this.index.clearParseCache();
  }
}
