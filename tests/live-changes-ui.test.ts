import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChangeMarkClasses,
  applyGitStatusClasses,
  gitLegendItems,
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

describe('applyGitStatusClasses', () => {
  const node = (id: string, kind: string, filePath?: string, className?: string, expanded?: boolean) => ({
    id,
    className,
    position: { x: 0, y: 0 },
    data: { kind, filePath, ...(expanded === undefined ? {} : { expanded }) },
  });
  const files = [
    { path: 'd:/ws/src/new.ts', status: 'untracked' as const },
    { path: 'D:/WS/src/old.ts', status: 'modified' as const },
  ];

  it('files get a solid status border class; an open folder whose changes are on the graph gets none', () => {
    const out = applyGitStatusClasses(
      [
        node('f1', 'File', 'd:/ws/src/new.ts'),
        node('f2', 'File', 'd:/ws/src/old.ts', 'cm-change-modified'),
        node('d', 'Folder', 'd:/ws/src', undefined, true),
        node('w', 'Workspace', 'd:/ws'),
        node('s', 'Function', 'd:/ws/src/new.ts'),
        node('clean', 'File', 'd:/ws/src/clean.ts'),
      ],
      files,
      'd:/ws',
    );
    const cls = new Map(out.map((n) => [n.id, n.className]));
    assert.equal(cls.get('f1'), 'cm-git cm-git-untracked');
    assert.equal(cls.get('f2'), 'cm-change-modified cm-git cm-git-modified', 'keeps the live mark class');
    assert.equal(cls.get('d'), undefined, 'open folder: the files show the colour');
    assert.equal(cls.get('w'), undefined, 'workspace root is not decorated');
    assert.equal(cls.get('s'), undefined, 'symbols are not decorated (their file is)');
    assert.equal(cls.get('clean'), undefined);
  });

  it('closing the folder moves the colour back onto it (dashed, strongest status)', () => {
    const out = applyGitStatusClasses([node('d', 'Folder', 'd:/ws/src', undefined, false), node('w', 'Workspace', 'd:/ws', undefined, true)], files, 'd:/ws');
    assert.equal(out[0]!.className, 'cm-git cm-git-dir cm-git-modified');
    assert.equal(out[1]!.className, undefined);
  });

  it('an import target on the graph keeps its own colour while its folder is closed (both coloured)', () => {
    const out = applyGitStatusClasses(
      [node('d', 'Folder', 'd:/ws/src', undefined, false), node('f1', 'File', 'd:/ws/src/new.ts')],
      files,
      'd:/ws',
    );
    assert.deepEqual(out.map((n) => n.className), ['cm-git cm-git-dir cm-git-modified', 'cm-git cm-git-untracked']);
  });

  it('returns the same array when there is nothing to decorate', () => {
    const nodes = [node('a', 'File', 'd:/ws/a.ts')];
    assert.equal(applyGitStatusClasses(nodes, [], 'd:/ws'), nodes);
  });
});

describe('gitLegendItems', () => {
  it('lists each status present once, in a fixed order, with a label', () => {
    const items = gitLegendItems([
      { path: 'a', status: 'modified' },
      { path: 'b', status: 'untracked' },
      { path: 'c', status: 'modified' },
      { path: 'd', status: 'conflicted' },
    ]);
    assert.deepEqual(items, [
      { status: 'untracked', label: 'new (untracked)' },
      { status: 'modified', label: 'modified' },
      { status: 'conflicted', label: 'conflict' },
    ]);
    assert.deepEqual(gitLegendItems([]), []);
  });
});
