import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanSummary,
  coverageText,
  kindBadge,
  moveSelection,
  resultLabel,
  shouldQueryIndex,
} from '../src/webview/symbolSearch.ts';
import { safeParseExtensionToWebview, safeParseWebviewToExtension } from '../shared/messages.ts';

const result = (over: Record<string, unknown> = {}) => ({
  key: '/ws/a.ts#Function:getUser',
  name: 'getUser',
  qualifiedName: 'getUser',
  kind: 'Function',
  parameters: ['id', 'opts?'],
  filePath: '/ws/a.ts',
  relativePath: 'a.ts',
  line: 3,
  exported: true,
  ...over,
});

describe('symbol search helpers', () => {
  it('labels callables with their parameters, others by name', () => {
    assert.equal(resultLabel(result()), 'getUser(id, opts?)');
    assert.equal(resultLabel(result({ kind: 'Method', qualifiedName: 'S.save', parameters: [] })), 'S.save()');
    assert.equal(resultLabel(result({ kind: 'Class', qualifiedName: 'Store', parameters: [] })), 'Store');
  });

  it('long parameter lists are shortened', () => {
    const label = resultLabel(result({ parameters: Array.from({ length: 12 }, (_, i) => `p${i}`) }));
    assert.ok(label.length < 60, label);
    assert.ok(label.endsWith('…)'));
  });

  it('kind badges are one or two letters and distinct for common kinds', () => {
    const kinds = ['Function', 'Component', 'Class', 'Method', 'Interface', 'Enum', 'Object', 'TypeAlias', 'Variable'];
    const badges = kinds.map(kindBadge);
    assert.equal(new Set(badges).size, kinds.length);
    assert.ok(badges.every((b) => b.length >= 1 && b.length <= 2));
    assert.equal(kindBadge('SomethingNew'), '?');
  });

  it('keyboard selection wraps and handles empty lists', () => {
    assert.equal(moveSelection(-1, 1, 3), 0);
    assert.equal(moveSelection(2, 1, 3), 0);
    assert.equal(moveSelection(0, -1, 3), 2);
    assert.equal(moveSelection(0, 1, 0), -1);
  });

  it('only queries the index for non-blank input up to 200 chars', () => {
    assert.equal(shouldQueryIndex(''), false);
    assert.equal(shouldQueryIndex('   '), false);
    assert.equal(shouldQueryIndex('g'), true);
    assert.equal(shouldQueryIndex('x'.repeat(201)), false);
  });

  it('coverage text for each state', () => {
    assert.equal(coverageText({ available: false, reason: 'no sqlite', indexed: 0, total: 0, running: false }), 'Symbol index unavailable: no sqlite');
    assert.equal(coverageText({ available: true, indexed: 40, total: 100, running: true }), 'Indexing… 40 of 100 files');
    assert.equal(coverageText({ available: true, indexed: 100, total: 100, running: false }), '100 files indexed');
    assert.equal(coverageText(null), '');
  });

  it('clean summary', () => {
    assert.equal(
      cleanSummary({ removedHistory: 12, removedMissingFiles: 2, removedRecords: 5, reindexQueued: 3 }),
      'Index cleaned: 12 old versions and 2 deleted files removed · re-indexing 3 changed files',
    );
    assert.equal(cleanSummary({ removedHistory: 0, removedMissingFiles: 0, removedRecords: 0, reindexQueued: 0 }), 'Index already clean');
  });
});

describe('index wire messages', () => {
  it('accepts valid host → webview messages', () => {
    for (const msg of [
      { type: 'index:status', payload: { available: true, indexed: 1, total: 2, running: true } },
      { type: 'index:results', payload: { query: 'get', results: [result()] } },
      { type: 'index:cleaned', payload: { removedHistory: 1, removedMissingFiles: 0, removedRecords: 0, reindexQueued: 0 } },
      { type: 'graph:focus', payload: { nodeId: 'x' } },
    ]) {
      assert.ok(safeParseExtensionToWebview(msg).success, msg.type);
    }
  });

  it('accepts valid webview → host messages and rejects abuse', () => {
    assert.ok(safeParseWebviewToExtension({ type: 'index:search', payload: { query: 'get' } }).success);
    assert.ok(safeParseWebviewToExtension({ type: 'index:clean' }).success);
    assert.ok(safeParseWebviewToExtension({
      type: 'symbol:reveal',
      payload: { filePath: '/ws/a.ts', qualifiedName: 'getUser', kind: 'Function', line: 3 },
    }).success);
    assert.equal(safeParseWebviewToExtension({ type: 'index:search', payload: { query: 'x'.repeat(201) } }).success, false);
    assert.equal(safeParseWebviewToExtension({ type: 'symbol:reveal', payload: { filePath: 5 } }).success, false);
  });
});
