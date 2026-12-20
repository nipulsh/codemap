import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SymbolIndex } from '../src/index/SymbolIndex.ts';
import type { Declaration } from '../src/parser/extractDeclarations.ts';

const F = '/ws/src/users.ts';

function decl(over: Partial<Declaration> & { qualifiedName: string }): Declaration {
  return {
    name: over.qualifiedName.split('.').pop()!,
    kind: 'Function',
    parameters: [],
    line: 1,
    exported: true,
    hash: 'h1',
    ...over,
  };
}

describe('SymbolIndex', () => {
  let index: SymbolIndex;
  let clock = 1000;

  beforeEach(() => {
    clock = 1000;
    index = SymbolIndex.open(':memory:', { now: () => clock++ });
  });
  afterEach(() => index.close());

  it('indexes declarations as active version-1 records with path-based identity', () => {
    const r = index.syncFile(F, 'c1', [decl({ qualifiedName: 'getUser', parameters: ['id'], line: 3 })]);
    assert.deepEqual(r, { added: 1, modified: 0, moved: 0, deleted: 0, skipped: false });
    const rec = index.findInFile(F, 'getUser')!;
    assert.equal(rec.status, 'active');
    assert.equal(rec.version, 1);
    assert.deepEqual(rec.parameters, ['id']);
    assert.equal(rec.filePath, F);
    assert.equal(rec.line, 3);
    assert.ok(rec.id);
    assert.ok(rec.updatedAt >= 1000);
  });

  it('same name in two files are two different symbols', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'getUser' })]);
    index.syncFile('/ws/src/admin.ts', 'c1', [decl({ qualifiedName: 'getUser' })]);
    assert.equal(index.search('getUser').length, 2);
  });

  it('a changed definition marks the old record stale and adds version 2 as active', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'getUser', hash: 'h1' })]);
    const r = index.syncFile(F, 'c2', [decl({ qualifiedName: 'getUser', hash: 'h2' })]);
    assert.equal(r.modified, 1);
    const hist = index.history(F, 'getUser');
    assert.deepEqual(hist.map((h) => [h.version, h.status, h.hash]), [[2, 'active', 'h2'], [1, 'stale', 'h1']]);
    assert.equal(index.search('getUser').length, 1, 'only the active version is searchable');
  });

  it('a line move with the same definition updates in place (no new version)', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'getUser', line: 3 })]);
    const r = index.syncFile(F, 'c2', [decl({ qualifiedName: 'getUser', line: 10 })]);
    assert.equal(r.moved, 1);
    assert.equal(r.modified, 0);
    const hist = index.history(F, 'getUser');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].line, 10);
    assert.equal(hist[0].version, 1);
  });

  it('a removed definition is marked deleted, kept for history, excluded from lookups', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' }), decl({ qualifiedName: 'b' })]);
    const r = index.syncFile(F, 'c2', [decl({ qualifiedName: 'a' })]);
    assert.equal(r.deleted, 1);
    assert.equal(index.findInFile(F, 'b'), undefined);
    assert.deepEqual(index.history(F, 'b').map((h) => h.status), ['deleted']);
    assert.equal(index.search('b').some((s) => s.qualifiedName === 'b'), false);
  });

  it('a re-added definition continues the version sequence', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })]);
    index.syncFile(F, 'c2', []);
    index.syncFile(F, 'c3', [decl({ qualifiedName: 'a', hash: 'h9' })]);
    assert.equal(index.findInFile(F, 'a')!.version, 2);
  });

  it('a skipped sync still records the new mtime (touch without edit)', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })], 10);
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })], 20);
    assert.equal(index.getFile(F)?.mtimeMs, 20);
  });

  it('the same content hash is a no-op', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })]);
    const r = index.syncFile(F, 'c1', [decl({ qualifiedName: 'a', hash: 'different' })]);
    assert.equal(r.skipped, true);
    assert.equal(index.findInFile(F, 'a')!.hash, 'h1');
  });

  it('caps history at maxVersions per symbol, dropping the oldest', () => {
    index.close();
    index = SymbolIndex.open(':memory:', { maxVersions: 3 });
    for (let i = 1; i <= 6; i++) {
      index.syncFile(F, `c${i}`, [decl({ qualifiedName: 'a', hash: `h${i}` })]);
    }
    assert.deepEqual(index.history(F, 'a').map((h) => h.version), [6, 5, 4]);
  });

  it('kind is part of identity (interface + class merging)', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'User', kind: 'Interface' }), decl({ qualifiedName: 'User', kind: 'Class' })]);
    assert.equal(index.search('User').length, 2);
    assert.equal(index.findInFile(F, 'User', 'Interface')!.kind, 'Interface');
  });

  it('duplicate declarations in one sync do not violate the one-active rule', () => {
    assert.doesNotThrow(() =>
      index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' }), decl({ qualifiedName: 'a', line: 9 })]),
    );
    assert.equal(index.history(F, 'a').length, 1);
  });

  it('markPathDeleted deletes a file or a whole folder subtree', () => {
    index.syncFile('/ws/src/a/x.ts', 'c', [decl({ qualifiedName: 'x' })]);
    index.syncFile('/ws/src/a/sub/y.ts', 'c', [decl({ qualifiedName: 'y' })]);
    index.syncFile('/ws/src/ab.ts', 'c', [decl({ qualifiedName: 'z' })]);
    assert.equal(index.markPathDeleted('/ws/src/a'), 2);
    assert.equal(index.findInFile('/ws/src/ab.ts', 'z')?.status, 'active', 'sibling with shared prefix untouched');
    assert.equal(index.getFile('/ws/src/a/x.ts'), undefined);
  });

  describe('search', () => {
    beforeEach(() => {
      index.syncFile(F, 'c1', [
        decl({ qualifiedName: 'getUser' }),
        decl({ qualifiedName: 'getUserById' }),
        decl({ qualifiedName: 'forgetUser' }),
        decl({ qualifiedName: 'UserService', kind: 'Class' }),
        decl({ qualifiedName: 'UserService.save', kind: 'Method' }),
        decl({ qualifiedName: 'pct_100%', kind: 'Variable' }),
      ]);
    });

    it('ranks exact, then prefix, then substring; case-insensitive', () => {
      assert.deepEqual(
        index.search('getuser').map((r) => r.qualifiedName),
        ['getUser', 'getUserById', 'forgetUser'],
      );
    });

    it('matches qualified names (Class.method)', () => {
      assert.deepEqual(index.search('UserService.sa').map((r) => r.qualifiedName), ['UserService.save']);
    });

    it('treats % _ and quotes literally', () => {
      assert.deepEqual(index.search('00%').map((r) => r.qualifiedName), ['pct_100%']);
      assert.deepEqual(index.search('t_1').map((r) => r.qualifiedName), ['pct_100%']);
      assert.deepEqual(index.search('"x" OR 1'), [], 'FTS syntax is not interpreted');
    });

    it('1-2 character queries match name prefixes', () => {
      assert.deepEqual(index.search('ge').map((r) => r.qualifiedName), ['getUser', 'getUserById']);
      assert.deepEqual(index.search('%'), [], 'no prefix starts with %');
    });

    it('the substring index follows versions, deletes and clean', () => {
      index.syncFile(F, 'c2', [decl({ qualifiedName: 'getUser', hash: 'changed' })]);
      assert.deepEqual(index.search('getUser').map((r) => r.qualifiedName), ['getUser']);
      index.clean(() => true);
      assert.deepEqual(index.search('forget'), []);
      assert.deepEqual(index.search('getUser').map((r) => r.version), [2]);
    });

    it('filters by kind, honours limit, ignores blank queries', () => {
      assert.deepEqual(index.search('user', { kinds: ['Method'] }).map((r) => r.qualifiedName), ['UserService.save']);
      assert.equal(index.search('user', { limit: 2 }).length, 2);
      assert.deepEqual(index.search('   '), []);
    });
  });

  it('without FTS5 the scan fallback gives the same answers', () => {
    const plain = SymbolIndex.open(':memory:', { fts: false });
    try {
      plain.syncFile(F, 'c1', [decl({ qualifiedName: 'getUser' }), decl({ qualifiedName: 'forgetUser' }), decl({ qualifiedName: 'S.save', kind: 'Method' })]);
      assert.deepEqual(plain.search('getuser').map((r) => r.qualifiedName), ['getUser', 'forgetUser']);
      assert.deepEqual(plain.search('S.sa').map((r) => r.qualifiedName), ['S.save']);
    } finally {
      plain.close();
    }
  });

  describe('clean', () => {
    it('removes stale and deleted history, keeps every active record', () => {
      index.syncFile(F, 'c1', [decl({ qualifiedName: 'a', hash: 'h1' }), decl({ qualifiedName: 'b' })]);
      index.syncFile(F, 'c2', [decl({ qualifiedName: 'a', hash: 'h2' }), decl({ qualifiedName: 'c' })]);
      const r = index.clean(() => true);
      assert.equal(r.removedHistory, 2, 'a@v1 stale + b deleted');
      assert.equal(r.removedMissingFiles, 0);
      assert.deepEqual(index.history(F, 'a').map((h) => h.version), [2]);
      assert.ok(index.findInFile(F, 'c'));
    });

    it('removes records of files that no longer exist', () => {
      index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })]);
      index.syncFile('/ws/gone.ts', 'c1', [decl({ qualifiedName: 'g' })]);
      const r = index.clean((p) => p !== '/ws/gone.ts');
      assert.equal(r.removedMissingFiles, 1);
      assert.equal(r.removedRecords, 1);
      assert.equal(index.findInFile('/ws/gone.ts', 'g'), undefined);
      assert.ok(index.findInFile(F, 'a'));
    });

    it('lists indexed files with their hash and mtime (for change checks)', () => {
      index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })], 50);
      assert.deepEqual(index.indexedFiles(), [{ path: F, symbolsHash: 'c1', mtimeMs: 50 }]);
    });
  });

  describe('parse cache (files table)', () => {
    it('stores, reads back, invalidates and clears parse entries', () => {
      index.putParse(F, 'c1', 123, { any: 'json', n: [1, 2] });
      assert.deepEqual(index.getParse(F), { contentHash: 'c1', mtimeMs: 123, data: { any: 'json', n: [1, 2] } });
      index.invalidateParse(F);
      assert.equal(index.getParse(F), undefined);
      index.putParse(F, 'c1', 1, {});
      index.clearParseCache();
      assert.equal(index.getParse(F), undefined);
    });

    it('a corrupt parse row reads as a miss and is dropped', () => {
      index.putParse(F, 'c1', 1, {});
      index.unsafeExec(`UPDATE files SET parse_json = '{not json' WHERE path = '${F}'`);
      assert.equal(index.getParse(F), undefined);
      assert.equal(index.getParse(F), undefined);
    });

    it('invalidating the parse cache keeps symbol records', () => {
      index.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })]);
      index.putParse(F, 'c1', 1, {});
      index.invalidateParse(F);
      assert.ok(index.findInFile(F, 'a'));
    });
  });

  it('callees are cached per record version', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a', hash: 'h1' })]);
    const v1 = index.findInFile(F, 'a')!;
    index.setCallees(v1.id, [{ name: 'b', local: true }]);
    assert.deepEqual(index.getCallees(v1.id), [{ name: 'b', local: true }]);
    index.syncFile(F, 'c2', [decl({ qualifiedName: 'a', hash: 'h2' })]);
    const v2 = index.findInFile(F, 'a')!;
    assert.equal(index.getCallees(v2.id), undefined, 'new version has no cached callees');
  });

  it('stats count files and records by status', () => {
    index.syncFile(F, 'c1', [decl({ qualifiedName: 'a', hash: 'h1' })]);
    index.syncFile(F, 'c2', [decl({ qualifiedName: 'a', hash: 'h2' })]);
    assert.deepEqual(index.stats(), { files: 1, active: 1, stale: 1, deleted: 0 });
  });

  it('persists across reopen of the same database file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemap-idx-'));
    const dbPath = join(dir, 'index.sqlite');
    try {
      const a = SymbolIndex.open(dbPath);
      a.syncFile(F, 'c1', [decl({ qualifiedName: 'persisted' })]);
      a.close();
      const b = SymbolIndex.open(dbPath);
      assert.ok(b.findInFile(F, 'persisted'));
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a corrupt database file is moved aside and a fresh one created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemap-idx-'));
    const dbPath = join(dir, 'index.sqlite');
    try {
      writeFileSync(dbPath, 'this is not a sqlite database at all, just garbage bytes'.repeat(100));
      const idx = SymbolIndex.open(dbPath);
      idx.syncFile(F, 'c1', [decl({ qualifiedName: 'a' })]);
      assert.ok(idx.findInFile(F, 'a'));
      idx.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
