/**
 * Mock worker: handles each message synchronously (like the real parse worker,
 * which blocks while parsing) and stamps every result with the order in which
 * the worker processed it, so tests can check queue priority.
 */
const { parentPort } = require('node:worker_threads');

let seq = 0;

function busyWait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // block, like a synchronous TypeScript parse
  }
}

parentPort.on('message', (msg) => {
  const order = seq++;
  busyWait(40);

  if (msg.type === 'parseFiles' || msg.type === 'parseFile') {
    const files = msg.type === 'parseFiles' ? msg.files : [msg.file];
    parentPort.postMessage({
      type: 'parseResult',
      id: msg.id,
      results: files.map((f) => ({
        filePath: `${f.absolutePath}#${order}`,
        imports: [],
        exports: [],
        symbols: [],
        dependencyPaths: [],
        dynamicImportPaths: [],
      })),
    });
    return;
  }

  if (msg.type === 'parseSymbols') {
    parentPort.postMessage({
      type: 'parseSymbolsResult',
      id: msg.id,
      result: {
        filePath: `${msg.file.absolutePath}#${order}`,
        symbols: [
          { name: 'fromWorker', kind: 'Function', line: 1, exported: true, start: 0, end: 1 },
        ],
      },
    });
    return;
  }

  parentPort.postMessage({ type: 'error', id: msg.id, message: 'unknown message type' });
});
