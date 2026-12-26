import * as vscode from 'vscode';

export async function selectRoot(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    void vscode.window.showErrorMessage('CodeMap: Open a workspace folder first.');
    return;
  }
  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }
  const folder = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose a folder to analyze' });
  return folder?.uri.fsPath;
}
