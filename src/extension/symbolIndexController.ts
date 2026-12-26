import { existsSync, statSync } from 'node:fs';
import { relative } from 'node:path';
import type { ExtensionToWebview, WebviewToExtension } from '../../shared/messages';
import type { IndexSearchResult } from '../../shared/symbolIndex';
import type { ExplorerService } from '../explorer/ExplorerService';
import type { IndexService } from '../index/IndexService';
import { normalizePath, toPosix } from '../utils/path';

export interface SymbolIndexControllerDeps {
  index: IndexService;
  explorer: Pick<ExplorerService, 'revealSymbol'>;
  workspaceRoot: string;
  post: (msg: ExtensionToWebview) => void;
  openEditor: (filePath: string, line?: number) => Promise<void>;
  /** Runs graph-mutating work on the panel's serialized queue. */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Queue changed files for background re-indexing. */
  reindex: (paths: string[]) => void;
}

type IndexMessage = Extract<WebviewToExtension, { type: 'index:search' | 'index:clean' | 'symbol:reveal' }>;

/**
 * Host side of symbol search, reveal and Clean. VS Code–free so the whole
 * message path is testable without an Extension Host.
 */
export class SymbolIndexController {
  constructor(private readonly deps: SymbolIndexControllerDeps) {}

  static handles(msg: WebviewToExtension): msg is IndexMessage {
    return msg.type === 'index:search' || msg.type === 'index:clean' || msg.type === 'symbol:reveal';
  }

  async handle(msg: IndexMessage): Promise<void> {
    switch (msg.type) {
      case 'index:search':
        this.search(msg.payload.query);
        return;
      case 'index:clean':
        this.clean();
        return;
      case 'symbol:reveal':
        await this.reveal(msg.payload);
        return;
    }
  }

  private root(): string {
    return normalizePath(this.deps.workspaceRoot);
  }

  private search(query: string): void {
    const results: IndexSearchResult[] = this.deps.index.search(query, { limit: 50 }).map((r) => ({
      key: r.key,
      name: r.name,
      qualifiedName: r.qualifiedName,
      kind: r.kind,
      parameters: r.parameters,
      filePath: r.filePath,
      relativePath: toPosix(relative(this.root(), r.filePath)),
      line: r.line,
      exported: r.exported,
    }));
    this.deps.post({ type: 'index:results', payload: { query, results } });
  }

  /** Clean the index; returns the summary (also posted to the webview). */
  clean(): { removedHistory: number; removedMissingFiles: number; removedRecords: number; reindexQueued: number } {
    const r = this.deps.index.clean(
      (p) => existsSync(p),
      (p) => {
        try {
          return statSync(p).mtimeMs;
        } catch {
          return undefined;
        }
      },
    );
    this.deps.reindex(r.changedFiles);
    const summary = {
      removedHistory: r.removedHistory,
      removedMissingFiles: r.removedMissingFiles,
      removedRecords: r.removedRecords,
      reindexQueued: r.changedFiles.length,
    };
    this.deps.post({ type: 'index:cleaned', payload: summary });
    return summary;
  }

  private async reveal(p: { filePath: string; qualifiedName: string; kind: string; line: number }): Promise<void> {
    const filePath = normalizePath(p.filePath);
    // Only files inside the workspace: the webview is not trusted to name paths.
    if (!filePath.startsWith(`${this.root()}/`) || !existsSync(filePath)) {
      return;
    }
    const nodeId = await this.deps.exclusive(() => this.deps.explorer.revealSymbol(filePath, p.qualifiedName, p.kind));
    if (nodeId) {
      this.deps.post({ type: 'graph:focus', payload: { nodeId } });
    }
    // The result may be older than the file: prefer the index's current line.
    const line = this.deps.index.findInFile(filePath, p.qualifiedName, p.kind)?.line ?? p.line;
    await this.deps.openEditor(filePath, line);
  }
}
