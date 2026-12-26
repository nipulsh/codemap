# 11 — Events

Who emits what, who listens, and what happens next.

---

## VS Code / extension events

| Event / trigger | Emitter | Listener | Effect |
|-----------------|---------|----------|--------|
| Command `codemap.openArchitecture` | User / Command Palette | `activate.ts` handler | `createOrShow` + `bootstrap` |
| Command `codemap.refreshGraph` | User | `activate.ts` handler | `refresh` or create+bootstrap |
| Extension deactivate | VS Code | `deactivate()` | Dispose panel |
| `panel.onDidDispose` | WebviewPanel | `ArchitecturePanel.dispose` | Tear down explorer, pool, watcher |
| `webview.onDidReceiveMessage` | Webview | `MessageBus.onMessage` | Validate → `handleWebviewMessage` |
| `FileSystemWatcher` change/create/delete | VS Code FS | `handleFsEvent` | `onFileChanged` / `onDirectoryChanged` |

---

## Message events (extension ↔ webview)

### Webview → extension

| Message | Emitted by | Handled by | Effect |
|---------|------------|------------|--------|
| `ready` | `useExtensionMessages` mount (again after a webview reload) | Panel | First time `bootstrap()`; afterwards `resend()` the current graph (expansions kept) |
| `graph:refresh` | App Refresh button | Panel | `refresh()` |
| `folder:expand` / `collapse` | ArchitectureGraph click | Panel → Explorer | Patch hierarchy |
| `file:expand` / `collapse` | ArchitectureGraph | Panel → Explorer | Parse / remove symbols |
| `function:expand` / `collapse` | ArchitectureGraph | Panel → Explorer | Call edges |
| `node:open` | ArchitectureGraph (Ctrl/Cmd+dblclick) | Panel | Open editor + line |
| `file:summarize` | ArchitectureGraph right-click menu → Summarize (file nodes), or first click on a changed file | Panel | Workspace check, then `codemap.summarizeFile` → Summary panel beside |
| `files:reveal` | App auto trace (importers of a changed file) | Panel | `exclusive(revealFiles)` |
| `node:select` | (possible future) | Panel | No-op |
| `search:query` | (legacy) | Panel | No-op |
| `index:search` | SymbolSearch (debounced 120 ms) | Panel → SymbolIndexController | Search the SQLite index |
| `trace:query` | App (right-click → Trace imports & exports) | Panel → Explorer | Search the workspace for the node's imports and importers → `trace:result` |
| `index:clean` | **Clean index** button | Panel → SymbolIndexController | Clean, then re-index changed files |
| `symbol:reveal` | SymbolSearch pick (click / Enter) | Panel → SymbolIndexController | Reveal in graph + open editor |
| `filter:update` | (future) | Panel | No-op |

### Extension → webview

| Message | Emitted by | Handled by | Effect |
|---------|------------|------------|--------|
| `graph:full` | Panel (from explorer) | `useExtensionMessages` | Replace snapshot; `fullVersion++` |
| `graph:patch` | Panel | Hook | `applyGraphPatch`; set `lastPatch`; prune marks of removed nodes |
| `graph:changes` | Panel (from `applyFsChanges`) | Hook | Merge into `changeMarks`; set `lastChangeBatch` (toast) |
| `git:status` | Panel (`GitStatusService.onChange`, `sendGitStatus`) | Hook | Replace `gitStatus` → `applyGitStatusClasses` (borders) + legend |
| `progress` | Panel | Hook | Status text |
| `error` | Panel / MessageBus | Hook | Error banner |
| `search:results` | (unused) | Hook | Ignored |
| `index:status` | Explorer (`indexStatus`) | useSymbolIndex | Coverage footer; disables Clean when unavailable |
| `index:results` | SymbolIndexController | useSymbolIndex | Results list (only for the latest query) |
| `index:cleaned` | SymbolIndexController | useSymbolIndex | Toolbar toast (6 s) |
| `graph:focus` | SymbolIndexController | ArchitectureGraph | `fitView` on the node when it appears |

---

## Worker events

| Event | Emitter | Listener | Effect |
|-------|---------|----------|--------|
| `worker.postMessage(request)` | WorkerPool.pump | parseWorker `message` | Run parse/resolve |
| `port.postMessage(response)` | parseWorker | WorkerPool `message` | Resolve/reject Promise; pump next |
| Worker `error` | Worker runtime | WorkerPool | Reject all pending; reset |
| Worker `exit` (nonzero) | Worker runtime | WorkerPool | Reject pending; reset |

---

## Filesystem events

```mermaid
sequenceDiagram
  participant FS as FileSystemWatcher
  participant Panel as ArchitecturePanel
  participant Ex as ExplorerService
  participant UI as Webview

  FS->>Panel: onDidCreate/Change/Delete(uri)
  Panel->>Panel: FsEventBatcher.push (debounce 300 ms, max 1.5 s)
  Panel->>Ex: applyFsChanges(batch) via exclusive queue
  Ex->>UI: graph:patch (one merged patch)
  Ex->>UI: graph:changes { added, modified }
```

| Event (after coalescing) | Cache action | Graph action |
|--------------------------|--------------|--------------|
| `deleted` (or path missing on disk) | Invalidate folder/file/function caches | Remove every node whose `filePath` is the path or under it, plus touching edges |
| `created` | Invalidate parent listing | Reveal: sync folders root → parent (expands collapsed ones); new source file is auto-expanded; node + symbols → `added` |
| `changed` | Re-hash; invalidate on change | Same hash → nothing. Collapsed visible file → `modified`. Expanded file → diff symbols (new → `added`, body hash differs → `modified`, gone → removed); import edges too (both modes). Names-only mode ignores new classes, interfaces and enums |

Coalescing per path inside a batch: created+changed → created, created+deleted → dropped, deleted+created → changed (atomic save).
Per-path failures become an `error` with scope `live-update`; the rest of the batch still applies.
`onFileChanged` / `onDirectoryChanged` remain as thin wrappers over the same diff logic.

---

## React / UI events

| UI event | Component | Effect |
|----------|-----------|--------|
| Mount | `useExtensionMessages` | Listen `window.message`; send `ready` once |
| Click Refresh | `App` | `postToExtension({ type: 'graph:refresh' })` |
| Click Workspace / Folder / File | `ArchitectureGraph` | Toggle expand/collapse (2nd click of a double-click and the `dblclick` itself are ignored) |
| Double-click Function / Component / Class | `ArchitectureGraph` | Toggle expand/collapse |
| Ctrl/Cmd + click file/folder, Ctrl/Cmd + double-click function | `ArchitectureGraph` | `node:open` with filePath/line |
| Double-click (Route Trace mode) | `ArchitectureGraph` | `node:open` (not external / unresolved) |
| Click a function in the Functions list | `FunctionTracer` | `functionFlow:request` (cached answers reused) |
| Open the Variables tab / click **Refresh** | `VariableTracer` (`useVariableFlow`) | `variableCatalog:request` |
| Click a variable in the Variables list | `VariableTracer` | `variableFlow:request` (cached answers reused until the list is refreshed) |
| Click a node in the variable flow / an access in its details | `VariableFlowGraph` / `VariableTracer` | Select (details panel) / `node:open` with the access line |
| Right-click a file, function, component or class node → Summarize | `ArchitectureGraph` (`summarizeTarget`) | `file:summarize` (`symbol` for declarations) |
| First click on a file with a Git change (per file + status, `autoSummaryKey`) | `ArchitectureGraph` → `App.onChangedFileFirstClick` | `file:summarize` + trace (`trace:query`, all rows ticked by `autoTracePlan`) + `files:reveal` for ≤ 8 importers not on the graph; then the usual click (an already open file is not collapsed) |
| Click a node in the function flow | `FunctionFlowGraph` | Nothing (the graph stays as it is; use `+N` to expand, ↗ to open, the list to trace another function) |
| Click `+N` / `−` on a flow node | `FunctionFlowGraph` | Expand / collapse that branch (webview only) |
| Click ↗ on a flow node | `FunctionFlowGraph` | `node:open` (definition; call site for library calls) |
| Drag node | React Flow | Updates RF node position (kept across patches) |
| Drag on empty canvas (any button) | React Flow (`canvasDragProps(false)`) | Pan |
| Shift + left-drag on empty canvas | React Flow (`canvasDragProps(true)`, Shift tracked on window keydown / keyup / blur) | Selection box; every node it touches is selected (`selectionMode: partial`) |
| Shift + click a node | React Flow + `nodeGestureAction` (`selecting`) | Adds / removes it from the selection; no expand, open or summary |
| Drag a selected node (or the selection frame) | React Flow | Moves all selected nodes together; positions kept across patches |
| Ctrl/Cmd + A, Esc | `ArchitectureGraph` (`graphKeyAction`, `selectNodes`) | Select every node shown (hidden by filters: not selected) / clear the selection. Ignored while typing in an input |
| Middle- or right-drag, Space + drag | React Flow | Pan (also while Shift is held). Backspace / Delete never remove nodes (`deleteKeyCode: null`) |
| Layout engine change | App / hook | Updates `layoutEngine` display (layout still ELK→Dagre internally on full) |

### Expand/collapse mapping (click for folders/files, double-click for symbols)

| Node kind | Message when collapsed → expand | When expanded → collapse |
|-----------|----------------------------------|---------------------------|
| Workspace / Folder | `folder:expand` | `folder:collapse` (workspace collapse blocked on host for root) |
| File | `file:expand` | `file:collapse` |
| Function / Component / Class / … | `function:expand` | `function:collapse` |

Exact gesture handling lives in [`nodeGesture.ts`](../src/webview/nodeGesture.ts) (`nodeGestureAction`), called from [`ArchitectureGraph.tsx`](../src/webview/components/ArchitectureGraph.tsx).

---

## Explorer emit events (internal callback)

Not VS Code events — callback from Explorer → Panel:

| Emit field | Becomes message |
|------------|-----------------|
| `full` | `graph:full` |
| `patch` | `graph:patch` |
| `changes` | `graph:changes` |
| `progress` | `progress` |
| `error` | `error` |

---

## Event timing notes

- Bootstrap may be triggered by **both** the command and `ready`; `busy` serializes. A `ready` after the graph is built (VS Code reloaded the webview, e.g. when the Summary panel opened beside it) only re-sends the graph.
- Prefetch does **not** emit graph events — only fills FileCache.
- Invalid Zod messages never reach Explorer; they become `error` events instead.

## Related docs

- [07-api-flow.md](07-api-flow.md)
- [15-common-workflows.md](15-common-workflows.md)
- [03-runtime-flow.md](03-runtime-flow.md)
