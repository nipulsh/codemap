import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearChangeMark,
  countChangeMarks,
  LiveChangesSchema,
  mergeChangeMarks,
  pruneChangeMarks,
  removeChangeMarks,
  type ChangeMark,
} from '../shared/liveChanges.ts';
import {
  applyGraphPatch,
  mergeGraphPatches,
  type GraphPatch,
  type GraphSnapshot,
} from '../shared/graph.ts';
import { safeParseExtensionToWebview } from '../shared/messages.ts';
import {
  coalesceFsEvent,
  FsEventBatcher,
  isIgnoredFsPath,
  type BatcherClock,
  type FsEvent,
} from '../src/explorer/fsEventBatcher.ts';
import { makeEdge, makeNode } from '../src/graph/incremental.ts';

// ─── change marks (webview state) ─────────────────────────────

describe('mergeChangeMarks', () => {
  it('marks added and modified ids', () => {
    const marks = mergeChangeMarks(new Map(), {
      added: ['a'],
      modified: ['b'],
    });
    assert.equal(marks.get('a'), 'added');
    assert.equal(marks.get('b'), 'modified');
  });

  it('keeps an added mark when the same node is later modified', () => {
    const first = mergeChangeMarks(new Map(), { added: ['a'], modified: [] });
    const second = mergeChangeMarks(first, { added: [], modified: ['a'] });
    assert.equal(second.get('a'), 'added');
  });

  it('upgrades a modified mark to added', () => {
    const first = mergeChangeMarks(new Map(), { added: [], modified: ['a'] });
    const second = mergeChangeMarks(first, { added: ['a'], modified: [] });
    assert.equal(second.get('a'), 'added');
  });

  it('prefers added when one batch lists an id in both arrays', () => {
    const marks = mergeChangeMarks(new Map(), { added: ['a'], modified: ['a'] });
    assert.equal(marks.get('a'), 'added');
  });

  it('does not mutate the input map', () => {
    const input = new Map<string, ChangeMark>([['x', 'modified']]);
    mergeChangeMarks(input, { added: ['y'], modified: [] });
    assert.equal(input.size, 1);
  });
});

describe('pruneChangeMarks / removeChangeMarks / clearChangeMark', () => {
  const base = new Map<string, ChangeMark>([
    ['a', 'added'],
    ['b', 'modified'],
    ['c', 'added'],
  ]);

  it('prune drops marks for nodes no longer in the graph', () => {
    const pruned = pruneChangeMarks(base, new Set(['a', 'c']));
    assert.deepEqual([...pruned.keys()].sort(), ['a', 'c']);
  });

  it('prune returns the same instance when nothing changes', () => {
    const pruned = pruneChangeMarks(base, new Set(['a', 'b', 'c', 'z']));
    assert.equal(pruned, base);
  });

  it('removeChangeMarks drops listed ids', () => {
    const next = removeChangeMarks(base, ['b', 'missing']);
    assert.deepEqual([...next.keys()].sort(), ['a', 'c']);
  });

  it('clearChangeMark removes a single id and is a no-op for unknown ids', () => {
    const next = clearChangeMark(base, 'a');
    assert.equal(next.has('a'), false);
    assert.equal(clearChangeMark(base, 'nope'), base);
  });

  it('countChangeMarks tallies by kind', () => {
    assert.deepEqual(countChangeMarks(base), { added: 2, modified: 1 });
  });
});

describe('LiveChangesSchema and graph:changes message', () => {
  it('defaults missing arrays to empty', () => {
    const parsed = LiveChangesSchema.parse({});
    assert.deepEqual(parsed, { added: [], modified: [] });
  });

  it('accepts a graph:changes message', () => {
    const res = safeParseExtensionToWebview({
      type: 'graph:changes',
      payload: { added: ['file:/a.ts'], modified: ['symbol:/b.ts:Function:x'] },
    });
    assert.ok(res.success);
  });

  it('rejects a graph:changes message with non-string ids', () => {
    const res = safeParseExtensionToWebview({
      type: 'graph:changes',
      payload: { added: [42], modified: [] },
    });
    assert.equal(res.success, false);
  });
});

// ─── patch merging (host batches many patches into one) ──────

describe('mergeGraphPatches', () => {
  const empty: GraphSnapshot = { nodes: [], edges: [], generatedAt: 0 };
  const seed: GraphSnapshot = {
    nodes: [makeNode('keep', 'File', 'keep.ts'), makeNode('old', 'File', 'old.ts')],
    edges: [makeEdge('hierarchy', 'keep', 'old')],
    generatedAt: 0,
  };

  function sequential(snap: GraphSnapshot, patches: GraphPatch[]): GraphSnapshot {
    return patches.reduce((s, p) => applyGraphPatch(s, p), snap);
  }
  function norm(s: GraphSnapshot) {
    return {
      nodes: s.nodes.map((n) => JSON.stringify(n)).sort(),
      edges: s.edges.map((e) => JSON.stringify(e)).sort(),
    };
  }

  it('returns an empty patch for no input', () => {
    const merged = mergeGraphPatches([]);
    assert.deepEqual(merged, {
      upsertNodes: [],
      removeNodeIds: [],
      upsertEdges: [],
      removeEdgeIds: [],
    });
  });

  it('equals sequential application: remove then re-add', () => {
    const patches: GraphPatch[] = [
      { upsertNodes: [], removeNodeIds: ['old'], upsertEdges: [], removeEdgeIds: ['hierarchy:keep->old'] },
      { upsertNodes: [makeNode('old', 'File', 'old.ts', { metadata: { v: 2 } })], removeNodeIds: [], upsertEdges: [makeEdge('hierarchy', 'keep', 'old')], removeEdgeIds: [] },
    ];
    assert.deepEqual(
      norm(applyGraphPatch(seed, mergeGraphPatches(patches))),
      norm(sequential(seed, patches)),
    );
  });

  it('equals sequential application: add then remove', () => {
    const patches: GraphPatch[] = [
      { upsertNodes: [makeNode('tmp', 'File', 't.ts')], removeNodeIds: [], upsertEdges: [makeEdge('hierarchy', 'keep', 'tmp')], removeEdgeIds: [] },
      { upsertNodes: [], removeNodeIds: ['tmp'], upsertEdges: [], removeEdgeIds: ['hierarchy:keep->tmp'] },
    ];
    const merged = mergeGraphPatches(patches);
    assert.deepEqual(norm(applyGraphPatch(seed, merged)), norm(sequential(seed, patches)));
    assert.equal(merged.upsertNodes.some((n) => n.id === 'tmp'), false);
  });

  it('last upsert of the same node wins', () => {
    const merged = mergeGraphPatches([
      { upsertNodes: [makeNode('n', 'File', 'v1')], removeNodeIds: [], upsertEdges: [], removeEdgeIds: [] },
      { upsertNodes: [makeNode('n', 'File', 'v2')], removeNodeIds: [], upsertEdges: [], removeEdgeIds: [] },
    ]);
    const out = applyGraphPatch(empty, merged);
    assert.equal(out.nodes.length, 1);
    assert.equal(out.nodes[0].label, 'v2');
  });
});

// ─── FS event batching ───────────────────────────────────────

class FakeClock implements BatcherClock {
  t = 0;
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private seq = 0;
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== handle);
  }
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > target) {
        break;
      }
      this.timers.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = target;
  }
}

describe('coalesceFsEvent', () => {
  it('create then change stays created', () => {
    assert.equal(coalesceFsEvent('created', 'changed'), 'created');
  });
  it('create then delete cancels out', () => {
    assert.equal(coalesceFsEvent('created', 'deleted'), undefined);
  });
  it('delete then create becomes changed (atomic save)', () => {
    assert.equal(coalesceFsEvent('deleted', 'created'), 'changed');
  });
  it('change then delete becomes deleted', () => {
    assert.equal(coalesceFsEvent('changed', 'deleted'), 'deleted');
  });
  it('first event passes through', () => {
    assert.equal(coalesceFsEvent(undefined, 'created'), 'created');
  });
});

describe('FsEventBatcher', () => {
  function setup(opts: { delayMs?: number; maxWaitMs?: number } = {}) {
    const clock = new FakeClock();
    const flushes: FsEvent[][] = [];
    const batcher = new FsEventBatcher({
      delayMs: opts.delayMs ?? 300,
      maxWaitMs: opts.maxWaitMs ?? 2000,
      clock,
      onFlush: (events) => flushes.push(events),
      isIgnored: (p) => p.includes('/node_modules/'),
    });
    return { clock, flushes, batcher };
  }

  it('debounces a burst into one flush', () => {
    const { clock, flushes, batcher } = setup();
    batcher.push('/w/a.ts', 'created');
    clock.advance(100);
    batcher.push('/w/b.ts', 'created');
    clock.advance(100);
    batcher.push('/w/a.ts', 'changed');
    assert.equal(flushes.length, 0);
    clock.advance(300);
    assert.equal(flushes.length, 1);
    assert.deepEqual(
      flushes[0].map((e) => `${e.type}:${e.path}`).sort(),
      ['created:/w/a.ts', 'created:/w/b.ts'],
    );
  });

  it('flushes at maxWait even when events keep arriving', () => {
    const { clock, flushes, batcher } = setup({ delayMs: 300, maxWaitMs: 1000 });
    for (let i = 0; i < 20; i++) {
      batcher.push(`/w/f${i}.ts`, 'created');
      clock.advance(100);
    }
    assert.ok(flushes.length >= 1, 'expected at least one forced flush');
    assert.ok(flushes[0].length <= 11);
  });

  it('drops ignored paths', () => {
    const { clock, flushes, batcher } = setup();
    batcher.push('/w/node_modules/x/index.js', 'changed');
    clock.advance(1000);
    assert.equal(flushes.length, 0);
  });

  it('drops create+delete pairs entirely', () => {
    const { clock, flushes, batcher } = setup();
    batcher.push('/w/tmp.ts', 'created');
    batcher.push('/w/tmp.ts', 'deleted');
    clock.advance(1000);
    assert.equal(flushes.length, 0);
  });

  it('dispose cancels pending flushes', () => {
    const { clock, flushes, batcher } = setup();
    batcher.push('/w/a.ts', 'created');
    batcher.dispose();
    clock.advance(5000);
    assert.equal(flushes.length, 0);
    batcher.push('/w/b.ts', 'created');
    clock.advance(5000);
    assert.equal(flushes.length, 0);
  });

  it('flush() delivers immediately and empties the queue', () => {
    const { flushes, batcher } = setup();
    batcher.push('/w/a.ts', 'changed');
    batcher.flush();
    assert.equal(flushes.length, 1);
    assert.equal(batcher.pendingCount, 0);
    batcher.flush();
    assert.equal(flushes.length, 1);
  });
});

describe('isIgnoredFsPath', () => {
  const root = '/proj';
  it('accepts normal source paths', () => {
    assert.equal(isIgnoredFsPath('/proj/src/a.ts', root), false);
  });
  it('ignores ignored directories at any depth', () => {
    assert.equal(isIgnoredFsPath('/proj/node_modules/x.js', root), true);
    assert.equal(isIgnoredFsPath('/proj/src/.git/HEAD', root), true);
    assert.equal(isIgnoredFsPath('/proj/dist/out.js', root), true);
  });
  it('ignores paths outside the workspace and the root itself', () => {
    assert.equal(isIgnoredFsPath('/other/a.ts', root), true);
    assert.equal(isIgnoredFsPath('/proj-evil/a.ts', root), true);
    assert.equal(isIgnoredFsPath('/proj', root), true);
  });
  it('ignores editor temp / swap files', () => {
    assert.equal(isIgnoredFsPath('/proj/src/a.ts.swp', root), true);
    assert.equal(isIgnoredFsPath('/proj/src/a.ts~', root), true);
    assert.equal(isIgnoredFsPath('/proj/src/4913', root), true);
  });
  it('handles Windows-style separators', () => {
    assert.equal(isIgnoredFsPath('C:\\proj\\src\\a.ts', 'C:\\proj'), false);
    assert.equal(isIgnoredFsPath('C:\\proj\\node_modules\\a.js', 'C:\\proj'), true);
  });
});
