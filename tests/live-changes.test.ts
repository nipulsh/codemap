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
  folderGitStatuses,
  gitKey,
  GitStatusPayloadSchema,
  MAX_GIT_FILES,
} from '../shared/liveChanges.ts';
import { GIT_WATCH_GLOB, parseDiffRanges, parseGitPorcelain, toWorkspaceFiles } from '../src/explorer/gitStatus.ts';
import { posix } from 'node:path';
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

describe('git status: porcelain parsing', () => {
  const z = (...entries: string[]) => entries.join('\0') + '\0';

  it('maps every XY code to one status', () => {
    const out = z(
      '?? new.ts',
      ' M src/a.ts',
      'M  src/b.ts',
      'A  src/c.ts',
      'AM src/d.ts',
      'MM src/both.ts',
      ' D gone.ts',
      'D  staged-gone.ts',
      'UU conflict.ts',
      'AA both-added.ts',
      '!! ignored.log',
      ' T type-change.ts',
    );
    const byPath = new Map(parseGitPorcelain(out).map((e) => [e.path, e.status]));
    assert.equal(byPath.get('new.ts'), 'untracked');
    assert.equal(byPath.get('src/a.ts'), 'modified');
    assert.equal(byPath.get('src/b.ts'), 'staged');
    assert.equal(byPath.get('src/c.ts'), 'added');
    assert.equal(byPath.get('src/d.ts'), 'added');
    assert.equal(byPath.get('src/both.ts'), 'modified');
    assert.equal(byPath.get('gone.ts'), 'deleted');
    assert.equal(byPath.get('staged-gone.ts'), 'deleted');
    assert.equal(byPath.get('conflict.ts'), 'conflicted');
    assert.equal(byPath.get('both-added.ts'), 'conflicted');
    assert.equal(byPath.get('type-change.ts'), 'modified');
    assert.equal(byPath.has('ignored.log'), false, 'ignored files are not reported');
  });

  it('renames: the new path is renamed, the old path is not listed', () => {
    const entries = parseGitPorcelain(z('R  src/new-name.ts', 'src/old-name.ts', '?? after.ts'));
    assert.deepEqual(entries, [
      { path: 'src/new-name.ts', status: 'renamed', origPath: 'src/old-name.ts' },
      { path: 'after.ts', status: 'untracked' },
    ]);
  });

  it('keeps spaces and unicode in names (no quoting with -z)', () => {
    const [e] = parseGitPorcelain(z('?? docs/my notes ✓.md'));
    assert.equal(e!.path, 'docs/my notes ✓.md');
  });

  it('ignores garbage and empty output', () => {
    assert.deepEqual(parseGitPorcelain(''), []);
    assert.deepEqual(parseGitPorcelain('x\0??\0'), []);
  });
});

describe('git status: workspace paths', () => {
  const entries = [
    { path: 'app/src/a.ts', status: 'modified' as const },
    { path: 'app/node_modules/x/index.js', status: 'untracked' as const },
    { path: 'other/b.ts', status: 'untracked' as const },
    { path: 'app/new.ts', status: 'untracked' as const },
  ];

  it('workspace = repo root: absolute paths under the workspace', () => {
    const files = toWorkspaceFiles([{ path: 'src/a.ts', status: 'modified' }], '', 'd:/ws');
    assert.deepEqual(files.files, [{ path: 'd:/ws/src/a.ts', status: 'modified' }]);
  });

  it('workspace inside the repo: keeps its own files, drops the rest and ignored folders', () => {
    const { files, truncated } = toWorkspaceFiles(entries, 'app', 'd:/repo/app');
    assert.deepEqual(files, [
      { path: 'd:/repo/app/src/a.ts', status: 'modified' },
      { path: 'd:/repo/app/new.ts', status: 'untracked' },
    ]);
    assert.equal(truncated, false);
  });

  it('caps the list so a repo with no .gitignore cannot flood the webview', () => {
    const many = Array.from({ length: MAX_GIT_FILES + 10 }, (_, i) => ({ path: `f${i}.ts`, status: 'untracked' as const }));
    const { files, truncated } = toWorkspaceFiles(many, '', 'd:/ws');
    assert.equal(files.length, MAX_GIT_FILES);
    assert.equal(truncated, true);
  });

  it('git:status payload schema accepts the list and rejects unknown statuses', () => {
    assert.ok(GitStatusPayloadSchema.safeParse({ available: true, files: [{ path: 'd:/ws/a.ts', status: 'untracked' }] }).success);
    assert.equal(GitStatusPayloadSchema.safeParse({ available: true, files: [{ path: 'a', status: 'weird' }] }).success, false);
  });
});

describe('git status: keys and folders', () => {
  it('gitKey ignores drive-letter and Windows path case, keeps POSIX case', () => {
    assert.equal(gitKey('D:/Projects/App/a.ts'), gitKey('d:/projects/app/a.ts'));
    assert.equal(gitKey('D:\\Projects\\a.ts'), gitKey('d:/projects/a.ts'));
    assert.notEqual(gitKey('/home/u/A.ts'), gitKey('/home/u/a.ts'));
  });

  const FILES = [
    { path: 'd:/ws/src/ui/new.tsx', status: 'untracked' as const },
    { path: 'd:/ws/src/api/a.ts', status: 'modified' as const },
    { path: 'd:/ws/src/api/deep/c.ts', status: 'conflicted' as const },
    { path: 'd:/ws/docs/readme.md', status: 'added' as const },
  ];
  const view = (shown: string[], expanded: string[]) => ({
    shown: new Set(shown.map(gitKey)),
    expanded: new Set(expanded.map(gitKey)),
  });

  it('collapsed folders take the strongest status of anything below them; the workspace root gets none', () => {
    // Every folder on the graph and closed: each one shows what is inside it.
    const all = ['d:/ws/src', 'd:/ws/src/ui', 'd:/ws/src/api', 'd:/ws/src/api/deep', 'd:/ws/docs'];
    const folders = folderGitStatuses(FILES, 'd:/ws', view(all, []));
    assert.equal(folders.get(gitKey('d:/ws/src/ui')), 'untracked');
    assert.equal(folders.get(gitKey('d:/ws/src/api/deep')), 'conflicted');
    assert.equal(folders.get(gitKey('d:/ws/src/api')), 'conflicted');
    assert.equal(folders.get(gitKey('d:/ws/src')), 'conflicted');
    assert.equal(folders.get(gitKey('d:/ws/docs')), 'added');
    assert.equal(folders.has(gitKey('d:/ws')), false);
  });

  it('like VS Code errors: opening a folder moves its colour to what is inside', () => {
    // src open, showing ui (closed) and api (open, showing a.ts and deep (closed)).
    const folders = folderGitStatuses(
      FILES,
      'd:/ws',
      view(['d:/ws/src', 'd:/ws/src/ui', 'd:/ws/src/api', 'd:/ws/src/api/a.ts', 'd:/ws/src/api/deep', 'd:/ws/docs'], ['d:/ws/src', 'd:/ws/src/api']),
    );
    assert.equal(folders.has(gitKey('d:/ws/src')), false, 'open: its children carry the colour');
    assert.equal(folders.has(gitKey('d:/ws/src/api')), false, 'open: a.ts and deep carry it');
    assert.equal(folders.get(gitKey('d:/ws/src/ui')), 'untracked', 'closed');
    assert.equal(folders.get(gitKey('d:/ws/src/api/deep')), 'conflicted', 'closed');
    assert.equal(folders.get(gitKey('d:/ws/docs')), 'added', 'closed');
  });

  it('an open folder keeps the colour of a change the graph does not show (hidden file / folder)', () => {
    const files = [
      { path: 'd:/ws/src/tsconfig.json', status: 'modified' as const }, // never a graph node
      { path: 'd:/ws/lib/types.d.ts', status: 'untracked' as const }, // generated: hidden
      { path: 'd:/ws/lib/shown.ts', status: 'staged' as const },
      { path: 'd:/ws/root.json', status: 'modified' as const },
    ];
    const folders = folderGitStatuses(files, 'd:/ws', view(['d:/ws/src', 'd:/ws/lib', 'd:/ws/lib/shown.ts'], ['d:/ws/src', 'd:/ws/lib']));
    assert.equal(folders.get(gitKey('d:/ws/src')), 'modified');
    assert.equal(folders.get(gitKey('d:/ws/lib')), 'untracked', 'only the hidden file counts for an open folder');
    assert.equal(folders.has(gitKey('d:/ws')), false, 'the root never');
  });

  it('folders not on the graph get nothing (their visible ancestor carries it)', () => {
    const folders = folderGitStatuses(FILES, 'd:/ws', view(['d:/ws/src'], []));
    assert.deepEqual([...folders.keys()], [gitKey('d:/ws/src')]);
    assert.equal(folders.get(gitKey('d:/ws/src')), 'conflicted');
  });
});

describe('git diff -U0: changed line ranges (new side)', () => {
  it('reads hunk headers; pure deletions mark the line they follow', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -3,2 +3,4 @@ export function f() {',
      '-x',
      '+y',
      '@@ -10 +12 @@',
      '@@ -20,3 +21,0 @@',
      '@@ -0,0 +1,2 @@',
    ].join('\n');
    assert.deepEqual(parseDiffRanges(diff), [
      [3, 6],
      [12, 12],
      [21, 21],
      [1, 2],
    ]);
    assert.deepEqual(parseDiffRanges(''), []);
  });
});

describe('GIT_WATCH_GLOB: files a commit, checkout, merge or stage always touches', () => {
  it('matches the index, HEAD, the reflog and branch refs; not objects or worktree files', () => {
    const hit = (p: string) => posix.matchesGlob(p, GIT_WATCH_GLOB);
    for (const p of ['.git/index', '.git/HEAD', '.git/MERGE_HEAD', '.git/logs/HEAD', '.git/refs/heads/main', '.git/refs/heads/feat/x', '.git/packed-refs']) {
      assert.ok(hit(p), p);
    }
    for (const p of ['.git/objects/ab/cdef', '.git/index.lock', 'src/a.ts', '.git/logs/refs/heads/main']) {
      assert.equal(hit(p), false, p);
    }
  });
});

