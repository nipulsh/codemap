/**
 * Integration: user expands of files / functions must not hold the panel's
 * action queue while a worker parses. Uses a real serial queue (same shape as
 * ArchitecturePanel.exclusive) and a pool whose parses can be held open.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExplorerService, type ExplorerEmit } from '../src/explorer/ExplorerService.ts';
import { FileCache } from '../src/cache/fileCache.ts';
import { parseFile, resolveCalls } from '../src/parser/extractImports.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { applyGraphPatch, type GraphSnapshot } from '../shared/graph.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { normalizePath } from '../src/utils/path.ts';

interface Gate {
  open: () => void;
  fail: (err: Error) => void;
}

/** Pool whose parseFile / resolveCalls for a gated path wait until released. */
function gatedPool() {
  const gates = new Map<string, Gate[]>();
  const holds = new Set<string>();
  const failNext = new Map<string, Error[]>();
  const calls = { parseFile: 0, resolveCalls: 0 };
  const wait = async <T>(key: string, run: () => T): Promise<T> => {
    const err = failNext.get(key)?.shift();
    if (err) {
      throw err;
    }
    if (holds.has(key)) {
      await new Promise<void>((resolve, reject) => {
        const list = gates.get(key) ?? [];
        list.push({ open: resolve, fail: reject });
        gates.set(key, list);
      });
    }
    return run();
  };
  const pool = {
    parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string }; tsconfigs: [] }) => {
      calls.parseFile++;
      return wait(normalizePath(i.file.absolutePath), () => parseFile(i.workspaceRoot, i.file, i.tsconfigs));
    },
    // Background prefetch parses nothing here, so every user expand really goes through the gated parseFile.
    parseFiles: async () => [],
    resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) => {
      calls.resolveCalls++;
      return wait(`calls:${i.functionName}`, () => resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs));
    },
    stats: () => ({ workers: 1, inFlight: 0, queuedHigh: 0, queuedLow: 0, workersReplaced: 0, disposed: false }),
  } as unknown as WorkerPool;
  return {
    pool,
    calls,
    hold: (key: string) => holds.add(key),
    release: (key: string) => {
      holds.delete(key);
      for (const g of gates.get(key) ?? []) {
        g.open();
      }
      gates.delete(key);
    },
    failOnce: (key: string, err = new Error('worker crashed')) => {
      failNext.set(key, [...(failNext.get(key) ?? []), err]);
    },
    /** Parse stays pending forever (until released). */
    isWaiting: (key: string) => (gates.get(key)?.length ?? 0) > 0,
  };
}

/** Same serial queue as ArchitecturePanel.exclusive. */
function serialQueue() {
  let q: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = q.then(fn, fn);
    q = run.catch(() => undefined);
    return run;
  };
}

const tick = () => new Promise((r) => setTimeout(r, 10));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await tick();
  }
}

describe('non-blocking file / function expand', () => {
  let root: string;
  let gp: ReturnType<typeof gatedPool>;
  let explorer: ExplorerService;
  let exclusive: ReturnType<typeof serialQueue>;
  let snapshot: GraphSnapshot | null;
  let progress: string[];
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const node = (id: string) => snapshot?.nodes.find((n) => n.id === id);
  const childrenOf = (id: string) =>
    snapshot!.edges.filter((e) => e.source === id && e.kind === 'contains').map((e) => e.target);

  function make(opts: { userParseTimeoutMs?: number } = {}) {
    snapshot = null;
    progress = [];
    exclusive = serialQueue();
    return new ExplorerService(
      gp.pool,
      (m: ExplorerEmit) => {
        if (m.full) {snapshot = m.full;}
        if (m.patch && snapshot) {snapshot = applyGraphPatch(snapshot, m.patch);}
        if (m.progress?.message) {progress.push(m.progress.message);}
      },
      { fileCache: new FileCache(), exclusive, ...opts },
    );
  }

  beforeEach(async () => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-nb-')));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    mkdirSync(join(root, 'src', 'routes'), { recursive: true });
    mkdirSync(join(root, 'src', 'other'), { recursive: true });
    writeFileSync(join(root, 'src', 'routes', 'index.ts'), "import { a } from './a';\nexport function route() { a(); }\n");
    writeFileSync(join(root, 'src', 'routes', 'a.ts'), 'export function a() { return 1; }\n');
    writeFileSync(join(root, 'src', 'other', 'b.ts'), 'export function b() {}\n');
    gp = gatedPool();
    explorer = make();
    await explorer.bootstrap(root);
    await exclusive(() => explorer.expandFolder(p('src')));
    await exclusive(() => explorer.expandFolder(p('src', 'routes')));
  });

  afterEach(async () => {
    await explorer.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('a folder expand completes while a file parse is still waiting', async () => {
    gp.hold(p('src', 'routes', 'index.ts'));
    const fileDone = explorer.expandFile(p('src', 'routes', 'index.ts'));
    await until(() => gp.isWaiting(p('src', 'routes', 'index.ts')));

    await exclusive(() => explorer.expandFolder(p('src', 'other')));
    assert.ok(node(fileNodeId(p('src', 'other', 'b.ts'))), 'folder expanded although index.ts is still parsing');

    gp.release(p('src', 'routes', 'index.ts'));
    await fileDone;
    assert.ok(node(symbolNodeId(p('src', 'routes', 'index.ts'), 'route', 'Function')));
  });

  it('marks the file node "parsing" (expanded) while waiting, then clears it; no toolbar progress text', async () => {
    const fid = fileNodeId(p('src', 'routes', 'index.ts'));
    gp.hold(p('src', 'routes', 'index.ts'));
    const done = explorer.expandFile(p('src', 'routes', 'index.ts'));
    await until(() => node(fid)?.metadata.parsing === true);
    assert.equal(node(fid)!.metadata.expanded, true, 'shown expanded so double-click again collapses (cancels)');

    gp.release(p('src', 'routes', 'index.ts'));
    await done;
    assert.equal(node(fid)!.metadata.parsing, false);
    assert.equal(node(fid)!.metadata.expanded, true);
    assert.deepEqual(progress.filter((m) => m.startsWith('Parsing')), []);
  });

  it('collapsing the file while it parses cancels it; the parse is still cached', async () => {
    const file = p('src', 'routes', 'index.ts');
    const fid = fileNodeId(file);
    gp.hold(file);
    const done = explorer.expandFile(file);
    await until(() => gp.isWaiting(file));

    await exclusive(() => explorer.collapseFile(file));
    assert.equal(node(fid)!.metadata.parsing, false);
    assert.equal(node(fid)!.metadata.expanded, false);

    gp.release(file);
    await done;
    assert.deepEqual(childrenOf(fid), [], 'cancelled: nothing added');
    assert.equal(node(fid)!.metadata.expanded, false);

    const before = gp.calls.parseFile;
    await explorer.expandFile(file);
    assert.equal(gp.calls.parseFile, before, 're-expand uses the cached parse');
    assert.ok(node(symbolNodeId(file, 'route', 'Function')));
  });

  it('collapsing the parent folder while a file parses drops the result', async () => {
    const file = p('src', 'routes', 'index.ts');
    gp.hold(file);
    const done = explorer.expandFile(file);
    await until(() => gp.isWaiting(file));

    await exclusive(() => explorer.collapseFolder(p('src', 'routes')));
    gp.release(file);
    await done;
    assert.equal(node(fileNodeId(file)), undefined);
    assert.equal(node(symbolNodeId(file, 'route', 'Function')), undefined, 'no orphan function node');
  });

  it('several files parse at once and each lands independently', async () => {
    const f1 = p('src', 'routes', 'index.ts');
    const f2 = p('src', 'routes', 'a.ts');
    gp.hold(f1);
    gp.hold(f2);
    const d1 = explorer.expandFile(f1);
    const d2 = explorer.expandFile(f2);
    await until(() => gp.isWaiting(f1) && gp.isWaiting(f2));
    assert.equal(node(fileNodeId(f1))!.metadata.parsing, true);
    assert.equal(node(fileNodeId(f2))!.metadata.parsing, true);

    gp.release(f2);
    await d2;
    assert.ok(node(symbolNodeId(f2, 'a', 'Function')));
    assert.equal(node(fileNodeId(f1))!.metadata.parsing, true, 'f1 still parsing');

    gp.release(f1);
    await d1;
    assert.ok(node(symbolNodeId(f1, 'route', 'Function')));
  });

  it('a second expand of a file that is already parsing does not parse again', async () => {
    const file = p('src', 'routes', 'index.ts');
    gp.hold(file);
    const d1 = explorer.expandFile(file);
    await until(() => gp.isWaiting(file));
    await explorer.expandFile(file);
    assert.equal(gp.calls.parseFile, 1);
    gp.release(file);
    await d1;
  });

  it('a failed parse is retried once automatically', async () => {
    const file = p('src', 'routes', 'index.ts');
    gp.failOnce(file);
    await explorer.expandFile(file);
    assert.equal(gp.calls.parseFile, 2);
    assert.ok(node(symbolNodeId(file, 'route', 'Function')));
  });

  it('two failures: the expand rejects and the node goes back to collapsed', async () => {
    const file = p('src', 'routes', 'index.ts');
    gp.failOnce(file, new Error('first'));
    gp.failOnce(file, new Error('second'));
    await assert.rejects(explorer.expandFile(file), /second/);
    const n = node(fileNodeId(file))!;
    assert.equal(n.metadata.parsing, false);
    assert.equal(n.metadata.expanded, false);
    // and the queue is not wedged
    await exclusive(() => explorer.expandFolder(p('src', 'other')));
    assert.ok(node(fileNodeId(p('src', 'other', 'b.ts'))));
  });

  it('a parse that never answers times out and is retried once', async () => {
    await explorer.dispose();
    explorer = make({ userParseTimeoutMs: 150 });
    await explorer.bootstrap(root);
    await exclusive(() => explorer.expandFolder(p('src')));
    await exclusive(() => explorer.expandFolder(p('src', 'routes')));
    const file = p('src', 'routes', 'index.ts');
    gp.hold(file);
    const done = explorer.expandFile(file);
    await until(() => gp.calls.parseFile === 2, 3000); // first attempt timed out → retry
    gp.release(file);
    await done;
    assert.ok(node(symbolNodeId(file, 'route', 'Function')));
  });

  it('function expand: other actions run while calls resolve; collapsing cancels', async () => {
    const file = p('src', 'routes', 'index.ts');
    await explorer.expandFile(file);
    const fn = symbolNodeId(file, 'route', 'Function');

    gp.hold('calls:route');
    const done = explorer.expandFunction(fn);
    await until(() => gp.isWaiting('calls:route'));
    assert.equal(node(fn)!.metadata.parsing, true);

    await exclusive(() => explorer.expandFolder(p('src', 'other')));
    assert.ok(node(fileNodeId(p('src', 'other', 'b.ts'))), 'not blocked by call resolution');

    await exclusive(() => explorer.collapseFunction(fn));
    gp.release('calls:route');
    await done;
    assert.equal(snapshot!.edges.some((e) => e.source === fn && e.kind === 'calls'), false, 'cancelled');
    assert.equal(node(fn)!.metadata.parsing, false);

    await explorer.expandFunction(fn);
    assert.ok(snapshot!.edges.some((e) => e.source === fn && e.kind === 'calls'), 'works when not cancelled');
  });
});
