# 07 — API Flow

Commands, messages, worker IPC, and examples.

---

## VS Code commands

Defined in [`package.json`](../package.json) `contributes.commands`; handlers in [`activate.ts`](../src/extension/activate.ts).

| Command ID | Title | Behavior |
|------------|-------|----------|
| `codemap.openArchitecture` | CodeMap: Open Architecture | `createOrShow` + `bootstrap()` |
| `codemap.refreshGraph` | CodeMap: Refresh Graph | `refresh()` if panel exists; else create + bootstrap |

No views, settings, or keybindings are contributed yet.

---

## Extension ↔ webview protocol

Schemas: [`shared/messages.ts`](../shared/messages.ts).

### Extension → webview

| `type` | Payload | When |
|--------|---------|------|
| `graph:full` | `GraphSnapshot` | Bootstrap / refresh root replace |
| `graph:patch` | `GraphPatch` | Expand/collapse/FS updates (one merged patch per live batch) |
| `git:status` | `GitStatusPayload` `{ available, files: [{ path, status }] (≤ 5000), truncated? }` ([`shared/liveChanges.ts`](../shared/liveChanges.ts)) | After bootstrap / refresh / resend and when `GitStatusService` sees a different status (file changes, `.git/index` / `HEAD`, window focus, workspace trust). `available: false` = not a repo, untrusted or git missing |
| `graph:changes` | `LiveChanges` `{ added: string[], modified: string[] }` ([`shared/liveChanges.ts`](../shared/liveChanges.ts)) | After each live-update batch's patch — node ids to highlight |
| `progress` | `{ message, percent? }` | Loading / parsing status |
| `error` | `{ message, scope }` | Failures (scanner, panel, message-bus, …) |
| `search:results` | `SearchResult[]` | **Schema ready; UI ignores** |
| `index:status` | `{ available, reason?, indexed, total, running }` ([`shared/symbolIndex.ts`](../shared/symbolIndex.ts)) | Index availability + idle indexing progress |
| `index:results` | `{ query, results: IndexSearchResult[] }` | Answer to `index:search` (webview drops answers to outdated queries) |
| `trace:result` | `{ requestId, nodeId, imports: TraceRef[], importedBy: TraceRef[], scanned, partial, error? }` | Answer to `trace:query` (webview drops answers with an older `requestId`) |
| `index:cleaned` | `{ removedHistory, removedMissingFiles, removedRecords, reindexQueued }` | After Clean |
| `graph:focus` | `{ nodeId }` | Center on a revealed search result once it is laid out |
| `routeTrace:data` | `RouteTraceData` (`routes`, `traces`, `runtimeTraces?`, `functions?`: function catalog for the **Functions** tab) | Answer to `routeTrace:request` |
| `variableCatalog:data` | `{ variables: VariableCatalogEntry[], scanned, error? }` ([`shared/variableFlow.ts`](../shared/variableFlow.ts)) | Answer to `variableCatalog:request`; replaces the Variables list (webview clears its trace cache) |
| `variableFlow:data` | `{ requestId, trace: VariableFlowTrace }` ([`shared/variableFlow.ts`](../shared/variableFlow.ts)); `trace.error` for a key not in the list | Answer to `variableFlow:request` (older `requestId`s dropped) |
| `functionFlow:data` | `{ requestId, trace: StaticFunctionTrace }` ([`shared/routeTrace.ts`](../shared/routeTrace.ts)); `trace.error` set for unknown file / function | Answer to `functionFlow:request` (webview drops answers with an older `requestId`) |

#### Example: full graph

```json
{
  "type": "graph:full",
  "payload": {
    "nodes": [
      {
        "id": "workspace:/proj",
        "kind": "Workspace",
        "label": "proj",
        "filePath": "/proj",
        "metadata": { "expanded": true }
      }
    ],
    "edges": [],
    "generatedAt": 1730000000000,
    "workspaceRoot": "/proj"
  }
}
```

#### Example: patch

```json
{
  "type": "graph:patch",
  "payload": {
    "upsertNodes": [
      {
        "id": "folder:/proj/src",
        "kind": "Folder",
        "label": "src",
        "filePath": "/proj/src",
        "metadata": { "expanded": false }
      }
    ],
    "removeNodeIds": [],
    "upsertEdges": [
      {
        "id": "hierarchy:workspace:/proj->folder:/proj/src",
        "kind": "hierarchy",
        "source": "workspace:/proj",
        "target": "folder:/proj/src"
      }
    ],
    "removeEdgeIds": []
  }
}
```

### Webview → extension

| `type` | Payload | Handler |
|--------|---------|---------|
| `ready` | — | `onWebviewReady()`: graph already built for this workspace → `ExplorerService.resend()` (same graph + index status, nothing cleared); else `bootstrap()` |
| `graph:refresh` | — | `refresh()` |
| `folder:expand` | `{ path }` | `expandFolder` |
| `folder:collapse` | `{ path }` | `collapseFolder` |
| `file:expand` | `{ path }` | `expandFile` |
| `trace:query` | `{ nodeId, requestId }` | `ExplorerService.traceImports` (whole-workspace import search; not in the action queue) |
| `file:collapse` | `{ path }` | `collapseFile` |
| `function:expand` | `{ nodeId }` | `expandFunction` |
| `function:collapse` | `{ nodeId }` | `collapseFunction` |
| `node:open` | `{ filePath, line? }` | Open document + jump |
| `files:reveal` | `{ paths }` (≤ 20, each 1–4096 chars) | First click on a changed file (auto trace): `ExplorerService.revealFiles` in the action queue — opens collapsed folders, then parses each file so its import arrows draw. Paths outside the workspace, missing or non-source are skipped; no change marks |
| `file:summarize` | `{ filePath, symbol?: { name (1–512), line? } }` (path 1–4096 chars) | Graph right-click → **Summarize** (file; or one function / component / class / method with `symbol`): path resolved, refused with `error` (scope `summary`) unless inside a workspace folder (`isInside`), then runs `codemap.summarizeFile` with the uri and `symbol` |
| `node:select` | `{ nodeId }` | **No-op** |
| `search:query` | `{ query }` | **No-op** (superseded by `index:search`) |
| `index:search` | `{ query }` (≤ 200 chars) | `SymbolIndexController` → `SymbolIndex.search` |
| `index:clean` | — | `SymbolIndexController.clean` |
| `symbol:reveal` | `{ filePath, qualifiedName, kind, line }` | Workspace paths only → `ExplorerService.revealSymbol` + open editor at the index's current line |
| `filter:update` | `FilterState` | **No-op** |
| `routeTrace:request` | — | Workspace analysis (routes + call chains) → `routeTrace:data` |
| `variableCatalog:request` | — | Fresh `VariableFlowService` from the route analysis inputs (runs the analysis first if needed), `catalogAsync` (aborts an older build) → `variableCatalog:data` |
| `variableFlow:request` | `{ requestId, key (1–4696), maxDepth? (1–20) }` | `VariableFlowService.trace` (only keys from the current list; depth clamped) → `variableFlow:data` |
| `functionFlow:request` | `{ requestId, filePath (≤ 4096), functionName (1–512), maxDepth? (1–20) }` | `FunctionFlowService.trace` (workspace files and Function/Component symbols only; depth clamped) → `functionFlow:data` |

#### Example: expand folder

```json
{
  "type": "folder:expand",
  "payload": { "path": "/proj/src" }
}
```

#### Example: open symbol

```json
{
  "type": "node:open",
  "payload": { "filePath": "/proj/src/app.ts", "line": 42 }
}
```

### Validation rules

- Host **outbound:** `parseExtensionToWebview` (throws if invalid — should not happen for typed posts).
- Host **inbound:** `safeParseWebviewToExtension`; on failure posts `error` with `scope: 'message-bus'`.
- Webview **inbound:** `safeParseExtensionToWebview`; on failure sets error banner.

---

## Worker communication

Types: [`src/parser/types.ts`](../src/parser/types.ts). Transport: Node `worker_threads` `postMessage`.

### Host → worker (`WorkerInbound`)

| `type` | Fields | Used for |
|--------|--------|----------|
| `parseFiles` | `id`, `workspaceRoot`, `files[]`, `tsconfigs[]` | Prefetch batches |
| `parseFile` | `id`, `workspaceRoot`, `file`, `tsconfigs[]` | User file expand |
| `resolveCalls` | `id`, `workspaceRoot`, `filePath`, `functionName`, `tsconfigs[]`, `content?` | Function expand |

Each request has a string `id` correlated with the response.

### Worker → host (`WorkerOutbound`)

| `type` | Fields |
|--------|--------|
| `parseResult` | `id`, `results: FileParseResult[]` |
| `resolveCallsResult` | `id`, `result: ResolveCallsResult` |
| `error` | `id`, `message` |

#### Example request

```json
{
  "type": "parseFile",
  "id": "3",
  "workspaceRoot": "/proj",
  "file": { "absolutePath": "/proj/src/a.ts" },
  "tsconfigs": [{ "configPath": "/proj/tsconfig.json", "baseDir": "/proj" }]
}
```

#### Example success

```json
{
  "type": "parseResult",
  "id": "3",
  "results": [
    {
      "filePath": "/proj/src/a.ts",
      "imports": [],
      "exports": [{ "name": "foo", "isReExport": false, "isTypeOnly": false }],
      "symbols": [
        {
          "name": "foo",
          "kind": "Function",
          "line": 1,
          "exported": true,
          "start": 0,
          "end": 40
        }
      ],
      "dependencyPaths": [],
      "dynamicImportPaths": []
    }
  ]
}
```

Host API wrappers (`WorkerPool.parseFile` etc.) hide raw IPC and return Promises.

---

## Graph model API (shared)

From [`shared/graph.ts`](../shared/graph.ts):

**NodeKind:** Workspace, Folder, File, Function, Class, Interface, Enum, Component  

**EdgeKind:** hierarchy, contains, imports, exports, calls, dynamicImport  

**GraphPatch fields:** `upsertNodes`, `removeNodeIds`, `upsertEdges`, `removeEdgeIds`

---

## Request/response pairing (user action)

```mermaid
sequenceDiagram
  participant UI as Webview
  participant Bus as MessageBus
  participant Ex as Explorer
  participant WP as WorkerPool

  UI->>Bus: folder:expand
  Bus->>Ex: expandFolder
  Ex-->>Bus: graph:patch
  Bus->>UI: graph:patch

  UI->>Bus: file:expand
  Bus->>Ex: expandFile
  Ex->>WP: parseFile
  WP-->>Ex: FileParseResult
  Ex-->>Bus: graph:patch
  Bus->>UI: graph:patch
```

## Related docs

- [11-events.md](11-events.md)
- [10-workers.md](10-workers.md)
- [15-common-workflows.md](15-common-workflows.md)
