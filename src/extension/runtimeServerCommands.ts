import * as vscode from 'vscode';
import { getRuntimeTraceCollector } from '../runtime/RuntimeTraceRegistry';
import { RuntimeTraceServerController } from '../runtime/transport/RuntimeTraceServerController';
import { defaultEndpointFilePath } from '../runtime/transport/endpointFile';
import { ArchitecturePanel } from './ArchitecturePanel';

/**
 * VS Code surface for the runtime trace server (Phase 11): start/stop/copy-env
 * commands, the `codemap.runtime.server.*` settings, and a status bar item.
 * All lifecycle logic lives in RuntimeTraceServerController.
 */
export function registerRuntimeServerCommands(context: vscode.ExtensionContext): void {
  let controller: RuntimeTraceServerController | undefined;

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  status.command = 'codemap.copyRuntimeTraceEnv';
  context.subscriptions.push(status);

  const updateStatus = () => {
    const info = controller?.getConnectionInfo();
    if (info) {
      status.text = `$(pulse) CodeMap traces :${info.port}`;
      status.tooltip = 'CodeMap runtime trace server is running. Click to copy env vars.';
      status.show();
    } else {
      status.hide();
    }
  };

  const start = async (showMessage: boolean) => {
    const port = vscode.workspace
      .getConfiguration('codemap')
      .get<number>('runtime.server.port', 0);
    if (!controller) {
      controller = new RuntimeTraceServerController({
        sink: getRuntimeTraceCollector(),
        endpointFilePath: defaultEndpointFilePath(),
        port,
        onBatch: () => ArchitecturePanel.current?.notifyRuntimeTracesChanged(),
      });
    }
    try {
      const info = await controller.start();
      updateStatus();
      if (showMessage) {
        void vscode.window.showInformationMessage(
          `CodeMap runtime trace server listening on 127.0.0.1:${info.port}. ` +
            'Apps using connectExpressToCodeMap() on this machine will connect automatically.',
        );
      }
    } catch (err) {
      controller = undefined;
      updateStatus();
      void vscode.window.showErrorMessage(
        err instanceof Error ? err.message : `CodeMap trace server failed: ${String(err)}`,
      );
    }
  };

  const stop = async () => {
    await controller?.stop();
    controller = undefined;
    updateStatus();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.startRuntimeTraceServer', () => start(true)),
    vscode.commands.registerCommand('codemap.stopRuntimeTraceServer', async () => {
      await stop();
      void vscode.window.showInformationMessage('CodeMap runtime trace server stopped.');
    }),
    vscode.commands.registerCommand('codemap.copyRuntimeTraceEnv', async () => {
      const snippet = controller?.getEnvSnippet();
      if (!snippet) {
        void vscode.window.showWarningMessage(
          'CodeMap runtime trace server is not running. Run "CodeMap: Start Runtime Trace Server" first.',
        );
        return;
      }
      await vscode.env.clipboard.writeText(snippet);
      void vscode.window.showInformationMessage(
        'Copied CODEMAP_TRACE_ENDPOINT and CODEMAP_TRACE_TOKEN. Treat the token as a secret.',
      );
    }),
    { dispose: () => void stop() },
  );

  if (vscode.workspace.getConfiguration('codemap').get<boolean>('runtime.server.autoStart', false)) {
    void start(false);
  }
}
