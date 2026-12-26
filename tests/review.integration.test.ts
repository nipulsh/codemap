import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveArchitecture, documentPath } from '../src/documentation/output.ts';
import { indexDirectory } from '../src/extension/rootIndex.ts';
import { finishesRouteRequest } from '../src/webview/routeLoading.ts';

it('rejects unsafe output names', () => {
  for (const name of ['../outside.md', 'a\\..\\x.md', '/absolute.md', 'C:\\x.md', 'src.ts', 'x:stream.md', '.git/x.md',
    'CON.md', 'aux.md', 'lpt9.txt.md', 'docs/NuL.md', 'com¹.md', 'con .md', 'COM2/index.md', 'bad?.md']) {
    assert.throws(() => documentPath(tmpdir(), name), name);
  }
});

it('generates exclusively, preserves notes and refuses unrelated files and links', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codemap-doc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'arch.md');
  const save = (update = false) => saveArchitecture(root, 'arch.md', 'new', update);
  await assert.rejects(save(true));
  await saveArchitecture(root, 'arch.md', 'old', false);
  await assert.rejects(save());
  const initial = readFileSync(file, 'utf8');
  writeFileSync(file, 'intro\n' + initial + '\nnotes');
  await save(true);
  assert.equal(readFileSync(file, 'utf8'), 'intro\n' + initial.replace('old', 'new') + '\nnotes');
  writeFileSync(file, 'personal');
  await assert.rejects(save(true));
  assert.equal(readFileSync(file, 'utf8'), 'personal');
  symlinkSync(tmpdir(), join(root, 'link'), 'junction');
  await assert.rejects(saveArchitecture(root, 'link/escape.md', 'text', false));
});

it('preserves CRLF throughout a regenerated section', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codemap-crlf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'notes.md');
  await saveArchitecture(root, 'notes.md', 'old', false);
  const original = readFileSync(path, 'utf8').replace(/\r?\n/g, '\r\n');
  writeFileSync(path, original);
  await saveArchitecture(root, 'notes.md', 'abc\ndef\r\nghi', true);
  assert.equal(readFileSync(path, 'utf8'), original.replace('old', 'abc\r\ndef\r\nghi'));
});

it('excludes overlapping updates and releases the lock after errors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codemap-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (body: string, update = true) => saveArchitecture(root, 'arch.md', body, update);
  await save('original', false);
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => save('change ' + i)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results) {
    if (r.status === 'rejected') { assert.match(r.reason.message, /in progress/); }
  }
  await assert.rejects(save('<!-- codemap:end -->'));
  await save('final');
  assert.match(readFileSync(join(root, 'arch.md'), 'utf8'), /final/);
});

it('holds the output lock during analysis and detects outside edits', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codemap-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'arch.md');
  await saveArchitecture(root, 'arch.md', 'old', false);
  await assert.rejects(saveArchitecture(root, 'arch.md', async () => {
    await assert.rejects(saveArchitecture(root, 'arch.md', 'competitor', true), /in progress/);
    writeFileSync(file, 'outside edit');
    return 'generated';
  }, true), /changed during update/);
  assert.equal(readFileSync(file, 'utf8'), 'outside edit');
});

it('isolates roots and preserves single-folder storage', () => {
  assert.equal(indexDirectory('store', 'a', false), 'store');
  assert.notEqual(indexDirectory('store', 'a', true), indexDirectory('store', 'b', true));
  assert.equal(indexDirectory(undefined, 'a', true), undefined);
});

it('only route success or route failure clears loading', () => {
  assert.ok(finishesRouteRequest('routeTrace:data'));
  assert.ok(finishesRouteRequest('error', 'route-trace'));
  assert.ok(!finishesRouteRequest('error', 'parser'));
});
