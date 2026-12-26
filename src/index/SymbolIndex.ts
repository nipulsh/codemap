import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Declaration } from '../parser/extractDeclarations';
import type { CalleeRef } from '../parser/types';

export type SymbolStatus = 'active' | 'stale' | 'deleted';

export interface SymbolRecord {
  /** Row id of this version. */
  id: string;
  /** Stable identity across versions: file path + kind + qualified name. */
  key: string;
  name: string;
  qualifiedName: string;
  kind: string;
  parameters: string[];
  filePath: string;
  line: number;
  exported: boolean;
  defaultExport: boolean;
  hash: string;
  status: SymbolStatus;
  version: number;
  updatedAt: number;
}

export interface SyncResult {
  added: number;
  modified: number;
  /** Same definition, new line/flags: updated in place. */
  moved: number;
  deleted: number;
  /** Content hash unchanged since the last sync: nothing done. */
  skipped: boolean;
}

export interface CleanResult {
  /** Stale + deleted versions removed. */
  removedHistory: number;
  /** Files that no longer exist on disk. */
  removedMissingFiles: number;
  /** Active records removed because their file is gone. */
  removedRecords: number;
}

export interface IndexStats {
  files: number;
  active: number;
  stale: number;
  deleted: number;
}

export interface SymbolIndexOptions {
  /** Versions kept per symbol (active included). Default 20. */
  maxVersions?: number;
  now?: () => number;
  /** Use the FTS5 substring index when available (default true; false = scan, for tests). */
  fts?: boolean;
}

type SqliteModule = typeof import('node:sqlite');

/** `node:sqlite` if this runtime has it (VS Code ≥ 1.101 / Node ≥ 22.13), else undefined. */
export function loadSqlite(): SqliteModule | undefined {
  try {
    const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = getBuiltin?.('node:sqlite') as SqliteModule | undefined;
    return mod?.DatabaseSync ? mod : undefined;
  } catch {
    return undefined;
  }
}

const SCHEMA_VERSION = '2';

/**
 * Substring search index over active symbols (trigram tokenizer). Kept in
 * sync by triggers, so every write path (sync, delete, clean) is covered.
 */
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS symbol_fts USING fts5(qualified_name, tokenize = 'trigram');
CREATE TRIGGER IF NOT EXISTS symbols_fts_insert AFTER INSERT ON symbols WHEN new.status = 'active' BEGIN
  INSERT INTO symbol_fts (rowid, qualified_name) VALUES (new.id, new.qualified_name);
END;
CREATE TRIGGER IF NOT EXISTS symbols_fts_deactivate AFTER UPDATE OF status ON symbols
  WHEN old.status = 'active' AND new.status != 'active' BEGIN
  DELETE FROM symbol_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS symbols_fts_delete AFTER DELETE ON symbols WHEN old.status = 'active' BEGIN
  DELETE FROM symbol_fts WHERE rowid = old.id;
END;
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  symbols_hash TEXT,
  parse_hash TEXT,
  mtime_ms REAL,
  parse_json TEXT,
  indexed_at INTEGER
);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol_key TEXT NOT NULL,
  file_path TEXT NOT NULL,
  name TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  parameters TEXT NOT NULL,
  line INTEGER NOT NULL,
  exported INTEGER NOT NULL,
  default_export INTEGER NOT NULL DEFAULT 0,
  hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'stale', 'deleted')),
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS symbols_one_active ON symbols (symbol_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS symbols_active_name ON symbols (name COLLATE NOCASE) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS symbols_file ON symbols (file_path, status);
CREATE INDEX IF NOT EXISTS symbols_key_version ON symbols (symbol_key, version);
CREATE TABLE IF NOT EXISTS callees (
  symbol_id INTEGER PRIMARY KEY REFERENCES symbols (id) ON DELETE CASCADE,
  callees_json TEXT NOT NULL
);
`;

interface Row {
  id: number | bigint;
  symbol_key: string;
  file_path: string;
  name: string;
  qualified_name: string;
  kind: string;
  parameters: string;
  line: number;
  exported: number;
  default_export: number;
  hash: string;
  status: SymbolStatus;
  version: number;
  updated_at: number;
}

function toRecord(r: Row): SymbolRecord {
  let parameters: string[] = [];
  try {
    parameters = JSON.parse(r.parameters) as string[];
  } catch {
    parameters = [];
  }
  return {
    id: String(r.id),
    key: r.symbol_key,
    name: r.name,
    qualifiedName: r.qualified_name,
    kind: r.kind,
    parameters,
    filePath: r.file_path,
    line: r.line,
    exported: !!r.exported,
    defaultExport: !!r.default_export,
    hash: r.hash,
    status: r.status,
    version: r.version,
    updatedAt: r.updated_at,
  };
}

export function symbolKey(filePath: string, kind: string, qualifiedName: string): string {
  return `${filePath}#${kind}:${qualifiedName}`;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Persistent, versioned symbol index (SQLite). One active record per symbol;
 * changed definitions leave stale versions behind, removed ones become
 * deleted, until `clean()`. Also stores the file parse cache.
 */
export class SymbolIndex {
  private readonly maxVersions: number;
  private readonly now: () => number;
  private readonly stmts = new Map<string, StatementSync>();

  private constructor(
    private readonly db: DatabaseSync,
    options: SymbolIndexOptions,
    /** False if this SQLite build lacks FTS5 trigram: search falls back to a scan. */
    private readonly fts: boolean,
  ) {
    this.maxVersions = Math.max(1, options.maxVersions ?? 20);
    this.now = options.now ?? Date.now;
  }

  /** Throws if `node:sqlite` is unavailable; see `loadSqlite()`. */
  static open(dbPath: string, options: SymbolIndexOptions = {}): SymbolIndex {
    const sqlite = loadSqlite();
    if (!sqlite) {
      throw new Error('node:sqlite is not available in this runtime');
    }
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    try {
      return SymbolIndex.init(new sqlite.DatabaseSync(dbPath), options);
    } catch (err) {
      if (dbPath === ':memory:') {
        throw err;
      }
      // Corrupt or foreign file: move it (and its WAL) aside and start fresh.
      const stamp = Date.now();
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) {
          renameSync(dbPath + suffix, `${dbPath}.corrupt-${stamp}${suffix}`);
        }
      }
      return SymbolIndex.init(new sqlite.DatabaseSync(dbPath), options);
    }
  }

  private static init(db: DatabaseSync, options: SymbolIndexOptions): SymbolIndex {
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;');
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      db.exec(SCHEMA);
      let fts = options.fts !== false;
      if (fts) {
        try {
          db.exec(FTS_SCHEMA);
        } catch {
          fts = false;
        }
      }
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema') as { value: string } | undefined;
      if (fts && row?.value !== SCHEMA_VERSION) {
        // Rebuild the substring index from active rows (new or older databases).
        db.exec(`DELETE FROM symbol_fts;
          INSERT INTO symbol_fts (rowid, qualified_name) SELECT id, qualified_name FROM symbols WHERE status = 'active';`);
      }
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
        'schema',
        SCHEMA_VERSION,
      );
      return new SymbolIndex(db, options, fts);
    } catch (err) {
      try {
        db.close();
      } catch {
        // already unusable
      }
      throw err;
    }
  }

  close(): void {
    this.stmts.clear();
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  private st(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Test hook. */
  unsafeExec(sql: string): void {
    this.db.exec(sql);
  }

  // ── symbols ──────────────────────────────────────────────────────────────

  /**
   * Bring a file's records in line with its current declarations.
   * `contentHash` is the file's content hash; an unchanged hash is a no-op.
   */
  syncFile(filePath: string, contentHash: string, declarations: Declaration[], mtimeMs?: number): SyncResult {
    const result: SyncResult = { added: 0, modified: 0, moved: 0, deleted: 0, skipped: false };
    const file = this.st('SELECT symbols_hash FROM files WHERE path = ?').get(filePath) as
      | { symbols_hash: string | null }
      | undefined;
    if (file?.symbols_hash === contentHash) {
      if (mtimeMs !== undefined) {
        this.st('UPDATE files SET mtime_ms = ? WHERE path = ?').run(mtimeMs, filePath);
      }
      result.skipped = true;
      return result;
    }

    const now = this.now();
    this.tx(() => {
      const active = new Map<string, Row>();
      for (const r of this.st("SELECT * FROM symbols WHERE file_path = ? AND status = 'active'").all(filePath) as unknown as Row[]) {
        active.set(r.symbol_key, r);
      }
      const seen = new Set<string>();
      for (const d of declarations) {
        const key = symbolKey(filePath, d.kind, d.qualifiedName);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        const params = JSON.stringify(d.parameters);
        const prev = active.get(key);
        if (prev && prev.hash === d.hash) {
          if (
            prev.line !== d.line ||
            !!prev.exported !== d.exported ||
            !!prev.default_export !== !!d.defaultExport ||
            prev.parameters !== params ||
            prev.name !== d.name
          ) {
            this.st(
              'UPDATE symbols SET line = ?, exported = ?, default_export = ?, parameters = ?, name = ?, updated_at = ? WHERE id = ?',
            ).run(d.line, d.exported ? 1 : 0, d.defaultExport ? 1 : 0, params, d.name, now, prev.id);
            if (prev.line !== d.line) {
              this.st('DELETE FROM callees WHERE symbol_id = ?').run(prev.id);
            }
            result.moved++;
          }
          continue;
        }
        let version = 1;
        if (prev) {
          this.st("UPDATE symbols SET status = 'stale', updated_at = ? WHERE id = ?").run(now, prev.id);
          version = prev.version + 1;
          result.modified++;
        } else {
          const max = this.st('SELECT MAX(version) AS v FROM symbols WHERE symbol_key = ?').get(key) as { v: number | null };
          version = (max.v ?? 0) + 1;
          result.added++;
        }
        this.st(
          `INSERT INTO symbols (symbol_key, file_path, name, qualified_name, kind, parameters, line, exported, default_export, hash, status, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        ).run(key, filePath, d.name, d.qualifiedName, d.kind, params, d.line, d.exported ? 1 : 0, d.defaultExport ? 1 : 0, d.hash, version, now);
        this.pruneHistory(key);
      }
      for (const [key, prev] of active) {
        if (!seen.has(key)) {
          this.st("UPDATE symbols SET status = 'deleted', updated_at = ? WHERE id = ?").run(now, prev.id);
          result.deleted++;
        }
      }
      this.st(
        `INSERT INTO files (path, symbols_hash, mtime_ms, indexed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (path) DO UPDATE SET symbols_hash = excluded.symbols_hash,
           mtime_ms = COALESCE(excluded.mtime_ms, files.mtime_ms), indexed_at = excluded.indexed_at`,
      ).run(filePath, contentHash, mtimeMs ?? null, now);
    });
    return result;
  }

  private pruneHistory(key: string): void {
    this.st(
      `DELETE FROM symbols WHERE symbol_key = ? AND status != 'active' AND id NOT IN (
         SELECT id FROM symbols WHERE symbol_key = ? ORDER BY version DESC LIMIT ?)`,
    ).run(key, key, this.maxVersions);
  }

  /** Mark every active record under a file or folder deleted; drop file rows. */
  markPathDeleted(path: string): number {
    const prefix = `${escapeLike(path)}/%`;
    const now = this.now();
    return this.tx(() => {
      const r = this.st(
        `UPDATE symbols SET status = 'deleted', updated_at = ?
         WHERE status = 'active' AND (file_path = ? OR file_path LIKE ? ESCAPE '\\')`,
      ).run(now, path, prefix);
      this.st(`DELETE FROM files WHERE path = ? OR path LIKE ? ESCAPE '\\'`).run(path, prefix);
      return Number(r.changes);
    });
  }

  findInFile(filePath: string, qualifiedName: string, kind?: string): SymbolRecord | undefined {
    const rows = this.st(
      "SELECT * FROM symbols WHERE file_path = ? AND qualified_name = ? AND status = 'active' ORDER BY kind",
    ).all(filePath, qualifiedName) as unknown as Row[];
    const row = kind ? rows.find((r) => r.kind === kind) : rows[0];
    return row ? toRecord(row) : undefined;
  }

  activeInFile(filePath: string): SymbolRecord[] {
    return (this.st("SELECT * FROM symbols WHERE file_path = ? AND status = 'active' ORDER BY line").all(filePath) as unknown as Row[]).map(toRecord);
  }

  /** All versions of one symbol, newest first. */
  history(filePath: string, qualifiedName: string, kind?: string): SymbolRecord[] {
    const rows = this.st(
      'SELECT * FROM symbols WHERE file_path = ? AND qualified_name = ? ORDER BY version DESC',
    ).all(filePath, qualifiedName) as unknown as Row[];
    return rows.filter((r) => !kind || r.kind === kind).map(toRecord);
  }

  /**
   * Active records only, ranked exact → prefix → substring. Queries of 3+
   * characters match anywhere in the qualified name (trigram index); shorter
   * ones match name / qualified-name prefixes.
   */
  search(query: string, options: { limit?: number; kinds?: string[] } = {}): SymbolRecord[] {
    const q = query.trim();
    if (!q) {
      return [];
    }
    const limit = Math.min(Math.max(1, options.limit ?? 50), 500);
    const esc = escapeLike(q);
    const kinds = options.kinds?.length ? options.kinds : undefined;
    const kindFilter = kinds ? `AND s.kind IN (${kinds.map(() => '?').join(', ')})` : '';
    const order = `ORDER BY CASE
             WHEN s.name = ? COLLATE NOCASE OR s.qualified_name = ? COLLATE NOCASE THEN 0
             WHEN s.name LIKE ? ESCAPE '\\' THEN 1
             WHEN s.qualified_name LIKE ? ESCAPE '\\' THEN 2
             ELSE 3 END,
           length(s.name), s.name, s.file_path
         LIMIT ?`;
    const rank = [q, q, `${esc}%`, `${esc}%`, limit];
    let rows: Row[];
    if (q.length < 3) {
      rows = this.db
        .prepare(
          `SELECT s.* FROM symbols s WHERE s.status = 'active' ${kindFilter}
             AND (s.name LIKE ? ESCAPE '\\' OR s.qualified_name LIKE ? ESCAPE '\\') ${order}`,
        )
        .all(...(kinds ?? []), `${esc}%`, `${esc}%`, ...rank) as unknown as Row[];
    } else if (this.fts) {
      // A quoted FTS5 phrase is literal text; trigram makes it a case-insensitive substring match.
      const phrase = `"${q.replace(/"/g, '""')}"`;
      rows = this.db
        .prepare(
          `SELECT s.* FROM symbol_fts f JOIN symbols s ON s.id = f.rowid
           WHERE symbol_fts MATCH ? AND s.status = 'active' ${kindFilter} ${order}`,
        )
        .all(phrase, ...(kinds ?? []), ...rank) as unknown as Row[];
    } else {
      rows = this.db
        .prepare(
          `SELECT s.* FROM symbols s NOT INDEXED WHERE s.status = 'active' ${kindFilter}
             AND (s.name LIKE ? ESCAPE '\\' OR s.qualified_name LIKE ? ESCAPE '\\') ${order}`,
        )
        .all(...(kinds ?? []), `%${esc}%`, `%${esc}%`, ...rank) as unknown as Row[];
    }
    return rows.map(toRecord);
  }

  // ── clean ────────────────────────────────────────────────────────────────

  clean(fileExists: (path: string) => boolean): CleanResult {
    return this.tx(() => {
      const history = this.st("DELETE FROM symbols WHERE status IN ('stale', 'deleted')").run();
      const paths = new Set<string>();
      for (const r of this.st("SELECT DISTINCT file_path AS p FROM symbols WHERE status = 'active'").all() as Array<{ p: string }>) {
        paths.add(r.p);
      }
      for (const r of this.st('SELECT path AS p FROM files').all() as Array<{ p: string }>) {
        paths.add(r.p);
      }
      let removedMissingFiles = 0;
      let removedRecords = 0;
      for (const p of paths) {
        if (fileExists(p)) {
          continue;
        }
        removedMissingFiles++;
        removedRecords += Number(this.st('DELETE FROM symbols WHERE file_path = ?').run(p).changes);
        this.st('DELETE FROM files WHERE path = ?').run(p);
      }
      return { removedHistory: Number(history.changes), removedMissingFiles, removedRecords };
    });
  }

  /** Every file with indexed symbols (callers compare mtimes to find changed files). */
  indexedFiles(): Array<{ path: string; symbolsHash: string; mtimeMs?: number }> {
    return (this.st('SELECT path, symbols_hash, mtime_ms FROM files WHERE symbols_hash IS NOT NULL ORDER BY path').all() as Array<{
      path: string;
      symbols_hash: string;
      mtime_ms: number | null;
    }>).map((r) => ({ path: r.path, symbolsHash: r.symbols_hash, mtimeMs: r.mtime_ms ?? undefined }));
  }

  stats(): IndexStats {
    const counts = this.st('SELECT status, COUNT(*) AS n FROM symbols GROUP BY status').all() as Array<{ status: SymbolStatus; n: number }>;
    const by = Object.fromEntries(counts.map((c) => [c.status, Number(c.n)]));
    const files = this.st('SELECT COUNT(*) AS n FROM files WHERE symbols_hash IS NOT NULL').get() as { n: number };
    return { files: Number(files.n), active: by.active ?? 0, stale: by.stale ?? 0, deleted: by.deleted ?? 0 };
  }

  getFile(path: string): { path: string; symbolsHash?: string; mtimeMs?: number } | undefined {
    const r = this.st('SELECT path, symbols_hash, mtime_ms FROM files WHERE path = ?').get(path) as
      | { path: string; symbols_hash: string | null; mtime_ms: number | null }
      | undefined;
    if (!r) {
      return undefined;
    }
    return { path: r.path, symbolsHash: r.symbols_hash ?? undefined, mtimeMs: r.mtime_ms ?? undefined };
  }

  // ── parse cache ──────────────────────────────────────────────────────────

  putParse(path: string, contentHash: string, mtimeMs: number, data: unknown): void {
    this.st(
      `INSERT INTO files (path, parse_hash, parse_json, mtime_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET parse_hash = excluded.parse_hash, parse_json = excluded.parse_json,
         mtime_ms = excluded.mtime_ms`,
    ).run(path, contentHash, JSON.stringify(data), mtimeMs);
  }

  getParse(path: string): { contentHash: string; mtimeMs: number; data: unknown } | undefined {
    const r = this.st('SELECT parse_hash, parse_json, mtime_ms FROM files WHERE path = ?').get(path) as
      | { parse_hash: string | null; parse_json: string | null; mtime_ms: number | null }
      | undefined;
    if (!r?.parse_json || !r.parse_hash) {
      return undefined;
    }
    try {
      return { contentHash: r.parse_hash, mtimeMs: r.mtime_ms ?? 0, data: JSON.parse(r.parse_json) };
    } catch {
      this.invalidateParse(path);
      return undefined;
    }
  }

  invalidateParse(path: string): void {
    this.st('UPDATE files SET parse_hash = NULL, parse_json = NULL WHERE path = ?').run(path);
  }

  clearParseCache(): void {
    this.st('UPDATE files SET parse_hash = NULL, parse_json = NULL').run();
  }

  // ── callees cache ────────────────────────────────────────────────────────

  getCallees(symbolId: string): CalleeRef[] | undefined {
    const r = this.st('SELECT callees_json FROM callees WHERE symbol_id = ?').get(Number(symbolId)) as
      | { callees_json: string }
      | undefined;
    if (!r) {
      return undefined;
    }
    try {
      return JSON.parse(r.callees_json) as CalleeRef[];
    } catch {
      return undefined;
    }
  }

  setCallees(symbolId: string, callees: CalleeRef[]): void {
    this.st(
      'INSERT INTO callees (symbol_id, callees_json) VALUES (?, ?) ON CONFLICT (symbol_id) DO UPDATE SET callees_json = excluded.callees_json',
    ).run(Number(symbolId), JSON.stringify(callees));
  }
}
