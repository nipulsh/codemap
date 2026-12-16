import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChangeMarkClasses,
  CHANGE_MARK_CLASS,
  planIncrementalLayout,
  summarizeChangeBatch,
} from '../src/webview/liveChangeMarks.ts';
import type { ChangeMark } from '../shared/liveChanges.ts';

type RfLike = { id: string; className?: string; position: { x: number; y: number }; data: Record<string, unknown> };
const n = (id: string, className?: string): RfLike => ({ id, className, position: { x: 0, y: 0 }, data: {} });

describe('applyChangeMarkClasses', () => {
  it('adds the neon-green class to added nodes and amber class to modified nodes', () => {
    const marks = new Map<string, ChangeMark>([
      ['a', 'added'],
      ['b', 'modified'],
    ]);
    const out = applyChangeMarkClasses([n('a'), n('b'), n('c')], marks);
    assert.equal(out[0].className, CHANGE_MARK_CLASS.added);
    assert.equal(out[1].className, CHANGE_MARK_CLASS.modified);
    assert.equal(out[2].className, undefined);
  });

  it('preserves existing classes (hover, search)', () => {
    const out = applyChangeMarkClasses([n('a', 'cm-hovered')], new Map([['a', 'added']]));
    assert.equal(out[0].className, `cm-hovered ${CHANGE_MARK_CLASS.added}`);
  });

  it('returns the same array when there are no marks (no re-render churn)', () => {
    const nodes = [n('a')];
    assert.equal(applyChangeMarkClasses(nodes, new Map()), nodes);
  });

  it('leaves unmarked node objects untouched (referential equality)', () => {
    const nodes = [n('a'), n('b')];
    const out = applyChangeMarkClasses(nodes, new Map([['a', 'added']]));
    assert.equal(out[1], nodes[1]);
  });

  it('neon-green class names are stable for the stylesheet', () => {
    assert.equal(CHANGE_MARK_CLASS.added, 'cm-change-added');
    assert.equal(CHANGE_MARK_CLASS.modified, 'cm-change-modified');
  });
});

describe('planIncrementalLayout', () => {
  it('treats every snapshot node without a position as new (not just the last patch)', () => {
    const positions = new Map([['a', { x: 1, y: 1 }]]);
    const plan = planIncrementalLayout(positions, ['a', 'b', 'c']);
    assert.deepEqual([...plan.newIds].sort(), ['b', 'c']);
    assert.deepEqual(plan.staleIds, []);
  });

  it('drops positions only for nodes that are gone from the snapshot', () => {
    const positions = new Map([
      ['a', { x: 1, y: 1 }],
      ['gone', { x: 2, y: 2 }],
    ]);
    const plan = planIncrementalLayout(positions, ['a']);
    assert.deepEqual(plan.staleIds, ['gone']);
    assert.equal(plan.newIds.size, 0);
  });
});

describe('summarizeChangeBatch', () => {
  it('describes a batch for the toast', () => {
    assert.equal(summarizeChangeBatch({ added: ['a', 'b'], modified: ['c'] }), '2 new · 1 modified');
    assert.equal(summarizeChangeBatch({ added: ['a'], modified: [] }), '1 new');
    assert.equal(summarizeChangeBatch({ added: [], modified: ['c'] }), '1 modified');
    assert.equal(summarizeChangeBatch({ added: [], modified: [] }), '');
  });
});
