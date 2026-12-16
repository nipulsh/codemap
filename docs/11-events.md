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
| `ready` | `useExtensionMessages` mount | Panel | `bootstrap()` |
| `graph:refresh` | App Refresh button | Panel | `refresh()` |
| `folder:expand` / `collapse` | ArchitectureGraph double-click | Panel → Explorer | Patch hierarchy |
| `file:expand` / `collapse` | ArchitectureGraph | Panel → Explorer | Parse / remove symbols |
| `function:expand` / `collapse` | ArchitectureGraph | Panel → Explorer | Call edges |
| `node:open` | ArchitectureGraph (Ctrl/Cmd+dblclick) | Panel | Open editor + line |
| `node:select` | (possible future) | Panel | No-op |
| `search:query` | (future) | Panel | No-op |
| `filter:update` | (future) | Panel | No-op |

### Extension → webview

| Message | Emitted by | Handled by | Effect |
|---------|------------|------------|--------|
| `graph:full` | Panel (from explorer) | `useExtensionMessages` | Replace snapshot; `fullVersion++` |
| `graph:patch` | Panel | Hook | `applyGraphPatch`; set `lastPatch`; prune marks of removed nodes |
| `graph:changes` | Panel (from `applyFsChanges`) | Hook | Merge into `changeMarks`; set `lastChangeBatch` (toast) |
| `progress` | Panel | Hook | Status text |
| `error` | Panel / MessageBus | Hook | Error banner |
| `search:results` | (unused) | Hook | Ignored |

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
| `changed` | Re-hash; invalidate on change | Same hash → nothing. Collapsed visible file → `modified`. Expanded file → diff symbols (new → `added`, body hash differs → `modified`, gone → removed); import edges too in `full` detail mode only. Names-only mode ignores new imports, classes, interfaces and enums |

Coalescing per path inside a batch: created+changed → created, created+deleted → dropped, deleted+created → changed (atomic save).
Per-path failures become an `error` with scope `live-update`; the rest of the batch still applies.
`onFileChanged` / `onDirectoryChanged` remain as thin wrappers over the same diff logic.

---

## React / UI events

| UI event | Component | Effect |
|----------|-----------|--------|
| Mount | `useExtensionMessages` | Listen `window.message`; send `ready` once |
| Click Refresh | `App` | `postToExtension({ type: 'graph:refresh' })` |
| Double-click node | `ArchitectureGraph` | Toggle expand/collapse by kind |
| Ctrl/Cmd + double-click | `ArchitectureGraph` | `node:open` with filePath/line |
| Drag node | React Flow | Updates RF node position (kept across patches) |
| Layout engine change | App / hook | Updates `layoutEngine` display (layout still ELK→Dagre internally on full) |

### Expand/collapse mapping (double-click)

| Node kind | Message when collapsed → expand | When expanded → collapse |
|-----------|----------------------------------|---------------------------|
| Workspace / Folder | `folder:expand` | `folder:collapse` (workspace collapse blocked on host for root) |
| File | `file:expand` | `file:collapse` |
| Function / Component / Class / … | `function:expand` | `function:collapse` |

Exact gesture handling lives in [`ArchitectureGraph.tsx`](../src/webview/components/ArchitectureGraph.tsx).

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

- Bootstrap may be triggered by **both** the command and `ready`; `busy` serializes.
- Prefetch does **not** emit graph events — only fills FileCache.
- Invalid Zod messages never reach Explorer; they become `error` events instead.

## Related docs

- [07-api-flow.md](07-api-flow.md)
- [15-common-workflows.md](15-common-workflows.md)
- [03-runtime-flow.md](03-runtime-flow.md)
