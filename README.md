# Handler Map

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![VS Code](https://img.shields.io/badge/VS%20Code-Extension-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Tests](https://github.com/nipulsh/codemap/actions/workflows/validate.yml/badge.svg?branch=feat%2Fruntime-transport)](#validation)

> **Explore your codebase like a map** — expand folders, trace HTTP routes, and overlay live runtime spans inside VS Code.

Interactive VS Code extension that visualizes TypeScript and JavaScript workspaces as a progressive architecture explorer — folders, files, symbols, call edges, HTTP routes, and optional runtime traces.

Built with **React Flow**, **ELK**, and a worker-thread TypeScript parser so large monorepos stay responsive.

<p align="center">
  <a href="#live-demos-interactive-walkthroughs">
    <img src="docs/assets/readme/architecture-explorer.png" alt="CodeMap architecture explorer showing workspace, folder, file, and function nodes with import and call edges" width="780" />
  </a>
</p>

<p align="center">
  <a href="#demo-2--route-trace--static-call-chains-from-express-handlers"><img src="docs/assets/readme/route-trace-static.png" alt="CodeMap route trace view with POST /api/login call chain" width="380" /></a>
  &nbsp;
  <a href="#demo-3--runtime-overlay--observed-execution-on-top-of-static-structure"><img src="docs/assets/readme/runtime-overlay.png" alt="CodeMap runtime overlay with observed, unobserved, and runtime-only badges" width="380" /></a>
</p>

<p align="center"><sub>Architecture explorer · static route trace · runtime overlay</sub></p>

---

## Jump to

| | | |
|---|---|---|
| [Why CodeMap?](#why-codemap) | [Live demos](#live-demos-interactive-walkthroughs) | [Quick start](#quick-start) |
| [Features](#features-at-a-glance) | [Static vs runtime](#static-vs-runtime-whats-the-difference) | [Architecture](#architecture) |
| [Scripts & benchmarks](#scripts) | [Documentation](#documentation) | [Contributing](#contributing) |

---

## Why CodeMap?

Most architecture tools try to draw the entire repository at once. CodeMap does the opposite: it paints the workspace root in under ~200ms, then expands only what you click. That keeps exploration fast, memory bounded, and honest about what static analysis can see.

```mermaid
flowchart LR
    subgraph lazy["Lazy explorer"]
        A[Open panel] --> B[Root folders]
        B --> C[Click folder]
        C --> D[Click file]
        D --> E[Symbols + calls]
    end
    subgraph eager["Eager analysis"]
        F[Analyze workspace] --> G[Routes + docs]
        G --> H[Route trace UI]
        H --> I[Runtime overlay]
    end
    lazy -.->|"same repo, different mode"| eager
```

---

## Live demos (interactive walkthroughs)

GitHub renders the sections below as **expandable panels** — click each heading to step through a demo flow.

<details open>
<summary><strong>Demo 1 — Architecture explorer</strong> · lazy, on-demand graph expansion</summary>

<br>

**What you see:** a React Flow canvas beside your editor. Only what you expand is parsed.

![CodeMap architecture explorer — progressive folder/file/function expansion with import and call edges](docs/assets/readme/architecture-explorer.png)

**Try it:**

1. `F5` → Extension Development Host
2. Command Palette → **CodeMap: Open Architecture**
3. Click a folder → click a file → double-click a function
4. `Ctrl/Cmd+click` a file (or `Ctrl/Cmd+double-click` a function) → jump to source

```mermaid
sequenceDiagram
    actor You
    participant UI as Webview graph
    participant Host as Extension host
    participant Worker as Parser worker
    You->>UI: Click file node
    UI->>Host: expand:file
    Host->>Worker: parseFile (high priority)
    Worker-->>Host: symbols + imports
    Host-->>UI: graph:patch (new nodes + edges)
    UI-->>You: Canvas updates in place
```

Block colours (also shown as a legend in the toolbar; hover a chip for details):

| Colour | Block |
|--------|-------|
| Green | File (grey-green: Interface) |
| Blue | Folder (`D`) and Function (`ƒ`) |
| Teal | React component |
| Purple / brown / grey | Class / Enum / Workspace root |

| Gesture | Result |
|---------|--------|
| Click folder | List immediate children (click again to collapse) |
| Click file | List its function / component names and connect it to the files it imports ("no functions or imports" if neither) |
| Toolbar search | Workspace-wide symbol search (functions, classes, methods, …) from the SQLite index; pick a result to reveal + open it |
| **Clean index** / `CodeMap: Clean Symbol Index` | Run cleanup immediately. While the map is open, CodeMap checks indexed files every 30 seconds, reindexes changed declarations and removes deleted files and old symbol versions. Background checks skip files over 512 KiB. |
| Right-click a file (Explorer, editor, tab or a file node on the graph) → **Summarize** | Summary panel on the right: packages in `package.json`, README overview / outline, functions, classes and enums in code — no AI model |
| **Flow** (toolbar) | Arrows + moving dashes on import edges, exporting file → importing file; hover an import edge for the imported names |
| **?** icon (toolbar, right) | Hover or Tab to it: every gesture, search key, toolbar button and command |
| Double-click function | Resolve direct callees |
| Ctrl/Cmd+double-click | Open file at symbol line |

</details>

<details>
<summary><strong>Demo 2 — Route trace</strong> · static call chains from Express handlers</summary>

<br>

**What you see:** every HTTP route in your workspace, plus a depth-filtered call graph from each handler.

![CodeMap static route trace — POST /api/login handler through validateInput to AuthService.check](docs/assets/readme/route-trace-static.png)

**Try it:**

1. Command Palette → **CodeMap: Generate Architecture Document** (or analyze workspace)
2. Click **Route Trace** in the toolbar
3. Pick a route from the selector
4. Drag the depth slider — graph filters instantly (no re-analysis)
5. Or switch the sidebar to **Functions**: pick any function to see its call flow. The main flow runs left to right; utilities, library calls and side calls branch downward (`+N` to expand, ↗ to open the source). Clicking a node keeps the graph as it is; pick another function in the list to trace from it.

```mermaid
flowchart TB
    R[Express route<br/>POST /api/login] --> H[Handler symbol]
    H --> S1[Service layer]
    S1 --> S2[Repository layer]
    S2 --> E[External / unresolved]
    style R fill:#1e3a5f,stroke:#60a5fa,color:#fff
    style E fill:#422006,stroke:#fbbf24,color:#fff
```

| Indicator | Meaning |
|-----------|---------|
| Solid edge | Resolved static call |
| Dashed edge | Unresolved / dynamic |
| Cycle badge | Recursive or circular path |
| External node | Outside workspace boundary |

</details>

<details>
<summary><strong>Demo 3 — Runtime overlay</strong> · observed execution on top of static structure</summary>

<br>

**What you see:** the same route trace graph with badges showing what actually ran when you hit your Express server.

![CodeMap runtime overlay — observed spans with timing, unobserved branch, and runtime-only logAccess node](docs/assets/readme/runtime-overlay.png)

**Try it:**

1. Command Palette → **CodeMap: Start Runtime Trace Server**
2. In your Express app, before routes: `connectExpressToCodeMap(app)` (see [Production scope](#production-scope))
3. Send a few requests to your API
4. In Route Trace → switch **Static** → **Runtime Overlay**
5. Select a completed trace from the dropdown (the list refreshes as traces arrive)

```mermaid
flowchart LR
    subgraph static["StaticRouteTrace"]
        S1[Handler] --> S2[Service] --> S3[Repo]
    end
    subgraph runtime["RuntimeTrace"]
        R1[HTTP span] --> R2[getUser] --> R3[findUser]
    end
    static --> overlay["TraceOverlay"]
    runtime --> overlay
    overlay --> UI["Badges + metrics on graph"]
```

**Telemetry boundary:** method, route template, status code, and explicit span names only — no headers, cookies, or bodies.

</details>

<details>
<summary><strong>Demo 4 — Architecture document</strong> · agent-ready PROJECT_ARCHITECTURE.md</summary>

<br>

**What you get:** a deterministic markdown summary of modules, entry points, dependencies, and limitations.

```text
┌─ PROJECT_ARCHITECTURE.md ──────────────────────────────────────────────┐
│  ## Entry Points                                                       │
│  - src/index.ts  (package.json main)                                   │
│                                                                        │
│  ## Stack                                                              │
│  TypeScript · Express · ...                                            │
│                                                                        │
│  ## Major Modules                                                      │
│  src/controllers/  ·  src/services/  ·  src/routes/                    │
│                                                                        │
│  ## Known Limitations                                                  │
│  Dynamic dispatch may not appear in static graphs                      │
└────────────────────────────────────────────────────────────────────────┘
```

**Try it:**

| Command | Action |
|---------|--------|
| **CodeMap: Generate Architecture Document** | Write `PROJECT_ARCHITECTURE.md` |
| **CodeMap: Update Architecture Document** | Refresh existing doc |
| **CodeMap: Copy Agent Context** | Condensed context to clipboard |

</details>

---

## Visual gallery

Screenshots are captured from a faithful VS Code + CodeMap UI preview (`docs/assets/readme/screenshot-*.html`). To regenerate after UI changes:

```bash
npx serve docs/assets/readme -p 8765
npx playwright screenshot http://127.0.0.1:8765/screenshot-architecture.html docs/assets/readme/architecture-explorer.png --viewport-size=1360,840
npx playwright screenshot http://127.0.0.1:8765/screenshot-route.html docs/assets/readme/route-trace-static.png --viewport-size=1360,840
npx playwright screenshot http://127.0.0.1:8765/screenshot-runtime.html docs/assets/readme/runtime-overlay.png --viewport-size=1360,840
```

<details>
<summary><strong>Gallery — all three modes side by side</strong></summary>

<br>

| Architecture explorer | Static route trace | Runtime overlay |
|---|---|---|
| ![Architecture explorer](docs/assets/readme/architecture-explorer.png) | ![Route trace](docs/assets/readme/route-trace-static.png) | ![Runtime overlay](docs/assets/readme/runtime-overlay.png) |

</details>

---

## Static vs runtime: what's the difference?

<details>
<summary><strong>Compare modes</strong> (expand for full breakdown)</summary>

| | Static analysis | Runtime tracing |
|---|---|---|
| **Question answered** | *What could the code do?* | *What did it do this time?* |
| **Data source** | Source files + tsconfig | `instrumentExpress()` events |
| **Cost** | One-time workspace scan | Per-request overhead (~20–60 µs CPU) |
| **UI** | Route Trace → Static | Route Trace → Runtime Overlay |
| **Deterministic?** | Yes — same source → same graph | No — timestamps vary per run |

```mermaid
quadrantChart
    title Static vs Runtime evidence
    x-axis Low certainty --> High certainty
    y-axis Inferred --> Observed
    quadrant-1 Observed + high confidence
    quadrant-2 Observed + partial match
    quadrant-3 Inferred structure
    quadrant-4 Unknown / unresolved
    StaticRouteTrace: [0.25, 0.2]
    RuntimeTrace: [0.85, 0.9]
    TraceOverlay: [0.7, 0.75]
    UnresolvedSpan: [0.4, 0.85]
```

</details>

---

## Features at a glance

| Feature | Description |
|---------|-------------|
| **Instant startup** | Root folders and files only — no full-workspace parse on open |
| **Progressive exploration** | Double-click folders → files → symbols → call flow |
| **Route intelligence (JS/TS)** | AST extraction for Express, Fastify, Koa, Hono, NestJS and Next.js (app and pages router): routers, mounts, plugin / controller prefixes, `app` passed into a function |
| **Static call tracing** | Multi-hop BFS from route handlers (configurable depth) |
| **Route trace UI** | Dedicated view with route selector, depth filter, source navigation |
| **Variable tracing** | Route Trace → Variables: where a state / store / module value / query key is created, read, updated and deleted — through props, imports, dispatches and requests down to the API route and DB call |
| **Runtime overlay** | Observed / unobserved / runtime-only badges on the trace graph |
| **Architecture docs** | Deterministic `PROJECT_ARCHITECTURE.md` + agent context |
| **Git status borders** | New / modified / staged / renamed / deleted / conflicted files get their own border colour; the first click on one opens a **What changed** summary and its import arrows |
| **File summaries** | Right-click → Summarize: functions and what they do, packages, README outline — no AI model, nothing leaves your machine |
| **Multi-layer caching** | In-memory + SQLite symbol index / parse cache in VS Code workspace storage |
| **Parallel parsing** | Worker-thread TypeScript AST in a priority pool |
| **Production hardening** | Benchmarks, retention policies, cancellation, failure recovery |

**Limits:** static analysis only for structure. Dynamic dispatch and runtime-only calls may be missing (noted in the toolbar **?** help).

---

## Quick start

<details open>
<summary><strong>Install & run</strong> — expand for copy-paste commands</summary>

### Prerequisites

- [Node.js](https://nodejs.org/) 24 for development and tests
- [Visual Studio Code](https://code.visualstudio.com/) 1.101+

### From source

```bash
git clone https://github.com/nipulsh/codemap.git
cd codemap
npm install
npm run compile
```

Press **F5** to launch the Extension Development Host, then:

| Step | Command / action |
|------|------------------|
| 1 | `Ctrl/Cmd+Shift+P` → **CodeMap: Open Architecture** |
| 2 | Explore by double-clicking nodes |
| 3 | Optional: **CodeMap: Open Route Trace** for HTTP routes |
| 4 | Optional: **CodeMap: Generate Architecture Document** |

In multi-root workspaces, choose one folder when opening a map, tracing routes or generating documentation. Run Open Architecture again to switch folders. Each folder has its own index. Refresh Graph and watched file changes rebuild active trace analysis.

**Generate** creates a new Markdown file. Set `codemap.architectureFile` to a relative path in an existing workspace directory. **Update** replaces only the text between `<!-- codemap:begin -->` and `<!-- codemap:end -->`. For earlier documents, add those markers around the generated portion once. Keep your notes outside the markers.

**Copy Agent Context** copies condensed text by default. Set `codemap.documentation.agentOptimized` to `false` to copy the full report.

</details>

---

## Scripts

| Script | Purpose |
|--------|---------|
| `npm run compile` | Bundle extension, worker, and webview |
| `npm run watch` | Rebuild on file changes |
| `npm run typecheck` | TypeScript check (extension + webview) |
| `npm test` | Build, lint, typecheck and run both test suites |
| `npm run test:unit` | Unit, fixture, protocol and cross-process integration tests |
| `npm run test:vscode` | Run the extension in an isolated VS Code profile |
| `npm run lint` | ESLint over `src`, `shared`, and `tests` |
| `npm run benchmark` | All performance suites → `benchmark-results/REPORT.md` |
| `npm run benchmark:workspace` | Workspace analysis, lazy-vs-eager, document size |
| `npm run benchmark:static` | Route analysis, call chains, graph projection |
| `npm run benchmark:runtime` | Trace overlay, collector stress, instrumentation overhead |

---

## Production scope

CodeMap ships two complementary modes:

| Mode | Entry point | Purpose |
|------|-------------|---------|
| **Lazy explorer** | `ExplorerService` | Interactive folder/file/symbol expansion on demand |
| **Eager analysis** | `WorkspaceAnalysisService` | Full-workspace scan, routes, call chains, architecture docs |

**Express instrumentation** (opt-in). Your app runs in its own process and sends traces to the extension over loopback HTTP:

1. In VS Code: **CodeMap: Start Runtime Trace Server** (or set `codemap.runtime.server.autoStart: true`).
2. In your app (`npm run compile` builds the client to `out/runtime/index.js`; it is not on npm yet):

```typescript
import express from 'express';
// Path to your CodeMap checkout/extension folder:
import { connectExpressToCodeMap, withCodeMapSpan } from '<codemap>/out/runtime';

const app = express();
const codemap = connectExpressToCodeMap(app); // before registering routes
// codemap.connected === false → no server found; the app runs unaffected.

app.get('/users/:id', handler);

// Optional explicit spans, correlated to static nodes by file + function name:
await withCodeMapSpan('getUser', () => getUser(id), { functionName: 'getUser', filePath: __filename });

// On shutdown, send what's still queued:
await codemap.sink.close();
```

The client finds the server through `~/.codemap/runtime/endpoint.json`, or `CODEMAP_TRACE_ENDPOINT` + `CODEMAP_TRACE_TOKEN` (**CodeMap: Copy Runtime Trace Env Vars**) for containers or other users. The server binds `127.0.0.1` only and requires the token. Sending never throws into your app; if CodeMap is down, events are dropped.

| Setting | Default | Meaning |
|---------|---------|---------|
| `codemap.runtime.server.autoStart` | `false` | Start the trace server with VS Code |
| `codemap.runtime.server.port` | `0` | Fixed port; `0` = any free port |

---

## Usage

| Action | Effect |
|--------|--------|
| **CodeMap: Open Architecture** | Open or reveal the architecture panel |
| **CodeMap: Open Route Trace** | Switch to route trace view |
| **CodeMap: Refresh Graph** | Clear caches and re-expand explored nodes |
| **CodeMap: Generate Architecture Document** | Write `PROJECT_ARCHITECTURE.md` |
| **CodeMap: Start / Stop Runtime Trace Server** | Accept traces from instrumented apps (loopback only) |
| **CodeMap: Copy Runtime Trace Env Vars** | Copy endpoint + token for apps that can't read the endpoint file |
| Double-click folder / file / function | Progressive expansion |
| Drag empty canvas · Shift + drag | Move the canvas · draw a selection box |
| Ctrl/Cmd+double-click | Open source at symbol |
| First click on a coloured (new / changed) file | Summary panel with **What changed**, plus its import / export arrows |

---

## Architecture

```mermaid
flowchart TD
    A[Extension Host] --> B[ExplorerService]
    A --> W[WorkspaceAnalysisService]
    B --> C[listDirectory / WorkerPool]
    B --> D[FolderCache / FileCache / FunctionCache]
    W --> C
    W --> R[RouteAnalyzer / CallChainAnalyzer]
    D --> E[SQLite index]
    C --> F[Graph Updates]
    R --> F
    F --> G[Webview — React Flow]
    RT[RuntimeTraceRegistry] --> G
    H[Shared Zod Protocol] --> B
    H --> G
```

| Component | Role |
|-----------|------|
| **ExplorerService** | Lazy folder / file / function expansion |
| **WorkspaceAnalysisService** | Eager full-workspace pipeline |
| **WorkerPool** | Background TypeScript AST parsing |
| **RouteAnalyzer** | Route extraction (`extractRoutes`: Express, Fastify, Koa, Hono, NestJS, Next.js) |
| **CallChainAnalyzer** | Static multi-hop call tracing |
| **TraceCollector** | Runtime span ingestion + retention |
| **TraceOverlay** | Static ↔ runtime correlation for UI |

For engineer-oriented deep dives, see [`docs/`](docs/README.md).

---

## Validation

| Check | How to run |
|-------|--------|
| Local validation | `npm test` |
| Continuous integration | [Validation runs](https://github.com/nipulsh/codemap/actions/workflows/validate.yml) |
| Benchmarks | `npm run benchmark` |

---

## Roadmap

| Phase | Focus |
|-------|-------|
| **Done** | Lazy explorer, cache, file watcher, call edges |
| **Done** | Workspace analysis, JS/TS routes (Express, Fastify, Koa, Hono, NestJS, Next.js), call tracing, route trace UI |
| **Done** | Runtime protocol, instrumentation, overlay UI, production hardening |
| **Done** | Cross-process runtime trace transport (Phase 11) |
| **Future** | Fastify/Next.js instrumentation, search/filter polish, Marketplace |

---

## Documentation

| Doc | Audience |
|-----|----------|
| [docs/README.md](docs/README.md) | Index and reading order |
| [Project overview](docs/01-project-overview.md) | Product goals |
| [Architecture](docs/04-architecture.md) | Module responsibilities |
| [Storage & cache](docs/09-database.md) | Cache design |
| [Contributing](CONTRIBUTING.md) | Fork, build, test, PR |

---

## Contributing

```bash
git checkout -b feature/your-change
npm install && npm run compile && npm run test:unit
# F5 → verify in Extension Development Host
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for full guidelines.

---

## License

MIT — see [LICENSE](LICENSE).

## Acknowledgments

- [React Flow](https://reactflow.dev/) — interactive node canvases
- [ELK.js](https://github.com/kieler/elkjs) — automatic layered layout
- [Zod](https://zod.dev/) — runtime schema validation
- [VS Code Extension API](https://code.visualstudio.com/api) — host platform
