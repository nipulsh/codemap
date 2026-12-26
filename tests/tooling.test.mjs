import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context } from 'esbuild';
import { testDirs } from './vscode/directories.mjs';
import { parserVersionPlugin } from '../parser-version.mjs';

it('cleanup only removes temporary directories created by this run', t => {
  const owned = testDirs();
  t.after(() => owned.cleanup());
  const reused = testDirs(owned.wsParent + '|' + owned.userData);
  reused.cleanup();
  assert.ok(existsSync(owned.wsParent) && existsSync(owned.userData));
  assert.throws(() => testDirs('relative|'));
  owned.cleanup();
  assert.ok(!existsSync(owned.wsParent) && !existsSync(owned.userData));
});

it('recomputes the embedded parser hash on rebuild', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'parser-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, 'version.ts');
  writeFileSync(entry, 'console.log(__CODEMAP_PARSER_HASH__)');
  const ctx = await context({ entryPoints: [entry], bundle: true, write: false, plugins: [parserVersionPlugin(dir)] });
  try {
    const before = await ctx.rebuild();
    writeFileSync(join(dir, 'parse.ts'), 'export const changed = true');
    assert.notEqual(before.outputFiles[0].text, (await ctx.rebuild()).outputFiles[0].text);
  } finally {
    await ctx.dispose();
  }
});
