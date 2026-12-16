# Change Log

## [Unreleased]

- File expand now shows **function names only** (functions and components, no classes/interfaces/enums, no import edges) from a fast syntax-only parse; Ctrl/Cmd+double-click a function to jump to it. Old behaviour: `ExplorerServiceOptions.fileDetail: 'full'`. New worker message `parseSymbols`.
- Fix: user parses no longer queue behind background prefetch. The worker pool posted tasks to busy workers, so its priority queue never applied; each worker now runs one task at a time.

- Live updates while vibe coding: file/folder/function changes stream into the graph as minimal diffs (no collapse/re-expand, positions kept). New nodes get a neon-green border, modified ones amber; new files reveal their collapsed ancestor folders and new source files auto-expand. Toast "N new · M modified — Jump", click a node or "Clear highlights" to clear. Watcher events are debounced and ignored dirs/editor temp files dropped. New message `graph:changes`.
- Fix: background prefetch could cache old symbols under a new content hash when a file was written mid-parse

- Toolbar node colour legend: explains what green (files), blue (folders, functions) and the other block colours mean, with icon letters and hover descriptions; tests keep it in sync with `styles.css`

- Runtime trace transport (Phase 11): loopback, token-protected trace server in the extension; `HttpTraceSink` + `connectExpressToCodeMap()` client bundled to `out/runtime/index.js`; endpoint discovery via `~/.codemap/runtime/endpoint.json` or `CODEMAP_TRACE_*` env vars
- New commands: Start / Stop Runtime Trace Server, Copy Runtime Trace Env Vars; settings `codemap.runtime.server.autoStart`, `codemap.runtime.server.port`; status bar item
- Runtime traces from other processes get route IDs on the host (method + route template); trace list refreshes as batches arrive
- `instrumentExpress` accepts any `RuntimeEventSink`, not only `TraceCollector`
- Activation event `onStartupFinished` (for trace server auto-start)
- Moved the codebase review into existing docs: feature backlog → `plan.md` § Proposed, gaps → `docs/14-design-decisions.md` § Known gaps

- Added persistent disk cache layer (`FileSystemDiskCache`) to survive VS Code restarts
- Enhanced `FileCache` with async methods and disk backing
- Updated `ExplorerService` and background prefetch to use async cache operations
- Rewrote professional README (features, quick start, architecture, roadmap, docs index)
- Aligned internal docs with disk cache (`09-database`, architecture, state, design decisions)
- Added `docs/CACHE_IMPROVEMENTS_SUMMARY.md`
- Polished `CONTRIBUTING.md` and MIT `LICENSE`

## [0.1.0] — Phase 1

- Open Architecture webview with folder/file dependency graph
- Worker-thread TypeScript import/export parsing
- ELK layout with Dagre fallback
- Fixture-based unit tests for barrels, aliases, cycles, dynamic imports, monorepos