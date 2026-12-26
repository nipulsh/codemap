import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundIndexer, listSourceFiles, type IndexerStatus } from '../src/index/BackgroundIndexer.ts';
import { normalizePath } from '../src/utils/path.ts';

function harness(files: string[], opts: { fresh?: Set<string>; busy?: () => boolean; failChunk?: number } = {}) {
  const parsed: string[][] = [];
  const statuses: IndexerStatus[] = [];
  let chunkNo = 0;
  const indexer = new BackgroundIndexer({
    listSourceFiles: async () => files,
    needsIndex: async (p) => !opts.fresh?.has(p),
    parseChunk: async (paths) => {
      chunkNo++;
      if (opts.failChunk === chunkNo) {
        throw new Error('worker died');
      }
      parsed.push(paths);
    },
    isBusy: opts.busy ?? (() => false),
    onStatus: (s) => statuses.push(s),
    chunkSize: 2,
    pauseMs: 0,
  });
  return { indexer, parsed, statuses };
}

describe('BackgroundIndexer', () => {
  it('indexes every stale file in chunks and reports progress to completion', async () => {
    const { indexer, parsed, statuses } = harness(['a', 'b', 'c', 'd', 'e']);
    await indexer.start();
    assert.deepEqual(parsed, [['a', 'b'], ['c', 'd'], ['e']]);
    assert.deepEqual(statuses.at(-1), { indexed: 5, total: 5, running: false });
    assert.ok(statuses.some((s) => s.running && s.indexed < 5), 'intermediate progress');
  });

  it('counts fresh files as indexed without parsing them', async () => {
    const { indexer, parsed, statuses } = harness(['a', 'b', 'c'], { fresh: new Set(['a', 'c']) });
    await indexer.start();
    assert.deepEqual(parsed, [['b']]);
    assert.deepEqual(statuses.at(-1), { indexed: 3, total: 3, running: false });
  });

  it('waits while the user is busy', async () => {
    let busy = true;
    const { indexer, parsed } = harness(['a'], { busy: () => busy });
    const run = indexer.start();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(parsed.length, 0, 'nothing parsed while busy');
    busy = false;
    await run;
    assert.deepEqual(parsed, [['a']]);
  });

  it('releases cleanup waiting for idle when cancelled with pending files', { timeout: 1500 }, async () => {
    const { indexer } = harness([], { busy: () => true });
    indexer.enqueue('pending.ts');
    const waiting = indexer.idle();
    indexer.cancel();
    await waiting;
  });

  it('cancel stops before the next chunk', async () => {
    const { indexer, parsed } = harness(['a', 'b', 'c', 'd']);
    const run = indexer.start();
    indexer.cancel();
    await run;
    assert.ok(parsed.length <= 1);
  });

  it('a failing chunk is skipped, the run continues', async () => {
    const { indexer, parsed, statuses } = harness(['a', 'b', 'c'], { failChunk: 1 });
    await indexer.start();
    assert.deepEqual(parsed, [['c']]);
    assert.equal(statuses.at(-1)?.running, false);
    assert.equal(statuses.at(-1)?.indexed, 1, 'failed files are not counted as indexed');
  });

  it('enqueue re-indexes changed files after the run, deduplicated', async () => {
    const { indexer, parsed } = harness(['a', 'b'], { fresh: new Set(['a', 'b']) });
    await indexer.start();
    indexer.enqueue('a');
    indexer.enqueue('a');
    indexer.enqueue('new');
    await indexer.idle();
    assert.deepEqual(parsed.flat().sort(), ['a', 'new']);
  });

  it('start twice does not run two passes at once', async () => {
    const { indexer, parsed } = harness(['a', 'b']);
    await Promise.all([indexer.start(), indexer.start()]);
    assert.deepEqual(parsed.flat(), ['a', 'b']);
  });
});

describe('listSourceFiles', () => {
  it('walks source files, skipping ignored dirs, tests and generated files', async () => {
    const root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-walk-')));
    try {
      for (const d of ['src/a', 'node_modules/x', 'dist', '.git']) {
        mkdirSync(join(root, d), { recursive: true });
      }
      writeFileSync(join(root, 'src/a/x.ts'), '');
      writeFileSync(join(root, 'src/y.jsx'), '');
      writeFileSync(join(root, 'src/y.test.ts'), '');
      writeFileSync(join(root, 'src/types.d.ts'), '');
      writeFileSync(join(root, 'src/readme.md'), '');
      writeFileSync(join(root, 'src/vendor.min.js'), 'var a=1');
      writeFileSync(join(root, 'src/huge.js'), 'x'.repeat(600 * 1024));
      mkdirSync(join(root, '.vscode-test/app'), { recursive: true });
      writeFileSync(join(root, '.vscode-test/app/ext.js'), '');
      writeFileSync(join(root, 'node_modules/x/i.js'), '');
      writeFileSync(join(root, 'dist/b.js'), '');
      try {
        symlinkSync(join(root, 'src'), join(root, 'loop'), 'junction');
      } catch {
        // symlinks may need privileges on Windows; the walk must not follow them anyway
      }
      const files = (await listSourceFiles(root)).map((f) => f.slice(root.length + 1)).sort();
      assert.deepEqual(files, ['src/a/x.ts', 'src/y.jsx']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops when aborted', async () => {
    const root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-walk-')));
    try {
      writeFileSync(join(root, 'a.ts'), '');
      const ac = new AbortController();
      ac.abort();
      assert.deepEqual(await listSourceFiles(root, ac.signal), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
