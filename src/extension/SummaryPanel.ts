import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { FileSummaryService, nodeFileReader, type FileReader } from '../summary/FileSummaryService';
import { GitStatusService } from '../explorer/gitStatus';
import { renderSummaryHtml } from '../summary/render';
import { parseSummaryPanelMessage } from '../summary/panelMessages';
import type { FileSummary, SummarySymbol } from '../summary/types';
import { parseSummarySymbol } from '../summary/summarize';

/** File extension to use for an untitled editor, so the right summarizer runs. */
const UNTITLED_EXT: Record<string, string> = {
  markdown: '.md',
  typescript: '.ts',
  typescriptreact: '.tsx',
  javascript: '.js',
  javascriptreact: '.jsx',
  json: '.json',
  jsonc: '.jsonc',
  yaml: '.yaml',
  dotenv: '.env',
};

/**
 * Reads only `uri` itself (for virtual / remote schemes without a disk path);
 * node_modules lookups find nothing.
 */
function singleFileReader(path: string, uri: vscode.Uri): FileReader {
  return {
    async size(p) {
      if (p !== path) {
        return undefined;
      }
      try {
        const st = await vscode.workspace.fs.stat(uri);
        return st.type & vscode.FileType.File ? st.size : undefined;
      } catch {
        return undefined;
      }
    },
    async readFile(p) {
      if (p !== path) {
        return undefined;
      }
      try {
        return await vscode.workspace.fs.readFile(uri);
      } catch {
        return undefined;
      }
    },
  };
}

/** Summarize one file: unsaved editor text wins over the file on disk. */
export async function summarizeUri(uri: vscode.Uri, symbol?: SummarySymbol): Promise<FileSummary> {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  const text = doc?.getText();
  if (uri.scheme === 'file') {
    const root = vscode.workspace.getWorkspaceFolder(uri)?.uri;
    const workspaceRoot = root?.scheme === 'file' ? root.fsPath : undefined;
    // New / changed in Git → "What changed" first (git only runs in trusted workspaces).
    const changes = workspaceRoot
      ? await new GitStatusService(workspaceRoot, { isTrusted: () => vscode.workspace.isTrusted })
          .fileChanges(uri.fsPath)
          .catch(() => undefined)
      : undefined;
    return new FileSummaryService(nodeFileReader).summarize(uri.fsPath, { text, workspaceRoot, changes, symbol });
  }
  let path = uri.path;
  if (uri.scheme === 'untitled' && doc && UNTITLED_EXT[doc.languageId] && !/\.[^/]+$/.test(path)) {
    path += UNTITLED_EXT[doc.languageId];
  }
  return new FileSummaryService(singleFileReader(path, uri)).summarize(path, { text, symbol });
}

function nonce(): string {
  return randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}

/** The "Summary" view beside the editor. One at a time; reused for each file. */
export class SummaryPanel {
  static current: SummaryPanel | undefined;

  private uri: vscode.Uri | undefined;
  /** Set when the panel shows one function / class (kept when the file is saved). */
  private symbol: SummarySymbol | undefined;
  /** Bumped per request so a slow, older summary never overwrites a newer one. */
  private seq = 0;
  private readonly disposables: vscode.Disposable[] = [];

  private constructor(private readonly panel: vscode.WebviewPanel) {
    panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
    panel.webview.onDidReceiveMessage((m) => void this.onMessage(m), undefined, this.disposables);
    vscode.workspace.onDidSaveTextDocument(
      (d) => {
        if (this.uri && d.uri.toString() === this.uri.toString()) {
          void this.show(this.uri, this.symbol);
        }
      },
      undefined,
      this.disposables,
    );
  }

  static async summarize(uri: vscode.Uri, symbol?: SummarySymbol): Promise<void> {
    if (!SummaryPanel.current) {
      const panel = vscode.window.createWebviewPanel(
        'codemap.summary',
        'Summary',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: false },
      );
      SummaryPanel.current = new SummaryPanel(panel);
    } else {
      SummaryPanel.current.panel.reveal(undefined, true);
    }
    await SummaryPanel.current.show(uri, symbol);
  }

  private async show(uri: vscode.Uri, symbol?: SummarySymbol): Promise<void> {
    const id = ++this.seq;
    this.uri = uri;
    this.symbol = symbol;
    let summary: FileSummary;
    try {
      summary = await summarizeUri(uri, symbol);
    } catch (err) {
      const name = uri.path.split('/').pop() ?? uri.path;
      summary = {
        fileName: name,
        kind: 'unsupported',
        title: name,
        headline: 'This file could not be summarized.',
        sections: [],
        notes: [err instanceof Error ? err.message : String(err)],
      };
    }
    if (id !== this.seq || SummaryPanel.current !== this) {
      return;
    }
    // One function: "Summary: load() · svc.ts" (the title is the declaration, the file name stays visible).
    // Only when a symbol was asked for and found (other summaries, e.g. package.json, have their own titles).
    const shown = symbol && summary.title !== summary.fileName ? `${summary.title.replace(/\(.*\)$/s, '()')} · ${summary.fileName}` : summary.fileName;
    this.panel.title = `Summary: ${shown}`;
    this.panel.webview.html = renderSummaryHtml(summary, { cspSource: this.panel.webview.cspSource, nonce: nonce() });
  }

  private async onMessage(raw: unknown): Promise<void> {
    const msg = parseSummaryPanelMessage(raw);
    if (!msg || !this.uri) {
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(this.uri);
      const line = Math.min(msg.line, doc.lineCount) - 1;
      const visible = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === this.uri!.toString());
      const pos = new vscode.Position(Math.max(0, line), 0);
      await vscode.window.showTextDocument(doc, {
        viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
        selection: new vscode.Range(pos, pos),
        preserveFocus: false,
      });
    } catch {
      // Binary or deleted file: nothing to jump to.
    }
  }

  dispose(): void {
    if (SummaryPanel.current === this) {
      SummaryPanel.current = undefined;
    }
    this.panel.dispose();
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}

export function registerSummaryCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    // Second argument: a declaration from the graph ({ name, line? }); from the Explorer it is the selection array (ignored).
    vscode.commands.registerCommand('codemap.summarizeFile', async (arg?: unknown, symbolArg?: unknown) => {
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      if (!uri) {
        void vscode.window.showInformationMessage('CodeMap: open a file, or right-click one in the Explorer, to summarize it.');
        return;
      }
      try {
        const st = uri.scheme === 'untitled' ? undefined : await vscode.workspace.fs.stat(uri);
        if (st && st.type & vscode.FileType.Directory) {
          void vscode.window.showInformationMessage('CodeMap: Summarize works on files, not folders.');
          return;
        }
      } catch {
        // Let the summary panel report the read error.
      }
      await SummaryPanel.summarize(uri, parseSummarySymbol(symbolArg));
    }),
    { dispose: () => SummaryPanel.current?.dispose() },
  );
}
