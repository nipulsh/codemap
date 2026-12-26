import { it } from 'node:test';
import assert from 'node:assert/strict';
import { AutoIndexClean, needsVerification } from '../src/index/AutoIndexClean.ts';

it('checks changed metadata and skips verified files', () => {
  const stamp = { size: 10, mtimeMs: 100, ctimeMs: 105, hash: 'a' };
  assert.ok(needsVerification(undefined, stamp));
  assert.equal(needsVerification(stamp, { ...stamp }), false);
  for (const change of [{ size: 20 }, { mtimeMs: 101 }, { ctimeMs: 110 }, { hash: 'b' }]) {
    assert.ok(needsVerification(stamp, { ...stamp, ...change }));
  }
});

it('waits 30 seconds, skips overlapping checks, retries and cancels on dispose', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let runs = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const cleaner = new AutoIndexClean(async signal => {
    runs++;
    if (runs === 1) {
      await pending;
      throw new Error('temporarily unavailable');
    }
    signal.addEventListener('abort', () => runs++);
  });
  t.mock.timers.tick(29_999);
  assert.equal(runs, 0);
  t.mock.timers.tick(60_001);
  assert.equal(runs, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  assert.equal(runs, 2);
  cleaner.dispose();
  t.mock.timers.tick(60_000);
  assert.equal(runs, 3);
});
