import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerPool } from '../src/parser/workerPool.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const orderedWorker = join(__dirname, 'fixtures', 'mock-workers', 'orderedWorker.js');

const orderOf = (filePath: string) => Number(filePath.split('#').pop());

describe('WorkerPool priority', () => {
  it('keeps low-priority work queued in the pool instead of flooding busy workers', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 1 });
    try {
      const low = Array.from({ length: 5 }, (_, i) =>
        pool.parseFiles({
          workspaceRoot: '/ws',
          files: [{ absolutePath: `/ws/bg${i}.ts` }],
          tsconfigs: [],
          priority: 'low',
        }),
      );
      const stats = pool.stats();
      assert.equal(stats.inFlight, 1, 'one task per worker in flight');
      assert.equal(stats.queuedLow, 4, 'the rest wait in the pool queue');
      await Promise.all(low);
    } finally {
      await pool.dispose();
    }
  });

  it('a user parse queued after background prefetch runs next, not last', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 1 });
    try {
      const low = Array.from({ length: 5 }, (_, i) =>
        pool.parseFiles({
          workspaceRoot: '/ws',
          files: [{ absolutePath: `/ws/bg${i}.ts` }],
          tsconfigs: [],
          priority: 'low',
        }),
      );
      const user = await pool.parseFile({
        workspaceRoot: '/ws',
        file: { absolutePath: '/ws/clicked.ts' },
        tsconfigs: [],
      });
      // Only the background task already running may finish first.
      assert.ok(orderOf(user.filePath) <= 1, `user parse ran at position ${orderOf(user.filePath)}`);
      await Promise.all(low);
    } finally {
      await pool.dispose();
    }
  });

  it('parseSymbols is a high-priority request that jumps ahead of prefetch', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 1 });
    try {
      const low = Array.from({ length: 4 }, (_, i) =>
        pool.parseFiles({
          workspaceRoot: '/ws',
          files: [{ absolutePath: `/ws/bg${i}.ts` }],
          tsconfigs: [],
          priority: 'low',
        }),
      );
      const result = await pool.parseSymbols({ file: { absolutePath: '/ws/clicked.ts' } });
      assert.deepEqual(result.symbols.map((s) => s.name), ['fromWorker']);
      assert.ok(orderOf(result.filePath) <= 1);
      await Promise.all(low);
    } finally {
      await pool.dispose();
    }
  });

  it('still uses every worker in parallel once the pool has grown', async () => {
    const pool = new WorkerPool({ workerScript: orderedWorker, numWorkers: 3 });
    try {
      // Grow the pool first (workers start one at a time while work waits).
      await Promise.all(Array.from({ length: 60 }, (_, i) => pool.parseFiles({
        workspaceRoot: '/ws', files: [{ absolutePath: `/ws/warm${i}.ts` }], tsconfigs: [], priority: 'low',
      })));
      assert.equal(pool.stats().workers, 3);
      const tasks = Array.from({ length: 3 }, (_, i) =>
        pool.parseFiles({
          workspaceRoot: '/ws',
          files: [{ absolutePath: `/ws/f${i}.ts` }],
          tsconfigs: [],
          priority: 'low',
        }),
      );
      assert.equal(pool.stats().inFlight, 3);
      assert.equal(pool.stats().queuedLow, 0);
      await Promise.all(tasks);
    } finally {
      await pool.dispose();
    }
  });
});
