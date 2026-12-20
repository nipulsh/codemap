/** Mocha entry loaded by @vscode/test-electron inside the extension host. */
import Mocha from 'mocha';
import { join } from 'node:path';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'tdd', color: false, timeout: 120_000 });
  mocha.addFile(join(__dirname, 'graph-expand.e2e.js'));
  mocha.addFile(join(__dirname, 'summary.e2e.js'));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} VS Code test(s) failed`)) : resolve()));
  });
}
