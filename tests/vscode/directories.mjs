import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function testDirs(reuse) {
  if (reuse !== undefined) {
    const paths = reuse.split('|');
    if (paths.length !== 2 || !paths.every(p => isAbsolute(p) && statSync(p).isDirectory())) {
      throw new Error('Expected two existing absolute test directories');
    }
    return { wsParent: paths[0], userData: paths[1], cleanup() {} };
  }
  const wsParent = mkdtempSync(join(tmpdir(), 'codemap-vscode-ws-'));
  const userData = mkdtempSync(join(tmpdir(), 'codemap-vscode-ud-'));
  return { wsParent, userData, cleanup() {
    for (const dir of [wsParent, userData]) {
      rmSync(dir, { recursive: true, force: true });
    }
  } };
}
