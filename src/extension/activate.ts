import * as vscode from 'vscode';
import { ArchitecturePanel } from './ArchitecturePanel';
import { registerArchitectureCommands } from './architectureCommands';
import { registerRuntimeServerCommands } from './runtimeServerCommands';
import { registerSummaryCommands } from './SummaryPanel';
import { IndexService } from '../index/IndexService';
import { SymbolIndexController } from './symbolIndexController';
import { cleanSummary } from '../../shared/symbolIndex';

let indexService: IndexService | undefined;

/** One symbol index per workspace, in VS Code's workspace storage folder. */
function getIndex(context: vscode.ExtensionContext): IndexService {
  indexService ??= IndexService.open(context.storageUri?.fsPath, {
    onError: (message) => void vscode.window.showWarningMessage(`CodeMap: ${message}`),
  });
  return indexService;
}

/** "CodeMap" in the Output panel; VS Code also writes it to the window's log folder. */
let outputLog: vscode.LogOutputChannel | undefined;

export function activate(context: vscode.ExtensionContext): void {
  outputLog = vscode.window.createOutputChannel('CodeMap', { log: true });
  context.subscriptions.push(outputLog);
  registerArchitectureCommands(context);
  registerRuntimeServerCommands(context);
  registerSummaryCommands(context);
  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.openArchitecture', () => {
      const panel = ArchitecturePanel.createOrShow(context.extensionUri, getIndex(context), outputLog);
      void panel.bootstrap();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.cleanSymbolIndex', () => {
      const index = getIndex(context);
      if (!index.available) {
        void vscode.window.showWarningMessage(`CodeMap: symbol index unavailable (${index.unavailableReason ?? 'unknown'})`);
        return;
      }
      const summary = ArchitecturePanel.current
        ? ArchitecturePanel.current.cleanIndex()
        : new SymbolIndexController({
            index,
            explorer: { revealSymbol: async () => undefined },
            workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '',
            post: () => undefined,
            openEditor: async () => undefined,
            exclusive: (fn) => fn(),
            reindex: () => undefined,
          }).clean();
      void vscode.window.showInformationMessage(`CodeMap: ${cleanSummary(summary)}`);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.refreshGraph', () => {
      if (ArchitecturePanel.current) {
        void ArchitecturePanel.current.refresh();
      } else {
        const panel = ArchitecturePanel.createOrShow(context.extensionUri, getIndex(context), outputLog);
        void panel.bootstrap();
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.openRouteTrace', () => {
      const panel = ArchitecturePanel.createOrShow(context.extensionUri, getIndex(context), outputLog);
      void panel.openRouteTrace();
    }),
  );
}

export function deactivate(): void {
  ArchitecturePanel.current?.dispose();
  indexService?.close();
  indexService = undefined;
}
