/**
 * Integration: collapsing a folder (or file) removes everything that is only
 * on the graph because of it — including the import-target file nodes its
 * expanded files added — and keeps nodes that something still visible needs.
 * Explorer (real parser, in-process pool) → wire patches → webview model.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExplorerService, type ExplorerEmit } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { applyGraphPatch, type GraphSnapshot } from '../shared/graph.ts';
import { safeParseExtensionToWebview } from '../shared/messages.ts';
import { fileNodeId, folderNodeId, symbolNodeId, workspaceNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

const pool = {
  parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string; content?: string }; tsconfigs: [] }) =>
    parseFile(i.workspaceRoot, i.file, i.tsconfigs),
  parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
    parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
  parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => parseSymbolsOnly(i.file),
  resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
    resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
  stats: () => ({ workers: 1, inFlight: 0, queuedHigh: 0, queuedLow: 0, workersReplaced: 0, disposed: false }),
} as unknown as WorkerPool;

describe('collapse removes what only that folder/file put on the graph', () => {
  let root: string;
  let ex: ExplorerService;
  let ui: GraphSnapshot | null;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };

  /** Applies wire messages like the webview (schema-validated). */
  const wire = (m: ExplorerEmit) => {
    for (const raw of [
      m.full && { type: 'graph:full', payload: m.full },
      m.patch && { type: 'graph:patch', payload: m.patch },
    ]) {
      if (!raw) {
        continue;
      }
      const parsed = safeParseExtensionToWebview(raw);
      assert.ok(parsed.success, 'valid wire message');
      const msg = parsed.data;
      if (msg.type === 'graph:full') {
        ui = msg.payload;
      } else if (msg.type === 'graph:patch') {
        ui = applyGraphPatch(ui!, msg.payload);
      }
    }
  };

  /** Node ids on the graph (host and webview must agree). */
  const ids = (): string[] => {
    const host = ex.snapshot().nodes.map((n) => n.id).sort();
    assert.deepEqual(ui!.nodes.map((n) => n.id).sort(), host, 'webview graph == host graph');
    return host;
  };
  const has = (id: string) => ids().includes(id);
  const hasEdge = (source: string, target: string, kind: string) =>
    ex.snapshot().edges.some((e) => e.source === source && e.target === target && e.kind === kind);
  /** Import edge from a file or one of its functions (function-first import edges). */
  const hasImportFrom = (file: string, target: string) =>
    (ui?.edges ?? []).some(
      (e) =>
        e.kind === 'imports' &&
        e.target === target &&
        (e.source === fileNodeId(file) || ui!.nodes.find((n) => n.id === e.source)?.filePath === file),
    );
  /** No edge may point at a node that is not on the graph. */
  const assertNoDanglingEdges = () => {
    const nodes = new Set(ids());
    for (const e of ex.snapshot().edges) {
      assert.ok(nodes.has(e.source) && nodes.has(e.target), `dangling edge ${e.id}`);
    }
  };

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-collapse-')));
    write('tsconfig.json', '{"compilerOptions":{"strict":true}}');
    write('src/index.ts', "import { handle } from './controllers/ctrl';\nexport function main() { handle(); }\n");
    write('src/controllers/ctrl.ts', "import { find } from '../services/svc';\nexport function handle() { find(); }\n");
    write('src/services/svc.ts', 'export function find() { return 1; }\n');
    write('lib/use.ts', "import { find } from '../src/services/svc';\nexport function useIt() { return find(); }\n");
    ui = null;
    ex = new ExplorerService(pool, wire, { fileCache: new FileCache() });
    await ex.bootstrap(root);
  });

  afterEach(async () => {
    await ex.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('collapsing a folder removes the import-target files its expanded files added', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFile(p('src', 'index.ts'));
    assert.ok(has(fileNodeId(p('src', 'controllers', 'ctrl.ts'))), 'import target shown while index.ts is open');

    await ex.collapseFolder(p('src'));

    assert.equal(has(fileNodeId(p('src', 'controllers', 'ctrl.ts'))), false, 'ctrl.ts removed');
    assert.equal(has(fileNodeId(p('src', 'index.ts'))), false);
    assert.equal(has(symbolNodeId(p('src', 'index.ts'), 'main', 'Function')), false);
    assert.ok(has(folderNodeId(p('src'))));
    assert.equal(ex.snapshot().nodes.find((n) => n.id === folderNodeId(p('src')))!.metadata.expanded, false);
    assertNoDanglingEdges();
  });

  it('collapsing a nested folder removes the stubs of its files, and nothing outside it', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'controllers'));
    await ex.expandFile(p('src', 'controllers', 'ctrl.ts'));
    assert.ok(has(fileNodeId(p('src', 'services', 'svc.ts'))));

    await ex.collapseFolder(p('src', 'controllers'));

    assert.equal(has(fileNodeId(p('src', 'services', 'svc.ts'))), false, 'svc.ts stub removed');
    assert.equal(has(fileNodeId(p('src', 'controllers', 'ctrl.ts'))), false);
    assert.ok(has(fileNodeId(p('src', 'index.ts'))), 'sibling file stays');
    assert.ok(has(folderNodeId(p('src', 'services'))), 'sibling folder stays');
    assertNoDanglingEdges();
  });

  it('a file inside the folder that an open file outside imports stays, attached by its import only', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'services'));
    await ex.expandFolder(p('lib'));
    await ex.expandFile(p('lib', 'use.ts'));
    const svc = fileNodeId(p('src', 'services', 'svc.ts'));

    await ex.collapseFolder(p('src'));

    assert.ok(has(svc), 'still imported by the open lib/use.ts');
    assert.ok(hasImportFrom(p('lib', 'use.ts'), svc));
    assert.equal(hasEdge(folderNodeId(p('src', 'services')), svc, 'hierarchy'), false);
    assert.equal(has(folderNodeId(p('src', 'services'))), false);
    assertNoDanglingEdges();
  });

  it('collapsing the folder of a caller keeps the callee in another open folder', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'services'));
    await ex.expandFile(p('src', 'services', 'svc.ts'));
    await ex.expandFolder(p('lib'));
    await ex.expandFile(p('lib', 'use.ts'));
    await ex.expandFunction(symbolNodeId(p('lib', 'use.ts'), 'useIt', 'Function'));
    const find = symbolNodeId(p('src', 'services', 'svc.ts'), 'find', 'Function');
    assert.ok(hasEdge(symbolNodeId(p('lib', 'use.ts'), 'useIt', 'Function'), find, 'calls'));

    await ex.collapseFolder(p('lib'));

    assert.ok(has(find), 'callee function stays: its own folder is open');
    assert.ok(has(fileNodeId(p('src', 'services', 'svc.ts'))));
    assertNoDanglingEdges();
  });

  it('collapsing a file keeps an imported file that its open folder shows', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFolder(p('src', 'controllers'));
    await ex.expandFile(p('src', 'index.ts'));
    const ctrl = fileNodeId(p('src', 'controllers', 'ctrl.ts'));
    assert.ok(hasImportFrom(p('src', 'index.ts'), ctrl));

    await ex.collapseFile(p('src', 'index.ts'));

    assert.ok(has(ctrl), 'ctrl.ts stays: src/controllers is open');
    assert.ok(hasEdge(folderNodeId(p('src', 'controllers')), ctrl, 'hierarchy'));
    assert.equal(hasEdge(fileNodeId(p('src', 'index.ts')), ctrl, 'imports'), false);
    assertNoDanglingEdges();
  });

  it('collapsing a file removes the import stubs it added', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFile(p('src', 'index.ts'));

    await ex.collapseFile(p('src', 'index.ts'));

    assert.equal(has(fileNodeId(p('src', 'controllers', 'ctrl.ts'))), false);
    assert.equal(has(symbolNodeId(p('src', 'index.ts'), 'main', 'Function')), false);
    assert.ok(has(fileNodeId(p('src', 'index.ts'))));
    assertNoDanglingEdges();
  });

  it('collapse then expand again shows the same children', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFile(p('src', 'index.ts'));
    const before = ids();
    await ex.collapseFolder(p('src'));
    await ex.expandFolder(p('src'));
    await ex.expandFile(p('src', 'index.ts'));
    assert.deepEqual(ids(), before);
    assert.deepEqual(ids().filter((id) => id !== workspaceNodeId(root)).length, before.length - 1);
  });

  it('a webview reload gets the current graph back, not a fresh one (resend keeps expansions)', async () => {
    await ex.expandFolder(p('src'));
    await ex.expandFile(p('src', 'index.ts'));
    const before = ids();
    assert.ok(ex.isBootstrapped(root));
    assert.equal(ex.isBootstrapped(`${root}-other`), false);

    ui = null; // the reloaded webview starts empty
    ex.resend();

    assert.deepEqual(ids(), before, 'same nodes after resend');
    assert.ok(has(symbolNodeId(p('src', 'index.ts'), 'main', 'Function')));
    assert.equal(ex.snapshot().nodes.find((n) => n.id === folderNodeId(p('src')))!.metadata.expanded, true);
  });
});
