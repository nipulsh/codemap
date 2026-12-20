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

**Decision:** FolderCache + FileCache (hash-fresh, disk-backed) + FunctionCache; persist file parses in the SQLite symbol index (`SqliteParseStore`, decision 14). Until Dec 2026 this was one JSON file per parse under `~/.codemap/cache` (`FileSystemDiskCache`, 24h TTL).

**Why:** Different invalidation granularities. Expanding a folder should not re-parse; expanding a function should not re-list directories; editing a file should not wipe unrelated folders. Disk backing warms the second session without restoring graph UI state.

**Trade-offs:**

- (+) Responsive re-expand / refresh; faster re-parse after restart.
- (−) Memory grows with exploration (acceptable while panel lives).
- (−) Disk cache is parse-only; expansion session is not restored.
- (+) Since decision 14: one database, no TTL (content hash decides), bootstrap clears memory only.

---

## 7. Worker pool with priority queues

**Decision:** up to ~80% of cores as workers, **started one at a time on demand** (one at panel open, another only while tasks wait and none is booting), one task per worker, high-priority queue drained before low (prefetch). See [10-workers.md](10-workers.md#pool-behavior-multi-worker-one-task-per-worker).

**Why:** Parsing is CPU-bound and synchronous inside a worker; interactive work must not queue behind background prefetch.

**Trade-offs:**

- (+) Parallel prefetch; a user task waits at most for a task already running.
- (−) Every worker loads TypeScript at start (~1.5 s each, in parallel); clicks right after the panel opens can be slow.
- **History:** until Dec 2026 tasks were posted to busy workers, so prefetch piled up in worker message ports ahead of user clicks (fixed with the names-only change, decision 13). Also until Dec 2026 all workers started at once; 9 workers loading TypeScript together made the first parse wait ~11 s (vs 0.76 s with one worker), which users saw as a stuck "Parsing …" message.

---

## 8. Static analysis only

**Decision:** Show only statically resolvable imports/calls; the toolbar **?** help notes it (was a banner until Dec 2026).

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

**Decision (Dec 2026, user request):** Double-clicking a file lists only its function and component names (classes, interfaces and enums are hidden) **plus edges to the files it imports** (lazy File stubs you can expand next). A file with no functions and no imports shows a muted "no functions or imports" badge.

**Revised (Dec 2026, user bug report):** the first version also dropped import edges and used the syntax-only `parseSymbols`. A barrel, routes, types or config `index.ts` then added **zero** nodes ("Parsing index.ts…" and nothing else). On five real `index.ts` files from other projects, 4 of 9 showed nothing. File expand now uses the full parse again (`ensureParsed`, cached in memory + SQLite) and filters symbols to functions; `parseSymbols` remains in the worker but the explorer no longer calls it. Each function node keeps `filePath` + `line`, so **Ctrl/Cmd+double-click** jumps to it. Live updates follow the same rule. The old behaviour stays available as `ExplorerServiceOptions.fileDetail: 'full'` (not exposed as a setting yet).

**Why:** The user only wanted function names, not summaries; dropping imports was a mistake because it disconnected files that have no functions. The real latency came from the pool (decision 7: priority bug, then cold start).

**Trade-offs:**
- (+) Every expand connects the file to something or says why not.
- (+) Prefetch's full parses are reused directly (no second parse kind).
- (−) A cold expand pays for import resolution (~10–40 ms per file vs 5–20 ms syntax-only).

---

## 14. Progressive SQLite symbol index

**Decision (Dec 2026, with the user):** One SQLite database per workspace (`node:sqlite`, VS Code workspace storage) is the only persistent store: versioned symbol records, the parse cache (replacing the JSON cache) and callee lists. Details in [09-database.md](09-database.md).

**Choices made with the user:** `node:sqlite` (engine bumped to VS Code 1.101); workspace storage; replace the JSON cache; line-only moves update in place; definition hash ignores whitespace/comments; history kept until Clean, capped at 20 versions per symbol; Clean in the toolbar and command palette; idle background indexing of the whole workspace; extraction extended to class methods, object members, CommonJS / anonymous default exports, type aliases and variables. First delivery uses the index for workspace search, call resolution and Clean.

**Why:** Search only covered nodes on the canvas, call edges stopped at barrel files, and every restart re-derived callees. The index lets CodeMap reuse what it has parsed and follow imports to the real declaration while parsing only the files on the chain.

**Design points:**
- Index identity = file path + kind + qualified name; one active record per symbol (partial unique index).
- Index and graph are separate: `declarations` (index) vs `symbols` (graph). Names-only graph (decision 13) is unchanged.
- `IndexService` never throws; without SQLite (old VS Code, Node 20 remote host) the index switches off and everything else works.
- Search: FTS5 trigram for ≥ 3 characters, name prefix below that (the `LIKE '%q%' OR …` plan took ~230 ms on 20k rows; FTS ~1–8 ms).
- The resolver never guesses; unresolved callees keep the old target (the imported module) plus an `unresolved` reason in edge metadata.

**Trade-offs:**
- (+) Workspace-wide search, barrel-aware call edges, callees survive restarts.
- (−) Idle indexing costs CPU after the panel opens (one worker, low priority).
- (−) Synchronous SQLite on the extension host thread (each file sync is one short transaction).
- (−) Minimum VS Code raised from 1.85 to 1.101.

---

## 15. Non-blocking user expands

**Decision (Dec 2026, user request + answers):** A double-click on a file or function no longer holds the panel's action queue while a worker parses. `ExplorerService.expandFile` / `expandFunction` take the queue (passed in as `ExplorerServiceOptions.exclusive`) only for two short synchronous steps: mark the node `expanded` + `parsing` (shown as a pulsing "parsing…" badge), then apply the result. The wait for the worker happens outside the queue, so folders, other files and collapses keep working, and several files can parse at once.

- **Cancel:** the node is shown expanded while parsing, so double-click again = collapse = cancel; collapsing its folder also cancels. The parse still finishes and is cached, so re-expanding is instant.
- **Failure:** each attempt is limited to `userParseTimeoutMs` (60 s); a failed or timed-out attempt is retried once, then the expand rejects (error shown) and the node goes back to collapsed.
- **No toolbar "Parsing x…" / "Resolving calls…" text** any more; the badge replaces it.
- Internal callers already inside the queue (refresh, live updates, search reveal) use `expandFileNow` / `expandFunctionNow` (parse + apply directly) to avoid deadlocking on the queue.

**Why:** In the user's window a worker never answered; because the file expand held the queue, every later folder double-click queued behind it and the whole panel looked frozen. Parsing was already off the main thread (worker threads); the blocking was the serial action queue.

**Trade-offs:**
- (+) One stuck or slow parse can no longer freeze the panel (verified in real VS Code 1.151 with a never-answering worker: folders 16–166 ms, another file 52 ms, cancel 56 ms).
- (−) Between "mark parsing" and "apply", other actions run; the apply step re-checks that the node still exists and was not collapsed (tickets), but live-update edits to the same file in that window can briefly show the older parse until the next live batch.

---

## 16. Export → import flow on import edges

**Decision (Dec 2026, user request + answers):** Import edges (static and dynamic) show the direction values travel: from the exporting file to the importing file, as an arrowhead at the importer plus dashes moving toward it. Hovering an import edge shows the names it brings (`route`, `beta as b`, `default as Svc`, `* as util`, `type T`; max 6, then "+N more"). A toolbar **Flow** toggle (on by default, kept while the panel is open) turns arrows and motion off; hover names work either way. Call edges keep caller → callee.

**How:** graph edges still run importer → imported (layout and every other consumer depend on it). The webview only decorates them (`src/webview/importFlow.ts`): `markerStart` (React Flow orients it back toward the source = importer) and a `cm-edge-flow` dash animation with increasing `stroke-dashoffset` (dashes move backward along the path). The host puts `metadata.names` on each import edge (`src/explorer/importFlow.ts`, from the parse's import bindings), including live updates when only the names change. Reduced-motion users get static arrows.

**Trade-offs:**
- (+) Direction is visible without changing layout; toggling or hovering never re-runs ELK.
- (−) Every visible import edge animates when Flow is on (continuous repaint on large graphs).

---

## 17. Single click opens folders and files

**Decision (Dec 2026, user request):** A single click expands or collapses a Workspace, Folder or File node; Ctrl/Cmd + click opens a file in the editor. Function / Component / Class nodes keep double-click (expand calls) and Ctrl/Cmd + double-click (open at line); Route Trace mode is unchanged (double-click opens). The mapping is one pure function, `nodeGestureAction` in `src/webview/nodeGesture.ts`, used for both events.

- A double-click fires click (`detail` 1), click (`detail` 2), dblclick. Only the first click acts on folders/files, so the old double-click habit leaves the node expanded instead of toggling it twice, and Ctrl/Cmd + double-click opens the file once.
- Cancelling a file parse is now a single click on the "parsing…" file (it is shown expanded, so the click collapses it).

**Why:** browsing the tree is the most frequent action; double-click felt slow. Functions stay on double-click because a click on them already selects / clears the live highlight and their expand is a heavier call-graph resolve.

---

## 17. Function-first import edges

**Decision (Dec 2026, user request + answers):** An import edge connects the most specific nodes on the canvas. Importer end: each function that uses the imported name (call, reference, JSX, type); the importing file for module-level use (`router.get('/', handler)`), unused imports and side-effect imports. Exporter end: the exported function once its file is opened (default and renamed imports map to the real declaration); the exporting file while it is collapsed, and always for names with no function node (types, constants, classes, namespaces). Edges with the same two ends merge and list every name. One arrow per function pair. Collapsing either file routes its arrows back to the file.

**How:** the parser adds `bindingUses` (per imported binding: the symbols whose span contains a reference, plus a module-level flag; `src/parser/bindingUses.ts`) and marks inline `type` specifiers. `ExplorerService` keeps an `ImportPlan` per opened file and rebuilds all import edges in `syncImportEdges()` after every expand, collapse and live update, diffing against the current edges (a label change is not a structural change). Dynamic imports and barrel-resolved dependencies stay file-level. `PARSER_VERSION` schema 2 invalidates cached parses without `bindingUses`.

**Trade-offs:**
- (+) Arrows show exactly which function feeds which; no state to keep in step when files open and close in any order.
- (−) No scope analysis: a local that shadows an import name counts as a use. Full rebuild on every graph change is O(opened files × bindings).

---

## 18. Import lines hidden until traced

**Decision (Dec 2026, user request):** Import and dynamic-import lines are not drawn by default. Right-click a file or function (also component / class / …; not workspace, folders or routes) → **Trace imports & exports** opens a panel on the right listing the node's **Imports** (files it imports, with the names) and **Exports (imported by)** (open files that import it). Each row has a checkbox; **All** checks every row. Checked rows draw their lines; nothing is checked when the panel opens. Closing the panel, tracing another node, or the traced node leaving the graph hides the lines again. The **Imports / Dynamic Imports** edge filters still show every import line. Tracing a closed file opens it (`file:expand`) so its imports get parsed.

**How:** webview only; the host still sends every import edge. `src/webview/importTrace.ts` (pure): `traceRows` groups the import edges touching the node (a file covers its own node and its functions) by direction + kind + other file. The row key uses the other file's path, not the edge id, so a checked row stays checked when the explorer redraws the line between file and function (decision 17). `applyImportVisibility` drops unchecked import edges and the nodes that only those edges kept on screen (import-target stubs outside open folders). The panel is `TracePanel.tsx`; trace state (`{ nodeId, selected }`) lives in `App`.

**Workspace search (Dec 2026, user request: "empty response when the map is not explored").** The panel no longer depends on what is open. On trace, the webview posts `trace:query { nodeId, requestId }`; `ExplorerService.traceImports` lists every workspace source file (`listSourceFiles`, ignore rules, ≤ 512 KB), reuses fresh cached parses and parses the rest (high priority, 40 per batch, results cached + indexed), then `traceImportsOf` (`src/explorer/importTraceQuery.ts`, pure) answers from the parses: **Imports**: every import of the file, packages included, with the functions that use each name (`bindingUses`); for a symbol, only the imports its own body uses. **Imported by**: every file importing it, directly or through barrels (`export *`, `export { a as b } from`, transitively, cycle-safe), plus the barrels themselves (re-export rows); for a symbol, only importers of that export (named, default, or `* as ns`); a non-exported symbol has none. `trace:result` carries `{ imports, importedBy, scanned, partial }`; stale answers (older `requestId`) are ignored. `mergeTraceRows` attaches the graph's lines to the matching rows; rows whose other file is not on the graph are listed without a checkbox, with **open** (editor). Runs outside the action queue. Scan cap: `MAX_TRACE_FILES` = 5000 (`partial`).

**Trade-offs:**
- (+) The default graph is just the tree + calls; import lines appear only for what the user asks about. No protocol or host change.
- (−) "Exports" lists only importers that are open on the graph (the host has no reverse-import index); the panel says so.
- (−) Hidden stubs still take their layout slot, so gaps can appear where import targets would be.

---

## 19. Route tracer: trace by function

**Decision (18 Dec 2026, user request):** The route tracer can trace *by function* as well as by HTTP route (a third mode, *by functionality*, is a disabled "soon" tab). Sidebar tab **Functions** lists every workspace function (searchable); clicking one draws its static call flow. Clicking any node in the flow re-roots on that function (breadcrumb + Back). **Changed (18 Dec 2026, user request):** clicking a node no longer re-roots: it threw away every node before the clicked one. The graph now stays as it is; `+N` expands, ↗ opens the source, and a new root is picked from the Functions list (breadcrumb + Back unchanged). The depth-limit banner now points to the list.

**Layout rule (user-chosen):** the main flow runs left → right; everything else branches downward from its caller.
- Library (external) calls and calls into utility folders (`utils`, `util`, `utilities`, `helpers`, `helper`, `lib`, `libs`, `common`, `shared`, `config`, or files named `utils.ts`, `*.util(s).ts`, `*.helper(s).ts`; matched on the path *below* the workspace root) always branch.
- Of the remaining calls, the one leading to the longest onward chain continues the main flow; ties go to the earliest call line.
- Branches start collapsed (`+N`). An expanded branch is its own small flow with the same rule; inside a utility block, utility → utility calls may continue the line.
- Recursion ends in a non-expandable ↻ stub. A function called from several places appears once per call (occurrence ids are paths: `occ:root>child>…`), capped at `MAX_FLOW_NODES` = 400.
- Placement is a grid: each block's chain on one row, branch blocks placed below at the first row that is free across the block's whole width (skyline), indented 28 px per branch level (max 2) so the parent's down-rail runs left of its branches. No overlaps (tested).

**How:** `CallChainAnalyzer.analyzeFunction` reuses the route BFS (`traceFromEntry`, now shared); edges carry the call-site line. `FunctionFlowService` (host) owns one `CallChainContext` per analysis, builds the function catalog (Function/Component symbols) sent with `routeTrace:data`, rejects files outside the analysis and non-function symbols, clamps depth to 1–20, and replaces each resolved node's call-site line with its definition line (the analyzer stores the caller's line next to the callee's file). Layout is pure (`shared/functionFlow.ts`); the webview only renders and keeps expand state, history and a per-function answer cache. Library calls are hidden by default (they swamp real code: `Array#push`, `vscode.*`).

**Components, classes and packages (19 Dec 2026, user request):** a function's "uses" are not only calls. `resolveFunctionCallees` also records JSX tags that start with a capital (`<Banner />`, `<UI.Item />`, `<motion.div />`; HTML tags are not uses) as `via: 'jsx'` and `new X()` as `via: 'new'`, resolved through the same import / local lookup as calls (one `refFor` helper). Every callee from an import carries its `module` specifier. The analyzer copies `via` onto trace nodes and `module` onto external ones; the layout keeps external nodes **with** a module even when "Other calls" (`showExternal`) is off, so package components, hooks and functions always show and only method calls on values and globals are opt-in. Node text is `flowNodeLabel`: `<Banner>`, `new Logger`, else the name; an external node's second line is its package. `Class` is a catalog and trace kind: tracing a class reads every member body, with `this.m()` resolved to the class. A repeated `<Button>` in one function is one node (callees are de-duplicated). Rejected: listing every JSX element (HTML tags drown the flow) and a type-checker pass (heavy; the syntax lookup already resolves imports).

**Class methods (18 Dec 2026):** methods are listed and traced by qualified name (`AuthService.login`; also constructors, accessors, arrow-function properties, object-literal members). `WorkspaceAnalysisService` keeps `Method` declarations as `SourceFileInfo.methods` (not graph symbols). `resolveFunctionCallees` finds `Owner.member` bodies and resolves member calls when the receiver's class is known: `this.m()`; `this.field.m()` (typed field, `= new X()`, constructor parameter property, `this.f = new X()` / `= param` in the constructor); typed parameters and locals, `const x = new X()`; `new X().m()`; static `X.m()`; imported names. The call resolver maps an imported instance (`export const svc = new Svc()`, `export default new Svc()`) to `Svc.m`, following the class's import one hop. A `Type.member` that does not exist in the target file (interfaces, inherited members) is reported as `missing-symbol`. Method nodes get stable ids `method:<file>:<Owner.member>` and no `symbolId`. `this` inside a nested non-arrow `function` is not the class.

**Trade-offs:**
- (+) One click from any function to its flow; the same rule everywhere, so expanded branches read like the main flow.
- (−) "Main flow" is a heuristic from static structure (longest chain), not runtime order; a short but important call can end up as a branch.
- (−) Only what the call resolver follows: receivers are typed syntactically (annotations and `new`), not with the type checker, so inferred return types, inherited members, barrels and dynamic dispatch are not traced (see Known gaps).

## 20. File summaries without a model

**Decision (18 Dec 2026, user request):** Right-click a file → **Summarize** (also in the editor and tab context menus, and the command palette as `CodeMap: Summarize`) opens a **Summary** panel beside the editor. Summaries are built from the file's structure, with **no language model** (local or remote) and no new dependency: the user wanted nothing heavy in the extension and no code leaving the machine. A small local model (0.5–1B) was considered and rejected as the default: it invents facts about package lists and code, which a parser lists exactly; it may come later as an opt-in prose summary through a user-installed Ollama (plan.md § Proposed).


**Graph menu (18 Dec 2026, user request):** the CodeMap graph's right-click menu also has **Summarize** for file nodes (under Trace imports & exports). The webview posts `file:summarize`; the host resolves the path, refuses anything outside the workspace folders (`isInside`, shared with `FileSummaryService`), then runs the same `codemap.summarizeFile` command. Opening the Summary panel beside the graph can make VS Code reload the graph's webview, which sends `ready` again; `ready` now re-sends the built graph (`ExplorerService.resend()`) instead of bootstrapping, so expanded folders and files stay.

**Functions too (18 Dec 2026, user request):** function, component, class and method nodes get **Summarize** as well. `summarizeTarget` reads the qualified name from the node id (`symbol:<path>:<kind>:<name>`) and posts `file:summarize` with `symbol: { name, line? }`. The command takes it as a second argument (`parseSummarySymbol`, which ignores the Explorer's multi-select array there). `summarizeCode` then summarizes only that declaration: JSDoc + `describeFunction`, calls resolved to this file or to an import, callers in the same file, methods for classes, and the Git verdict from `classifyChanges`. It is no model and one file only: callers in other files are not listed (use Trace imports & exports).

**Per file kind** (`src/summary/`, picked by file name in `detectSummaryKind`):
- `package.json`: name, version, entry points, engines, workspaces, scripts, and every dependency group with versions. What each package does comes from its installed `node_modules/<name>/package.json` `description` (nearest `node_modules` first, as Node resolves; never above the workspace root; names are validated as npm names so a crafted name cannot leave `node_modules`), else from a small role table (testing, linting, build, UI framework…).
- Markdown: title, overview (first real paragraph; badges, HTML blocks and tables skipped), up to 5 key sentences picked by word frequency (`extractive.ts`), heading outline, shell commands from code blocks, words / reading time / code languages. Change logs get "N entries; latest: …".
- TS / JS: `extractDeclarations` (the symbol-index extractor) → components, functions with parameters, classes with methods, interfaces & types, enums with members, objects, exported values; first sentence of each JSDoc; the file's header comment; imports (package / local / built-in) including `require()` and `import()`.
- tsconfig/jsconfig (JSONC), other JSON (top-level keys and shapes), `.env*` (**key names only, values are never read into the summary**), Dockerfile (stages, ports, command, ENV/ARG names without values), YAML (GitHub workflow triggers and jobs, Compose services, else top-level keys), anything else as text (license detection, key sentences).

**Safety and limits:** files over 2 MB or with NUL bytes (binary) get a short note instead. Secrets: `.env*` and other key=value credential files (`.envrc`, `.npmrc`, `.yarnrc`, `.pypirc`) show key names only; files named like secrets or holding a private-key block show no content; everything else shown passes through `redactSecrets` (`src/summary/secrets.ts`). Unsaved editor text is summarized rather than the file on disk; the panel refreshes on save. The webview is plain HTML rendered by the host: every string is escaped, CSP `default-src 'none'` with a per-render nonce for the one inline style and script; the only message it may send is `{ type: 'reveal', line }` (validated: integer 1–10⁷), which opens the file at that line. Markdown lines are cut at 5 000 characters and sentence scoring at 100 000 characters so a hostile file cannot stall the host on regex backtracking. A summarizer error becomes a note in the panel, never an exception.

**Trade-offs:**
- (+) Instant, exact for structured files, zero download, works offline, nothing leaves the machine.
- (−) Prose summaries are extractive (sentences from the file), not rewritten; no summary of what a function *does* beyond its JSDoc.
- (−) Code summaries are TS/JS only; other languages get text statistics.

---

## 21. Git status on the graph, and "what changed" on first click

**Context (18 Dec 2026, user report):** "new files are not tracked, I think it reads Git, not the folder". The watcher did see new files; the graph hid test files because `listDirectory` used the indexer's `shouldIgnoreFile`. The graph now hides only generated files (`isGeneratedFile`); the indexer still skips tests.

**Decision:** show Git status as node borders, read with the git CLI (`execFile`, no shell, `--no-optional-locks`, `core.fsmonitor=false`) only in trusted workspaces, so no repo config can make CodeMap run a program. One `git status --porcelain=v1 -z -uall` per refresh (debounced 400 ms, coalesced), triggered by live batches, changes to `GIT_WATCH_GLOB` (`.git/{index,HEAD,MERGE_HEAD,packed-refs,logs/HEAD,refs/heads/**}`; a commit does not always rewrite the index), window focus and trust. The `.git` watcher is added from `onRepoFound`, the first time any read finds the repo, so a folder that becomes a repo after CodeMap opened (`git init`) is watched too; a created `.git` folder triggers a refresh. The first click on a changed file opens its summary with **What changed** (functions new / changed / removed against `HEAD`, from `git diff -U0` + `git cat-file`) and **What it does** per function (`describeFunction`: categorised calls from the AST, no model), and auto-traces its imports with every row ticked plus `files:reveal` for ≤ 8 importers.

**Folder colours (18 Dec 2026, user request):** like VS Code's error colours. A closed folder shows the strongest status inside it (dashed); once opened, the files and closed subfolders it shows carry the colour instead. `folderGitStatuses(files, root, { shown, expanded })` walks up from each changed file and colours a folder on the graph only if it is closed or its next step toward the file is not on the graph. So an open folder still shows changes in files the graph never lists (`tsconfig*.json`, generated `.d.ts`, deleted files, kinds hidden by a filter). Changed files on the graph always show their own colour, also import targets whose folder is closed. Live "just added / changed" marks are unchanged.

**Trade-offs:**
- (+) Local, no new dependency, no model; works without the VS Code Git extension.
- (−) Needs `git` on PATH; no status in untrusted workspaces or with no repo (no borders, no What changed).
- (−) Functions are matched by qualified name: a renamed function shows as removed + new.
- (−) The "first click" memory and the open trace live in VS Code's webview state: they survive a webview reload, not closing the panel.

## 22. Multi-select on the graph

**Decision:** left-drag on the empty canvas draws a selection box (React Flow `selectionOnDrag`, `selectionMode: partial`), so panning moves to the middle / right button and Space + drag. Shift is the multi-select key (not Ctrl/Cmd, which already means "open in editor"); Shift + click only changes the selection (`nodeGestureAction` ignores it). Ctrl/Cmd + A selects the nodes React Flow is given (so nodes hidden by filters stay unselected) and Esc clears. `deleteKeyCode` is off: the graph mirrors code, deleting a node would only hide it until the next patch. Settings live in `GRAPH_SELECTION_PROPS` (`nodeGesture.ts`); tests `node-gesture.test.ts`, `graph-selection.integration.test.ts`.

**Trade-offs:** (+) arrange many nodes at once, as in design tools. (−) Plain left-drag no longer pans, which changes a habit; trackpad users without a middle button use Space + drag or two-finger scroll (zoom).

**Update (19 Dec 2026, user request):** plain drag pans again; **Shift + drag** draws the box. `canvasDragProps(shiftHeld)` gives `panOnDrag: [0, 1, 2]` without Shift and the old `selectionOnDrag: true, panOnDrag: [1, 2]` while Shift is held (tracked on window keydown / keyup, cleared on blur). React Flow's own `selectionKeyCode` is set to `null`: while that key is held its pane captures pointer-down on nodes too, so Shift + click would start a box (and the slightest movement clears the selection) instead of adding the node. Checked in a browser on the built webview: drag pans by the drag distance with nothing selected; Shift + drag selects the folders it touches without panning; Shift + click adds nodes; releasing Shift pans again.

## 23. Route tracer: Variables tab

**Decision (19 Dec 2026, with the user):** A fourth tracer tab, **Variables**, shows where a value is created, read, updated and deleted, from its declaration to every place it travels. Choices made with the user: **static analysis first** (runtime values can be overlaid later, like the Routes tab); the list holds **state containers + module-level values + class fields** (locals only appear as hops inside a trace); the trace **follows the value under new names, depth-limited** (default 6 hops, max 20, 200 nodes); layout is a **flow from the declaration** (left → right), each node coloured by its strongest access (delete > update > create > read).

**What is listed** (`extractVariableCandidates`, `src/parser/variableAccess.ts`): module-level `let` / `var` and non-primitive `const` (functions, classes, `require`, tagged templates, `lazy` / `memo` / `forwardRef`, module-level hook results and RTK `slice.actions` / `.reducer` are skipped); `useState` / `useReducer` / `createSignal` anywhere (owner = enclosing component); class fields and constructor parameter properties; `createSlice`, Zustand `create`, `createContext`, jotai / recoil `atom`, `signal` / `ref`, `observable` / `reactive`, `writable` / `configureStore` / `defineStore`; React Query and SWR keys (first literal element, one entry per key).

**How a trace works** (`src/routes/VariableFlowService.ts`): a queue of tracked bindings. Each file gets a single-file TypeScript program (no lib, no module resolution) used only to resolve which declaration an identifier refers to, so shadowing, parameters, hoisting and import aliases are exact. Every reference is classified by its parent: `push` / `unshift` / `sort` / `reverse` / `fill` / `set` / `add` / `x.a = …` / `+=` / `++` / `Object.assign(x, …)` / a target in a destructuring assignment (`[x[0], x[1]] = …`) → update; `pop` / `shift` / `delete` / `clear` / `remove` / `splice` that removes / `delete x.a` / `x = null | undefined | []` / `x = x.filter(…)` / `x.length = 0` → delete; everything else → read (a read that only computes the variable's own write, as in `x = x.filter(…)`, is folded into the write). Copies (`[...x]`, `x.slice()`, `x.map(…)`) are reads and are not followed; aliases (`const y = x`, destructuring, `find()` results) element callbacks (`x.forEach(r => r.q = 0)` → update `[].q`), for-of bindings (`for (const r of x)`) and chained element results (`x.find(…)!.q = 2`, `m.get(k)!.push(v)`) are. The value is followed into called functions (argument → parameter, `{ key: x }` → destructured / `props.key`), JSX props, returns (`const y = f()` at every call site, importers included) and every importing file (barrels and namespace imports included). Store adapters: setters (`setX(v)`, `setX(prev => prev.filter(…))`, Zustand `set`), Redux slices (one node per reducer and `extraReducers` case, classified by its `state` mutations; `dispatch(action())` sites with a dispatch edge; `useSelector(s => s.<slice>…)` reads; `createAsyncThunk` fetches as sources), Zustand hooks (`useStore(sel)`, `getState`, `setState`), context (`Provider value` = update, `useContext` = read), atoms (`useAtom` → value + setter), query keys (useQuery / getQueryData = read, prefetch / fetchQuery = create, invalidate / setQueryData / refetch = update, removeQueries = delete).

**Backend:** a value written from an HTTP response (`const res = await fetch('/api/x'); setX(await res.json())`, axios, `api.get('/x')`, query functions, thunks) gets a **source** node `GET /api/x`; when an Express route matches (method + path, `:params`, suffix match for client base URLs marked in notes) a **route** node links to the handler, and ORM / driver calls inside the handler (two call levels: Prisma, Mongoose-style models, `db` / `pool` / `knex` / `supabase` …) become source nodes. A value sent as a request body (`fetch(url, { body: JSON.stringify(x) })`, `api.post(url, x)`) links to the route and is followed into the handler as `req.body`.

**Order, conditions, certainty:** nodes are ordered by hops, not time. Accesses under if / ?: / && / || / ?? / switch / catch carry `conditional`; dynamic keys (`x[k] = v`) and loose selector matches carry `maybe` (dashed / flagged in the details panel). The site of an access is the outermost named function around it (a component keeps its handlers and effects), a class member, or `(module)`.

**Host / webview:** the list is built on demand (`variableCatalog:request`) in slices that yield to the event loop (`catalogAsync`), from the file list of the route analysis; every request builds a fresh service, so **Refresh** re-reads file text. Traces are refused for keys not in the current list (no arbitrary file reads). The webview caches answers per key and drops stale ones (`requestId`). Layout is pure (`buildVariableFlow`, `shared/variableFlow.ts`): depth → column, hidden access kinds drop nodes that have nothing else to show unless a visible node is reached through them; edges into an earlier column (sources, responses) use left-side / right-side handles.

**Trade-offs:** (+) no type checker, no new dependency, ~1 ms per trace on this repo (462 variables, 150 files: list 176 ms, every trace 483 ms in total). (−) Purely syntactic data flow: method calls on objects, class instances, async order, values hidden in objects or spread props, and frameworks beyond Express / React / Redux / Zustand / React Query are approximations (see Known gaps).

## Known gaps

Behaviour that is missing or wrong today, found in the Dec 2026 codebase review. Tick (`[x]` + commit/PR) when fixed; add new gaps here. Feature ideas live in [plan.md § Proposed](../plan.md#proposed--feature-backlog).

- [x] **What changed: brackets in paths read the wrong file (verified).** Fixed (18 Dec 2026): every git call has `--literal-pathspecs` (`SAFE_GIT_ARGS`); test with `app/[id]` vs `app/i` in a real repo. `fileChanges` passes the path to `git status` / `git diff` as a pathspec, where `[id]` is a glob. A clean `app/[id]/page.tsx` reported the diff and HEAD text of `app/i/page.tsx`. Affected Next.js / SvelteKit route folders.
- [x] **What changed: default exports always show as new + removed (verified).** Fixed (18 Dec 2026): the HEAD copy is parsed under the current file's name and script kind. An unnamed `export default function` is named after the file; the HEAD copy is parsed as `old.tsx`, so it becomes `old()` (removed) and `<file>()` (new).
- [x] **First click may lose its auto trace when the Summary panel first opens (likely).** Fixed (18 Dec 2026): the open trace (rows, auto flag) and the first-click keys are kept in VS Code's webview state (`savedViewOf` / `parseSavedView`, saved before `file:summarize` is posted) and the trace is re-queried when its node is back after a reload. Covered by unit tests of the saved state; no automated test reloads a real webview. Opening the Summary beside the graph has been seen to reload the graph webview (second `ready`). The graph comes back via `resend()`, but the webview-only trace state and the first-click memory do not, so the arrows may not appear until the next click. Not checked in a real webview (the e2e harness has no real webview).
- [ ] **Auto trace replaces the user's current trace** and its ticked rows, without asking.
- [ ] **`files:reveal` can grow the graph a lot.** Each first click opens up to 8 importers and all folders on their path; clicking several changed files adds up. No undo short of collapsing.
- [ ] **No keyboard path** to the first-click summary (mouse click only); no setting to turn it off.
- [ ] **Class field arrow functions and generators are thin.** `private x = () => fetch()` gets no "What it does"; `async *gen()` says only "Async." (yield not described). `React.memo(function Inner…)` consts are not in the function list.
- [ ] **Git cost.** Every summary of a changed file starts 3 git processes (status, diff, cat-file) and runs again on each save. In a repo without `.gitignore` for `node_modules`, `-uall` makes every `git status` walk it (only 5000 files are kept, but git still lists all).
- [ ] **First-click memory is per panel.** It now survives webview reloads, but closing and reopening the CodeMap panel starts empty, so the summary auto-opens again for the same file and status.
- [ ] **A restored auto trace reveals importers again.** If the webview reloads before the trace answer, the restored trace runs `files:reveal` again, re-opening importers the user may have closed meanwhile.
- [ ] **Git colour of hidden files at the workspace root is shown nowhere.** The root is never coloured, so a changed `tsconfig.json` or deleted file directly under the root has no visible mark (the legend still lists the status).
- [ ] **Symlinked files do not get Git colours.** The graph uses real paths, git reports the link path; they never match.
- [ ] **Folder colours are recomputed on every hover.** The webview node memo depends on the hovered node, so the walk over all changed files × depth runs on each hover; fine at hundreds of changes, may lag near the 5000 cap.
- [ ] **Live "just added / changed" marks do not follow open / closed folders** the way Git colours now do; a change inside a closed folder is only seen through its Git colour and the toast.
- [ ] **Long synchronous work on the extension host thread.** `scanWorkspace` (route analysis) and `FunctionFlowService.trace` (parses every file the trace reaches, now including rendered components) run in one blocking step. The worker watchdog no longer misfires because of it, but the UI and other messages still stall on big workspaces; the trace belongs in the parse worker.
- [ ] **Main graph: cached callee lists predate components.** The symbol index stores each function's callees in SQLite without the parser version, so functions not edited since the upgrade keep their old lists (no JSX / `new` uses) on double-click until they change. The Functions page is not affected (its own resolver).
- [ ] **`new Error()` / `new Promise()` / `new Date()` become nodes.** The built-in skip list (`console`, `JSON`, `Error`, …) applies to calls only, so `new` on built-ins adds external nodes to route traces and to "Other calls", and raises "Unresolved calls (N)".
- [ ] **Default-import name differs from the declaration.** `import Header from './Header'` with `export default function SiteHeader` resolves to `Header`, which the target file does not declare: the node has no line and cannot be expanded (also true for calls, but JSX makes it common).
- [ ] **`<React.Fragment>` / `<Ctx.Provider>` depend on import style.** With `import * as React` they show as package nodes; with a default import or a workspace context they are only under "Other calls".
- [x] **Variables: missed updates (verified, QA 19 Dec 2026).** Fixed (19 Dec 2026): a `find` / `findLast` / `at` / `get` result used directly is treated as an element (`rows.find(…)!.q = 2` → update `[].q`, `map.get(k)!.push(x)` → update `[]`); `for (const r of x)` and `for (const { k } of x)` track the loop bindings as elements (their reads are the loop's read); targets inside a destructuring assignment (`[a[0], a[1]] = …`, `({ k: x.k, ...x.rest } = src)`) are updates, and the reads on its right that compute the same targets are folded in; `x.length = 0` is a delete. Tests: `variable-flow.test.ts` (4 cases), `variable-flow.integration.test.ts` (fixture `cartEdits.ts`, through an import).
- [ ] **Variables: chained element results only count when chained (verified).** `z(rows.find(…)!)` passes the element into `z` but is not followed (a stored `const r = rows.find(…)` is). Any object with a `get` method is taken for a collection: `api.get('/x').data` is labelled `[].data`.
- [ ] **Variables: other loop shapes are not tracked (verified).** `for (const [a, b] of pairs)`, `for (r of rows)` with an outer `r`, `for (const [i, r] of rows.entries())`, `for (const v of Object.values(o))`, and a for-of head that is itself a destructuring target (`for ([o.k] of list)`, shown as a read). An element pushed into another array (`out.push(r)`) is not followed, as in callbacks.
- [ ] **Variables: `x.length = 0` is always a delete (verified).** On a plain object with a `length` field (`{ length: 3 }`) it is shown as deleting the whole object instead of updating `length`.
- [ ] **Variables: values stored in objects are lost (verified).** `const p = { v }; <Kid {...p} />` and a custom hook that returns `{ p, setP }` are not followed: only `return x`, direct arguments and named props are. Class components' `this.setState` is not tracked.
- [ ] **Variables: optional-chain writes are not conditional (verified).** `items?.push(1)` is an update without the `if` flag.
- [ ] **Variables: any `X.get('/path')` counts as an HTTP GET (verified).** `cache.get('/api/users')` becomes a backend source node. Route registrations are skipped only when the handler is an inline function or there are more than two arguments.
- [ ] **Variables: selector reads are a text heuristic.** In a file that mentions `useSelector` / `createSelector` / `getState` / `RootState` / `Selector`, any `param.<sliceName>` counts as a read of the slice (flagged "maybe" outside `useSelector` / `createSelector`), so an unrelated `order.products` can show up.
- [ ] **Variables: query keys from constants are not listed (verified).** `queryKey: [KEY]` or `productKeys.all()` is missed; only a literal first element counts. Keys that share their first element are merged.
- [ ] **Variables: no cap on accesses per node (verified).** 20 000 reads in one function produce 20 001 accesses and a 1.3 MB `variableFlow:data` message.
- [ ] **Variables: deeply nested expressions drop a whole file from the list (verified).** ~3000 nested parentheses overflow the recursive walk; the error is swallowed, so the file's variables silently disappear.
- [ ] **Variables: the file list goes stale.** Refresh re-reads file text but takes the file list from the route analysis, which is never re-run while the panel is open: new files are missing until the panel is reopened. Switching tabs remounts the tab, which rescans the workspace and forgets the selected variable.
- [ ] **Variables: traces run synchronously on the extension host.** The list yields every 40 files, a trace does not; slice selectors and query keys parse every file that contains the name.
- [ ] **Variables: possible Windows path-case mismatch (not verified).** Importers are matched on `normalizePath` strings; a drive-letter case difference between an import's `resolvedPath` and the file's `absolutePath` would hide that importer.
- [ ] **Shared nodes keep the first label.** A component both called (`Banner()`) and rendered (`<Banner />`) from different callers is one trace node; its label follows the first use seen.
- [ ] **Shift held before the webview has focus is missed.** Shift is tracked from the webview's own key events, so pressing it while focus is elsewhere (editor) and then dragging pans instead of selecting until Shift is pressed again inside the graph.
- [ ] **Node dragging not checked in a real webview after the drag switch.** Simulated drags do not move nodes in the browser harness under either the old or the new settings, so this could not be verified either way; worth a manual check.
- [ ] **Function summary: no callers from other files.** "Used in this file by" covers the same file only; cross-file callers need the import trace.
- [ ] **Function summary: class "used by" is usually empty.** `new UserService()` and calls through an instance (`svc.load()`) are not resolved to the class; only `this.x()` and `Class.static()` are.
- [ ] **Function summary: shadowed names.** A local variable or parameter named like a top-level function is listed as a call to that function.
- [ ] **Stale build after a rebuild.** When `out/` is rebuilt while VS Code is open, the reloaded webview can send messages the old extension host does not know; the host logs a raw zod error. A build-id handshake on `ready` would let the webview say "reload the window".
- [x] **Runtime traces have no transport.** Fixed by Phase 11 (branch `feat/runtime-transport`, see decision 11). The client is a bundle at `out/runtime/index.js`, not yet an npm package.
- [ ] **Param-mounted routers leak real values and miss route matching.** For `app.use('/tenants/:tid', router)`, `resolveExpressRoutePattern` uses `req.baseUrl` (the *matched* path), so `routePattern` becomes e.g. `/tenants/SECRET-42/orders`. That breaks host-side route resolution and contradicts the "route template only" telemetry promise; Phase 11 now sends it across processes. (Pre-existing in instrumentation, verified Dec 2026.)
- [ ] **Stale endpoint file can leak the trace token.** If VS Code dies without stopping the server, `endpoint.json` survives. An app that starts later sends its Bearer token and traces to whatever process now owns that port (verified). The file's `pid` is not checked.
- [ ] **Client resolves the endpoint once.** If the trace server restarts (new port/token), a running app keeps posting to the old one and every batch is dropped until the app restarts.
- [ ] **Default sink batch can exceed the server's body cap.** 500 events with long file paths/names (~2.5 KB each) exceed 1 MiB → 413 and the whole batch is dropped (verified).
- [ ] **Single large strings are accepted and retained.** A token holder can send one ~900 KB `functionName`; it is stored as-is in the collector (bounded only by retention counts, not bytes).
- [ ] **Queued events are lost on process exit** unless the app calls `sink.close()`; the timer is unref'd and there is no `beforeExit` hook.
- [ ] **One endpoint file per user.** Two VS Code windows with trace servers: apps connect to whichever wrote the file last.
- [x] **Typecheck fails on `main`.** `shared/graph.ts` called `z.record(z.unknown())` with one argument, invalid in zod 4 (TS2554 ×2; type-only, parsing worked). Fixed 20 Dec 2026: `z.record(z.string(), z.unknown())`.
- [ ] **Stale route traces.** `routeTraceCache` in `ArchitecturePanel` is never invalidated — not by the file watcher, not by Refresh Graph.
- [ ] **Multi-root workspaces ignored.** `folders[0]` is hardcoded in `ArchitecturePanel` and `architectureCommands`.
- [ ] **Dead protocol messages.** `search:query`, `filter:update`, `node:select`, `viewMode:set` are no-ops on the host. (Search itself now uses `index:search`.)
- [x] **Single-worker "pool"** (see decision 7). Was already multi-worker; its priority queue was broken (user clicks queued behind prefetch). Fixed Dec 2026.
- [ ] **Opening a file is only documented in the "?" help popover.** Ctrl/Cmd+click is listed there, but there is no open button on nodes, and a plain click on a non-source file does nothing.
- [x] **Slow first clicks after the panel opens.** All workers loaded TypeScript at once (first parse ~11 s on an 8+ core machine). Fixed Dec 2026: staggered on-demand startup (first parse ~0.8 s cold).
- [ ] **First click right after opening can wait for a prefetch chunk** on the single warm worker (~2–3 s on a cold project) until the pool grows.
- [ ] **Function-first imports:** shadowed import names count as uses (no scope analysis); dynamic `import()` inside a function stays file-level; imports through a barrel (`index.ts` re-exports) are never routed to functions and their hover names can be empty; every graph change rebuilds all import edges (cost grows with opened files); many functions × many imports means many arrows.
- [ ] **Hover name is mouse-only.** Keyboard focus / selection does not update the toolbar name, and on a touch screen there is no hover.
- [ ] **Flow animation cost:** with Flow on, every visible import edge animates; hundreds of edges keep the webview repainting (no cap / pause when idle).
- [ ] **Barrel re-exports show no names on hover.** `export * from` / `export { x } from` create import edges but are not imports with bindings, so their name list is empty.
- [ ] **Flow toggle is not persisted** across panel close / reload (no webview state).
- [ ] **A cancelled or timed-out parse keeps its worker busy** until the worker finishes (or forever, if stuck); only the start watchdog replaces workers.
- [ ] **Retry after a timeout runs on a possibly still-stuck pool** (same worker if it is the only one), so the retry can time out too: 2 × 60 s before the error.
- [ ] **Little feedback while a parse waits.** "Parsing x.ts…" stays the same while the request waits for a booting or busy worker (no elapsed time / queue position in the UI). Since Dec 2026 a worker that never loads errors after 20 s and the CodeMap output log shows every step, but a long-running (not stuck) parse still has no timeout.
- [ ] **A worker that never loads is replaced by another that may also never load** (e.g. debugger holding every new worker): the user gets a 20 s error per attempt, not a fix.
- [ ] **Unexplained: in the user's F5 dev host the parse workers never answered** (empty symbol index, "Parsing index.ts…" forever) while the same build works in a clean VS Code 1.151 on the same folder. Suspected: the debugger attached by F5. Awaiting the CodeMap log from the user's window. Re-checked 17 Dec 2026: the user's only index (`ClickStorm Leaderboard`, F5 dev host, 03:08) has the schema but 0 files / 0 symbols; that build had no CodeMap log. The current build passes `tests/vscode` (real VS Code 1.151, real worker, `node:sqlite`) on the small-app fixture, this repo and a copy of ClickStorm with a space in its path: files are stored in SQLite and their functions shown.
- [x] **Parse cache outlived parser changes.** Entries were fresh by content hash alone, so after a parser fix the graph kept showing the old parser's symbols (e.g. none) for every unchanged file, and those files never reached the symbol table on expand. Fixed 17 Dec 2026: `parserVersion` stamp (docs/09); regression tests `tests/parse-cache-version.test.ts` and `tests/vscode` (stale-entry relaunch).
- [ ] **Symbol table also outlives parser changes.** `SymbolIndex.syncFile` is a no-op when the file's content hash equals `symbols_hash`, so declarations extracted by an old `extractDeclarations` stay in search/resolution until the file is edited (or Clean + re-index); the parse-cache stamp does not reach it.
- [ ] **Parser hash is computed once per `npm run watch`.** Parser edits during a watch session do not change `PARSER_VERSION`; restart the watcher (or run `npm run compile`). It also does not cover `src/utils`, `shared` or a TypeScript upgrade (bump `SCHEMA` in `src/parser/version.ts` for those).
- [ ] **Parse-cache writes bypass `IndexService`'s never-throw guard.** `SqliteParseStore` calls `SymbolIndex` directly, so a database error (e.g. `SQLITE_BUSY` past the 3 s timeout) makes `FileCache.setAsync` throw and the expand fail, and the store keeps writing after `IndexService` has disabled itself.
- [ ] **`npm test` (vscode-test) runs a stale test.** `.vscode-test.mjs` loads `out/test/**/*.test.js`, which esbuild never builds (the file there dates from July). Real-VS-Code coverage is `node tests/vscode/run.mjs` (`npm run test:vscode`).
- [ ] **Extension host stalls.** VS Code flagged CodeMap as making the extension host unresponsive (~470 ms, 16 Dec, profile in `%TEMP%/exthost-e6e2c2.cpuprofile`); the host does synchronous `readFileSync`, hashing, directory listing and `DatabaseSync` work.
- [ ] **Stale extension host after a rebuild looks like a hang.** A dev host that is not reloaded mixes the new webview with old host code; nothing tells the user to reload.
- [ ] **Single click also toggles a folder/file you only meant to select.** Clicking a green/amber node to clear its live-change highlight now expands or collapses it too (decision 17).
- [ ] **Slow double-click toggles twice.** A double-click slower than the OS double-click time arrives as two `detail: 1` clicks, so a folder opens and closes again.
- [ ] **Fast click on a node that just appeared under the pointer is ignored.** The browser counts it as the 2nd click (`detail: 2`) of the previous click on another node, if the layout moved a new node under the cursor.
- [ ] **Ctrl + click also adds the node to React Flow's selection** (`multiSelectionKeyCode` is Control on Windows/Linux); on macOS Ctrl + click is a right-click, so only Cmd + click opens.
- [ ] **No keyboard expand.** Enter/Space on a focused node only selects it; there is no keyboard way to expand a folder or file.
- [ ] **Single-click not covered by a real-UI test.** `tests/single-click-expand.integration.test.ts` drives `nodeGestureAction` → ExplorerService, not real DOM clicks in the webview.
- [ ] **Help popover is hover/focus only.** No click-to-pin, and Esc does not dismiss it while the pointer stays over it; in Route Trace mode it still lists the architecture gestures (there double-click opens the file and a single click does nothing).
- [ ] **User parse still waits for a running prefetch task.** One task per worker, but a prefetch chunk (8 files, full parse) already running is not pre-empted; on large files that can be hundreds of ms.
- [ ] **Names-only mode is not configurable from VS Code.** `fileDetail: 'full'` exists only as a constructor option.
- [x] **Root `tsconfig.json` checked webview files without DOM types.** Tests import webview components (`App.tsx`, `Nodes.tsx`, `TracePanel.tsx`), so `npm run typecheck` reported `window` / `requestAnimationFrame` / `e.target.value` errors (53 by 20 Dec 2026). Fixed 20 Dec 2026: `tsconfig.json` has `DOM` + `DOM.Iterable`; since the compiler no longer stops extension-host code from using browser globals, ESLint `no-restricted-globals` bans `window`, `document`, `requestAnimationFrame`, `cancelAnimationFrame`, `localStorage`, `sessionStorage`, `HTMLElement`, `Element` in `src/**` and `shared/**` outside `src/webview` (`vscode.window` is unaffected).
- [x] **Route tracer found routes only on Express apps/routers created in the same file** (probed 20 Dec 2026: 0 routes for Fastify, Koa, Hono, NestJS, Next.js and `register(app)`). JS/TS part fixed 21 Dec 2026: `extractRoutes` covers Express, Fastify, Koa, Hono, NestJS, Next.js (docs/05 § `extractRoutes.ts`). Other languages are still open (next entry).
- [ ] **Route tracer: Python (FastAPI/Flask/Django), Go, Java/Kotlin (Spring), Rust, C++ are not parsed.** Needs a parser per language (`web-tree-sitter` + one WASM grammar each); order in plan.md § Proposed.
- [x] **Route detection by name invented routes** (`import { api } from './client'; api.get('/users', { params })`, `api.post('/login', data)`, a PixiJS `Application` parameter). Fixed 21 Dec 2026: name-only receivers need a handler-shaped last argument, a parameter typed with another package's type is not a server, and `api` is not an imported server name (docs/05 § `extractRoutes.ts`).
- [ ] **Name-only matching can still invent a route** when the "handler" is plausible: an imported `app` / `router` client whose last argument is another import (`app.get('/users', cfg)`), an untyped `api` / `server` parameter given an inline callback (`api.get('/users', (res) => res.data)`), a project type called `Application` or ending in `App` / `Router` / `Server` (even when it is an alias of an HTTP client), and a typed Express `app.get('/x', { a: 1 })`. These show as `medium` confidence (`high` for a project type named `Application`).
- [ ] **Handlers built by a call with no function inside** (`app.get('/x', makeHandler())`) and routes on a class field (`this.app.get(...)`) are not found.
- [ ] **Chained registrations are missed or half-read.** `app.get('/a', h).post('/b', h)` (Hono, Fastify, Koa) records only the first; Express `app.route('/x').get(h).post(h)` records none (pre-existing). Array paths (`app.get(['/a', '/b'], h)`) and template-literal paths are skipped.
- [ ] **Route prefixes stop at the file.** A router exported from `routes.ts` and mounted in another file (`app.use('/api', userRouter)`), a Hono sub-app imported from another file, a Nest `setGlobalPrefix()` / `@Controller({ version })`, and `register(plugin, { prefix: CONSTANT })` are not combined: the route shows without the prefix (the constant case is `low` confidence), which also stops runtime spans from matching it.
- [ ] **Nest inherited routes and Next.js re-exports.** `class C extends Base` does not inherit `Base`'s routes; `export { GET } from './handlers'` and `export const { GET, POST } = handlers` (next-auth) in `route.ts` are not read. A folder called `app` in a non-Next project containing `route.ts` with an exported `GET` is read as a Next route.
- [ ] **Route extraction recurses on very long call chains.** A 6000-call method chain throws `Maximum call stack size exceeded` in the extractor; the analyzer records it as a per-file error (the other files are unaffected).
- [ ] **Packaged-extension check is manual.** The e2e suite only runs against the source tree. To run it against the `.vsix`, unpack it, point `extensionDevelopmentPath` at the unpacked `extension/` folder AND bundle the tests (with mocha not external) inside it; otherwise VS Code cannot map the test files to the extension and the webview-spy tests time out. 20 Dec 2026: 19 pass, 1 pending, same as the source build.
- [ ] **README test badge is stale.** It says 257 unit tests passing; the suite has 903 (902 pass, 1 skipped on Windows).
- [ ] **No CI step builds the `.vsix`.** Package contents (stray folders such as `.freebuff/`, old `out/` stubs) are only visible in the `vsce package` file list.
- [ ] **DOM types are still visible to extension-host code for anything the lint rule does not list** (e.g. `navigator`, `fetch` DOM overloads, `MouseEvent` types). A separate test tsconfig would be stricter but adds a third `tsc` run.
- [ ] **`npm run typecheck` is not part of `pretest`** (compile + lint only) and esbuild does not type-check, so type errors can land unnoticed.
- [ ] **`npm test` (`vscode-test`) runs a stale scaffold.** `.vscode-test.mjs` runs `out/test/**/*.test.js`, which holds only `extension.test.js` built in July from `src/test/extension.test.ts`; `esbuild.mjs` never rebuilds it. The real suites are `npm run test:unit` and `npm run test:vscode`.
- [ ] **`worker-pool-diagnostics` "busy main thread" test is load-sensitive.** With `startTimeoutMs: 400` and a 150 ms slow-ready worker, it failed once ("did not start within 0.4 s") while `test:vscode` and `tsc` ran at the same time; 5/5 passes alone.
- [ ] **Symbol index: CommonJS `require()` imports are not resolved.** Only ESM `import` bindings feed the resolver; `const x = require('./m')` callees stay unresolved (CJS *exports* are indexed).
- [ ] **Symbol index: `new X()`, method calls on instances and calls through object members** are not call edges (pre-existing call extraction limit), so the resolver never sees them.
- [ ] **Symbol index: 1–2 character searches are prefix-only** (substring needs ≥ 3 characters for the trigram index).
- [ ] **Symbol index: Clean with the panel closed** removes history and missing files but cannot re-index changed files (needs the panel's worker pool).
- [ ] **Symbol index: no size cap for files the user expands.** Idle indexing skips > 512 KB and `*.min.js`, but expanding or resolving into such a file still indexes it.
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
- [x] **Closing a folder left files on the graph.** Import-target file nodes added by an expanded file were owned by nothing, so collapsing the file or its folder left them floating; collapsing a caller's folder also removed callee functions shown by another open file. Fixed 17 Dec 2026: import targets are tracked under the importing file and `collectCollapse` keeps a node while an owner outside the collapse remains (tests `folder-collapse.integration.test.ts`, `tests/vscode`).
- [ ] **A live edit that drops an import leaves the target file floating.** The import edge is removed but the stub file node (and its `childrenOf` link) stays, unconnected, until the importing file or its folder is collapsed.
- [ ] **Full redraw drops import and call lines (pre-existing, verified in a browser).** `layoutGraph` (`src/webview/layout/autoLayout.ts`) lays out with tree edges only and returns only those on the ELK/dagre path, so after `graph:full` (Refresh, panel reopen) the canvas has no import or call lines until the next patch. With import trace: the panel lists rows but checking them draws nothing.
- [ ] **Import trace search is not live.** The result is taken once when the trace opens; edits to the workspace (new importers, renamed exports) show only after tracing again.
- [ ] **Import trace search cost:** the first trace on a large, unindexed workspace parses every source file (up to 5000) before answering; no progress count, no cancel (closing the panel only ignores the answer, the parse continues). Files > 512 KB and minified files are skipped, so their imports are missing.
- [ ] **Import trace: rows not on the graph cannot be drawn.** They offer "open" (editor) only; there is no "add to graph" for them.
- [ ] **Import trace search misses:** `require()`, imports in `.vue` / `.svelte` / non-TS files, path aliases the tsconfig resolution does not know, and dynamic `import()` attributed to a function (file trace only).
- [ ] **Import trace: hidden import-target stubs cannot be traced** (they are not drawn until a row that reaches them is checked), and their layout slot stays empty.
- [ ] **Import trace: context menu is not clamped** to the canvas; right-clicking near the right / bottom edge puts it partly off-screen. No keyboard way to open it besides the context-menu key (untested).
- [ ] **Import trace: selection is lost** when tracing another node or closing the panel (one trace at a time, not persisted).
- [ ] **Import trace UI is checked by a manual headless-Chrome script, not CI.** `tests/import-trace*.test.ts` cover the model; the DOM flow (right-click → menu → panel → lines) was verified once on the built bundle.
- [x] **Function flow: class methods are not traceable.** Fixed 18 Dec 2026 (§ 19 "Class methods"; tests `class-method-calls.test.ts`, `class-flow.integration.test.ts`).
- [ ] **Function flow: classes imported through a barrel lose their methods (verified).** `import { AuthService } from '../services'` with `export * from './AuthService'` in `services/index.ts` points the call at `index.ts`, which has no `AuthService.login` → `missing-symbol`; the flow stops there. Common in larger codebases.
- [ ] **Function flow: inherited members are not followed (verified).** `this.audit()` where `audit` is defined on a base class → `missing-symbol`; `super.x()` is not traced either.
- [ ] **Function flow: receivers without an annotation or `new` are untyped.** `const svc = getService(); svc.run()` and `const c = Foo.create()` (no annotation) are not resolved (no type checker / return-type inference); DI by interface or token (`@Inject(TOKEN) repo: IRepo`) ends at `missing-symbol`.
- [ ] **Function flow: local receiver types are flat per function.** The same variable name declared with different classes in two blocks resolves both calls to the last declaration.
- [ ] **Function flow: `#private` methods and overloads.** `this.#x()` is not resolved; for overloaded methods the list and ↗ point at the first overload signature, not the implementation.
- [x] **Function list said "No functions found" with an outdated extension host.** A newer webview with an older host (no `functions` field) showed an empty workspace. Fixed 18 Dec 2026: `describeFunctionCatalog` tells apart host-outdated / empty / no-match / limited (tests `functions-list*.test.ts`); the host logs the function count after analysis.
- [ ] **Function list: `.mjs` / `.cjs` files are never scanned** (`isSourceFile` regex in `src/scanner/ignore.ts`), so such workspaces show an empty list. Also affects the explorer.
- [ ] **Function list: functions nested in an IIFE or another function are not listed** (only top-level declarations).
- [ ] **Function list: multi-root workspaces analyse only `folders[0]`.**
- [ ] **Host/webview version mismatch is only detected when `functions` is missing.** No build stamp is exchanged.
- [ ] **Function list: the "empty" message hard-codes the scanned extensions;** it drifts if `isSourceFile` changes. `routeTrace:data` (~0.6 MB on large workspaces) has no size cap.
- [ ] **Multi-select: Ctrl/Cmd + A and Esc are window-wide while the graph is shown.** With the Summary / Trace panel open, Ctrl+A on its text selects graph nodes instead of the text (inputs are excepted). Esc on an open context menu also clears the selection.
- [ ] **Multi-select: the selection and moved positions are lost on Refresh and on a full re-layout** (node size change, `graph:full`); there is no "undo move" or "reset layout" for a dragged group.
- [ ] **Multi-select: the function-flow graph (Route Trace → Functions) has no selection or dragging;** its layout is computed and nodes are fixed.
- [ ] **Route traces still cannot start at a method.** `router.post('/login', controller.login)` handlers are resolved by simple name in `resolveEntryHandler`, so method handlers stay unresolved in the Routes tab (the Functions tab can trace them).
- [ ] **Function flow: PascalCase classes are listed as functions.** The parser tags classes such as `ArchitecturePanel` / `ExplorerService` as `Component`, so they appear in the Functions list and "trace" their class body.
- [ ] **Function flow is stale after edits.** It is built from the same never-invalidated analysis as `routeTraceCache` (see "Stale route traces"), and its `CallChainContext` keeps file text and ASTs, so the list and traces do not change until the panel is reopened.
- [ ] **Function flow traces run synchronously on the extension host.** A trace parses every file it reaches (first `activate` trace in this repo ≈ 330 ms, 162 nodes); on large workspaces this can stall the host.
- [ ] **Function flow: "Unresolved calls (N)" counts library calls.** The analyzer records every external call as `external-module`, so N is mostly library calls already drawn as `lib` nodes (131 of 131 for this repo's `activate`).
- [x] ~~**Function flow: no keyboard re-root.**~~ Moot: clicking a node no longer re-roots (18 Dec 2026).
- [ ] **Function flow: no way to trace from a node in the graph.** Since node clicks stopped re-rooting, continuing past the depth limit means finding that function in the Functions list; there is no "trace from here" action on a node.
- [ ] **Function flow state is lost when switching tabs.** Routes → Functions → Routes → Functions unmounts the tracer: history, expansions and the answer cache start over.
- [ ] **Function flow: drive-letter case.** Keys compare paths as strings; if TypeScript resolution reports a callee's path with a different drive-letter case than the scan, the definition line is not found (call-site line shown) and the list does not highlight the current root.
- [ ] **Function flow: main-flow choice around recursion is approximate.** Chain lengths are memoised while a cycle is being walked, so with mutual recursion the "longest chain" can be under-counted and a different call chosen as main.
- [ ] **Summarize: only TS/JS code is understood.** Python, Go, CSS, etc. get line/word counts and key sentences, no declarations.
- [ ] **Summarize: no prose summary of what code does.** Functions without JSDoc show only their signature; Markdown "key points" are sentences copied from the file (extractive), not rewritten.
- [ ] **Summarize: package descriptions need `node_modules`.** Before `npm install` only the built-in role table explains packages; a symlinked package (pnpm, workspaces) is read through its link, which may point outside the workspace.
- [ ] **Summarize: virtual files** (non-`file` schemes: remote file systems, git diffs) are summarized from their text only; `package.json` there gets no installed descriptions.
- [x] **Summarize: large TS/JS files were slow.** `plainClass` → `methodsOf` scanned every declaration per declaration (O(n²), 20 000 functions ≈ 8 s). Fixed 18 Dec 2026: methods grouped by owner once; 20 000 functions now ≈ 1 s (parse + extraction). Test `tests/file-summary-qa.test.ts`.
- [x] **Summarize: Dockerfile with many `\` continuation lines hung.** Fixed 18 Dec 2026: each line is tested on its own and the parts are joined once (150 000 continued lines < 2 s).
- [x] **Summarize: secrets outside `.env*` were shown.** Fixed 18 Dec 2026: `.envrc`, `.npmrc`, `.yarnrc`, `.pypirc`, `.flaskenv` list key names only; files named like secrets (`secrets.txt`, `*.pem`, `id_rsa`, `.netrc`, …) or containing a private-key block show no content; `redactSecrets` masks values in text key points, Markdown prose and commands, package.json scripts/fields, Dockerfile `CMD`/`ENTRYPOINT`/`FROM`, and doc comments (`KEY=value`, `--password x`, `user:pass@` URLs, vendor token shapes, long random strings).
- [x] **Summarize: tool directives read as docs.** Fixed 18 Dec 2026: lint/coverage/compiler/region one-line comments are skipped (the JSDoc above them is still found), also at the top of the file.
- [x] **Summarize: Markdown edge cases.** Fixed 18 Dec 2026: multi-line setext headings; 4-space indented code blocks (not after a list item, not inside a paragraph); folded / literal front-matter titles; "Covers:" only lists headings that start with a topic word or are ≤ 3 words.
- [x] **Summarize: `'use client'` hid the file description; PascalCase non-components in `.tsx` were listed as components.** Fixed 18 Dec 2026: directive prologues are skipped; components are decided by structure in the summary (class extends `(Pure)Component` or has `render()`; function returns JSX, is typed `FC`, or wrapped in `memo`/`forwardRef`). The graph still uses the parser's name heuristic (see "Function flow: PascalCase classes are listed as functions").
- [ ] **Summarize: secret detection is pattern-based (verified).** A credential in prose without a key name, flag or known token shape ("the password is hunter2") is shown. The reverse also happens: a secret-ish word followed by `:` masks ordinary text — "Token: see the docs" → "Token: ••• the docs", "Secrets: `.env*` …", the code snippet `constructor(private auth: AuthService)`, `pass: true`, `pwd=/usr/local/bin` (3 of 5 609 lines of this repo's docs changed).
- [ ] **Summarize: Markdown headings are not redacted (verified).** A token in a heading shows in the Outline and in the headline's "Covers:".
- [ ] **Summarize: `.env` multi-line quoted values (verified).** Continuation lines of a quoted value that contain `=` are listed as variables (e.g. the base64 line `Zm9vYmFy=` of a quoted private key appears as a variable name).
- [ ] **Summarize: doc comments starting with "global" or "jsx" are dropped (verified).** `// global cache for parsed files.` is taken for an ESLint `global` directive, so the declaration below gets no description.
- [ ] **Summarize: `React.createElement` components without JSX are listed as functions** in `.ts` files (the summary now decides by structure: JSX, `FC` type, `memo`/`forwardRef`).
- [ ] **Summarize from the graph: links escape the workspace check (verified).** `isInside` compares resolved paths, not real paths, so a file reached through a symlink or junction inside the workspace that points outside passes. The Explorer menu can summarize any file anyway, so this widens nothing a user can do, but the webview message is not limited to real workspace files.
- [ ] **Summarize from the graph: file nodes only.** Right-clicking a function, component or class shows only Trace; there is no "Summarize file" for the file it belongs to.
- [ ] **Graph right-click menu: no arrow-key navigation.** With two items, ↑/↓ do nothing; Tab moves between them and Esc closes.
- [ ] **Webview reload keeps the graph but not view state.** `resend()` restores nodes and expansions; the trace panel, ticked import lines, live new/modified highlights and the camera position start over.
- [ ] **`resend()` is not queued behind running expands.** It reads the graph right away; a reload during an expand gets the graph from before that expand, then the expand's patch (patches upsert/remove by id, so this should converge, but it is untested).
- [ ] **Running "Open Architecture" again resets the graph.** The command calls `bootstrap()` on the existing panel, which clears every expansion (unchanged by the `ready` fix).
- [ ] **Summarize: the panel is not live while typing.** It refreshes on save of the summarized file; unsaved edits show only when Summarize is run again.
- [ ] **A file kept by an outside import keeps its expansion.** If `b/y.ts` is expanded and `a/x.ts` (open) imports it, closing `b/` keeps `y.ts` with its functions, now attached only by the import edge. Collapsing it to a plain import target may be the expected behaviour.

---

## Where to add features (decision-aligned)

| Feature | Put it here | Avoid |
|---------|-------------|-------|
| New message | `shared/messages.ts` first | Ad-hoc untyped posts |
| New node kind | `shared/graph.ts` + Nodes + explorer | Webview-only kinds |
| Faster open | Keep lazy listing | Accidental full scan in bootstrap |
| Persistence | `SymbolIndex` (new table) / `DiskCache` | Ad-hoc writes from the webview, a second database |
| Symbol lookups | `IndexService` + `SymbolResolver` | Whole-workspace scans |
| Search | Host query + `search:results` | Client-only fake index |

## Related docs

- [01-project-overview.md](01-project-overview.md)
- [09-database.md](09-database.md)
- [10-workers.md](10-workers.md)
