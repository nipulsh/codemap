/**
 * Runs tests/vscode in a real VS Code: builds the extension, bundles the
 * tests, copies a fixture workspace to a temp folder and launches VS Code
 * with only this extension enabled.
 *
 *   node tests/vscode/run.mjs
 */
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = join(repo, 'out', 'vscode-test');

execFileSync(process.execPath, [join(repo, 'esbuild.mjs')], { stdio: 'inherit', cwd: repo });
await esbuild.build({
  entryPoints: [join(repo, 'tests', 'vscode', 'index.ts'), join(repo, 'tests', 'vscode', 'graph-expand.e2e.ts'), join(repo, 'tests', 'vscode', 'summary.e2e.ts')],
  bundle: true,
  outdir: outDir,
  external: ['vscode', 'mocha'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'warning',
});

// Space in the path on purpose: real workspaces have them ("30 days streak/ClickStorm Leaderboard").
// CODEMAP_TEST_REUSE="<wsParent>|<userData>" relaunches on folders kept by an
// earlier CODEMAP_KEEP_TEST_DIRS run (same workspace storage = same SQLite index).
const reuse = process.env.CODEMAP_TEST_REUSE?.split('|');
const wsParent = reuse ? reuse[0] : mkdtempSync(join(tmpdir(), 'codemap-vscode-ws-'));
const workspace = join(wsParent, 'work space');
if (reuse) {
  // keep the workspace as it is
} else if (process.env.CODEMAP_TEST_WORKSPACE) {
  cpSync(process.env.CODEMAP_TEST_WORKSPACE, workspace, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.git|out|\.vscode-test|\.env[^\\/]*)([\\/]|$)/.test(src),
  });
} else {
  cpSync(join(repo, 'tests', 'fixtures', 'small-app'), workspace, { recursive: true });
}
const userData = reuse ? reuse[1] : mkdtempSync(join(tmpdir(), 'codemap-vscode-ud-'));

try {
  await runTests({
    version: process.env.CODEMAP_VSCODE_VERSION ?? '1.151.0',
    extensionDevelopmentPath: repo,
    extensionTestsPath: join(outDir, 'index.js'),
    extensionTestsEnv: { CODEMAP_TEST_USER_DATA: userData, CODEMAP_TEST_FILE: process.env.CODEMAP_TEST_FILE ?? '' },
    launchArgs: [workspace, '--disable-extensions', '--user-data-dir', userData, '--skip-welcome', '--skip-release-notes'],
  });
} finally {
  if (!process.env.CODEMAP_KEEP_TEST_DIRS) {
    rmSync(wsParent, { recursive: true, force: true });
    rmSync(userData, { recursive: true, force: true });
  } else {
    console.log('kept', { workspace, userData });
    console.log(`reuse with CODEMAP_TEST_REUSE="${wsParent}|${userData}"`);
  }
}
