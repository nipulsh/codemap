/** Mocha entry loaded by @vscode/test-electron inside the extension host. */
import Mocha from 'mocha';
import { join } from 'node:path';

export function run(): Promise<void> {
  // Electron drops empty environment values on Windows. Restore only those
  // known to have been empty before launch so Git can parse its config.
  for (const key of JSON.parse(process.env.CODEMAP_EMPTY_GIT_VALUES ?? '[]')) {
    if (/^GIT_CONFIG_VALUE_\d+$/.test(key)) {
      process.env[key] ??= '';
    }
  }
  const mocha = new Mocha({ ui: 'tdd', color: false, timeout: 120_000 });
  mocha.addFile(join(__dirname, 'graph-expand.e2e.js'));
  mocha.addFile(join(__dirname, 'summary.e2e.js'));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} VS Code test(s) failed`)) : resolve()));
  });
}
