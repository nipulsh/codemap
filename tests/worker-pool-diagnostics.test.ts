import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerPool, type WorkerPoolEvent } from '../src/parser/workerPool.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const mock = (name: string) => join(__dirname, 'fixtures', 'mock-workers', name);

function busyWait(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // block the main thread
  }
}

describe('WorkerPool diagnostics', () => {
  it('reports spawn, ready, task start and finish with timings', async () => {
    const events: WorkerPoolEvent[] = [];
    const pool = new WorkerPool({ workerScript: mock('slowReadyWorker.js'), numWorkers: 1, onEvent: (e) => events.push(e) });
    try {
      await pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] });
      const kinds = events.map((e) => e.kind);
      assert.deepEqual(kinds.filter((k) => k !== 'grow'), ['spawn', 'task', 'ready', 'done']);
      const ready = events.find((e) => e.kind === 'ready')!;
      assert.ok(ready.kind === 'ready' && ready.ms >= 100, 'ready carries boot time');
      const task = events.find((e) => e.kind === 'task')!;
      assert.ok(task.kind === 'task' && task.type === 'parseFile' && task.priority === 'high');
      const done = events.find((e) => e.kind === 'done')!;
      assert.ok(done.kind === 'done' && done.ok && done.ms >= 0);
    } finally {
      await pool.dispose();
    }
  });

  it('a worker that never starts: reports it, fails its tasks with a clear error, and replaces it', async () => {
    const events: WorkerPoolEvent[] = [];
    const pool = new WorkerPool({
      workerScript: mock('neverReadyWorker.js'),
      numWorkers: 2,
      startTimeoutMs: 300,
      onEvent: (e) => events.push(e),
    });
    try {
      await assert.rejects(
        pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] }),
        /did not start within 0\.3 s/,
      );
      const stuck = events.find((e) => e.kind === 'startTimeout');
      assert.ok(stuck, 'startTimeout event');
      assert.equal(pool.stats().workersReplaced, 1, 'stuck worker replaced');
    } finally {
      await pool.dispose();
    }
  });

  it('a healthy slow start below the timeout is not killed', async () => {
    const events: WorkerPoolEvent[] = [];
    const pool = new WorkerPool({
      workerScript: mock('slowReadyWorker.js'),
      numWorkers: 1,
      startTimeoutMs: 15_000, // well above the mock's delay: a loaded machine boots workers slowly
      onEvent: (e) => events.push(e),
    });
    try {
      await pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] });
      assert.equal(events.some((e) => e.kind === 'startTimeout'), false);
      assert.equal(pool.stats().workersReplaced, 0);
    } finally {
      await pool.dispose();
    }
  });

  it('a busy main thread does not kill a worker that started in time (its ready message was queued)', async () => {
    const events: WorkerPoolEvent[] = [];
    const pool = new WorkerPool({
      workerScript: mock('slowReadyWorker.js'), // posts ready after 150 ms
      numWorkers: 1,
      startTimeoutMs: 2_000,
      onEvent: (e) => events.push(e),
    });
    try {
      const parsed = pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] });
      busyWait(2_500); // like a synchronous workspace scan or trace on the extension host
      const r = await parsed;
      assert.match(r.filePath, /a\.ts/);
      assert.equal(events.some((e) => e.kind === 'startTimeout'), false, 'no false timeout');
      assert.equal(pool.stats().workersReplaced, 0);
    } finally {
      await pool.dispose();
    }
  });

  it('a worker that never starts is still reported after a busy main thread delayed the watchdog', async () => {
    const events: WorkerPoolEvent[] = [];
    const pool = new WorkerPool({
      workerScript: mock('neverReadyWorker.js'),
      numWorkers: 1,
      startTimeoutMs: 300,
      onEvent: (e) => events.push(e),
    });
    try {
      const parsed = pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] });
      busyWait(700);
      await assert.rejects(parsed, /did not start within 0\.3 s/);
      assert.ok(events.some((e) => e.kind === 'startTimeout'));
    } finally {
      await pool.dispose();
    }
  });

  it('an onEvent listener that throws never breaks parsing', async () => {
    const pool = new WorkerPool({
      workerScript: mock('orderedWorker.js'),
      numWorkers: 1,
      onEvent: () => {
        throw new Error('logger broke');
      },
    });
    try {
      const r = await pool.parseFile({ workspaceRoot: '/ws', file: { absolutePath: '/ws/a.ts' }, tsconfigs: [] });
      assert.match(r.filePath, /a\.ts/);
    } finally {
      await pool.dispose();
    }
  });
});
