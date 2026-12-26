/**
 * Mock worker that, like the real parse worker, is only useful after a slow
 * startup (loading TypeScript): it posts { type: 'ready' } after 150 ms and
 * answers parse requests after that.
 */
const { parentPort } = require('node:worker_threads');

const queued = [];
let ready = false;

function answer(msg) {
  const files = msg.type === 'parseFiles' ? msg.files : [msg.file];
  parentPort.postMessage({
    type: 'parseResult',
    id: msg.id,
    results: files.map((f) => ({
      filePath: f.absolutePath,
      imports: [],
      exports: [],
      symbols: [],
      dependencyPaths: [],
      dynamicImportPaths: [],
    })),
  });
}

setTimeout(() => {
  ready = true;
  parentPort.postMessage({ type: 'ready' });
  queued.splice(0).forEach(answer);
}, 150);

parentPort.on('message', (msg) => (ready ? answer(msg) : queued.push(msg)));
