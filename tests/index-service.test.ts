import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IndexService } from '../src/index/IndexService.ts';
import type { Declaration } from '../src/parser/extractDeclarations.ts';

const d = (qualifiedName: string, hash = 'h'): Declaration => ({
  name: qualifiedName, qualifiedName, kind: 'Function', parameters: [], line: 1, exported: true, hash,
});

describe('IndexService', () => {
  it('opens a database file under the given storage folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemap-svc-'));
    try {
      const svc = IndexService.open(join(dir, 'nested'));
      assert.equal(svc.available, true);
      svc.record('/ws/a.ts', 'c1', [d('a')]);
      assert.equal(svc.search('a')[0].qualifiedName, 'a');
      svc.close();
      assert.ok(existsSync(join(dir, 'nested', 'codemap-index.sqlite')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps recreated files when cleanup rechecks missing candidates', () => {
    const index = IndexService.open(undefined);
    try {
      const path = join(tmpdir(), 'codemap-missing', 'a.ts');
      index.record(path, 'old', [d('gone')]);
      index.record(fileURLToPath(import.meta.url), 'new', [d('kept')]);
      index.compact(new Set([path, fileURLToPath(import.meta.url)]));
      assert.equal(index.findInFile(path, 'gone'), undefined);
      assert.ok(index.findInFile(fileURLToPath(import.meta.url), 'kept'));
    } finally {
      index.close();
    }
  });

  it('without a storage folder it uses an in-memory index', () => {
    const svc = IndexService.open(undefined);
    assert.equal(svc.available, true);
    svc.close();
  });

  it('a disabled service is a safe no-op everywhere', () => {
    const svc = IndexService.disabled('node:sqlite missing');
    assert.equal(svc.available, false);
    assert.equal(svc.unavailableReason, 'node:sqlite missing');
    assert.doesNotThrow(() => svc.record('/ws/a.ts', 'c', [d('a')]));
    assert.deepEqual(svc.search('a'), []);
    assert.equal(svc.findInFile('/ws/a.ts', 'a'), undefined);
    assert.equal(svc.parseStore(), undefined);
    assert.deepEqual(svc.clean(() => true, () => undefined), {
      removedHistory: 0, removedMissingFiles: 0, removedRecords: 0, changedFiles: [],
    });
    assert.doesNotThrow(() => svc.close());
  });

  it('errors after opening are swallowed and reported once', () => {
    const errors: string[] = [];
    const svc = IndexService.open(undefined, { onError: (m) => errors.push(m) });
    // Break the database underneath the service (simulates disk/lock failure).
    (svc as unknown as { index: { close(): void } }).index.close();
    assert.doesNotThrow(() => svc.record('/ws/a.ts', 'c', [d('a')]));
    assert.deepEqual(svc.search('a'), []);
    assert.equal(errors.length, 1, 'reported once, not per call');
    assert.equal(svc.available, false);
  });

  it('record without declarations is ignored', () => {
    const svc = IndexService.open(undefined);
    svc.record('/ws/a.ts', 'c1', undefined);
    assert.equal(svc.getFile('/ws/a.ts'), undefined);
    svc.close();
  });

  it('clean removes history + missing files and lists files changed on disk (by mtime)', () => {
    const svc = IndexService.open(undefined);
    svc.record('/ws/a.ts', 'c1', [d('a', 'h1')], 10);
    svc.record('/ws/a.ts', 'c2', [d('a', 'h2')], 11);
    svc.record('/ws/b.ts', 'c1', [d('b')], 10);
    svc.record('/ws/gone.ts', 'c1', [d('g')], 10);
    const mtimes: Record<string, number> = { '/ws/a.ts': 11, '/ws/b.ts': 99 };
    const r = svc.clean((p) => p in mtimes, (p) => mtimes[p]);
    assert.equal(r.removedHistory, 1);
    assert.equal(r.removedMissingFiles, 1);
    assert.deepEqual(r.changedFiles, ['/ws/b.ts']);
    svc.close();
  });
});
