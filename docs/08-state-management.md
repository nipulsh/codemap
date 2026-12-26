# 08 — State Management

Where state lives, who owns it, and how it stays consistent. There is **no Redux/Zustand/global store**.

```mermaid
flowchart TB
  subgraph host [Extension Host process]
    Singleton[ArchitecturePanel.current]
    Busy[panel.busy]
    Maps[Explorer nodeMap / edgeMap]
    Expanded[expandedFolders/Files/Functions]
    Children[childrenOf]
    FC[FolderCache]
    FileC[FileCache]
    FnC[FunctionCache]
    Queue[WorkerPool queue / busy / pending]
    Ts[tsconfigs array]
  end
  subgraph wv [Webview JS context]
    Snap[snapshot]
    Patch[lastPatch]
    Ver[fullVersion]
    Prog[progress / error]
    RF[React Flow nodes/edges positions]
  end
  Maps -->|messages| Snap
  Snap --> RF
```

---

## Global / singleton state

| Location | State | Notes |
|----------|-------|-------|
| `ArchitecturePanel.current` | Active panel instance | One panel at a time |
| `ArchitecturePanel.busy` | Bootstrap/refresh mutex | Prevents overlapping runs |
| VS Code `globalState` / `workspaceState` | **Unused** | Not persisted |
| Webview `getState` / `setState` | **Typed but unused** | Only `postMessage` used |

---

## Extension / explorer state

Owned by [`ExplorerService`](../src/explorer/ExplorerService.ts):

| Field | Meaning |
|-------|---------|
| `nodeMap` / `edgeMap` | Authoritative live graph |
| `expandedFolders` / `expandedFiles` / `expandedFunctions` | What the user has opened (for refresh/re-expand) |
| `childrenOf` | Owner → owned node ids for collapse: hierarchy children, a file's symbols and import targets, a function's call targets. A node can have several owners; collapse removes it only when no owner outside the collapse is left (`collectCollapse`) |
| `workspaceRoot` | Active root |
| `tsconfigs` | Accumulated tsconfig infos for the parser |
| `prefetch` | Current `BackgroundPrefetch` or undefined |

**Caches** (also owned by explorer):

| Cache | Key | Value |
|-------|-----|-------|
| FolderCache | dir path | `DirectoryListing` |
| FileCache | file path | `CachedFileParse` (+ hash); disk-backed |
| FunctionCache | symbol nodeId | callees |
| SQLite index (`SymbolIndex`) | file path / symbol key | `codemap-index.sqlite` in workspace storage: parse cache, versioned symbols, callees |

**Consistency rule:** Host maps are updated **before** emitting patches. Webview applies the same patch independently — it does not “own” truth.

---

## Worker pool state

Owned by [`WorkerPool`](../src/parser/workerPool.ts):

| Field | Meaning |
|-------|---------|
| `worker` | Active `Worker` or undefined |
| `queue` | Pending jobs (priority ordered) |
| `pending` | In-flight id → Promise callbacks |
| `busy` | Whether a job is currently with the worker |
| `nextId` | Monotonic request id |

---

## React / webview state

### `useExtensionMessages`

| State | Role |
|-------|------|
| `snapshot` | Current `GraphSnapshot` or null |
| `lastPatch` | Last applied patch (for incremental layout) |
| `fullVersion` | Counter bumped on every full snapshot |
| `progress` | Status string |
| `error` | Error banner string |
| `layoutEngine` | `'elk' \| 'dagre' \| …` hint for UI |
| `changeMarks` | `Map<nodeId, 'added' \| 'modified'>` — live-update highlights; cleared per node on click, all via "Clear highlights", pruned when nodes disappear. Webview memory only (lost on reload) |
| `lastChangeBatch` | `{ seq, changes }` of the latest `graph:changes` — drives the "N new — Jump" toast |
| `gitStatus` | Latest `git:status` payload `{ available, files, truncated? }` — node borders + legend. Replaced on each message. Folder colours are recomputed from the visible nodes and their `expanded` flag on every render (closed folder: strongest status inside; open: passed to children) |

### `ArchitectureGraph` (React Flow)

| State | Role |
|-------|------|
| `useNodesState` / `useEdgesState` | Rendered RF graph including drag positions |
| `menu` | Open right-click menu `{ x, y, nodeId }`; closed on Esc, any outside press, pan/zoom, or the node leaving the graph |

### `App` (import trace)

| State | Role |
|-------|------|
| `trace` | `{ nodeId, selected, auto? }` — traced node and checked row keys (`direction\|kind\|otherPath`); `auto` = started by the first click on a changed file (all rows ticked when the answer comes). Null = panel closed, all import lines hidden. Cleared when the node leaves the graph. Saved in VS Code's webview state (`savedViewOf`) and re-queried after a webview reload |
| `autoSeen` (ref) | First-click keys (`path\|gitStatus`, newest 500) — files whose summary already auto-opened. Saved in the webview state with `trace`; lost when the panel is closed |

**Important:** On patch, existing node positions are preserved; only new node ids get `layoutNewNodes` coordinates. On `fullVersion` change, full relayout runs.

---

## Ephemeral vs durable

| Kind | Durable across panel close? | Durable across VS Code restart? |
|------|-----------------------------|----------------------------------|
| Explorer maps / expansion | No | No |
| Folder / function caches | No | No |
| FileCache (memory) | No | No |
| FileCache (SQLite layer) | Yes | Yes (valid while content hash matches) |
| Symbol records | Yes | Yes (history until Clean, max 20 versions per symbol) |
| Webview RF positions | No (unless panel hidden with retainContext) | No |

`retainContextWhenHidden: true` keeps webview JS alive while the panel is hidden (not closed), so React state can survive tab switches. Disk cache restores **parse results only**, not expansion or layout.

---

## Update patterns

| Trigger | Host update | Webview update |
|---------|-------------|----------------|
| Bootstrap | Replace maps; emit full | Replace snapshot |
| Expand | Mutate maps; emit patch | `applyGraphPatch` |
| Collapse | Remove descendants; emit patch | Same |
| Refresh | Clear + rebuild + re-expand | Full then patches |
| FS change | Invalidate + re-expand if open | Patches |

## Related docs

- [09-database.md](09-database.md)
- [06-data-flow.md](06-data-flow.md)
