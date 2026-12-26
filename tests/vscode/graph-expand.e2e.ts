/**
 * End-to-end inside a real VS Code (extension host + real worker thread +
 * node:sqlite of VS Code's runtime). No product hooks: the test wraps the
 * panel's webview so it can play the webview's part (send `ready`,
 * `folder:expand`, `file:expand`) and record every message the extension
 * posts back. Then it opens the symbol index database in workspace storage.
 */
import * as assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';

type Msg = { type: string; payload?: any };

interface Harness {
  received: Msg[];
  send: (msg: Msg) => void;
}

function installWebviewSpy(): Promise<Harness> {
  const win = vscode.window as { createWebviewPanel: typeof vscode.window.createWebviewPanel };
  const original = win.createWebviewPanel;
  return new Promise((resolve) => {
    win.createWebviewPanel = ((...args: Parameters<typeof original>) => {
      const panel = original(...args);
      win.createWebviewPanel = original;
      const webview = panel.webview;
      const received: Msg[] = [];
      const handlers: Array<(m: unknown) => void> = [];
      const post = webview.postMessage.bind(webview);
      const listen = webview.onDidReceiveMessage.bind(webview);
      (webview as { postMessage: unknown }).postMessage = (m: Msg) => {
        received.push(m);
        return post(m);
      };
      (webview as { onDidReceiveMessage: unknown }).onDidReceiveMessage = (
        h: (m: unknown) => void,
        thisArg?: unknown,
        disposables?: vscode.Disposable[],
      ) => {
        handlers.push(thisArg ? h.bind(thisArg) : h);
        return listen(h, thisArg, disposables);
      };
      resolve({ received, send: (m) => handlers.forEach((h) => h(m)) });
      return panel;
    }) as typeof original;
  });
}

async function waitFor<T>(what: string, fn: () => T | undefined, timeoutMs = 30_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) {
      return v;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Apply graph:full / graph:patch messages like the webview does. */
function graphOf(received: Msg[]): { nodes: Map<string, any>; edges: Map<string, any> } {
  const nodes = new Map<string, any>();
  const edges = new Map<string, any>();
  for (const m of received) {
    if (m.type === 'graph:full') {
      nodes.clear();
      edges.clear();
      m.payload.nodes.forEach((n: any) => nodes.set(n.id, n));
      m.payload.edges.forEach((e: any) => edges.set(e.id, e));
    } else if (m.type === 'graph:patch') {
      m.payload.removeEdgeIds.forEach((id: string) => edges.delete(id));
      m.payload.removeNodeIds.forEach((id: string) => nodes.delete(id));
      m.payload.upsertNodes.forEach((n: any) => nodes.set(n.id, n));
      m.payload.upsertEdges.forEach((e: any) => edges.set(e.id, e));
    }
  }
  return { nodes, edges };
}

function findIndexDb(): string | undefined {
  // <user-data>/User/workspaceStorage/<id>/nipulsh.codemap-trace/codemap-index.sqlite
  const userData = process.env.CODEMAP_TEST_USER_DATA!;
  const ws = join(userData, 'User', 'workspaceStorage');
  if (!existsSync(ws)) {
    return undefined;
  }
  return readdirSync(ws)
    .map((d) => join(ws, d, 'nipulsh.codemap-trace', 'codemap-index.sqlite'))
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

/** Same as the extension's normalizePath for an fsPath (drive letter case kept). */
const norm = (p: string) => p.replace(/\\/g, '/');

/** Relative path of the file to double-click in a real workspace (CODEMAP_TEST_FILE). */
const TARGET = process.env.CODEMAP_TEST_FILE;

(TARGET ? suite.skip : suite)('CodeMap in VS Code: parse → SQLite → graph', function () {
  this.timeout(120_000);
  let h: Harness;
  let root: string;

  suiteSetup(async () => {
    root = norm(vscode.workspace.workspaceFolders![0].uri.fsPath);
    const spy = installWebviewSpy();
    await vscode.commands.executeCommand('codemap.openArchitecture');
    h = await spy;
    h.send({ type: 'ready' });
    await waitFor('graph:full', () => h.received.find((m) => m.type === 'graph:full'));
  });

  suiteTeardown(() => {
    console.log('[vscode-test] messages from the extension:', h?.received.map((m) => m.type).join(', '));
    const errors = h?.received.filter((m) => m.type === 'error') ?? [];
    for (const e of errors) {
      console.log('[vscode-test] error message:', JSON.stringify(e.payload));
    }
  });

  test('the symbol index is available inside VS Code', async () => {
    const status = await waitFor('index:status', () =>
      [...h.received].reverse().find((m) => m.type === 'index:status'),
    );
    console.log('[vscode-test] index:status', JSON.stringify(status.payload));
    assert.equal(status.payload.available, true, `index off: ${status.payload.reason}`);
  });

  test('double-click a file: its functions appear on the graph', async () => {
    h.send({ type: 'folder:expand', payload: { path: `${root}/src` } });
    h.send({ type: 'folder:expand', payload: { path: `${root}/src/services` } });
    const fileId = `file:${root}/src/services/userService.ts`;
    await waitFor('userService.ts node', () => graphOf(h.received).nodes.get(fileId));

    h.send({ type: 'file:expand', payload: { path: `${root}/src/services/userService.ts` } });
    const symId = `symbol:${root}/src/services/userService.ts:Function:findUser`;
    const sym = await waitFor('findUser() node', () => graphOf(h.received).nodes.get(symId));
    assert.equal(sym.label, 'findUser()');
    assert.equal(sym.line, 1);
    const g = graphOf(h.received);
    assert.ok([...g.edges.values()].some((e) => e.kind === 'contains' && e.source === fileId && e.target === symId));
    assert.equal(g.nodes.get(fileId).metadata.expanded, true);
    assert.notEqual(g.nodes.get(fileId).metadata.parsing, true, 'file node left in "parsing" state');
  });

  test('a webview reload (second "ready") keeps the expanded graph', async () => {
    const fulls = h.received.filter((m) => m.type === 'graph:full').length;
    h.send({ type: 'ready' });
    await waitFor('graph:full after reload', () =>
      h.received.filter((m) => m.type === 'graph:full').length > fulls ? true : undefined,
    );
    const fnId = `symbol:${root}/src/services/userService.ts:Function:findUser`;
    assert.ok(graphOf(h.received).nodes.get(fnId), 'expanded function survives the reload');
  });

  test('the expanded file is parsed and stored in SQLite', async () => {
    const dbPath = await waitFor('codemap-index.sqlite', findIndexDb);
    const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const file = `${root}/src/services/userService.ts`;
      const row = await waitFor('files row', () =>
        db.prepare('select symbols_hash, parse_json from files where path = ?').get(file),
      );
      assert.ok(row.symbols_hash, 'symbols indexed');
      assert.ok(row.parse_json, 'parse cached');
      const syms = db
        .prepare("select qualified_name, kind from symbols where file_path = ? and status = 'active'")
        .all(file)
        .map((r: any) => `${r.kind}:${r.qualified_name}`);
      console.log('[vscode-test] db', dbPath, syms);
      assert.deepEqual(syms, ['Function:findUser']);
    } finally {
      db.close();
    }
  });

  test('right-click → Summarize on a file node opens the Summary panel', async () => {
    const isSummaryTab = (t: vscode.Tab) =>
      t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('codemap.summary');
    const summaryTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isSummaryTab);
    h.send({ type: 'file:summarize', payload: { filePath: `${root}/src/services/userService.ts` } });
    try {
      const tab = await waitFor('Summary tab for userService.ts', () =>
        summaryTabs().find((t) => /userService\.ts/.test(t.label)),
      );
      assert.ok(tab);
      // Opening a panel beside the graph can reload the graph's webview; the
      // graph it gets back must keep what the user expanded.
      await new Promise((r) => setTimeout(r, 2000));
      const fnId = `symbol:${root}/src/services/userService.ts:Function:findUser`;
      assert.ok(graphOf(h.received).nodes.get(fnId), 'expanded function still on the graph');
    } finally {
      // Leave no panel behind: the Summarize suite expects to open a fresh one.
      await vscode.window.tabGroups.close(summaryTabs());
    }
  });

  test('right-click → Summarize on a function node opens a summary of that function', async () => {
    const isSummaryTab = (t: vscode.Tab) =>
      t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('codemap.summary');
    const summaryTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isSummaryTab);
    h.send({
      type: 'file:summarize',
      payload: { filePath: `${root}/src/services/userService.ts`, symbol: { name: 'findUser', line: 1 } },
    });
    try {
      const tab = await waitFor('Summary tab for findUser()', () => summaryTabs().find((t) => /findUser\(\)/.test(t.label)));
      assert.match(tab.label, /userService\.ts/);
    } finally {
      await vscode.window.tabGroups.close(summaryTabs());
    }
  });

  test('Summarize refuses a file outside the workspace', async () => {
    const before = h.received.length;
    h.send({ type: 'file:summarize', payload: { filePath: `${root}/../outside-secret.txt` } });
    const err = await waitFor('error message', () =>
      h.received.slice(before).find((m) => m.type === 'error' && m.payload?.scope === 'summary'),
    );
    assert.match(err.payload.message, /outside the workspace/i);
  });

  test('refresh rebuilds the route function catalog after a source edit', async () => {
    const catalog = async () => {
      const start = h.received.length;
      h.send({ type: 'routeTrace:request' });
      const result = await waitFor('routes', () => h.received.slice(start).find(m => m.type === 'routeTrace:data'));
      return JSON.stringify(result.payload.functions);
    };
    const file = join(root, 'src', 'addedForRefresh.ts');
    const fs = await import('node:fs');
    assert.doesNotMatch(await catalog(), /addedForRefresh/);
    try {
      fs.writeFileSync(file, 'export function addedForRefresh() {}');
      const start = h.received.length;
      h.send({ type: 'graph:refresh' });
      await waitFor('refreshed graph', () => h.received.slice(start).find(m => m.type === 'graph:full'));
      assert.match(await catalog(), /addedForRefresh/);
    } finally {
      fs.unlinkSync(file);
    }
  });

  test('closing a folder removes every file under it, including import targets', async () => {
    const index = `${root}/src/index.ts`;
    h.send({ type: 'file:expand', payload: { path: index } });
    // index.ts imports controllers/userController.ts: shown as an import target.
    const ctrl = `file:${root}/src/controllers/userController.ts`;
    await waitFor('import target node', () => graphOf(h.received).nodes.get(ctrl));

    h.send({ type: 'folder:collapse', payload: { path: `${root}/src` } });
    const left = await waitFor('src collapsed', () => {
      const g = graphOf(h.received);
      return g.nodes.get(`folder:${root}/src`)?.metadata.expanded === false ? g : undefined;
    });
    const under = [...left.nodes.values()]
      .filter((n) => typeof n.filePath === 'string' && n.filePath.startsWith(`${root}/src/`))
      .map((n) => n.id);
    console.log('[vscode-test] nodes after collapsing src:', [...left.nodes.keys()].map((id) => id.replace(root, '')));
    assert.deepEqual(under, [], 'nothing under src/ stays on the graph');
    for (const e of left.edges.values()) {
      assert.ok(left.nodes.has(e.source) && left.nodes.has(e.target), `dangling edge ${e.id}`);
    }
  });
});


(TARGET ? suite.skip : suite)('CodeMap in VS Code: new files and Git status', function () {
  this.timeout(120_000);
  let h: Harness;
  let root: string;
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  const lastGit = () => [...h.received].reverse().find((m) => m.type === 'git:status');

  suiteSetup(async () => {
    root = norm(vscode.workspace.workspaceFolders![0].uri.fsPath);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const spy = installWebviewSpy();
    await vscode.commands.executeCommand('codemap.openArchitecture');
    h = await spy;
    h.send({ type: 'ready' });
    await waitFor('graph:full', () => h.received.find((m) => m.type === 'graph:full'));
  });

  test('a new test file appears on the graph (test files are no longer hidden)', async () => {
    write('src/services/userService.test.ts', 'export function testHelper() { return 1; }\n');
    const id = `file:${root}/src/services/userService.test.ts`;
    await waitFor('new test file node', () => graphOf(h.received).nodes.get(id));
  });

  test('git:status reports new (untracked) and modified files with their paths', async () => {
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture');
    write('src/services/userService.ts', 'export function findUser() { return 2; }\n');
    write('src/brandNew.ts', 'export const fresh = 1;\n');
    h.send({ type: 'graph:refresh' });
    const msg = await waitFor('git:status with both files', () => {
      const m = lastGit();
      const files = new Map<string, string>((m?.payload.files ?? []).map((f: any) => [String(f.path).toLowerCase(), f.status]));
      return files.get(`${root}/src/brandNew.ts`.toLowerCase()) === 'untracked' &&
        files.get(`${root}/src/services/userService.ts`.toLowerCase()) === 'modified'
        ? m
        : undefined;
    });
    assert.equal(msg.payload.available, true);
  });

  test('files:reveal opens a file inside a collapsed folder (importers of a changed file)', async () => {
    const file = `${root}/src/controllers/userController.ts`;
    h.send({ type: 'files:reveal', payload: { paths: [file, `${root}/../outside.ts`] } });
    await waitFor('revealed and opened', () => {
      const g = graphOf(h.received);
      return g.nodes.get(`file:${file}`)?.metadata.expanded ? true : undefined;
    });
  });

  test('committing clears the statuses (Git index watcher or refresh)', async () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'second');
    try {
      await waitFor('empty git:status', () => (lastGit()?.payload.files.length === 0 ? true : undefined), 15_000);
    } catch (err) {
      const sent = h.received.filter((m) => m.type === 'git:status').length;
      throw new Error(`${(err as Error).message}; ${sent} git:status sent, last: ${JSON.stringify(lastGit()?.payload)}; git says: ${git('status', '--porcelain').toString()}`);
    }
  });
});

/**
 * Any workspace: expand the folders down to CODEMAP_TEST_FILE, double-click
 * it, and check the graph shows exactly the functions/components SQLite holds
 * for that file.
 */
(TARGET ? suite : suite.skip)('CodeMap in VS Code: real workspace file', function () {
  this.timeout(300_000);
  let h: Harness;
  let root: string;

  suiteSetup(async () => {
    root = norm(vscode.workspace.workspaceFolders![0].uri.fsPath);
    const spy = installWebviewSpy();
    await vscode.commands.executeCommand('codemap.openArchitecture');
    h = await spy;
    h.send({ type: 'ready' });
    await waitFor('graph:full', () => h.received.find((m) => m.type === 'graph:full'), 120_000);
  });

  suiteTeardown(() => {
    for (const e of h?.received.filter((m) => m.type === 'error') ?? []) {
      console.log('[vscode-test] error message:', JSON.stringify(e.payload));
    }
  });

  test(`double-click ${TARGET}: graph functions == SQLite functions`, async () => {
    const rel = TARGET!.replace(/\\/g, '/');
    const parts = rel.split('/');
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = `${dir}/${part}`;
      h.send({ type: 'folder:expand', payload: { path: dir } });
    }
    const file = `${root}/${rel}`;
    const fileId = `file:${file}`;
    await waitFor(`${rel} node`, () => graphOf(h.received).nodes.get(fileId), 60_000);

    const t0 = Date.now();
    h.send({ type: 'file:expand', payload: { path: file } });
    await waitFor('file expanded', () => {
      const n = graphOf(h.received).nodes.get(fileId);
      return n?.metadata.expanded && !n.metadata.parsing ? n : undefined;
    }, 120_000);
    console.log(`[vscode-test] ${rel} expanded in ${Date.now() - t0} ms`);

    const g = graphOf(h.received);
    const onGraph = [...g.edges.values()]
      .filter((e) => e.kind === 'contains' && e.source === fileId)
      .map((e) => g.nodes.get(e.target))
      .map((n) => `${n.kind}:${n.metadata.symbolName}`)
      .sort();

    const dbPath = await waitFor('codemap-index.sqlite', findIndexDb);
    const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let inDb: string[];
    let all: string[];
    try {
      const rows = db
        .prepare("select qualified_name, kind from symbols where file_path = ? and status = 'active'")
        .all(file) as Array<{ qualified_name: string; kind: string }>;
      all = rows.map((r) => `${r.kind}:${r.qualified_name}`).sort();
      inDb = rows
        .filter((r) => r.kind === 'Function' || r.kind === 'Component')
        .filter((r) => !r.qualified_name.includes('.'))
        .map((r) => `${r.kind}:${r.qualified_name}`)
        .sort();
    } finally {
      db.close();
    }
    console.log('[vscode-test] graph   :', onGraph);
    console.log('[vscode-test] sqlite  :', inDb);
    console.log('[vscode-test] all rows:', all.length);
    assert.ok(all.length > 0, 'file has no rows in SQLite');
    assert.deepEqual(onGraph, inDb);
  });
});
