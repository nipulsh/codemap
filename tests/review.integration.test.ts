import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveArchitecture, documentPath } from '../src/documentation/output.ts';
import { indexDirectory } from '../src/extension/rootIndex.ts';
import { finishesRouteRequest } from '../src/webview/routeLoading.ts';

it('rejects unsafe output names', () => {
  for (const name of ['../outside.md', 'a\\..\\x.md', '/absolute.md', 'C:\\x.md', 'src.ts', 'x:stream.md', '.git/x.md']) {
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
