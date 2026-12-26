# 09 — Database / Storage

## Verdict

CodeMap has **one database: a SQLite symbol index per workspace** (`codemap-index.sqlite`), opened with Node's built-in `node:sqlite` (bundled with VS Code ≥ 1.101; nothing for the user to install). It holds:

1. **Symbol records**: every declaration CodeMap has parsed (functions, components, classes, methods, interfaces, enums, objects + members, type aliases, variables, CommonJS exports), versioned.
2. **The file parse cache**: what used to be one JSON file per parse under `~/.codemap/cache` (removed Dec 2026).
3. **Cached callee lists** per function version.

Folder listings and graph state stay in memory for the life of the panel.

---

## Storage matrix

| Mechanism | Present? | Role |
|-----------|----------|------|
| SQLite (`node:sqlite`) | **Yes** | Symbol index + parse cache + callee cache, in VS Code workspace storage (`context.storageUri`) |
| VS Code `globalState` / `workspaceState` | **No** | Not used |
| Webview `getState` / `setState` | Typed only | Declared on `acquireVsCodeApi`; **not called** |
| In-memory caches | **Yes** | Folder / File / Function caches (File backed by SQLite) |
| Filesystem reads | **Yes** | `listDirectory`, idle indexer walk, hash, parser |
| Editor open | **Yes** | `node:open` / `symbol:reveal` open user files via VS Code APIs |

Location: `<VS Code workspace storage>/<workspace id>/codemap-index.sqlite` (+ `-wal`, `-shm`). It never lands in the repo and is removed when the extension is uninstalled. No workspace folder → in-memory database (nothing persisted).

---

## Modules

| File | Role |
|------|------|
| [`src/index/SymbolIndex.ts`](../src/index/SymbolIndex.ts) | Schema, versioning rules, search, clean, parse cache, callee cache. Synchronous (`DatabaseSync`), one transaction per file sync |
| [`src/index/IndexService.ts`](../src/index/IndexService.ts) | Extension handle. Never throws: if `node:sqlite` is missing or the DB fails, it disables itself (reported once) and graph exploration carries on |
| [`src/index/SqliteParseStore.ts`](../src/index/SqliteParseStore.ts) | `DiskCache` over `files.parse_json`, used by `FileCache` |
| [`src/index/SymbolResolver.ts`](../src/index/SymbolResolver.ts) | Import/export chain resolution to the declaring file + active record |
| [`src/index/BackgroundIndexer.ts`](../src/index/BackgroundIndexer.ts) | Idle whole-workspace indexing + re-index queue |
| [`src/parser/extractDeclarations.ts`](../src/parser/extractDeclarations.ts) | Declarations for the index (separate from graph `symbols`) |
| [`src/extension/symbolIndexController.ts`](../src/extension/symbolIndexController.ts) | Host side of search / reveal / Clean (VS Code–free) |

---

## Schema (v2)

```sql
files   (path PK, symbols_hash, parse_hash, mtime_ms, parse_json, indexed_at)
symbols (id PK, symbol_key, file_path, name, qualified_name, kind, parameters JSON,
         line, exported, default_export, hash, status, version, updated_at)
  UNIQUE (symbol_key) WHERE status = 'active'     -- one active record per symbol
callees (symbol_id PK → symbols.id ON DELETE CASCADE, callees_json)
symbol_fts  FTS5(qualified_name, tokenize = 'trigram')   -- active rows only, kept by triggers
meta    (key PK, value)                            -- schema version
```

- **Identity** (`symbol_key`) = file path + kind + qualified name (`/ws/src/users.ts#Method:UserService.getUser`). Never the name alone.
- `symbols_hash` = content hash of the file when its symbols were indexed; `parse_hash` / `parse_json` = parse cache entry (independent; invalidating the parse cache keeps symbols).
- Every `parse_json` carries `parserVersion` ([`src/parser/version.ts`](../src/parser/version.ts)): a schema number + a hash of the `src/parser` sources injected by `esbuild.mjs`. `FileCache` treats an entry with another version (or none: written before Dec 2026) as a miss and drops it, so a parser change re-parses files whose content did not change. Before this, an old parser's output (e.g. no functions) was served from SQLite until the file was edited. Unbundled runs (tests) use `1:dev`.
- WAL journal, `busy_timeout` 3 s. A corrupt file is renamed `*.corrupt-<ts>` and a fresh database created.

## Record lifecycle

| Event | Effect |
|-------|--------|
| New declaration | Insert `active`, version 1 (or max+1 if it existed before and was deleted) |
| Same definition, moved line / changed export flag | **Update in place**, no new version (its cached callees are dropped if the line moved) |
| Changed definition (hash differs) | Old → `stale`, insert new `active` with version + 1 |
| Declaration gone from its file | `deleted` (kept for history) |
| File / folder deleted | All its active records → `deleted`; file rows dropped |
| Same file content hash as last sync | No-op (only `mtime_ms` refreshed) |
| More than 20 versions of one symbol | Oldest non-active versions dropped |

The declaration **hash** walks the AST's tokens, so whitespace and comments never count; string contents and parameters do.

Only `active` records take part in search and resolution.

## Clean (toolbar **Clean index** / **CodeMap: Clean Symbol Index**)

1. Delete all `stale` and `deleted` records.
2. Delete records + file rows for files that no longer exist on disk.
3. Report files whose mtime differs from the indexed one and queue them for background re-index.

Active records of existing files are never removed, whether or not they are visible in the graph.

---

## How the index fills (progressive)

| Trigger | Parse | Writes |
|---------|-------|--------|
| File expand (names-only) | `parseFile` (unless cached) | parse cache + symbols |
| Background prefetch of a folder | `parseFiles` (low) | parse cache + symbols |
| Resolver needs a module | `parseFile` (that file only) | parse cache + symbols |
| Idle indexer (after panel opens) | `parseFiles` (low, one chunk at a time, pauses while the user is busy) | parse cache + symbols |
| Live edit of an expanded file | `parseFile` | parse cache + symbols (new versions / deleted) |
| Live edit of any other source file | queued for the idle indexer | — |

The idle indexer skips files whose `mtime_ms` matches (a restart costs a directory walk + one `stat` per file), plus minified (`*.min.js`) and > 512 KB files. Graph visibility (names-only file expand, decision 13) is independent of what is indexed.

## Lookup order (calls)

1. `FunctionCache` (memory).
2. Index: if the file's content hash equals `symbols_hash`, reuse `callees` cached for the function's active record id (works across restarts).
3. Otherwise `resolveCalls` in a worker, then cache the callees on the record.
4. For each cross-file callee, `SymbolResolver` follows the import (renames, default exports, `export { x as y } from`, `export *`, `export * as ns`, import-then-export forwarding, CommonJS) to the declaring file, parsing only files on the chain, with a visited set (cycles) and depth cap 32. Failure → `unresolved` with a reason, never a guess. `node_modules` is never parsed.

## Search

`index:search` → `SymbolIndex.search`: queries ≥ 3 characters use the FTS5 trigram index (case-insensitive substring of the qualified name, so `UserService.sa` works); shorter queries match name prefixes. Ranking: exact → name prefix → qualified-name prefix → substring, then shorter names. `%`, `_` and quotes are literal. Without FTS5 the same query runs as a table scan.

Measured on this repo (164 files, 1 122 symbols): cold idle index 7.0 s, restart pass 0.9 s, search 1.4–7.6 ms, database 1.5 MB.

---

## In-memory caches

Owned by `ExplorerService`:

1. **FolderCache**: directory listings.
2. **FileCache**: parse results validated by `contentHash`; second layer = SQLite (`SqliteParseStore`). Bootstrap / refresh clear **memory only** (`clearMemory()`); persisted entries stay valid by hash.
3. **FunctionCache**: callee lists by node id (first layer before the index).

Tests use `new FileCache()` (memory only, `NoOpDiskCache`) or `SymbolIndex.open(':memory:')`.

---

## Graph persistence

Graph layout and expansion state live in the explorer maps and the webview snapshot; closing the panel clears them. The index restores **parse results, symbols and callees**, not the view.

## Related docs

- [08-state-management.md](08-state-management.md)
- [14-design-decisions.md](14-design-decisions.md) § 14
- [CACHE_IMPROVEMENTS_SUMMARY.md](CACHE_IMPROVEMENTS_SUMMARY.md) (history of the old JSON cache)
