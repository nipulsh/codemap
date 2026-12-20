import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerPool } from '../src/parser/workerPool.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const orderedWorker = join(__dirname, 'fixtures', 'mock-workers', 'orderedWorker.js');
const readyWorker = join(__dirname, 'fixtures', 'mock-workers', 'slowReadyWorker.js');

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error('timed out');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

const lowTask = (pool: WorkerPool, i: number) =>
  pool.parseFiles({ workspaceRoot: '/ws', files: [{ absolutePath: `/ws/f${i}.ts` }], tsconfigs: [], priority: 'low' });

describe('WorkerPool staggered startup', () => {
  it('boots a single worker up front, so the first parse is not starved by N cold workers', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 6 });
    try {
      assert.equal(pool.stats().workers, 1);
    } finally {
      await pool.dispose();
    }
  });

  it('an idle pool never grows', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 6 });
    try {
      await pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] });
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(pool.stats().workers, 1, 'one task at a time never needs a second worker');
    } finally {
      await pool.dispose();
    }
  });

  it('grows one worker at a time while work is waiting, up to numWorkers', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 3 });
    try {
      const tasks = Array.from({ length: 80 }, (_, i) => lowTask(pool, i));
      assert.equal(pool.stats().workers, 1, 'no extra worker while the first is still booting');
      let max = 0;
      const t = setInterval(() => (max = Math.max(max, pool.stats().workers)), 5);
      const results = await Promise.all(tasks);
      clearInterval(t);
      assert.equal(results.length, 80);
      assert.equal(max, 3, 'reached numWorkers, never more');
    } finally {
      await pool.dispose();
    }
  });

  it('waits for a booting worker to report ready before adding the next one', async () => {
    // slowReadyWorker posts { type: 'ready' } after 150 ms, like the real worker after loading TypeScript.
    const pool = new WorkerPool({ workerScript: readyWorker, numWorkers: 4 });
    try {
      const tasks = Array.from({ length: 8 }, (_, i) => lowTask(pool, i));
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pool.stats().workers, 1, 'first worker still booting: nothing else starts');
      await waitFor(() => pool.stats().workers === 2);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(pool.stats().workers, 2, 'second worker still booting: no third yet');
      await Promise.all(tasks);
    } finally {
      await pool.dispose();
    }
  });

  it('still respects priority while growing', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 2 });
    try {
      const low = Array.from({ length: 6 }, (_, i) => lowTask(pool, i));
      const user = await pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/clicked.ts' }, tsconfigs: [] });
      assert.ok(Number(user.filePath.split('#').pop()) <= 1, 'user parse is not queued behind prefetch');
      await Promise.all(low);
    } finally {
      await pool.dispose();
    }
  });
});
