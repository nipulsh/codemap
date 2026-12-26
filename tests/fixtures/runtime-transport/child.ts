/**
 * Runs in a separate process in tests/runtime-transport-integration.test.ts.
 * Serves one request, flushes the CodeMap sink, prints a JSON result line.
 */
import type { AddressInfo } from 'node:net';
import { app, codemap } from './app.ts';

const server = app.listen(0, '127.0.0.1', async () => {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/orders/42`);
  await res.text();
  // trace-completed is emitted on 'finish'; give it a tick before flushing.
  await new Promise((r) => setTimeout(r, 20));
  await codemap.sink.close();
  server.close();
  process.stdout.write(
    JSON.stringify({
      status: res.status,
      connected: codemap.connected,
      stats: codemap.sink.getStats(),
    }),
  );
});
