# 14 — Design Decisions

Architectural choices, reasons, and trade-offs.

---

## 1. Lazy explorer instead of full-workspace parse on open

**Decision:** Bootstrap lists only the workspace root’s immediate children.

**Why:** Large monorepos make “parse everything” startup multi-second or worse. The product goal is interactive exploration, not a static billboard.

**Trade-offs:**

- (+) Fast first paint; scales with what the user opens.
- (−) No global “whole repo” view until the user expands.
- (−) Import stubs appear before targets are expanded.

**Alternative rejected:** Always run `scanWorkspace` + `generateGraph` on open (still available for tests).

---

## 2. Worker threads for parsing

**Decision:** Run TypeScript AST work in a Node worker via `WorkerPool`.

**Why:** Keep the extension host responsive during parse and prefetch.

**Trade-offs:**

- (+) UI stays usable; crashes in worker can be isolated/restarted.
- (−) IPC overhead; harder debugging; duplicate bundle.
- (−) Currently a **single** worker — throughput limited (roadmap: multi-worker).

---

## 3. TypeScript compiler API as the parser

**Decision:** Use `typescript` package (`createSourceFile`, `resolveModuleName`) rather than regex or a third-party JS parser alone.

**Why:** Correct-enough module resolution with path aliases and tsconfig; first-class TS/TSX support.

**Trade-offs:**

- (+) Aligns with how the language actually resolves imports.
- (−) Heavy dependency; version coupling; not a full typechecker program for every file (speed choice).
- (−) Dynamic patterns still invisible.

---

## 4. Zod-validated shared message protocol

**Decision:** Define messages and graph shapes in `shared/` with Zod; validate at the boundary.

**Why:** Webview and host are separate JS worlds. Invalid messages should fail loudly with `scope: 'message-bus'` rather than corrupt state.

**Trade-offs:**

- (+) Contract clarity; safer evolution.
- (−) Slight runtime cost; schemas must be updated for new features first.

---

## 5. React Flow + ELK (Dagre fallback)

**Decision:** Render with `@xyflow/react`; layout with ELK layered LR; fall back to Dagre after 2s or failure; patches use incremental placement.

**Why:** React Flow gives pan/zoom/drag/custom nodes quickly. ELK produces readable layered graphs; Dagre is a reliable backup. Full relayout on every patch would destroy user-arranged positions.

**Trade-offs:**

- (+) Good UX for progressive expand.
- (−) Two layout libs in the bundle.
- (−) Incremental placement is heuristic (may overlap in dense graphs).

---

## 6. Three-layer cache + disk persistence

**Decision:** FolderCache + FileCache (hash-fresh, disk-backed) + FunctionCache; persist file parses via `FileSystemDiskCache`.

**Why:** Different invalidation granularities. Expanding a folder should not re-parse; expanding a function should not re-list directories; editing a file should not wipe unrelated folders. Disk backing warms the second session without restoring graph UI state.

**Trade-offs:**

- (+) Responsive re-expand / refresh; faster re-parse after restart.
- (−) Memory grows with exploration (acceptable while panel lives).
- (−) Disk cache is parse-only; expansion session is not restored.
- (−) Filename-sanitized keys and TTL (24h) are simple, not a full content-addressed store.

---

## 7. Worker pool with priority queues

**Decision:** ~80% of cores as workers, one task per worker, high-priority queue drained before low (prefetch). See [10-workers.md](10-workers.md#pool-behavior-multi-worker-one-task-per-worker).

**Why:** Parsing is CPU-bound and synchronous inside a worker; interactive work must not queue behind background prefetch.

**Trade-offs:**

- (+) Parallel prefetch; a user task waits at most for a task already running.
- (−) Every worker loads TypeScript at start (~1.5 s each, in parallel); clicks right after the panel opens can be slow.
- **History:** until Dec 2026 tasks were posted to busy workers, so prefetch piled up in worker message ports ahead of user clicks (fixed with the names-only change, decision 13).

---

## 8. Static analysis only

**Decision:** Show only statically resolvable imports/calls; banner warns about dynamic dispatch.

**Why:** Honest visualization beats fake completeness. Runtime graphs need instrumentation outside this extension’s scope.

**Trade-offs:**

- (+) Trustworthy edges.
- (−) Incomplete for highly dynamic codebases.

---

## 9. Hardcoded ignore rules (Phase 1)

**Decision:** `ignore.ts` hardcodes `node_modules`, `dist`, tests, etc. Filter UI schemas exist but are no-ops.

**Why:** Ship a sensible default without building filter UX yet.

**Trade-offs:**

- (+) Less noise out of the box.
- (−) Users cannot yet customize via UI (`filter:update` reserved).

---

## 10. Panel owns composition; explorer owns domain logic

**Decision:** `ArchitecturePanel` wires VS Code; `ExplorerService` owns graph semantics.

**Why:** Testable domain logic (incremental tests) without mocking webviews; clear disposal boundary.

---

## 11. Runtime trace transport: loopback HTTP + discovery file (Phase 11)

**Decision:** The extension runs a token-protected HTTP server on `127.0.0.1`; instrumented apps find it via env vars or `~/.codemap/runtime/endpoint.json` and POST batched events. The server is opt-in (`codemap.runtime.server.autoStart` defaults to `false`).

**Why:** The app and the extension host are separate processes. HTTP needs nothing beyond Node built-ins on both ends, works with any app framework, and is easy to test across processes. Batching keeps per-request overhead off the app's hot path.

**Trade-offs:**

- (+) Zero config when the endpoint file is present; app is never broken by CodeMap (sink never throws, failures drop data).
- (+) Defence in depth: loopback bind, Bearer token, Host allowlist, Origin rejection, size/count caps, schema validation before ingest.
- (−) Opens a local port while running; the token is a secret on disk (0600 on POSIX; Windows relies on the home-folder ACL).
- (−) Best-effort delivery: no retries, bounded queue, events lost if the server is down.
- (−) Single discovery file per user (see Known gaps).

**Alternatives rejected:** WebSocket (extra dependency, no benefit for one-way batches); tailing an NDJSON file (unbounded disk growth, harder cleanup); named pipes (platform-specific paths).

---

## 12. Live updates: diff patches + webview change marks

**Decision:** Debounce watcher events (`FsEventBatcher`), apply each batch as a *diff* (`ExplorerService.applyFsChanges`), emit one merged `graph:patch` plus a `graph:changes` list of added/modified node ids. Change marks live only in the webview.

**Why:** The old path collapsed + re-expanded on every event, so the UI could not tell new nodes from re-added ones, dragged positions were lost, and an AI agent writing N files caused N relayouts. Diffing keeps survivors untouched; body hashes (`symbolBodyHash`) tell "modified" from "unchanged". Marks are pure decoration, so the host stays the source of truth for the graph only.

**Choices (Dec 2026, with the user):** new = neon green `#39ff14`, modified = amber; creations auto-reveal collapsed ancestors and auto-expand new source files; marks last until the node is clicked or cleared; the camera never auto-pans (toast with **Jump**).

**Trade-offs:**
- (+) Live view of what an agent builds; positions and expansion survive.
- (−) Auto-reveal grows the graph on its own; large bursts expand a lot (see Known gaps).
- (−) Marks are lost on webview reload and are not tracked while the panel is closed.

**Also fixed on the way:** `BackgroundPrefetch` hashed the file *after* parsing, so a write in between cached old symbols under the new hash. It now hashes and parses the same bytes.

---

## 13. File expand shows function names only

**Decision (Dec 2026, user request):** Double-clicking a file lists only its function and component names, from a syntax-only parse (`WorkerPool.parseSymbols` → `parseSymbolsOnly`). No tsconfig load, no module resolution, no import edges, no lazy File stubs. Classes, interfaces and enums are hidden. Each function node keeps `filePath` + `line`, so **Ctrl/Cmd+double-click** jumps to it. Live updates follow the same rule. The old behaviour stays available as `ExplorerServiceOptions.fileDetail: 'full'` (not exposed as a setting yet).

**Why:** The user found file parsing slow and only wanted the function list. Import resolution was the part users did not need here; the real latency came mostly from the pool bug in decision 7.

**Trade-offs:**
- (+) ~2× faster per file when warm (5–20 ms vs 12–33 ms on this repo); simpler graph.
- (−) Import edges no longer come from file expansion; dependency structure is only visible via function call edges.
- (−) Prefetch still does full parses in the background (its cache is reused when fresh), spending CPU the default mode no longer needs.

---

## Known gaps

Behaviour that is missing or wrong today, found in the Dec 2026 codebase review. Tick (`[x]` + commit/PR) when fixed; add new gaps here. Feature ideas live in [plan.md § Proposed](../plan.md#proposed--feature-backlog).

- [x] **Runtime traces have no transport.** Fixed by Phase 11 (branch `feat/runtime-transport`, see decision 11). The client is a bundle at `out/runtime/index.js`, not yet an npm package.
- [ ] **Param-mounted routers leak real values and miss route matching.** For `app.use('/tenants/:tid', router)`, `resolveExpressRoutePattern` uses `req.baseUrl` (the *matched* path), so `routePattern` becomes e.g. `/tenants/SECRET-42/orders`. That breaks host-side route resolution and contradicts the "route template only" telemetry promise; Phase 11 now sends it across processes. (Pre-existing in instrumentation, verified Dec 2026.)
- [ ] **Stale endpoint file can leak the trace token.** If VS Code dies without stopping the server, `endpoint.json` survives. An app that starts later sends its Bearer token and traces to whatever process now owns that port (verified). The file's `pid` is not checked.
- [ ] **Client resolves the endpoint once.** If the trace server restarts (new port/token), a running app keeps posting to the old one and every batch is dropped until the app restarts.
- [ ] **Default sink batch can exceed the server's body cap.** 500 events with long file paths/names (~2.5 KB each) exceed 1 MiB → 413 and the whole batch is dropped (verified).
- [ ] **Single large strings are accepted and retained.** A token holder can send one ~900 KB `functionName`; it is stored as-is in the collector (bounded only by retention counts, not bytes).
- [ ] **Queued events are lost on process exit** unless the app calls `sink.close()`; the timer is unref'd and there is no `beforeExit` hook.
- [ ] **One endpoint file per user.** Two VS Code windows with trace servers: apps connect to whichever wrote the file last.
- [ ] **Typecheck fails on `main`.** `shared/graph.ts` calls `z.record(z.unknown())` with one argument, invalid in zod 4 (`npm run typecheck` → TS2554 ×2). Pre-existing, unrelated to Phase 11.
- [ ] **Stale route traces.** `routeTraceCache` in `ArchitecturePanel` is never invalidated — not by the file watcher, not by Refresh Graph.
- [ ] **Multi-root workspaces ignored.** `folders[0]` is hardcoded in `ArchitecturePanel` and `architectureCommands`.
- [ ] **Dead protocol messages.** `search:query`, `filter:update`, `node:select`, `viewMode:set` are no-ops on the host. Search only filters nodes already on the canvas.
- [x] **Single-worker "pool"** (see decision 7). Was already multi-worker; its priority queue was broken (user clicks queued behind prefetch). Fixed Dec 2026.
- [ ] **Opening a file is undiscoverable.** Only Ctrl/Cmd+double-click opens a node in the editor; nothing in the UI says so, and plain double-click on a non-source file does nothing.
- [ ] **Slow first clicks after the panel opens.** All workers load TypeScript at once (~1.5 s each, more on a busy machine); the first expands can wait for that.
- [ ] **User parse still waits for a running prefetch task.** One task per worker, but a prefetch chunk (8 files, full parse) already running is not pre-empted; on large files that can be hundreds of ms.
- [ ] **Names-only mode is not configurable from VS Code.** `fileDetail: 'full'` exists only as a constructor option.
- [ ] **Hardcoded ignore rules** (see decision 9): no `.gitignore` support, no setting, tests always hidden.
- [ ] **Noisy file watcher.** Partly addressed by live updates (debounce + ignored dirs + editor temp files), but the ignore list is JS-centric: `.venv`, `venv`, `__pycache__`, `.idea`, `target`, `logs`, `.svelte-kit`, `.parcel-cache`, `*.tsbuildinfo` still reach the explorer and get auto-revealed.
- [ ] **Live updates: siblings in one burst are mis-marked (verified).** When several files are created in the same folder in one batch, the first reveal lists the folder and attaches all siblings; the later ones are then treated as "existing, re-saved" → marked amber (not green) and not auto-expanded. 300 new files in 30 folders → only 30 files + their 60 functions marked added.
- [ ] **Live updates: renaming an expanded folder** drops its subtree and shows the new folder collapsed (expansion state lost; contents not revealed).
- [ ] **Live updates: whitespace / comment edits** mark functions amber (hash is on raw text).
- [ ] **Live updates: large visible non-source files** are fully read + hashed on every change (50 MB binary ≈ 360 ms per event), blocking the serialized queue.
- [ ] **Live updates: path case.** `isIgnoredFsPath` compares case-insensitively on Windows but `ExplorerService` does not; an event whose drive-letter case differs from the workspace root is silently dropped.
- [ ] **Live updates: mass events** (git branch switch, scaffolding, `pip install` into a non-ignored dir) auto-reveal and auto-expand everything; no cap, no pause toggle, and batches queue without backpressure — user expand clicks wait behind them.
- [ ] **Live updates: transient per-file errors** (e.g. file locked or deleted mid-batch) raise the sticky error banner until the next full refresh.
- [ ] **Live updates: panel wiring untested.** VS Code watcher → batcher → `exclusive` queue has no Extension Host test (`out/test` is not built).

---

## Where to add features (decision-aligned)

| Feature | Put it here | Avoid |
|---------|-------------|-------|
| New message | `shared/messages.ts` first | Ad-hoc untyped posts |
| New node kind | `shared/graph.ts` + Nodes + explorer | Webview-only kinds |
| Faster open | Keep lazy listing | Accidental full scan in bootstrap |
| Persistence | Extend `DiskCache` / `FileSystemDiskCache` | Ad-hoc writes from the webview |
| Search | Host query + `search:results` | Client-only fake index |

## Related docs

- [01-project-overview.md](01-project-overview.md)
- [09-database.md](09-database.md)
- [10-workers.md](10-workers.md)
