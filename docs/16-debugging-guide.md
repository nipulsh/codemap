# 16 — Debugging Guide

How to investigate problems in CodeMap.

---

## Launch configuration

[`.vscode/launch.json`](../.vscode/launch.json) provides **Run Extension**:

1. Runs the default preLaunch build task (compile).
2. Opens an Extension Development Host with `--extensionDevelopmentPath`.
3. Maps `out/**/*.js` for breakpoints in compiled output (source maps are enabled in esbuild).

**Workflow**

```bash
npm install
npm run watch   # optional: rebuild on save
# Press F5
# In the new window: open a TS workspace → Command Palette → CodeMap: Open Architecture
```

---

## Where to put breakpoints

| Symptom | Break here first |
|---------|------------------|
| Panel never opens | `activate.ts` command handlers |
| Blank webview | `ArchitecturePanel.getHtml`, webview `index.tsx` |
| No graph after open | `ExplorerService.bootstrap`, `MessageBus.post` |
| Click does nothing | `nodeGestureAction` (`src/webview/nodeGesture.ts`) via `ArchitectureGraph` click/double-click handlers; `handleWebviewMessage` |
| Expand hangs | `WorkerPool.enqueue` / `pump`; worker may be stuck |
| Stale graph after edit | `handleFsEvent`, `onFileChanged` |
| Zod / invalid message | `MessageBus.onMessage` safeParse failure branch |
| Wrong layout | `layoutGraph`, `layoutNewNodes` |

Host breakpoints: set in `src/**` TypeScript (source maps) or corresponding `out/**`.

Webview breakpoints: use the webview Developer Tools (**Help → Toggle Developer Tools** is for the main window; for webviews use **Developer: Open Webview Developer Tools** from the Command Palette while the panel is focused).

---

## Logging strategy

**CodeMap output log (Dec 2026).** `activate` creates a `LogOutputChannel` named **CodeMap** (View → Output → CodeMap). The panel logs:

- one header line per panel: Node version, **debugger attached or not**, index on/off, worker script path;
- every webview message with its duration (`→ file:expand /path`, `← file:expand /path (50 ms)`, `✗ …` on failure);
- worker pool lifecycle from `WorkerPool.onEvent` (`worker #1 starting`, `ready in N ms`, `pool grew to N`, user tasks, failures, slow tasks > 2 s; background tasks at debug level), formatted by `src/extension/diagnostics.ts`.

VS Code also writes it to disk: `%APPDATA%\Code\logs\<session>\window<N>\exthost\nipulsh.codemap-trace\CodeMap.log`. For per-task background detail set the channel's level to Debug (gear icon in the Output panel).

**Worker start watchdog:** a worker that has not loaded within 20 s (`DEFAULT_WORKER_START_TIMEOUT_MS`) is logged as an error, shown in the panel, its tasks fail with "Parser worker did not start within 20 s…", and it is replaced. A busy extension host thread no longer triggers it falsely (the watchdog checks again after queued worker messages; fixed 19 Dec 2026), so the error now means the worker really did not load. Before this, a stuck worker left "Parsing x.ts…" on screen forever with no error.

Other approaches:

1. Temporary `console.log` in the extension host (shows in **Debug Console** of the parent VS Code).
2. Temporary `console.log` in the webview (shows in Webview DevTools console).
3. Watch the UI **error banner** (`scope: message`) and **progress** text.
4. For protocol issues, log raw messages at MessageBus boundaries.

Remove debug logs before committing.

---

## How to trace a click end-to-end

1. Webview: confirm `postToExtension({ type: 'folder:expand', … })` fires.
2. Host: `MessageBus.onMessage` receives and parses successfully.
3. `handleWebviewMessage` switch hits the right case.
4. `ExplorerService.expand*` runs; inspect `nodeMap`/`edgeMap` size.
5. Emit bridge posts `graph:patch`.
6. Webview hook `safeParse` succeeds; `lastPatch` updates; RF nodes change.

If step 2 fails → Zod schema mismatch.  
If step 4 fails → cache/FS/parser.  
If step 6 fails → webview state/layout bug.

---

## Common bugs

| Bug | Likely cause | Check |
|-----|--------------|-------|
| “No workspace folder open” | Empty window | Open a folder |
| Worker fails immediately | `out/parser/workers/parseWorker.js` missing | `npm run compile` |
| A node keeps its "parsing…" badge, no error, empty symbol index (before Dec 2026: "Parsing x.ts…" in the toolbar and the whole panel frozen) | Parse workers never answer (stuck loading, or held by the debugger) | Read the CodeMap log: is there `worker #1 ready`? Is the debugger ATTACHED? Since Dec 2026 the 20 s watchdog turns this into an error; compare with **Run Without Debugging** (Ctrl+F5) |
| New UI but old behaviour (e.g. "Parsing x.ts…" never clears after a rebuild) | Rebuilt `out/` while the Extension Development Host kept running: re-opening the panel loads the **new** webview + new workers, but the extension host still runs the **old** `out/extension.js` | **Developer: Reload Window** in the dev host (or restart the debug session); compare the window's start time with `out/extension.js`'s mtime |
| Parser fixed, but an unchanged file still shows the old result (e.g. no functions) | Parse cache entry from the old parser (before Dec 2026 the cache key was the content hash only) | `parse_json` of the file in `<workspaceStorage>/<id>/nipulsh.codemap-trace/codemap-index.sqlite` has `parserVersion`; it must equal the build's (`1:<hash>`). Rebuild with `npm run compile` (not only `watch`), reload the dev host |
| Expand no-op on README | Non-source file | Expected — only source parses |
| Import edges missing | Unresolvable / node_modules skipped | Resolution rules in extractImports |
| Stale symbols after save | Watcher missed or hash cache | Refresh; breakpoint `onFileChanged` |
| Graph resets to the root after a panel opens beside it | Webview reloaded and `ready` re-bootstrapped (fixed: `ready` now calls `resend()` once built) | Check `onWebviewReady` / `ExplorerService.isBootstrapped` |
| Invalid webview message | Schema drift | Update `shared/messages.ts` both usages |
| ELK timeout → dagre | Large graph / slow layout | Expected fallback; check `layoutEngine` |
| Prefetch vs expand race | Single worker queue | High priority should win; inspect queue order |
| Runtime overlay shows no traces | Server not started, or app started before it | Status bar shows `CodeMap traces :<port>`; restart the app after starting the server; `sink.getStats()` in the app (`failedBatches`, `dropped`) |
| App's traces don't appear under its route | No `routePattern` (metadata off) or param-mounted router | Use `connectExpressToCodeMap` (metadata on by default); see Known gaps in 14 |
| `port … is already in use` on start | `codemap.runtime.server.port` taken | Set it to `0` (free port) |
| CSS missing / unstyled | Webview CSS not built/linked | Panel loads `out/webview/main.css` (esbuild emits it from CSS imports in `index.tsx`); confirm Network tab + `npm run compile` |

---

## Useful commands

```bash
npm run compile      # rebuild all bundles
npm run watch        # continuous rebuild
npm run typecheck    # host + webview tsc
npm run test:unit    # fixture + protocol tests (no UI)
npm test             # extension host smoke tests
npm run test:vscode  # real VS Code: ready → expand → graph:patch → SQLite (tests/vscode)
npm run lint
```

`npm run test:vscode` launches VS Code 1.151 (cached in `.vscode-test/`) on a copy of `tests/fixtures/small-app` in a folder with a space in its name, plays the webview's part (wraps the panel's webview, no product hooks) and reads the symbol index database. Options (env):

- `CODEMAP_TEST_WORKSPACE=<folder>` + `CODEMAP_TEST_FILE=<relative path>`: copy a real project (without `node_modules`, `.git`, `out`, `.env*`) and check that double-clicking the file shows exactly the functions/components SQLite holds for it.
- `CODEMAP_KEEP_TEST_DIRS=1`: keep the workspace and user-data folders (prints them; the CodeMap log is under `<user-data>/logs/…/nipulsh.codemap-trace/CodeMap.log`).
- `CODEMAP_TEST_REUSE="<wsParent>|<userData>"`: relaunch on kept folders, i.e. with the same SQLite index (e.g. after editing its rows).

Unit tests are the fastest way to debug parser/graph issues without F5:

- Import resolution → `tests/path-alias.test.ts`, `barrel-reexport.test.ts`
- Patches/caches → `tests/incremental.test.ts`
- Protocol → `tests/messages.test.ts`

---

## Important files for debugging

| Area | Files |
|------|-------|
| Orchestration | `ArchitecturePanel.ts`, `activate.ts` |
| Domain | `ExplorerService.ts` |
| IPC | `messageBus.ts`, `shared/messages.ts` |
| Parse | `workerPool.ts`, `extractImports.ts`, `parseWorker.ts` |
| UI | `ArchitectureGraph.tsx`, `useExtensionMessages.ts` |
| Build | `esbuild.mjs` |

---

## Mental model for “is it host or webview?”

- If **progress/error never appear**, messages may not cross → host/bus.
- If **banner shows host errors**, host threw → explorer/parser.
- If **data arrives but nodes wrong**, layout/RF conversion → webview.
- If **tests pass but UI fails**, panel wiring/watcher/webview only.

## Related docs

- [15-common-workflows.md](15-common-workflows.md)
- [10-workers.md](10-workers.md)
- [17-extension-lifecycle.md](17-extension-lifecycle.md)

### Variables tab: empty list, missing variable, or "not in the current list"

- **"Scanning variables…" forever / Invalid webview message:** the extension host runs an older build without `variableCatalog:request`. `npm run compile`, then **Developer: Reload Window** (or **Developer: Restart Extension Host**).
- **A new file's variables are missing:** the file list comes from the route analysis, which runs once per panel. Close and reopen the CodeMap panel (Refresh only re-reads existing files). The CodeMap output channel logs `variables: N in M files` per list build.
- **"This variable is not in the current list":** the list was rebuilt (Refresh / tab reopen) and keys moved with the edited lines. Pick the variable again.
- **A primitive constant is missing:** by design (`const MAX = 20` can never change). `let` is always listed.

### Functions tab: "extension host is out of date" / no functions

The webview was rebuilt but the Extension Development Host still runs the older `out/extension.js`, which sends no function list. Run `npm run compile`, then **Developer: Reload Window** in the Extension Development Host. The CodeMap output channel logs `route analysis of <root>: N files, M routes, K functions` after each analysis; K = 0 with files > 0 means nothing top-level was found (see docs/14 Known gaps: `.mjs`/`.cjs`, IIFEs).
