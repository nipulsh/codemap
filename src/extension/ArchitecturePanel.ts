import * as vscode from 'vscode';
import { join } from 'node:path';
import { MessageBus } from './messageBus';
import { WorkerPool } from '../parser/workerPool';
import { ExplorerService } from '../explorer/ExplorerService';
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
import { normalizePath } from '../utils/path';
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
  /**
   * Serializes everything that mutates explorer state (bootstrap, refresh,
   * user expand/collapse, live batches) so they never interleave.
   */
  private explorerQueue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private busy = false;
  private routeTraceCache: RouteTraceDataWire | null = null;
  private routeAnalysisAbort: AbortController | undefined;
  private runtimeRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
  ) {
    this.panel = panel;
    this.bus = new MessageBus(panel.webview);
    this.pool = new WorkerPool({
      workerScript: join(
        extensionUri.fsPath,
        'out',
        'parser',
        'workers',
        'parseWorker.js',
      ),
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

  static createOrShow(extensionUri: vscode.Uri): ArchitecturePanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (ArchitecturePanel.current) {
      ArchitecturePanel.current.panel.reveal(column);
      return ArchitecturePanel.current;
    }

    const panel = vscode.window.createWebviewPanel(
      'codemapArchitecture',
      'CodeMap Architecture',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'out', 'webview'),
        ],
      },
    );

    ArchitecturePanel.current = new ArchitecturePanel(panel, extensionUri);
    return ArchitecturePanel.current;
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
      await this.exclusive(() => this.explorer.refresh());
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
      await this.exclusive(() => this.explorer.bootstrap(folders[0].uri.fsPath));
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
    const root = folders[0].uri.fsPath;
    this.liveBatcher = new FsEventBatcher({
      delayMs: 300,
      maxWaitMs: 1500,
      isIgnored: (path) => isIgnoredFsPath(path, root),
      onFlush: (events) => this.applyLiveBatch(events),
    });
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const batcher = this.liveBatcher;
    this.watcher.onDidCreate((uri) => batcher.push(uri.fsPath, 'created'));
    this.watcher.onDidChange((uri) => batcher.push(uri.fsPath, 'changed'));
    this.watcher.onDidDelete((uri) => batcher.push(uri.fsPath, 'deleted'));
    this.disposables.push(this.watcher);
  }

  /** Live update: diff the graph for one debounced batch of FS events. */
  private applyLiveBatch(events: FsEvent[]): void {
    void this.exclusive(async () => {
      if (this.disposed) {
        return;
      }
      try {
        await this.explorer.applyFsChanges(events);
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
    try {
      switch (msg.type) {
        case 'ready':
          await this.bootstrap();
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
          await this.exclusive(() => this.explorer.expandFile(msg.payload.path));
          break;
        case 'file:collapse':
          await this.exclusive(() => this.explorer.collapseFile(msg.payload.path));
          break;
        case 'function:expand':
          await this.exclusive(() => this.explorer.expandFunction(msg.payload.nodeId));
          break;
        case 'function:collapse':
          await this.exclusive(() => this.explorer.collapseFunction(msg.payload.nodeId));
          break;
        case 'node:open': {
          const uri = vscode.Uri.file(msg.payload.filePath);
          const doc = await vscode.workspace.openTextDocument(uri);
          const editor = await vscode.window.showTextDocument(doc);
          if (msg.payload.line !== undefined) {
            const line = Math.max(0, msg.payload.line - 1);
            const pos = new vscode.Position(line, 0);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(new vscode.Range(pos, pos));
          }
          break;
        }
        case 'node:select':
        case 'search:query':
        case 'filter:update':
        case 'viewMode:set':
          break;
        case 'routeTrace:request':
          await this.sendRouteTraceData();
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
        const result = await service.analyzeAsync(folders[0].uri.fsPath, {
          includeCallChains: true,
          signal: controller.signal,
        });
        if (this.routeAnalysisAbort === controller) {
          this.routeAnalysisAbort = undefined;
        }
        this.routeTraceCache = {
          routes: result.routes,
          traces: result.routeTraces ?? [],
          runtimeTraces: [],
        };
        this.routeTraceCache.runtimeTraces = this.runtimeTraceSummaries();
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
      this.bus.post({
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          scope: 'route-trace',
        },
      });
    }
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
    ArchitecturePanel.current = undefined;
    this.disposed = true;
    this.liveBatcher?.dispose();
    this.liveBatcher = undefined;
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
