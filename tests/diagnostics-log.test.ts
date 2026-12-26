import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describePoolEvent, describeMessage } from '../src/extension/diagnostics.ts';

describe('describePoolEvent', () => {
  it('formats lifecycle events with a level', () => {
    assert.deepEqual(describePoolEvent({ kind: 'spawn', worker: 1 }), { level: 'info', text: 'worker #1 starting' });
    assert.deepEqual(describePoolEvent({ kind: 'ready', worker: 1, ms: 812 }), { level: 'info', text: 'worker #1 ready in 812 ms' });
    assert.deepEqual(describePoolEvent({ kind: 'grow', workers: 3 }), { level: 'info', text: 'pool grew to 3 workers' });
    assert.equal(describePoolEvent({ kind: 'startTimeout', worker: 2, ms: 20000 }).level, 'error');
    assert.match(describePoolEvent({ kind: 'startTimeout', worker: 2, ms: 20000 }).text, /worker #2 did not start within 20 s/);
    assert.equal(describePoolEvent({ kind: 'exit', worker: 2, code: 1 }).level, 'warn');
  });

  it('user tasks are info, background tasks are debug (keeps the log small)', () => {
    const t = { kind: 'task', worker: 1, id: '7', type: 'parseFile', queuedHigh: 0, queuedLow: 4 } as const;
    assert.deepEqual(describePoolEvent({ ...t, priority: 'high' }), {
      level: 'info',
      text: 'task 7 parseFile (high) → worker #1; waiting: 0 high, 4 low',
    });
    assert.equal(describePoolEvent({ ...t, priority: 'low' }).level, 'debug');
  });

  it('done: ok → debug, failure → warn with the error; slow (>2 s) → info', () => {
    const d = { kind: 'done', worker: 1, id: '7', type: 'parseFile' } as const;
    assert.equal(describePoolEvent({ ...d, ms: 30, ok: true }).level, 'debug');
    assert.equal(describePoolEvent({ ...d, ms: 2500, ok: true }).level, 'info');
    const bad = describePoolEvent({ ...d, ms: 5, ok: false, error: 'boom' });
    assert.equal(bad.level, 'warn');
    assert.match(bad.text, /boom/);
  });
});

describe('describeMessage', () => {
  it('names the message and its target, never the full payload', () => {
    assert.equal(describeMessage({ type: 'file:expand', payload: { path: '/ws/src/routes/index.ts' } }), 'file:expand /ws/src/routes/index.ts');
    assert.equal(describeMessage({ type: 'function:expand', payload: { nodeId: 'fn:x' } }), 'function:expand fn:x');
    assert.equal(describeMessage({ type: 'graph:refresh' }), 'graph:refresh');
    assert.equal(describeMessage({ type: 'index:search', payload: { query: 'q'.repeat(500) } }).length <= 140, true);
  });
});
