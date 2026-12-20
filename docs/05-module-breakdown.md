# 05 — Module Breakdown

Per-module deep dive for `shared/` and `src/`. For each: purpose, exports, key types, how others use it, internal flow.

---

## `shared/graph.ts`

**Purpose:** Canonical graph model shared by host, webview, and tests.

**Exports**

- Schemas/types: `NodeKind`, `EdgeKind`, `GraphNode`, `GraphEdge`, `GraphSnapshot`, `GraphPatch`, `SearchResult`, `FilterState` (+ Zod schemas)
- `applyGraphPatch(snapshot, patch)` — immutable merge

**How others use it**

- Explorer builds nodes/edges matching these shapes.
- Message payloads embed `GraphSnapshot` / `GraphPatch`.
- Webview merges patches with `applyGraphPatch`.

**Internal flow:** Zod defines shape; `applyGraphPatch` rebuilds maps then returns a new snapshot with updated `generatedAt`.

---

## `shared/messages.ts`

**Purpose:** Discriminated-union protocol between extension and webview.

**Exports**

- `ExtensionToWebview` / `WebviewToExtension` (+ schemas)
- `parse*` / `safeParse*` helpers

**How others use it**

- `MessageBus` validates both directions.
- Webview hook validates inbound; `postToExtension` sends outbound (typed, validated on host receive).

**Internal flow:** Zod `discriminatedUnion('type', …)`.

---

## `src/extension/activate.ts`

**Purpose:** Extension entrypoint.

**Exports:** `activate`, `deactivate`

**Key flow:** Register `codemap.openArchitecture`, `codemap.refreshGraph`, `codemap.openRouteTrace`, `codemap.cleanSymbolIndex`, the architecture-document and runtime-server commands, and `codemap.summarizeFile` (`registerSummaryCommands`).

**Used by:** VS Code via `out/extension.js`.

---

## `src/extension/ArchitecturePanel.ts`

**Purpose:** Orchestration hub for the architecture UI.

**Exports:** `ArchitecturePanel` class

**Key members:** `createOrShow`, `bootstrap`, `refresh`, `dispose`, private `handleWebviewMessage`, `handleFsEvent`, `setupWatcher`, `getHtml`

**How others use it:** Only `activate.ts` (and itself via `current`).

**Internal flow:** Constructor wires dependencies → HTML → listeners → watcher. Emit bridge maps `ExplorerEmit` to bus message types.

---

## `src/extension/messageBus.ts`

**Purpose:** Typed, validated postMessage layer.

**Exports:** `MessageBus`

**Key methods:** `post`, `onMessage`

**Internal flow:** Outbound throws on invalid (parse); inbound uses safeParse and posts `error` on failure.

---

## `src/explorer/ExplorerService.ts`

**Purpose:** Lazy exploration state machine.

**Exports:** `ExplorerService`, `ExplorerEmit`

**Key methods:** See [04-architecture.md](04-architecture.md) / [12-function-reference.md](12-function-reference.md).

**How others use it:** Instantiated only by `ArchitecturePanel`.

**Internal flow**

```
bootstrap → maps + full emit
expand* → ensure data → patch maps → emit patch
collapse* → collectCollapse (mark-and-sweep over childrenOf) → remove → emit patch
refresh → snapshot expanded sets → clear → bootstrap → re-expand
```

Private helpers: `ensureParsed`, `patch`, `trackChild`, `collectCollapse`, `rewireCallsToFile`, etc.

---

## `src/explorer/gitStatus.ts`

**Purpose:** Git status of workspace files for node borders, and one file's change for its summary.

- `GitStatusService.read()` → `git status --porcelain=v1 -z -uall`, mapped from repo paths to workspace paths, capped at 5000 files. Never throws: `{ available: false }` when untrusted, not a repo or git fails.
- `requestRefresh()` (debounced) / `refreshNow()` (coalesced) → `onChange` only when the result differs.
- `fileChanges(path)` → `{ status, changedLines?, oldText? }`: `git diff --no-ext-diff --no-textconv -U0 HEAD` (`parseDiffRanges`) and `git cat-file -p HEAD:<path>` (≤ 2 MB). Used by `SummaryPanel.summarizeUri` for **What changed**.
- Every call: `execFile` (no shell), `--no-optional-locks --literal-pathspecs -c core.fsmonitor=false -c core.quotepath=false`, cwd = workspace root.
- `onRepoFound(top)` fires once when a read first finds the repo; the panel then watches `GIT_WATCH_GLOB` under it.

---

## `src/explorer/prefetch.ts`

**Purpose:** Speculative FileCache warming after folder expand.

**Exports:** `BackgroundPrefetch`

**Key methods:** `enqueueFiles`, `cancel`

**Internal flow:** Filter source → skip cached → chunk 8 → `parseFiles(priority: 'low')` → `fileCache.set`. Swallows batch errors.

---

## `src/scanner/listDirectory.ts`

**Purpose:** Shallow directory reads for the live explorer.

**Exports:** `listDirectory`, `findNearestTsConfig`, `workspaceLabel`, types `ListedFolder`, `DirectoryListing`

**Used by:** ExplorerService.

**Internal flow:** `readdirSync` → ignore dirs → classify files (source / explorer-visible / tsconfig) → sort.

---

## `src/scanner/workspaceScanner.ts`

**Purpose:** Recursive scan for full-graph tests.

**Exports:** `scanWorkspace`, `findTsConfigForFile`

**Used by:** `tests/helpers.ts` (not live panel).

**Internal flow:** Recursive `walkDirectory` with ignore rules.

---

## `src/scanner/ignore.ts`

**Purpose:** Hardcoded Phase-1 ignore rules.

**Exports:** `shouldIgnoreDirectory`, `shouldIgnoreFile`, `isSourceFile`

**Used by:** scanner, explorer, panel FS handler, prefetch.

---

## `src/scanner/types.ts`

**Purpose:** Shared scanner DTOs (`ScannedFile`, `TsConfigInfo`, `ScanResult`, progress callback type).

---

## `src/parser/types.ts`

**Purpose:** Parser and worker IPC DTOs (`ImportSpec`, `ExportSpec`, `SymbolInfo`, `CalleeRef`, `FileParseResult`, request/response unions).

---

## `src/parser/extractImports.ts`

**Purpose:** Core AST parse pipeline.

**Exports:** `parseFiles`, `parseFile`, `resolveCalls`

**Internal flow (simplified)**

1. Load tsconfigs / pick project for file.
2. `ts.createSourceFile` (disk or in-memory content).
3. Walk imports/exports; `ts.resolveModuleName` (skip node_modules).
4. `extractSymbols`.
5. One-hop barrel re-export resolution → `dependencyPaths`.
6. `resolveCalls` → `resolveFunctionCallees`.

**Used by:** `parseWorker` (always in production path); tests may call directly.

---

## `src/parser/extractSymbols.ts`

**Purpose:** Symbol extraction and callee resolution.

**Exports:** `extractSymbols`, `resolveFunctionCallees`

**Internal heuristics:** PascalCase + JSX usage → `Component`; functions/classes/interfaces/enums accordingly.

---

## `src/parser/extractRoutes.ts`

**Purpose:** Static HTTP route extraction for one JS/TS file, from the TypeScript AST (no type checker).

**Exports:** `extractRoutes` (everything below), `extractExpressRoutes` (Express only), `ExtractRoutesOptions` (`relativePath` is needed for Next.js file routing).

**Frameworks (`RouteFramework`):** `express`, `fastify`, `koa`, `hono`, `nestjs`, `nextjs`.
- Express / Fastify / Koa / Hono: a *server* is a variable from `express()` / `Router()` / `Fastify()` / `new Router()` / `new Hono()` (any depth, so `createApp()` factories work), or a function **parameter** that is typed (`Application`, `FastifyInstance`, …), is a Fastify plugin, or is named `app` / `router` / `server` / `api` / `fastify` / `instance`. A parameter or imported receiver needs a path-looking first argument (`'/…'` or `'*'`). One found by name alone (`medium` confidence) must also have a handler-shaped last argument (an inline function, or a function this file defines or imports, `obj.method`, `wrap(fn)`), which keeps HTTP clients out: `api.get('/users', { params })`, `api.post('/login', data)`. A parameter typed as another package's type (`AxiosInstance`, a PixiJS `Application`) is never a server; `api` is not accepted as an imported server name.
- Prefixes: Express `app.use(prefix, router)` (same file), Koa `new Router({ prefix })`, `router.prefix()`, `app.use(prefix, router.routes())`, Hono `app.route(prefix, sub)` and `.basePath()`, Fastify `register(plugin, { prefix })` (inline or named plugin; nested plugins and plugins reusing a parameter name keep their own prefix). Unresolvable prefixes give `low` confidence and the route is kept.
- NestJS: `@Controller(path)` + `@Get/@Post/…(path)` → handler `Class.method`.
- Next.js: `app/**/route.ts` exported `GET`/`POST`/… (`[id]` → `:id`, `[...s]` → `:s*`, `(group)` / `@slot` dropped, `_private` skipped); `pages/api/**` default export → method `ALL`.

`src/routes/RouteAnalyzer.ts` runs it behind the `mayContainRoutes(content, relativePath)` pre-filter; `CallChainAnalyzer.resolveEntryHandler` finds `Class.method` handlers through `findCallable`.

---

## `src/parser/workerPool.ts`

**Purpose:** Host-side job queue over one worker.

**Exports:** `WorkerPool`, input interfaces

**Key methods:** `parseFiles`, `parseFile`, `resolveCalls`, `dispose`

**Internal flow:** `enqueue` (high before low) → `pump` → `postMessage` → match response by `id` → resolve/reject Promise.

---

## `src/parser/workers/parseWorker.ts`

**Purpose:** Worker thread entry; dispatch to extractors.

**Exports:** none (side-effect script)

**Internal flow:** `parentPort.on('message')` → switch type → post result or error.

---

## `src/graph/incremental.ts`

**Purpose:** Live-graph identity and patch helpers.

**Exports:** ID helpers (`workspaceNodeId`, `folderNodeId`, `fileNodeId`, `symbolNodeId`, `edgeId`), `makeNode`, `makeEdge`, `emptyPatch`, `mergePatches`, `applyPatchToMaps`, `parentIdForPath`, `labelFromPath`, `rewireFileStubToSymbol`, re-export `applyGraphPatch`

**Used by:** ExplorerService heavily.

---

## `src/graph/generator.ts`

**Purpose:** Build a complete GraphSnapshot from indexed files (test path).

**Exports:** `generateGraph`, `detectCycles`

**Internal flow:** Ensure folder chains → file nodes → contains/imports/exports/dynamicImport edges → mark cycles in metadata.

---

## `src/cache/*`

### `folderCache.ts`

**Exports:** `FolderCache` — `get/set/invalidate/clear/has`

### `fileCache.ts`

**Exports:** `CachedFileParse`, `FileCache` — includes `getIfFresh`, `getAsync`, `setAsync`; backs memory with any `DiskCache` (the panel passes `SqliteParseStore`; default `NoOpDiskCache`); `clearMemory()` keeps persisted entries

### `functionCache.ts`

**Exports:** `CachedFunctionCalls`, `FunctionCache` — includes `invalidateFile`

### `dependencyIndex.ts`

**Exports:** `IndexedFile`, `DependencyIndex`, `InMemoryDependencyIndex`

### `diskCache.ts`

**Exports:** `DiskCache` interface, `NoOpDiskCache` (all methods no-op; useful for tests)

### ~~`fsDiskCache.ts`~~ (removed)

Replaced Dec 2026 by the SQLite symbol index (`src/index/`, see [09](09-database.md)).

---

## `src/utils/path.ts`

**Exports:** `toPosix`, `relativePosix`, `normalizePath`, `joinPosix`, `ensureAbsolute`

**Why:** Consistent forward-slash IDs across Windows/macOS/Linux.

---

## `src/utils/hash.ts`

**Exports:** `contentHash`, `fileMtimeMs`

**Why:** FileCache freshness without always re-parsing.

---

## `src/webview/index.tsx`

**Purpose:** `createRoot` → `<App />`.

---

## `src/webview/App.tsx`

**Purpose:** Chrome around the graph — title, Refresh, layout engine hint, progress/error, and the **?** help icon (`ShortcutsHelp`, content in `src/webview/shortcutsHelp.ts`; replaced the static-analysis banner). In architecture mode the toolbar also shows node size, edge filter, symbol search (`SymbolSearch`), Clean index, and the node colour legend (`NodeLegend`).

**Exports:** `App`

---

## `src/webview/nodeLegend.ts` + `components/NodeLegend.tsx`

**Purpose:** Tell the user what each block colour means. `NODE_LEGEND` lists every architecture node kind (Route is excluded; Route Trace has its own legend) with its label, CSS class, icon letter, colour word, and a one-line description. `NODE_ICONS` is the single source of node icon letters (`Nodes.tsx` uses it too).

**Colours today:** green = File (and grey-green Interface), blue = Folder and Function, teal = Component, purple = Class, brown = Enum, grey = Workspace. Same-colour kinds are told apart by the icon letter (Folder `D`, Function `ƒ`).

**Guarantee:** each swatch uses the node's own CSS class, so it always shows the real colour. `tests/node-legend.test.ts` reads `styles.css` and fails if a colour word stops matching the CSS (`colorFamilyOfHex`). If you change a `--cm-*` node colour, update the `color` word in `NODE_LEGEND`.

**Exports:** `NODE_LEGEND`, `NODE_ICONS`, `colorFamilyOfHex`, `NodeLegend`

---

## `src/webview/hooks/useExtensionMessages.ts`

**Purpose:** Bridge VS Code API ↔ React state.

**Exports:** `postToExtension`, `useExtensionMessages`

**State:** `snapshot`, `lastPatch`, `fullVersion`, `progress`, `error`, `layoutEngine`

**Internal flow:** On mount send `ready`; listen for messages; merge patches.

---

## `src/webview/components/ArchitectureGraph.tsx`

**Purpose:** React Flow integration and user gestures.

**Exports:** `ArchitectureGraph`

**Internal flow:** Sync snapshot → RF nodes/edges; full layout on `fullVersion`; incremental layout on `lastPatch`; single-click expand/collapse for Workspace/Folder/File and double-click for Function/Component/Class; Ctrl/Cmd+click (file) or Ctrl/Cmd+double-click (function) open. Gesture → message mapping is the pure `nodeGestureAction` in `src/webview/nodeGesture.ts`. Import lines are hidden except the ones in `shownImportEdgeIds` (`applyImportVisibility`, `src/webview/importTrace.ts`); right-click on a file / symbol opens the "Trace imports & exports" menu (`onNodeTrace`).

---

## `src/webview/importTrace.ts` + `components/TracePanel.tsx`

**Purpose:** Import trace (docs/14 § 18): list a node's import lines in a right-side panel and show only the checked ones.

**Exports:** `traceRows`, `applyImportVisibility`, `shownImportEdgeIds`, `toggleAllRows`, `selectionState`, `canTrace`; `TracePanel`.

**Internal flow:** `App` keeps `{ nodeId, selected }` → `traceRows(node, snapshot)` → rows keyed by direction + kind + other file → `shownImportEdgeIds` → `ArchitectureGraph`.

---

## Function flow (route tracer "Functions" tab)

**Purpose:** Trace by function (docs/14 § 19): pick any workspace function, see its static call flow — main flow left → right, utilities / library / side calls as collapsible branches below.

- `src/parser/extractSymbols.ts` — `resolveFunctionCallees` also takes `Owner.member` and types member-call receivers; `instanceOwners` (used by the call resolver for imported singletons).
- `src/routes/CallChainAnalyzer.ts` — `analyzeFunction(entry, ctx, opts)`; `CallChainContext.findCallable` (symbols + `SourceFileInfo.methods`); route and function traces share the bounded BFS `traceFromEntry`. Edges carry the call-site `line`.
- `src/routes/FunctionFlowService.ts` — host side: `catalog()` (Function/Component symbols from the analysis), `trace(request)` (one cached `CallChainContext`, node lines mapped to definitions).
- `shared/functionFlow.ts` (pure) — `buildFunctionFlow(trace, { workspaceRoot, expanded, showExternal })` → positioned nodes/edges (external nodes with a `module` always kept); `flowNodeLabel` (`<X>` / `new X`); `isUtilityPath`, `filterFunctionCatalog`, `expandAllIds`.
- `src/webview/hooks/useFunctionFlow.ts` — request/answer bookkeeping (`functionFlowState.ts`: stale-answer check, back-stack).
- `src/webview/components/FunctionTracer.tsx` + `FunctionFlowGraph.tsx` — sidebar search list, breadcrumb/Back, toggles, React Flow graph.

## Variable flow (route tracer "Variables" tab)

**Purpose:** Trace a variable (docs/14 § 23): where a state container, module value, class field or query key is created, read, updated and deleted, followed across functions, files, stores and HTTP requests.

- `src/parser/variableAccess.ts` — `FileModel` (parsed file + lazy single-file checker for scope resolution, `symbolAt`, `line`, `snippet`); `extractVariableCandidates` (catalog); syntax helpers: `siteOf`, `isConditional`, `setterCallKind`, `reassignKind`, `spliceKind`, method sets, `httpCallInfo` / `findHttpCallIn`, `dbCallInfo`, `queryKeyOf` / `queryFnKind`.
- `src/routes/VariableFlowService.ts` — host side: `catalog()` / `catalogAsync({ signal })`, `trace({ key, maxDepth })` (keys outside the list are refused); `importersOf` (barrels, namespaces). A private `TraceRun` holds the queue of tracked bindings, the store adapters (slice, Zustand, context, atom, query key) and the backend linking (sources, routes, DB calls, `req.body`).
- `shared/variableFlow.ts` (pure) — Zod schemas for the catalog and trace, `buildVariableFlow(trace, { hiddenKinds })`, `summaryKind`, `filterVariableCatalog`, `describeVariableCatalog`, limits.
- `src/webview/hooks/useVariableFlow.ts` — list + trace requests, stale-answer check, per-key cache.
- `src/webview/components/VariableTracer.tsx` + `VariableFlowGraph.tsx` — sidebar (search, group chips, Refresh), access-kind toggles, legend, React Flow graph, details panel (click an access to open the line).

---

## `src/webview/components/Nodes.tsx`

**Purpose:** Visual shells per `NodeKind`.

**Exports:** node components + `kindToNodeType`

---

## `src/webview/layout/autoLayout.ts`

**Purpose:** Positioning algorithms.

**Exports:** `nodeSize`, `layoutGraph`, `layoutNewNodes`, related types

---

## `src/runtime/transport/*` (Phase 11)

### `TraceIngestServer.ts`

**Role:** Loopback HTTP endpoint (`POST /v1/events`) feeding a `RuntimeEventSink` (the shared `TraceCollector`).
**Checks, in order:** Host allowlist → no `Origin` → path → method → Bearer token (timing-safe) → `application/json` → body ≤ 1 MiB → JSON → `IngestBatchSchema` → ≤ 2000 events. A batch is ingested only if all checks pass. Responds `202 {accepted, issues}`.
**Exports:** `TraceIngestServer` (`start`, `stop`, `getInfo`, `getStats`).

### `HttpTraceSink.ts`

**Role:** App-side `RuntimeEventSink` that batches and POSTs events. `ingest()` is sync and never throws; one send in flight; bounded queue; failed batch → counted as dropped.
**Exports:** `createHttpTraceSink`, `HttpTraceSink`, `HttpTraceSinkStats`.

### `endpointFile.ts`

**Role:** Discovery file read/write, loopback URL guard, `resolveTraceEndpoint` (env first, then file).

### `RuntimeTraceServerController.ts`

**Role:** VS Code–free lifecycle: server + endpoint file, idempotent start, env snippet. Wrapped by `src/extension/runtimeServerCommands.ts`.

### `protocol.ts`

**Role:** Path, env var names, limits, `IngestBatchSchema`, `TraceEndpointInfo`.

## `src/runtime/client/index.ts`

**Role:** Public API for instrumented apps: `connectExpressToCodeMap`, `createCodeMapTraceSink` (no-op sink when no server is found), `createHttpTraceSink`, `instrumentExpress`, `withCodeMapSpan(Sync)`, `createRouteResolverFromDefinitions`.

## `src/extension/runtimeServerCommands.ts`

**Role:** Registers the three trace-server commands, reads `codemap.runtime.server.*`, shows the status bar item, and calls `ArchitecturePanel.notifyRuntimeTracesChanged()` (300ms debounce) after each batch.

---

## `src/summary/*` + `src/extension/SummaryPanel.ts` (file summaries)

**Purpose:** the **Summarize** command (docs/14 § 20). No model; pure functions except `FileSummaryService`.

| File | Role |
|------|------|
| `types.ts` | `FileSummary` → sections → blocks (`text`, `facts`, `list` of items with optional `line`, `badge`, `level`) |
| `summarize.ts` | `detectSummaryKind(path)`, `summarizeText(path, text, opts)` — dispatch; never throws |
| `packageJson.ts` | `summarizePackageJson`, `listDependencyNames`, `isSafePackageName`; role table for well-known packages |
| `markdown.ts` | `summarizeMarkdown`: front matter, ATX/setext headings, fences, overview, key points, commands, stats |
| `extractive.ts` | `splitSentences`, `topSentences(text, n)` — word-frequency sentence scoring |
| `code.ts` | `summarizeCode`: `extractDeclarations` + JSDoc first sentence, file header, enum members, imports |
| `configFiles.ts` | tsconfig (JSONC), JSON, `.env` (names only), Dockerfile, YAML, plain text |
| `FileSummaryService.ts` | Reads the file through a `FileReader` (2 MB cap, binary check), looks up installed package descriptions under the workspace root |
| `secrets.ts` | `redactSecrets`, `isSecretKey`, `isSensitiveFileName`, `containsPrivateKey` — masks credentials in everything a summary shows |
| `render.ts` | `renderSummaryHtml(summary, { cspSource, nonce })` — escaped HTML + CSP, one nonce'd click handler |
| `panelMessages.ts` | `parseSummaryPanelMessage` — only `{ type: 'reveal', line }` |
| `src/extension/SummaryPanel.ts` | `registerSummaryCommands`; single reusable panel beside the editor; unsaved text wins; refresh on save; jump to line |

**Used by:** `activate.ts`. **Tests:** `tests/file-summary.test.ts`, `tests/file-summary-qa.test.ts`, `tests/file-summary.integration.test.ts`, `tests/vscode/summary.e2e.ts`.

---

## Unfinished / reserved stubs

These files exist but are empty or no-op — **not** part of the live path:

| File | Status |
|------|--------|
| `src/scanner/detector.ts` | Empty stub |
| `src/scanner/fileIndex.ts` | Empty stub |
| `src/scanner/fileWalker.ts` | Empty stub |
| `src/scanner/projectScanner.ts` | Empty stub |
| `src/commands/scanProject.ts` | Empty stub |
| `src/utils/fs.ts` | Empty stub |

**Note:** `src/cache/diskCache.ts` is live — `FileCache` takes a `DiskCache` (`SqliteParseStore` in the panel, `NoOpDiskCache` by default / in tests). Other stubs above are reserved for richer scanning / a dedicated scan command.

---

## Related docs

- [12-function-reference.md](12-function-reference.md)
- [04-architecture.md](04-architecture.md)
