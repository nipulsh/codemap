/**
 * "Summarize" in a real VS Code: the command, the side panel it opens and
 * reuses, jump-to-line from the panel, unsaved editor text, and folders.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

interface Captured {
  panels: vscode.WebviewPanel[];
  handler?: (m: unknown) => void;
}

function captureSummaryPanels(): { captured: Captured; restore: () => void } {
  const win = vscode.window as { createWebviewPanel: typeof vscode.window.createWebviewPanel };
  const original = win.createWebviewPanel;
  const captured: Captured = { panels: [] };
  win.createWebviewPanel = ((...args: Parameters<typeof original>) => {
    const panel = original(...args);
    if (args[0] === 'codemap.summary') {
      captured.panels.push(panel);
      const listen = panel.webview.onDidReceiveMessage.bind(panel.webview);
      (panel.webview as { onDidReceiveMessage: unknown }).onDidReceiveMessage = (h: (m: unknown) => void, thisArg?: unknown, d?: vscode.Disposable[]) => {
        captured.handler = (m) => h.call(thisArg, m);
        return listen(h, thisArg, d);
      };
    }
    return panel;
  }) as typeof original;
  return { captured, restore: () => (win.createWebviewPanel = original) };
}

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error('timed out');
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('Summarize command', () => {
  const root = () => vscode.workspace.workspaceFolders![0].uri;
  let cap: ReturnType<typeof captureSummaryPanels>;

  suiteSetup(async () => {
    const ext = vscode.extensions.all.find((e) => e.packageJSON?.name === 'codemap');
    await ext?.activate();
    cap = captureSummaryPanels();
  });

  suiteTeardown(async () => {
    cap.restore();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('is registered', async () => {
    const cmds = await vscode.commands.getCommands(true);
    assert.ok(cmds.includes('codemap.summarizeFile'));
  });

  test('package.json opens a summary panel beside the editor', async () => {
    await vscode.commands.executeCommand('codemap.summarizeFile', vscode.Uri.joinPath(root(), 'package.json'));
    assert.equal(cap.captured.panels.length, 1);
    const panel = cap.captured.panels[0];
    assert.equal(panel.title, 'Summary: package.json');
    assert.match(panel.webview.html, /Content-Security-Policy/);
    assert.match(panel.webview.html, /package\.json/);
  });

  test('a TypeScript file reuses the same panel and lists declarations', async () => {
    await vscode.commands.executeCommand('codemap.summarizeFile', vscode.Uri.joinPath(root(), 'src', 'index.ts'));
    assert.equal(cap.captured.panels.length, 1, 'panel reused');
    const panel = cap.captured.panels[0];
    assert.equal(panel.title, 'Summary: index.ts');
    assert.match(panel.webview.html, /data-line="\d+"/);
  });

  test('clicking an item opens the file at that line; bad messages are ignored', async () => {
    const line = Number(/data-line="(\d+)"/.exec(cap.captured.panels[0].webview.html)![1]);
    cap.captured.handler!({ type: 'reveal', line: 'x' });
    cap.captured.handler!({ type: 'run', cmd: 'rm -rf /' });
    cap.captured.handler!({ type: 'reveal', line });
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.path.endsWith('/src/index.ts') === true);
    assert.equal(vscode.window.activeTextEditor!.selection.active.line, line - 1);
  });

  test('a file changed since the last commit: "What changed" lists the function and what it does', async () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const cwd = root().fsPath;
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    if (!fs.existsSync(require('node:path').join(cwd, '.git'))) {
      git('init', '-q');
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const uri = vscode.Uri.joinPath(root(), 'src', 'services', 'userService.ts');
    fs.writeFileSync(uri.fsPath, 'export async function findUser(id: string) {\n  const r = await fetch(`/u/${id}`);\n  return r.json();\n}\n');
    try {
      await vscode.commands.executeCommand('codemap.summarizeFile', uri);
      const html = cap.captured.panels[0].webview.html;
      assert.match(html, /What changed/);
      assert.match(html, /Modified since the last commit/);
      assert.match(html, /findUser\(id\)/);
      assert.match(html, /talks to the network \(fetch\)/);
    } finally {
      git('checkout', '--', 'src/services/userService.ts');
    }
  });

  test('unsaved editor text is summarized, not the file on disk', async () => {
    const uri = vscode.Uri.joinPath(root(), 'src', 'index.ts');
    const doc = await vscode.workspace.openTextDocument(uri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(doc.lineCount, 0), '\nexport function addedButNotSaved(a: number) { return a; }\n');
    await vscode.workspace.applyEdit(edit);
    try {
      await vscode.commands.executeCommand('codemap.summarizeFile', uri);
      assert.match(cap.captured.panels[0].webview.html, /addedButNotSaved\(a\)/);
    } finally {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
  });

  test('a folder does not replace the summary', async () => {
    await vscode.commands.executeCommand('codemap.summarizeFile', vscode.Uri.joinPath(root(), 'src'));
    assert.equal(cap.captured.panels[0].title, 'Summary: index.ts');
  });
});
