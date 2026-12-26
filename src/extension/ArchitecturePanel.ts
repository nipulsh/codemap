import * as vscode from 'vscode';
import { join, resolve } from 'node:path';
import * as inspector from 'node:inspector';
import { MessageBus } from './messageBus';
import { describeMessage, describePoolEvent } from './diagnostics';
import { WorkerPool } from '../parser/workerPool';
import { ExplorerService } from '../explorer/ExplorerService';
import { FileCache } from '../cache/fileCache';
import type { IndexService } from '../index/IndexService';
import { SymbolIndexController } from './symbolIndexController';
import { WorkspaceAnalysisService } from '../analysis/WorkspaceAnalysisService';
import type { RouteTraceDataWire } from '../../shared/routeTrace';
import {
  resolveRuntimeTraceRouteIds,
  type RuntimeTraceSummaryWire,
} from '../../shared/runtimeTrace';
import {
  buildTraceOverlay,
  getRuntimeTraceById,
  listRuntimeTraceSummaries,
} from '../runtime/RuntimeTraceRegistry';
import type { StaticRouteTrace } from '../routes/types';
import { FunctionFlowService } from '../routes/FunctionFlowService';
import { VariableFlowService, type VariableFlowInputs } from '../routes/VariableFlowService';
import { VARIABLE_TRACE_LIMITATIONS } from '../../shared/variableFlow';
import { STATIC_TRACE_LIMITATIONS } from '../routes/types';
import { normalizePath } from '../utils/path';
import { isInside } from '../summary/FileSummaryService';
import { GIT_WATCH_GLOB, GitStatusService } from '../explorer/gitStatus';
import { isAnalysisCancelledError } from '../utils/cancellation';
import {
  FsEventBatcher,
  isIgnoredFsPath,
  type FsEvent,
} from '../explorer/fsEventBatcher';

export class ArchitecturePanel {
  public static current: ArchitecturePanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly bus: MessageBus;
  private readonly pool: WorkerPool;
  private readonly explorer: ExplorerService;
  private disposables: vscode.Disposable[] = [];
  private watcher: vscode.FileSystemWatcher | undefined;
  /** Debounces watcher events into live-update batches. */
  private liveBatcher: FsEventBatcher | undefined;
  /** Git status → node borders (`git:status`). */
  private git: GitStatusService | undefined;
  /**
   * Serializes everything that mutates explorer state (bootstrap, refresh,
   * user expand/collapse, live batches) so they never interleave.
   */
  private explorerQueue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private busy = false;
  private tracing = false;
  private revision = 0;
  private routeTraceCache: RouteTraceDataWire | null = null;
  private routeAnalysisAbort: AbortController | undefined;
  /** "Trace by function": built from the same analysis as routeTraceCache. */
  private functionFlow: FunctionFlowService | undefined;
  /** "Variables" tab: analysis inputs, and the service for the current list. */
  private variableInputs: VariableFlowInputs | undefined;
  private variableFlow: VariableFlowService | undefined;
  private variableCatalogAbort: AbortController | undefined;
  private runtimeRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly indexController: SymbolIndexController;

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly index: IndexService,
    readonly root: string,
    private readonly log?: vscode.LogOutputChannel,
  ) {
    this.panel = panel;
    this.bus = new MessageBus(panel.webview);
    const workerScript = join(extensionUri.fsPath, 'out', 'parser', 'workers', 'parseWorker.js');
    log?.info(
      `panel opened; node ${process.versions.node}; debugger ${inspector.url() ? 'ATTACHED' : 'not attached'}; ` +
        `index ${index.available ? 'on' : `off (${index.unavailableReason ?? 'unknown'})`}; worker ${workerScript}`,
    );
    this.pool = new WorkerPool({
      workerScript,
      onEvent: (e) => {
        const line = describePoolEvent(e);
        log?.[line.level](line.text);
        if (e.kind === 'startTimeout') {
          this.bus.post({ type: 'error', payload: { message: line.text, scope: 'parser' } });
        }
      },
    });

    this.explorer = new ExplorerService(this.pool, (msg) => {
      if (msg.full) {
        this.bus.post({ type: 'graph:full', payload: msg.full });
      }
      if (msg.patch) {
        this.bus.post({ type: 'graph:patch', payload: msg.patch });
      }
      if (msg.changes) {
        this.bus.post({ type: 'graph:changes', payload: msg.changes });
      }
      if (msg.progress && msg.progress.message) {
        this.bus.post({
          type: 'progress',
          payload: msg.progress,
        });
      }
      if (msg.error) {
        this.bus.post({ type: 'error', payload: msg.error });
      }
      if (msg.indexStatus) {
        this.bus.post({ type: 'index:status', payload: msg.indexStatus });
      }
    }, {
      fileCache: new FileCache(index.parseStore()),
      index,
      // Expands take the queue only to mark "parsing" and to apply results.
      exclusive: (fn) => this.exclusive(fn),
    });

    this.indexController = new SymbolIndexController({
      index,
      explorer: this.explorer,
      workspaceRoot: root,
      post: (m) => this.bus.post(m),
      openEditor: (filePath, line) => this.openInEditor(filePath, line),
      exclusive: (fn) => this.exclusive(fn),
      reindex: (paths) => paths.forEach((p) => this.explorer.enqueueIndex(p)),
    });

    this.panel.webview.html = this.getHtml();

    this.disposables.push(
      this.bus.onMessage((msg) => {
        void this.handleWebviewMessage(msg);
      }),
      this.panel.onDidDispose(() => this.dispose()),
    );

    this.setupWatcher();
  }

  static createOrShow(
    extensionUri: vscode.Uri,
    index: IndexService,
    root: string,
    log?: vscode.LogOutputChannel,
  ): ArchitecturePanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (ArchitecturePanel.current && ArchitecturePanel.current.root !== root) {
      ArchitecturePanel.current.dispose();
    }
    if (ArchitecturePanel.current) {
      ArchitecturePanel.current.panel.reveal(column);
      return ArchitecturePanel.current;
    }

    const panel = vscode.window.createWebviewPanel(
      'codemapArchitecture',
      (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? 'CodeMap Architecture — ' + root : 'CodeMap Architecture',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'out', 'webview'),
        ],
      },
    );

    ArchitecturePanel.current = new ArchitecturePanel(panel, extensionUri, index, root, log);
    return ArchitecturePanel.current;
  }

  private invalidateTrace(): void {
    this.routeAnalysisAbort?.abort();
    this.routeAnalysisAbort = undefined;
    this.routeTraceCache = null;
    this.functionFlow = undefined;
    this.variableCatalogAbort?.abort();
    this.variableCatalogAbort = undefined;
    this.variableInputs = undefined;
    this.variableFlow = undefined;
    if (this.tracing) {
      void this.sendRouteTraceData();
    }
  }

  async refresh(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        this.bus.post({
          type: 'error',
          payload: {
            message: 'No workspace folder open.',
            scope: 'scanner',
          },
        });
        return;
      }
      this.invalidateTrace();
      await this.exclusive(() => this.explorer.refresh());
      void this.explorer.startIndexing();
      this.sendGitStatus();
    } catch (err) {
      this.bus.post({
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          scope: 'architecture-panel',
        },
      });
    } finally {
      this.busy = false;
    }
  }

  /**
   * The webview (re)loaded. VS Code can reload it, e.g. when a panel opens
   * beside it (right-click → Summarize): give it the current graph back
   * instead of rebuilding, so nothing the user expanded is lost.
   */
  private async onWebviewReady(): Promise<void> {
    const root = this.root;
    if (root && !this.busy && this.explorer.isBootstrapped(root)) {
      this.explorer.resend();
      this.sendGitStatus();
      return;
    }
    await this.bootstrap();
  }

  async bootstrap(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        this.bus.post({
          type: 'error',
          payload: {
            message: 'No workspace folder open.',
            scope: 'scanner',
          },
        });
        return;
      }
      await this.exclusive(() => this.explorer.bootstrap(this.root));
      void this.explorer.startIndexing();
      this.sendGitStatus();
    } catch (err) {
      this.bus.post({
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          scope: 'architecture-panel',
        },
      });
    } finally {
      this.busy = false;
    }
  }

  /** Clean the symbol index (toolbar button / command). */
  cleanIndex(): ReturnType<SymbolIndexController['clean']> {
    return this.indexController.clean();
  }

  private async openInEditor(filePath: string, line?: number): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const editor = await vscode.window.showTextDocument(doc);
    if (line !== undefined) {
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  /** Right-click → Summarize on a graph file node: same command as the Explorer menu. */
  private async summarizeFile(filePath: string, symbol?: { name: string; line?: number }): Promise<void> {
    const path = resolve(filePath);
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.some((f) => isInside(f.uri.fsPath, path))) {
      this.bus.post({
        type: 'error',
        payload: { message: 'Summarize: that file is outside the workspace.', scope: 'summary' },
      });
      return;
    }
    await vscode.commands.executeCommand('codemap.summarizeFile', vscode.Uri.file(path), symbol);
  }

  /** Run an explorer mutation after every previously queued one. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.explorerQueue.then(fn, fn);
    this.explorerQueue = run.catch(() => undefined);
    return run;
  }

  private setupWatcher(): void {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) {
      return;
    }
    const root = this.root;
    this.liveBatcher = new FsEventBatcher({
      delayMs: 300,
      maxWaitMs: 1500,
      isIgnored: (path) => isIgnoredFsPath(path, root),
      onFlush: (events) => this.applyLiveBatch(events),
    });
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const batcher = this.liveBatcher;
    this.watcher.onDidCreate((uri) => {
      // `git init` (or cloning into the folder) after the panel opened: look for the repo again.
      if (/[\\/]\.git$/.test(uri.fsPath)) {
        this.git?.requestRefresh();
      }
      batcher.push(uri.fsPath, 'created');
    });
    this.watcher.onDidChange((uri) => batcher.push(uri.fsPath, 'changed'));
    this.watcher.onDidDelete((uri) => batcher.push(uri.fsPath, 'deleted'));
    this.disposables.push(this.watcher);
    this.setupGitStatus(root);
  }

  /**
   * Git status borders: read on load/refresh, after each batch of file
   * changes, when Git's index / HEAD change (stage, commit, checkout) and when
   * the window regains focus (commits made in another program). Never in an
   * untrusted workspace.
   */
  private setupGitStatus(root: string): void {
    const git: GitStatusService = new GitStatusService(root, {
      isTrusted: () => vscode.workspace.isTrusted,
      onChange: (payload) => this.bus.post({ type: 'git:status', payload }),
      // Also when the folder becomes a repo after the panel opened (git init): watch .git from then on.
      onRepoFound: (top) => {
        if (this.disposed) {
          return;
        }
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(top), GIT_WATCH_GLOB));
        w.onDidChange(() => git.requestRefresh());
        w.onDidCreate(() => git.requestRefresh());
        w.onDidDelete(() => git.requestRefresh());
        this.disposables.push(w);
      },
    });
    this.git = git;
    this.disposables.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => git.requestRefresh()),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) {
          git.requestRefresh();
        }
      }),
    );
  }

  /** Send the Git status to a (re)loaded webview even if it did not change. */
  private sendGitStatus(): void {
    this.git?.resetReported();
    void this.git?.refreshNow();
  }

  /** Live update: diff the graph for one debounced batch of FS events. */
  private applyLiveBatch(events: FsEvent[]): void {
    void this.exclusive(async () => {
      if (this.disposed) {
        return;
      }
      try {
        this.invalidateTrace();
        await this.explorer.applyFsChanges(events);
        this.git?.requestRefresh();
      } catch (err) {
        this.bus.post({
          type: 'error',
          payload: {
            message: err instanceof Error ? err.message : String(err),
            scope: 'live-update',
          },
        });
      }
    });
  }

  private async handleWebviewMessage(
    msg: import('../../shared/messages').WebviewToExtension,
  ): Promise<void> {
    const started = Date.now();
    const what = describeMessage(msg);
    this.log?.info(`→ ${what}`);
    try {
      await this.handleWebviewMessageInner(msg);
      this.log?.info(`← ${what} (${Date.now() - started} ms)`);
    } catch (err) {
      this.log?.error(`✗ ${what} (${Date.now() - started} ms): ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  private async handleWebviewMessageInner(
    msg: import('../../shared/messages').WebviewToExtension,
  ): Promise<void> {
    try {
      switch (msg.type) {
        case 'ready':
          await this.onWebviewReady();
          break;
        case 'graph:refresh':
          await this.refresh();
          break;
        case 'folder:expand':
          await this.exclusive(() => this.explorer.expandFolder(msg.payload.path));
          break;
        case 'folder:collapse':
          await this.exclusive(() => this.explorer.collapseFolder(msg.payload.path));
          break;
        case 'file:expand':
          // Not wrapped: waits for the worker outside the queue (see ExplorerService.expandFile).
          await this.explorer.expandFile(msg.payload.path);
          break;
        case 'file:collapse':
          await this.exclusive(() => this.explorer.collapseFile(msg.payload.path));
          break;
        case 'trace:query': {
          // Not wrapped: a whole-workspace scan must not hold up expands.
          const { nodeId, requestId } = msg.payload;
          try {
            const result = await this.explorer.traceImports(nodeId);
            this.bus.post({ type: 'trace:result', payload: { ...result, requestId } });
          } catch (err) {
            this.bus.post({
              type: 'trace:result',
              payload: {
                requestId,
                nodeId,
                imports: [],
                importedBy: [],
                scanned: 0,
                partial: false,
                error: err instanceof Error ? err.message : String(err),
              },
            });
          }
          break;
        }
        case 'function:expand':
          await this.explorer.expandFunction(msg.payload.nodeId);
          break;
        case 'function:collapse':
          await this.exclusive(() => this.explorer.collapseFunction(msg.payload.nodeId));
          break;
        case 'node:open':
          await this.openInEditor(msg.payload.filePath, msg.payload.line);
          break;
        case 'file:summarize':
          await this.summarizeFile(msg.payload.filePath, msg.payload.symbol);
          break;
        case 'files:reveal':
          await this.exclusive(() => this.explorer.revealFiles(msg.payload.paths));
          break;
        case 'index:search':
        case 'index:clean':
        case 'symbol:reveal':
          await this.indexController.handle(msg);
          break;
        case 'node:select':
        case 'search:query':
        case 'filter:update':
          break;
        case 'viewMode:set':
          this.tracing = msg.payload.mode === 'route-trace';
          if (!this.tracing) {
            this.routeAnalysisAbort?.abort();
          }
          break;
        case 'routeTrace:request':
          await this.sendRouteTraceData();
          break;
        case 'functionFlow:request':
          await this.sendFunctionFlow(msg.payload);
          break;
        case 'variableCatalog:request':
          await this.sendVariableCatalog();
          break;
        case 'variableFlow:request':
          await this.sendVariableFlow(msg.payload);
          break;
        case 'runtimeTrace:refresh':
          await this.sendRuntimeTraceList();
          break;
        case 'runtimeTrace:select':
          await this.sendRuntimeTraceOverlay(
            msg.payload.routeId,
            msg.payload.traceId,
          );
          break;
      }
    } catch (err) {
      this.bus.post({
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          scope: 'architecture-panel',
        },
      });
    }
  }

  async openRouteTrace(): Promise<void> {
    await this.sendRouteTraceData();
  }

  private async sendRouteTraceData(): Promise<void> {
    this.tracing = true;
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      this.bus.post({
        type: 'error',
        payload: {
          message: 'No workspace folder open.',
          scope: 'route-trace',
        },
      });
      return;
    }

    try {
      if (!this.routeTraceCache) {
        this.bus.post({
          type: 'progress',
          payload: { message: 'Analyzing routes and call chains…', percent: 10 },
        });
        // Abort any previous in-flight route analysis; the newest request wins.
        this.routeAnalysisAbort?.abort();
        const controller = new AbortController();
        this.routeAnalysisAbort = controller;
        const service = new WorkspaceAnalysisService();
        const result = await service.analyzeAsync(this.root, {
          includeCallChains: true,
          signal: controller.signal,
        });
        if (controller.signal.aborted || this.disposed || this.routeAnalysisAbort !== controller) {
          return;
        }
        this.routeAnalysisAbort = undefined;
        this.functionFlow = new FunctionFlowService({
          workspaceRoot: result.workspaceRoot,
          files: result.files,
          tsconfigs: result.tsconfigs,
        });
        this.variableInputs = {
          workspaceRoot: result.workspaceRoot,
          files: result.files,
          routes: result.routes,
        };
        this.variableFlow = undefined;
        this.routeTraceCache = {
          routes: result.routes,
          traces: result.routeTraces ?? [],
          runtimeTraces: [],
          functions: this.functionFlow.catalog(),
          revision: ++this.revision,
        };
        this.routeTraceCache.runtimeTraces = this.runtimeTraceSummaries();
        // Shows in the "CodeMap" log what the Functions tab was given.
        this.log?.info(
          `route analysis of ${result.workspaceRoot}: ${result.files.length} files, ` +
            `${result.routes.length} routes, ${this.routeTraceCache.functions?.length ?? 0} functions`,
        );
      } else {
        this.routeTraceCache = {
          ...this.routeTraceCache,
          runtimeTraces: this.runtimeTraceSummaries(),
        };
      }

      this.bus.post({
        type: 'routeTrace:data',
        payload: this.routeTraceCache,
      });
      await this.sendRuntimeTraceList();
      this.bus.post({
        type: 'progress',
        payload: { message: '', percent: 100 },
      });
    } catch (err) {
      if (isAnalysisCancelledError(err)) {
        // Superseded or panel disposed — nothing to report.
        return;
      }
      this.tracing = false;
      this.bus.post({
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          scope: 'route-trace',
        },
      });
    }
  }

  /** Static call flow from one function, for the route tracer's "by function" tab. */
  private async sendFunctionFlow(request: {
    requestId: number;
    filePath: string;
    functionName: string;
    maxDepth?: number;
  }): Promise<void> {
    if (!this.functionFlow) {
      // Function mode needs the same workspace analysis as the routes list.
      await this.sendRouteTraceData();
    }
    const fail = (error: string) =>
      this.bus.post({
        type: 'functionFlow:data',
        payload: {
          requestId: request.requestId,
          trace: {
            key: `${normalizePath(request.filePath)}#${request.functionName}`,
            functionName: request.functionName,
            filePath: normalizePath(request.filePath),
            nodes: [],
            edges: [],
            maxDepth: request.maxDepth ?? 0,
            truncated: false,
            unresolved: [],
            limitations: [...STATIC_TRACE_LIMITATIONS],
            error,
          },
        },
      });
    if (!this.functionFlow) {
      fail('Workspace analysis is not available.');
      return;
    }
    try {
      const trace = this.functionFlow.trace(request);
      this.bus.post({
        type: 'functionFlow:data',
        payload: { requestId: request.requestId, trace },
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Variables tab list. Every request builds a fresh service so file text is
   * read again (Refresh picks up edits); the file list comes from the route
   * analysis. Built in slices so the extension host stays responsive.
   */
  private async sendVariableCatalog(): Promise<void> {
    if (!this.variableInputs) {
      await this.sendRouteTraceData();
    }
    const inputs = this.variableInputs;
    if (!inputs) {
      this.bus.post({
        type: 'variableCatalog:data',
        payload: { variables: [], scanned: 0, error: 'Workspace analysis is not available.' },
      });
      return;
    }
    this.variableCatalogAbort?.abort();
    const controller = new AbortController();
    this.variableCatalogAbort = controller;
    const service = new VariableFlowService(inputs);
    try {
      const variables = await service.catalogAsync({ signal: controller.signal });
      if (!variables || controller.signal.aborted || this.disposed) {
        return; // superseded by a newer request
      }
      this.variableFlow = service;
      this.log?.info(`variables: ${variables.length} in ${service.scannedFiles} files`);
      this.bus.post({
        type: 'variableCatalog:data',
        payload: { variables, scanned: service.scannedFiles },
      });
    } catch (err) {
      this.bus.post({
        type: 'variableCatalog:data',
        payload: { variables: [], scanned: 0, error: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      if (this.variableCatalogAbort === controller) {
        this.variableCatalogAbort = undefined;
      }
    }
  }

  /** Static flow of one variable from the current list (keys outside it are refused). */
  private async sendVariableFlow(request: { requestId: number; key: string; maxDepth?: number }): Promise<void> {
    if (!this.variableFlow) {
      await this.sendVariableCatalog();
    }
    const service = this.variableFlow;
    const trace = service
      ? service.trace({ key: request.key, maxDepth: request.maxDepth })
      : {
          key: request.key,
          name: request.key,
          kind: 'module' as const,
          nodes: [],
          edges: [],
          maxDepth: request.maxDepth ?? 0,
          truncated: false,
          notes: [...VARIABLE_TRACE_LIMITATIONS],
          error: 'Workspace analysis is not available.',
        };
    this.bus.post({ type: 'variableFlow:data', payload: { requestId: request.requestId, trace } });
  }

  /**
   * Completed runtime traces, with routeIds filled in from static routes by
   * method + route template (apps in another process don't know CodeMap IDs).
   */
  private runtimeTraceSummaries(): RuntimeTraceSummaryWire[] {
    return resolveRuntimeTraceRouteIds(
      listRuntimeTraceSummaries(),
      this.routeTraceCache?.routes ?? [],
    );
  }

  private async sendRuntimeTraceList(): Promise<void> {
    this.bus.post({
      type: 'runtimeTrace:list',
      payload: {
        runtimeTraces: this.runtimeTraceSummaries(),
      },
    });
  }

  /** Called when the trace server ingests events; coalesces bursts into one UI update. */
  notifyRuntimeTracesChanged(): void {
    if (this.runtimeRefreshTimer) {
      return;
    }
    this.runtimeRefreshTimer = setTimeout(() => {
      this.runtimeRefreshTimer = undefined;
      void this.sendRuntimeTraceList();
    }, 300);
  }

  private async sendRuntimeTraceOverlay(
    routeId: string,
    traceId: string,
  ): Promise<void> {
    try {
      const runtimeTrace = getRuntimeTraceById(traceId);
      if (!runtimeTrace) {
        this.bus.post({
          type: 'error',
          payload: {
            message: `Runtime trace not found: ${traceId}`,
            scope: 'runtime-overlay',
          },
        });
        return;
      }

      const staticTrace = this.findStaticTrace(routeId);
      if (!staticTrace) {
        this.bus.post({
          type: 'error',
          payload: {
            message: `Static route trace not found for route: ${routeId}`,
            scope: 'runtime-overlay',
          },
        });
        return;
      }

      // Traces from out-of-process apps carry no routeId; the user picked the
      // route, and resolveRuntimeTraceRouteIds matched it by method + template.
      const overlay = buildTraceOverlay(
        staticTrace,
        runtimeTrace.routeId ? runtimeTrace : { ...runtimeTrace, routeId },
      );
      this.bus.post({
        type: 'runtimeTrace:overlay',
        payload: overlay,
      });
    } catch (err) {
      this.bus.post({
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          scope: 'runtime-overlay',
        },
      });
    }
  }

  private findStaticTrace(routeId: string): StaticRouteTrace | undefined {
    const trace = this.routeTraceCache?.traces.find((t) => t.routeId === routeId);
    return trace as StaticRouteTrace | undefined;
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'main.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'out', 'webview', 'main.css'),
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>CodeMap Architecture</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    ArchitecturePanel.current = undefined;
    this.disposed = true;
    this.functionFlow = undefined;
    this.variableCatalogAbort?.abort();
    this.variableCatalogAbort = undefined;
    this.variableFlow = undefined;
    this.variableInputs = undefined;
    this.liveBatcher?.dispose();
    this.liveBatcher = undefined;
    this.git?.dispose();
    this.git = undefined;
    if (this.runtimeRefreshTimer) {
      clearTimeout(this.runtimeRefreshTimer);
      this.runtimeRefreshTimer = undefined;
    }
    this.routeAnalysisAbort?.abort();
    this.routeAnalysisAbort = undefined;
    void this.explorer.dispose();
    void this.pool.dispose();
    this.panel.dispose();
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
