# CodeMap Roadmap

This roadmap extends the existing architecture visualizer without breaking the lazy interactive explorer.

## Phase 1 — Static Folder + File Graph

Workspace scan, worker-thread import/export parsing, React Flow graph, ELK/Dagre layout, manual refresh.

## Phase 2 — Live Incremental Updates

File watcher, on-disk cache, incremental reparse + `graph:patch`.

## Phase 3 — Function-Call Graph, Search, Filters

Function/component nodes, limited static call edges, search, filter toggles.

## Phase 4 — Scale & Polish

Performance targets, tooltips, keyboard shortcuts, folder zoom polish.

---

## Phase 5 — Workspace Analysis & Agent Architecture Documentation

Introduce a production-grade eager analysis pipeline separate from the existing lazy `ExplorerService`.

### 5.1 WorkspaceAnalysisService

`src/analysis/WorkspaceAnalysisService.ts` performs eager full-workspace scans using the existing scanner, parser, dependency index, and graph generator. Returns structured `WorkspaceAnalysisResult` without mutating `ExplorerService` or requiring the webview.

### 5.2 Shared Analysis Model

`src/analysis/types.ts` defines structured analysis types (project metadata, files, modules, dependencies, cycles, limitations) independent of Markdown or UI.

### 5.3 ArchitectureAnalyzer

`src/documentation/ArchitectureAnalyzer.ts` converts `WorkspaceAnalysisResult` into a deterministic `ProjectArchitecture` model with entry points, modules, important files, dependencies, cycles, and limitations.

### 5.4 Role Classification

`src/documentation/roleClassifier.ts` applies confidence-based heuristic role classification (entry-point, controller, service, worker, ui, etc.).

### 5.5 Architecture Document Builder

`src/documentation/ArchitectureDocumentBuilder.ts` generates deterministic `PROJECT_ARCHITECTURE.md` and condensed agent context from `ProjectArchitecture`.

### 5.6 VS Code Commands

- `CodeMap: Generate Architecture Document`
- `CodeMap: Update Architecture Document`
- `CodeMap: Copy Agent Context`

### 5.7 Configuration

- `codemap.architectureFile`
- `codemap.documentation.includeFunctionDetails`
- `codemap.documentation.includeDependencyGraph`
- `codemap.documentation.agentOptimized`

### 5.8 Tests

Unit tests for workspace analysis, entry-point detection, role classification, Markdown generation, deterministic output, and edge cases.

---

## Phase 6 — Static HTTP Route Intelligence

Static HTTP route detection built on `WorkspaceAnalysisService`. Phase 6A implements Express route extraction with a framework-neutral `RouteDefinition` model, `RouteAnalyzer`, and `RouteGraphBuilder` (`Route` nodes, `handles`/`servedBy` edges).

### 6A — Express (implemented)

- `src/parser/extractRoutes.ts` — AST-based Express route extraction
- `src/routes/types.ts` — `RouteDefinition` model
- `src/routes/RouteAnalyzer.ts` — workspace route analysis
- `src/routes/RouteGraphBuilder.ts` — route → graph conversion layer

Supports: `app.get/post/...`, `router` patterns, static mount prefixes, nested mounts, inline handlers, controller member handlers, handler symbol resolution, false-positive avoidance, unresolved dynamic prefix detection.

### 6B+ — Later Phase 6 work

- Fastify route extraction
- Next.js App Router and Pages API route extraction

## Phase 7 — Multi-Hop Static Call Tracing

Bounded BFS static call-chain analysis from route handlers via `CallChainAnalyzer`. Produces `StaticRouteTrace[]` — explicitly **not** runtime execution traces.

- `src/routes/CallChainAnalyzer.ts` — BFS traversal reusing `resolveCalls` / `resolveFunctionCallees`
- `src/routes/CallTraceGraphBuilder.ts` — optional `StaticRouteTrace` → `GraphPatch` conversion
- Opt-in via `WorkspaceAnalysisOptions.includeCallChains` (default: false)
- Configurable `callChainMaxDepth` (default: 8)

Supports: linear chains, branching, async call patterns (via existing resolver), cycles, recursion, external modules, unresolved dynamic dispatch, depth truncation, deterministic symbol IDs.

## Phase 8 — Route Trace Visualization (implemented)

Dedicated webview experience for exploring `StaticRouteTrace[]`:

- `shared/routeTrace.ts` — trace projection, depth filtering, route sorting, unresolved labels
- `src/webview/components/RouteTraceView.tsx` — route selector, metadata panel, depth filter, trace graph
- `src/webview/routeTrace/layoutTraceByDepth.ts` — depth-based vertical layout for trace projection
- Route selector with method/path filtering
- Static analysis banner (not runtime execution)
- Depth-based trace graph projection via existing React Flow (`ArchitectureGraph` trace mode)
- UI depth filter (no re-analysis on slider change)
- Cycle, external, and unresolved call indicators
- Source navigation via existing `node:open` integration
- Opt-in via **Route Trace** toolbar button or `CodeMap: Open Route Trace` command
- View mode toggle (`architecture` | `route-trace`) preserves underlying architecture graph state

### 8B — Trace by function (implemented, Dec 2026)

Route tracer sidebar tabs **Routes | Functions | Functionalities (soon)**. **Functions**: searchable list of workspace functions; click one for its static call flow — main flow left → right, utilities / library / side calls as collapsible branches below; clicking a node keeps the graph (no re-root; pick from the list instead, breadcrumb + Back). See docs/14 § 19.

- `src/routes/CallChainAnalyzer.ts` `analyzeFunction`, `src/routes/FunctionFlowService.ts`
- `shared/functionFlow.ts` (layout rule + grid placement, pure)
- `src/webview/components/FunctionTracer.tsx`, `FunctionFlowGraph.tsx`, `hooks/useFunctionFlow.ts`
- Messages `functionFlow:request` / `functionFlow:data`; `routeTrace:data.functions`

## Phase 9 — Runtime Execution Tracing

Runtime observations are kept separate from static analysis:

```text
StaticRouteTrace  = source-derived possible call structure
RuntimeTrace      = observed execution for one actual run/request
TraceOverlay      = derived comparison between the two
```

Future UI overlay consumes `TraceOverlay` without replacing static structure.

### Phase 9A — Runtime Trace Protocol & Collector (implemented)

- `src/runtime/types.ts` — `RuntimeTrace`, `RuntimeSpan`, serializable event union, Zod wire schemas
- `src/runtime/TraceCollector.ts` — ingests runtime events, manages sessions, exposes completed traces
- `src/runtime/TraceSession.ts` — per-request span registry, parent-child relationships, timing/errors
- `src/runtime/TraceCorrelation.ts` — exact-match correlation to existing static `symbolId` values

Supports: trace/span lifecycle, nested spans, error preservation, producer timestamps, out-of-order events, unresolved spans, route ID attachment, deterministic serialization.

Does **not** include instrumentation, OpenTelemetry, or UI overlay.

### Phase 9B — Static ↔ Runtime Correlation (implemented)

- `src/runtime/TraceOverlay.ts` — `createTraceOverlay()`, `TraceOverlay`, overlay nodes/edges, metrics
- `src/runtime/TraceCorrelation.ts` — extended with `StaticTraceNodeIndex`, `correlateSpanToStaticNode()`, explicit match precedence
- `shared/traceOverlay.ts` — wire schemas, `enrichSnapshotWithOverlay()` for minimal Phase 8 plumbing

Supports: observed/unobserved/runtime-only/unresolved semantics, static edge observation, multi-invocation metrics, error preservation, deterministic output.

Does **not** include instrumentation or final runtime UI polish.

### Phase 9C — Express Runtime Instrumentation (implemented)

- `src/runtime/instrumentation/` — opt-in Express middleware, async context, explicit span helpers
- `instrumentExpress()` emits `RuntimeTraceEvent` into `TraceCollector`
- `withCodeMapSpan()` / `withCodeMapSpanSync()` for explicit nested function spans
- `createRouteResolverFromDefinitions()` maps Express route templates to static `routeId`
- Safe request metadata only (method, route pattern, status code — no headers/bodies/cookies)

Does **not** include Fastify/Next.js instrumentation, OpenTelemetry, or final runtime UI.

### Phase 9D — Runtime Overlay UI (implemented)

- Route Trace **Static** / **Runtime Overlay** display modes
- Runtime trace selector and refresh in `RouteTraceView`
- Overlay observation badges on graph nodes and edges (observed / unobserved / runtime-only / unresolved)
- Runtime metrics and error detail panel
- `RuntimeTraceRegistry` shared collector for extension host + instrumentation
- Message protocol: `runtimeTrace:list`, `runtimeTrace:overlay`, `runtimeTrace:select`, `runtimeTrace:refresh`

Future: Fastify/Next.js instrumentation and live trace streaming remain out of scope.

---

## Phase 10 — Production Hardening & Benchmarking (in progress)

Establish a measurable production-readiness baseline without adding new user-facing frameworks.

### 10A Performance Baseline (implemented)

- `tests/performance/` benchmark suites with `npm run benchmark*` scripts
- Synthetic workspace generator for repeatable size scenarios
- Measured hotspots fixed with evidence:
  - `createCallResolver` / per-analysis AST cache (call-chain analysis)
  - `SourceTextCache` (eliminate redundant disk reads)
  - `mayContainExpressRoutes` pre-filter (skip handler files that only import express types); now `mayContainRoutes` for all JS/TS frameworks
  - Map-based lookups in overlay projection, module analysis, and layout helpers
  - `layoutGraph` uses hierarchy edges only; large graphs use incremental tree layout
- Internal `AnalysisTimings` on `WorkspaceAnalysisResult`

### 10B Runtime Reliability (implemented)

- Bounded trace retention in `TraceCollector` (`maxCompletedTraces`, `maxSpansPerTrace`, `maxActiveTraces`)
- `withCodeMapSpan` concurrency fix (immutable AsyncLocalStorage contexts)
- Lazy span sorting in `TraceSession` (sort once in `toTrace()`)
- Late-event rejection for completed traces

### 10C Memory & Retention (implemented)

- Explicit FIFO eviction for completed traces with stats/issues
- Span-limit enforcement per trace session
- Registry/collector stats for diagnostics

### 10D Failure Recovery (implemented)

- `WorkerPool` per-worker task rejection, replacement after exit/error, dispose semantics
- Disk cache corrupt/malformed entry deletion + structural validation in `FileCache`
- Partial analysis failure isolation (malformed files do not abort workspace analysis)
- Cooperative cancellation via `AbortSignal` on eager analysis pipeline

### 10E Security Review (implemented)

- Express instrumentation collects method, route template, status code only
- No headers, cookies, bodies, authorization values, or arbitrary req/res serialization
- Documented in `EXPRESS_INSTRUMENTATION_LIMITATIONS`

### 10F Regression & Stress Testing (implemented)

- `tests/production-hardening.test.ts` — worker recovery, cache robustness, retention, failure isolation, perf regressions, security boundary
- Performance benchmarks: workspace, routes, call-chains, overlay, collector, instrumentation overhead, lazy-vs-eager, graph projection, document size
- `benchmark-results/REPORT.md` generated by `npm run benchmark`

**Status:** complete — validation and benchmark suites pass on Windows/Node 24 (Sep 2026).

---

## Phase 11 — Runtime Trace Transport (implemented, branch `feat/runtime-transport`)

Makes the Phase 9 runtime overlay usable outside tests. An instrumented app runs in its own process, so its events now travel over loopback HTTP into the extension host's shared `TraceCollector`.

```text
Instrumented app (own process)                     Extension host
connectExpressToCodeMap(app)                        RuntimeTraceServerController
  └─ HttpTraceSink ──POST /v1/events (Bearer)──▶      └─ TraceIngestServer (127.0.0.1)
       batched, bounded, never throws                       └─ TraceCollector (RuntimeTraceRegistry)
  finds server via env vars or                                   └─ panel: resolve routeIds → overlay
  ~/.codemap/runtime/endpoint.json  ◀── written while server runs
```

- `src/runtime/transport/protocol.ts` — wire constants (`/v1/events`, env var names, limits) and `IngestBatchSchema`
- `src/runtime/transport/TraceIngestServer.ts` — loopback-only server: Bearer token (timing-safe), Host allowlist (DNS rebinding), rejects `Origin` (browsers), 1 MiB body cap, 2000 events/batch, Zod validation before any ingest, no request content echoed in errors
- `src/runtime/transport/HttpTraceSink.ts` — app-side sink: batches (500 / 250ms), one request in flight, bounded queue (10 000), failures drop the batch, unref'd timer, `flush()` / `close()` never reject
- `src/runtime/transport/endpointFile.ts` — discovery file (0600 on POSIX, atomic write, loopback URLs only); `resolveTraceEndpoint()`: env (`CODEMAP_TRACE_ENDPOINT` + `CODEMAP_TRACE_TOKEN`) wins, then the file (`CODEMAP_TRACE_ENDPOINT_FILE` overrides its path)
- `src/runtime/transport/RuntimeTraceServerController.ts` — VS Code–free lifecycle (idempotent start, removes the file only if it still holds its own token)
- `src/runtime/client/index.ts` → `out/runtime/index.js` — public client: `connectExpressToCodeMap()`, `createCodeMapTraceSink()`, plus the existing instrumentation helpers
- `shared/runtimeTrace.ts` `resolveRuntimeTraceRouteIds()` — host fills missing `routeId`s by HTTP method + route template, so apps never need CodeMap route IDs
- `src/extension/runtimeServerCommands.ts` — commands **Start / Stop Runtime Trace Server**, **Copy Runtime Trace Env Vars**; settings `codemap.runtime.server.autoStart` (default `false`), `codemap.runtime.server.port` (default `0` = free port); status bar item; panel refresh debounced 300ms per batch
- `instrumentExpress` options now take any `RuntimeEventSink` (`ingest(event): unknown`), not only `TraceCollector`

Tests: `tests/runtime-transport-{server,sink,endpoint,integration}.test.ts`. The integration test runs the instrumented fixture app (`tests/fixtures/runtime-transport/`) in a **separate Node process** and checks route-ID resolution and overlay correlation end to end.

Not included: npm publishing of the client, live streaming UI, OpenTelemetry. Known limitations are listed in [docs/14 § Known gaps](docs/14-design-decisions.md#known-gaps).

---

## Proposed — Feature Backlog

Living list from the Dec 2026 codebase review. Tick items (`[x]` + commit/PR) when they ship; add new ideas here. Known gaps in existing behaviour are tracked in [docs/14-design-decisions.md § Known gaps](docs/14-design-decisions.md#known-gaps).

**Priorities:** 1. ~~runtime transport~~ (done, Phase 11) · 2. impact analysis + git-diff overlay · 3. Next.js route support.

### Finish what exists
- [x] Route tracer, step 1: JS/TS on the existing TypeScript parser: no `express` file gate, `app`/`router` passed as parameters, Fastify, Koa, Hono, NestJS, Next.js (docs/05 § `extractRoutes.ts`, 21 Dec 2026). Follow-ups: false positives from name-only receivers, chained registrations, cross-file prefixes (docs/14 § Known gaps).
- [ ] Route tracer in every language/framework, remaining steps: (2) Python FastAPI/Flask/Django; (3) Go net/http, gin, echo, chi; (4) Java/Kotlin Spring; (5) Rust axum/actix/rocket; (6) C++ crow/drogon. Steps 2-6 need a parser per language (`web-tree-sitter` + one WASM grammar each, offline): one language per step with a fixture and tests. Decision pending: adding `web-tree-sitter`.
- [ ] Publish 0.1.0 to the VS Code Marketplace (and Open VSX): `.vsix` builds and passes e2e; needs the publisher account + a PAT (retired 2027-01-27; CI replacement is Entra ID or GitHub Actions Trusted Publishing; see CONTRIBUTING § Packaging and publishing).
- [x] Runtime transport: local ingest endpoint in the extension + client-side sink for instrumented apps (Phase 11, branch `feat/runtime-transport`).
- [ ] Live trace streaming into the overlay.
- [x] Route tracer: trace by function (main flow → right, utils / side calls ↓) — docs/14 § 19. Node click no longer re-roots (18 Dec 2026).
- [x] Route tracer: **Variables** tab — where a variable / state / store / query key is created, read, updated and deleted, followed through aliases, arguments, props, returns, imports, store actions and requests to the backend route and DB call (docs/14 § 23).
- [ ] Variables follow-ups: runtime overlay of real values (runtime transport); class component `setState`; values carried in objects / spread props / returned objects; elements passed straight from `find()` into calls; `entries()` / `Object.values()` / array-destructured loops; query keys from constants; Next.js / other backend routes; move traces off the extension host; cap accesses per node; keep tab state across tab switches; depth control in the UI; Vue / Svelte single-file components.
- [ ] Route tracer: trace by **functionality** (the disabled "soon" tab) — needs a definition of a functionality (feature folder? route group? user-tagged entry points?).
- [x] Function flow: class methods (`this.x()`, injected/typed receivers, singletons) — docs/14 § 19.
- [x] Graph multi-select: box select, Shift + click, Ctrl/Cmd + A, move the selection together (docs/14 § 22).
- [ ] Graph multi-select follow-ups: keep positions across Refresh / re-layout; reset layout; selection in the function-flow graph.
- [ ] Function list: scan `.mjs`/`.cjs`; list nested/IIFE functions; multi-root workspaces; host/webview build stamp.
- [ ] Function flow follow-ups: barrels + inherited members for method calls; method route handlers in the Routes tab; open a route-trace node in the function flow; keep tracer state across tab switches; configurable utility folders; depth control; drop library calls from the unresolved count. Optional explicit "trace from here" on a node (button or context menu, keyboard-reachable) now that a plain click no longer re-roots.
- [x] Host-side workspace search: SQLite symbol index + idle background indexing; picking a result reveals the path and opens the editor (docs/14 § 14).
- [x] Persistent versioned symbol index (SQLite) with Clean; barrel/default/rename-aware call resolution; callee cache across restarts (docs/09).
- [ ] Filter settings: `codemap.ignore` globs, respect `.gitignore`, show-tests toggle (wire up `filter:update`).
- [x] Single click opens folders and files; functions keep double-click (docs/14 § 17).
- [x] Import lines hidden by default; right-click → Trace lists a node's imports / exports with checkboxes (docs/14 § 18).
- [x] Import trace: workspace search (host) so the panel lists every import and importer, not only open files — docs/14 § 18.
- [ ] Import trace: "add to graph" for a row whose file is not shown; live refresh of an open trace; progress + cancel for the first (cold) search.
- [ ] Import trace: several traced nodes at once; remember checked rows per node; headless-browser UI test in CI.
- [ ] Keyboard navigation: Enter on a focused folder/file expands it, Ctrl/Cmd+Enter opens it.
- [ ] Run `npm run test:vscode` (real VS Code, expand → graph → SQLite) in CI, and replace the stale `vscode-test` smoke test with it.
- [ ] Re-index the symbol table when `PARSER_VERSION` changes (today only the parse cache is invalidated; see docs/14 § Known gaps).
- [ ] Graph garbage collection: drop import/call-target file nodes as soon as nothing visible references them (live edits, function collapse), not only on folder/file collapse (docs/14 § Known gaps).

### Framework coverage
- [ ] Next.js App Router (`app/**/route.ts`) + Pages API routes; page/layout tree.
- [ ] Fastify, NestJS decorators, Hono, tRPC routers.
- [ ] React component render tree (JSX edges, props, context providers).

### Analysis
- [ ] Impact / blast-radius analysis for a file or symbol.
- [ ] Git-diff overlay (changed nodes vs `main` + impact radius).
- [ ] Architecture rules (e.g. "`ui/` must not import `db/`") as diagnostics + CI check.
- [ ] Dead-code detection (unreferenced exports/files).
- [ ] Actionable cycle report (not just badges).
- [ ] Hotspots: fan-in/fan-out, size, git churn as node size/heatmap.

### Workflow & UX
- [x] Live updates while vibe coding: new nodes neon-green, modified amber, auto-reveal, Jump toast (see docs/14 § 12).
- [x] File expand shows function names only (fast syntax-only parse) + worker-pool priority fix (docs/14 § 13).
- [x] Warm one worker first so early clicks are fast (staggered pool startup, Dec 2026).
- [x] Toolbar **?** help popover listing every gesture, key and command (replaced the banner).
- [x] File expand reconnects to imported files; "no functions or imports" note on empty files.
- [ ] Setting to switch file expand between names-only and full (imports, classes); open button on nodes.
- [ ] Help popover: click-to-pin, Esc to dismiss, Route Trace–specific gestures.
- [x] Non-blocking file / function expands: per-node "parsing…" badge, cancel by double-click / folder collapse, one automatic retry (docs/14 § 15).
- [x] Export → import flow on import edges (arrow + moving dashes, Flow toggle, names on hover) — docs/14 § 16.
- [x] Hovered node's full name in the toolbar.
- [x] Function-first import edges (using function → exported function; file fallback) — docs/14 § 17.
- [ ] Function-first follow-ups: route through barrels to the real source function; dynamic imports from the calling function; scope-aware binding uses; incremental (per-file) edge rebuild.
- [ ] Hover name for keyboard users (show the focused / selected node too).
- [ ] Flow follow-ups: names for barrel re-export edges; persist the toggle; pause animation when the graph is idle / large.
- [ ] Per-task timeout in the pool that terminates a stuck worker (not just the user-side timeout).
- [ ] Parse wait feedback: "waiting for parser (N queued)" after ~1 s, timeout with a retry message; build-id handshake so the webview can say "CodeMap was updated — reload window".
- [ ] Symbol index follow-ups: resolve `require()` imports; index-backed "find references"; show a symbol's version history; settings for history cap / idle indexing on-off; use the index for impact analysis.
- [ ] Live updates follow-ups: "Live" pause toggle + cap on auto-expansion per batch; persist change marks per workspace; "changes since last commit" mode; configurable debounce.
- [ ] Persist explored view (expanded nodes + positions) per workspace.
- [ ] Export graph to PNG/SVG/Mermaid; embed Mermaid in `PROJECT_ARCHITECTURE.md`.
- [ ] Editor integration: "Reveal in CodeMap" context menu, CodeLens "Trace route" on handlers, follow active editor.
- [ ] Headless CLI (`npx codemap analyze`) for docs + rule checks in CI.
- [ ] MCP server exposing dependency/route/impact queries to AI agents.
- [ ] OpenTelemetry trace import for the overlay.
- [ ] Publish the runtime client as a real npm package.

### File summaries
- [x] Right-click → **Summarize** for any file: package.json (packages with installed descriptions), Markdown (overview, key points, outline, commands), TS/JS (components, functions, classes, enums, types, imports), tsconfig, JSON, `.env` (names only), Dockerfile, YAML — no model, docs/14 § 20.
- [ ] Optional prose summary from a local model through a user-installed Ollama (e.g. Gemma 3 1B / Qwen3 1.7B), off by default, never bundled.
- [ ] Declarations for more languages (Python `def`/`class`, Go `func`, CSS selectors/variables) with cheap regex extractors.
- [x] Graph right-click → **Summarize** on file nodes (`file:summarize`, workspace-checked); webview reload keeps the graph (`ready` → `resend()`).
- [ ] Summary panel: "Copy as Markdown", live refresh while typing (debounced), summarize a folder (file kinds, entry points, README).
- [x] Graph right-click → **Summarize** on function / component / class / method nodes (one declaration: does, calls, users in the file, Git verdict).
- [ ] Function summary: callers from other files (reuse the import trace search), resolve `new Class()` / instance calls.
- [ ] Build-id handshake on `ready` so a stale extension host says "reload the window" instead of a zod error.
- [ ] Graph menu follow-ups: ↑/↓ in the menu, realpath check for `file:summarize`, keep trace panel / highlights / camera across a webview reload.

### Function flow
- [x] Worker start watchdog no longer kills healthy workers when the host thread is busy, Dec 2026.
- [ ] Run `FunctionFlowService.trace` (and the route-analysis scan) in the parse worker so the host thread never blocks for seconds.
- [x] Components (JSX), classes (`new`) and package imports shown as uses; classes traceable; "Other calls" checkbox, Dec 2026.
- [ ] Store `PARSER_VERSION` with cached callees in the symbol index so parser upgrades refresh the main graph's call edges.
- [ ] Apply the built-in skip list to `new` (Error, Promise, Date, Map…).
- [ ] Resolve default imports to the declared default export name.

### Canvas
- [x] Drag pans, Shift + drag draws the selection box (`canvasDragProps`), Dec 2026.

### Git status & changes
- [x] Graph lists new test files (only generated files hidden) — docs/14 § 21.
- [x] Git status border per file / dashed per folder + legend (`git:status`).
- [x] First click on a changed file → Summary with **What changed** + **What it does**, auto trace with all rows, reveal ≤ 8 importers (`files:reveal`).
- [x] Folder Git colours like VS Code error colours: closed folder shows the strongest status inside; opening moves it to the shown children (open folders keep it for hidden files).
- [ ] Same open / closed behaviour for live change marks; Git colour for hidden files at the workspace root.
- [ ] "Changes since branch point" mode (diff against `main` / merge base, not only `HEAD`).
- [ ] Detect renamed functions (same body, new name) instead of removed + new.
- [ ] Setting to turn the first-click summary / auto trace off; keyboard (Enter) equivalent.
- [ ] Status from the VS Code Git extension API when present (no second git process).
- [x] Fix the top QA gaps: literal pathspecs, default-export matching, trace + first-click memory kept across a webview reload.
- [ ] Remaining Git QA gaps in docs/14 § Known gaps (graph growth from reveals, keyboard path, thin descriptions, git cost).

### Smaller
- [ ] Real multi-worker pool.
- [ ] Multi-root workspace support.
- [ ] Configurable disk-cache TTL (currently fixed 24h in `fsDiskCache.ts`).

---

## Architectural Rules for All Future Phases

- **Lazy explorer remains lazy** — `ExplorerService` powers interactive exploration.
- **Eager analysis is separate** — `WorkspaceAnalysisService` is the canonical full-workspace pipeline.
- **Analysis data is independent of presentation** — no React Flow or Markdown dependencies in core analysis.
- **Facts before AI** — deterministic extraction; AI optional for summaries only.
- **Static vs runtime must remain explicit** — distinguish inferred, observed, unresolved, and unknown.
- **Expensive analysis must not block the interactive host** — worker-backed where CPU-intensive.
- **Incremental compatibility** — design for future per-file invalidation.
