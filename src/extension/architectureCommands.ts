import * as vscode from 'vscode';
import { documentPath, saveArchitecture } from '../documentation/output';
import { selectRoot } from './selectRoot';
import { WorkspaceAnalysisService } from '../analysis/WorkspaceAnalysisService';
import type { WorkspaceAnalysisResult } from '../analysis/types';
import { analyzeArchitecture } from '../documentation/ArchitectureAnalyzer';
import { buildArchitectureDocument } from '../documentation/ArchitectureDocumentBuilder';
import { isAnalysisCancelledError } from '../utils/cancellation';

function getConfig(workspaceRoot: string): {
  architectureFile: string;
  includeFunctionDetails: boolean;
  includeDependencyGraph: boolean;
  agentOptimized: boolean;
} {
  const config = vscode.workspace.getConfiguration('codemap', vscode.Uri.file(workspaceRoot));
  return {
    architectureFile:
      config.get<string>('architectureFile') ?? 'PROJECT_ARCHITECTURE.md',
    includeFunctionDetails:
      config.get<boolean>('documentation.includeFunctionDetails') ?? true,
    includeDependencyGraph:
      config.get<boolean>('documentation.includeDependencyGraph') ?? true,
    agentOptimized:
      config.get<boolean>('documentation.agentOptimized') ?? true,
  };
}

/**
 * Run the eager analysis with a cancellable progress notification.
 * The VS Code cancellation token is bridged to an AbortSignal; analyzeAsync()
 * yields to the event loop so the token callback can actually fire mid-run.
 */
async function analyzeWithProgress(
  workspaceRoot: string,
  title: string,
): Promise<WorkspaceAnalysisResult> {
  const service = new WorkspaceAnalysisService();
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: true,
    },
    async (progress, token) => {
      const controller = new AbortController();
      const subscription = token.onCancellationRequested(() =>
        controller.abort(),
      );
      try {
        return await service.analyzeAsync(workspaceRoot, {
          signal: controller.signal,
          onProgress: (message, percent) => {
            progress.report({
              message,
              increment: percent !== undefined ? percent / 10 : undefined,
            });
          },
        });
      } finally {
        subscription.dispose();
      }
    },
  );
}

function reportFailure(prefix: string, err: unknown): void {
  if (isAnalysisCancelledError(err)) {
    void vscode.window.showInformationMessage(`${prefix} — cancelled.`);
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  void vscode.window.showErrorMessage(`${prefix} — ${message}`);
}

async function runAnalysis(
  workspaceRoot: string,
  update: boolean,
): Promise<string> {
  const cfg = getConfig(workspaceRoot);
  const outputPath = documentPath(workspaceRoot, cfg.architectureFile);
  await saveArchitecture(workspaceRoot, cfg.architectureFile, async () => {
    const result = await analyzeWithProgress(
      workspaceRoot,
      'CodeMap: Analyzing workspace…',
    );

    if (result.files.length === 0) {
      throw new Error('No analyzable source files found in the workspace.');
    }

    const architecture = analyzeArchitecture(result);
    const doc = buildArchitectureDocument(architecture, {
      includeFunctionDetails: cfg.includeFunctionDetails,
      includeDependencyGraph: cfg.includeDependencyGraph,
      agentOptimized: cfg.agentOptimized,
    });

    const uri = vscode.Uri.file(outputPath);
    if (vscode.workspace.textDocuments.some(d => d.uri.toString() === uri.toString() && d.isDirty)) {
      throw new Error('Save the architecture document before updating.');
    }
    return doc.fullMarkdown;
  }, update);
  return outputPath;
}

async function openDocument(outputPath: string): Promise<void> {
  const uri = vscode.Uri.file(outputPath);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: false });
}

export function registerArchitectureCommands(
  context: vscode.ExtensionContext,
): void {
  for (const action of ['generate', 'update']) {
    context.subscriptions.push(vscode.commands.registerCommand(
      'codemap.' + action + 'ArchitectureDocument', async () => {
        const workspaceRoot = await selectRoot();
        if (!workspaceRoot) {
          return;
        }
        try {
          const outputPath = await runAnalysis(workspaceRoot, action === 'update');
          await openDocument(outputPath);
          void vscode.window.showInformationMessage(`CodeMap: Architecture document written to ${outputPath}`);
        } catch (err) {
          reportFailure(`CodeMap: Failed to ${action} architecture document`, err);
        }
      },
    ));
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('codemap.copyAgentContext', async () => {
      const workspaceRoot = await selectRoot();
      if (!workspaceRoot) {
        return;
      }

      try {
        const cfg = getConfig(workspaceRoot);
        const result = await analyzeWithProgress(
          workspaceRoot,
          'CodeMap: Building agent context…',
        );

        const architecture = analyzeArchitecture(result);
        const doc = buildArchitectureDocument(architecture, {
          includeFunctionDetails: cfg.includeFunctionDetails,
          includeDependencyGraph: cfg.includeDependencyGraph,
          agentOptimized: cfg.agentOptimized,
        });

        await vscode.env.clipboard.writeText(doc.agentContext);
        void vscode.window.showInformationMessage(
          'CodeMap: Agent context copied to clipboard.',
        );
      } catch (err) {
        reportFailure('CodeMap: Failed to copy agent context', err);
      }
    }),
  );
}
