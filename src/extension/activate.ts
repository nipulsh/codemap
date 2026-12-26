import * as vscode from 'vscode';
import { ArchitecturePanel } from './ArchitecturePanel';
import { registerArchitectureCommands } from './architectureCommands';
import { registerRuntimeServerCommands } from './runtimeServerCommands';
import { registerSummaryCommands } from './SummaryPanel';
import { IndexService } from '../index/IndexService';
import { SymbolIndexController } from './symbolIndexController';
import { cleanSummary } from '../../shared/symbolIndex';
import { selectRoot } from './selectRoot';
import { indexDirectory } from './rootIndex';

const indexes = new Map<string, IndexService>();

function getIndex(context: vscode.ExtensionContext, root: string): IndexService {
  const multi = !!vscode.workspace.workspaceFile || (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const dir = indexDirectory(context.storageUri?.fsPath, root, multi);
  const key = dir ?? root;
  let index = indexes.get(key);
  if (!index) {
    index = IndexService.open(dir, {
      onError: message => void vscode.window.showWarningMessage(`CodeMap: ${message}`),
    });
    indexes.set(key, index);
  }
  return index;
}

/** "CodeMap" in the Output panel; VS Code also writes it to the window's log folder. */
let outputLog: vscode.LogOutputChannel | undefined;

export function activate(context: vscode.ExtensionContext): void {
  outputLog = vscode.window.createOutputChannel('CodeMap', { log: true });
  context.subscriptions.push(outputLog);
  registerArchitectureCommands(context);
  registerRuntimeServerCommands(context);
  registerSummaryCommands(context);
  async function open(trace = false) {
    const root = await selectRoot();
    if (!root) {
      return;
    }
    const panel = ArchitecturePanel.createOrShow(context.extensionUri, getIndex(context, root), root, outputLog);
    if (trace) {
      await panel.openRouteTrace();
    } else {
      await panel.bootstrap();
    }
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const panel = ArchitecturePanel.current;
      if (panel && !vscode.workspace.workspaceFolders?.some(f => f.uri.fsPath === panel.root)) {
        panel.dispose();
      }
    }),
    vscode.commands.registerCommand('codemap.openArchitecture', () => open()),
    vscode.commands.registerCommand('codemap.openRouteTrace', () => open(true)),
    vscode.commands.registerCommand('codemap.refreshGraph', () =>
      ArchitecturePanel.current ? ArchitecturePanel.current.refresh() : open()),
    vscode.commands.registerCommand('codemap.cleanSymbolIndex', async () => {
      const root = ArchitecturePanel.current?.root ?? await selectRoot();
      if (!root) {
        return;
      }
      const index = getIndex(context, root);
      if (!index.available) {
        void vscode.window.showWarningMessage(`CodeMap: symbol index unavailable (${index.unavailableReason ?? 'unknown'})`);
        return;
      }
      const summary = ArchitecturePanel.current
        ? ArchitecturePanel.current.cleanIndex()
        : new SymbolIndexController({
            index,
            explorer: { revealSymbol: async () => undefined },
            workspaceRoot: root,
            post: () => undefined,
            openEditor: async () => undefined,
            exclusive: (fn) => fn(),
            reindex: () => undefined,
          }).clean();
      void vscode.window.showInformationMessage(`CodeMap: ${cleanSummary(summary)}`);
    }),
  );
}

export function deactivate(): void {
  ArchitecturePanel.current?.dispose();
  for (const index of indexes.values()) {
    index.close();
  }
  indexes.clear();
}
