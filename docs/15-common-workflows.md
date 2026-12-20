# 15 — Common Workflows

Step-by-step walkthroughs of frequent operations.

---

## 1. Opening the extension

1. User runs **CodeMap: Open Architecture**.
2. VS Code activates the extension if needed → `activate`.
3. `ArchitecturePanel.createOrShow` creates the webview (or reveals existing).
4. Constructor builds bus, pool, explorer, HTML, watcher.
5. Command calls `bootstrap()`; webview mounts and sends `ready` (bootstraps only if no graph is built yet; otherwise the graph is re-sent).
6. Explorer lists workspace root → `graph:full`.
7. Webview runs `layoutGraph` → React Flow shows Workspace + children.

```mermaid
sequenceDiagram
  participant U as User
  participant A as activate
  participant P as Panel
  participant E as Explorer
  participant W as Webview

  U->>A: Open Architecture
  A->>P: createOrShow + bootstrap
  P->>W: HTML
  W->>P: ready
  P->>E: bootstrap
  E->>P: graph:full
  P->>W: graph:full
```

---

## 2. Expanding a folder

1. User clicks a Folder (or Workspace child folder).
2. Webview posts `{ type: 'folder:expand', path }`.
3. Panel → `explorer.expandFolder(path)`.
4. Cache hit or `listDirectory`.
5. Upsert child Folder/File nodes + hierarchy edges; mark expanded.
6. `graph:patch` → webview `layoutNewNodes`.
7. Prefetch enqueues source files at low priority (FileCache only).

---

## 3. Expanding / parsing a file

1. Click a File node (source extension).
2. `{ type: 'file:expand', path }`.
3. `ensureParsed`: `FileCache.getIfFresh` or `pool.parseFile`.
4. Worker parses AST → symbols, imports, deps.
5. Patch: symbol nodes + `contains`; import/dynamicImport edges; lazy file stubs; rewire prior calls.
6. Webview updates graph.

Non-source files (README, package.json): expand is a no-op for symbols.

---

## 4. Expanding a function (call graph)

1. Double-click a Function/Component/… node.
2. `{ type: 'function:expand', nodeId }`.
3. Cache or `pool.resolveCalls`.
4. For each callee: edge to local symbol, expanded remote symbol, or file stub.
5. `graph:patch`.

---

## 5. Opening a node in the editor

1. Ctrl/Cmd + click a file/folder, or Ctrl/Cmd + double-click a function, with `filePath`.
2. `{ type: 'node:open', filePath, line? }`.
3. Panel opens the document and jumps to line (1-based → 0-based Position).

---

## 6. Collapsing

| Target | Message | Host effect |
|--------|---------|-------------|
| Folder | `folder:collapse` | Remove descendants (not workspace root) |
| File | `file:collapse` | Remove symbols + import/contains edges |
| Function | `function:collapse` | Remove outbound `calls` edges |

Metadata `expanded: false` updated on the parent node.

---

## 7. Refreshing the graph

**Triggers:** Command Palette **CodeMap: Refresh Graph**, or UI Refresh → `graph:refresh`.

1. Snapshot expanded folder/file/function sets.
2. Clear all caches.
3. `bootstrap` → `graph:full`.
4. Re-expand each remembered path/id → series of patches.

If no panel exists, refresh command creates one and bootstraps.

---

## 8. Filesystem change while expanded

Live updates while you (or an AI agent) edit code:

1. Watcher events go to `FsEventBatcher` (ignored dirs and editor temp files dropped; bursts debounced 300 ms, max 1.5 s).
2. The batch runs through `ArchitecturePanel.exclusive` so it never interleaves with refresh or a user expand.
3. `ExplorerService.applyFsChanges` diffs the graph: new files reveal their ancestor folders and new source files auto-expand to show their functions; edited expanded files diff symbols by body hash; deleted paths drop their nodes.
4. Webview gets one `graph:patch` (existing nodes keep their positions) then `graph:changes`.
5. New nodes get a **neon-green** border, modified ones **amber**. A toast shows "N new · M modified" with **Jump** (the camera never moves on its own). Click a node to clear its mark; **Clear highlights (N)** in the toolbar clears all.

Files that change while their folder is collapsed are not revealed (only creations are).

---

## 9. Background prefetch

1. After successful `expandFolder`, prefetch gets child source paths.
2. Skips already cached/queued files.
3. Batches of 8 with `priority: 'low'`.
4. Results go to FileCache only.
5. Later user `expandFile` often hits cache → faster.

Cancelled on refresh/dispose/clearState.

---

## 10. Worker / parse error

1. Worker returns `error` or per-file `FileParseResult.error`.
2. Pool rejects Promise or explorer stores `parseError` on file metadata.
3. Panel may post `{ type: 'error', scope, message }` for thrown failures.
4. Webview shows error banner; partial graph may still render.

Prefetch failures are swallowed (no banner) so background work stays quiet.

---

## 11. Call edge rewiring

1. Function A calls `foo` in unexpanded module B → edge to File stub B.
2. User expands file B → symbols include `foo`.
3. `rewireCallsToFile` removes stub-targeted call edges and upserts edges to symbol `foo`.

---

## 11b. Tracing a node's imports and exports

1. Import lines are hidden on the graph by default.
2. Right-click a file or function → **Trace imports & exports**. The extension searches every source file in the workspace (`trace:query` → `trace:result`), so imports and importers are listed even when nothing else is open. Rows whose file is on the graph get a checkbox (draws the line); the others have **open** (editor).
3. The right panel lists **Imports** (with names) and **Exports (imported by)** — importers only if they are open on the graph.
4. Tick rows or **All** to draw those lines (and their target nodes). Close (×) hides them again.

---

## 11c. Tracing a function's call flow

1. Toolbar **Route Trace** → sidebar tab **Functions** (the list arrives with the route analysis).
2. Search and click a function. The webview sends `functionFlow:request`; the host traces it statically (`FunctionFlowService`) and answers `functionFlow:data`.
3. The main flow runs left → right. Calls into `utils/`, `helpers/`, `lib/`, `common/`, `shared/`, `config/`, library calls, and shorter side chains hang below their caller, collapsed (`+N`).
4. `+N` expands a branch into its own small flow; **Expand all / Collapse all**; **Library calls** shows npm/runtime calls (off by default).
5. Click any function node to trace from it (breadcrumb + **Back**); ↗ opens it in the editor.

---

## 11c-2. Tracing a variable (where a value is created, read, updated, deleted)

1. Toolbar **Route Trace** → sidebar tab **Variables**. The list loads on first open (`variableCatalog:request`); **Refresh** scans again after edits. Chips filter State / Module / Class fields / Query keys; search matches name, owner and path.
2. Click a variable. The webview sends `variableFlow:request`; `VariableFlowService` traces it statically and answers `variableFlow:data`.
3. The declaration is on the left; each column to the right is one more hop (import, argument, prop, return, dispatch, request). Node colour = strongest access (red delete, amber update, green create, blue read); purple ⇣ nodes are where the value comes from (HTTP call, DB query), teal ⇄ nodes are API routes.
4. Untick **Read** (or any kind) to see only the places that change the value. Click a node for its accesses (line, path, `if` = conditional, `?` = uncertain); click an access to open that line; ↗ opens the node.
5. **Limits of this trace** lists what static analysis could not follow (method calls, suffix-matched routes, …).

## 11d. Selecting and moving several nodes

1. Left-drag on an empty part of the canvas: a box selects every node it touches. Or Shift + click nodes one by one; **Ctrl/Cmd + A** selects every node shown.
2. Drag any selected node (or the dashed frame around them) to move them all; the positions survive expands and patches.
3. **Esc** clears the selection. Pan with the middle or right mouse button, or hold **Space** and drag; scroll zooms.

---

## 12. Closing the panel

1. User closes webview tab.
2. `onDidDispose` → `dispose()`.
3. Prefetch cancelled; maps cleared; worker terminated; singleton cleared.

Reopening starts fresh (no disk restore).

---

## 13a. Summarizing a file

1. Right-click a file in the Explorer (or in the editor / on its tab, or a file node on the CodeMap graph) → **Summarize**, or run `CodeMap: Summarize` for the active editor. The graph menu posts `file:summarize`; the host checks the path is inside the workspace and runs the same command.
2. `codemap.summarizeFile` → `SummaryPanel.summarize(uri)`: folders are refused; the open document's text is used if the file is open (unsaved edits included), else the file is read (≤ 2 MB, not binary).
3. `FileSummaryService` → `summarizeText` picks the summarizer by file name; for `package.json` it first reads installed `node_modules/<dep>/package.json` descriptions (nearest first, inside the workspace).
4. The **Summary** panel opens beside the editor (reused for the next file). Click an item with `:line` to open the file there. Saving the file refreshes the summary.
4a. On a function, component, class or method node, **Summarize** sends `symbol: { name, line? }` too. The command's second argument (`parseSummarySymbol`) reaches `summarizeCode(..., { symbol })`, which shows only that declaration: what it does, calls (this file / import / package), users in this file, methods, Git verdict. The tab reads `Summary: name() · file`.
5. A file with a Git change (trusted workspace) gets **What changed** first: `GitStatusService.fileChanges` → status, changed line ranges, HEAD text → `summarizeCode(..., { changes })` lists new / changed / removed functions with **What it does** (`describeFunction`). Other file kinds say the kind of change and the changed lines.

### 13b. First click on a new or changed file

1. `git:status` gives each file node its border (`applyGitStatusClasses`). Folders follow VS Code's error colours (`folderGitStatuses` with the shown nodes and open folders): a closed folder shows the strongest status inside it; opening it moves the colour to the files and closed subfolders shown, and back when it closes.
2. The first click on such a file (`autoSummaryKey`: file + status, not Ctrl/Cmd, not deleted) calls `App.onChangedFileFirstClick`: posts `file:summarize` (13a) and starts an auto trace.
3. When `trace:result` arrives, `autoTracePlan` ticks every workspace row and posts `files:reveal` for up to 8 importers that are not on the graph; `ExplorerService.revealFiles` opens their folders and parses them, so the import arrows draw.
4. The click then acts as usual (expands a closed file; an open file stays open). The next click on that file does not auto-open again until the status changes.
5. The trace and the first-click keys are saved in VS Code's webview state before `file:summarize` is posted. If the Summary panel makes the graph webview reload, the trace is re-queried once its node is back (`parseSavedView`).

---

## 13. Tracing a running Express app (Phase 11)

1. **CodeMap: Start Runtime Trace Server** (or set `codemap.runtime.server.autoStart`). The server binds `127.0.0.1:<port>` and writes `~/.codemap/runtime/endpoint.json`.
2. In the app, before registering routes: `connectExpressToCodeMap(app)` from `out/runtime/index.js`. It reads the endpoint file (or `CODEMAP_TRACE_ENDPOINT` + `CODEMAP_TRACE_TOKEN`). If none is found it is a no-op.
3. Optional: wrap functions with `withCodeMapSpan(name, fn, { functionName, filePath })` so spans correlate to static nodes.
4. Each request → `HttpTraceSink` batches events → `POST /v1/events` → `TraceIngestServer` validates → shared `TraceCollector`.
5. After each batch the panel sends `runtimeTrace:list` (debounced 300ms). Summaries get `routeId`s from static routes by method + route template.
6. Route Trace → **Runtime Overlay** → pick the trace.

## Related docs

- [03-runtime-flow.md](03-runtime-flow.md)
- [11-events.md](11-events.md)
- [16-debugging-guide.md](16-debugging-guide.md)
