import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHttpTraceSink } from '../src/runtime/transport/HttpTraceSink.ts';
import type { RuntimeTraceEvent } from '../src/runtime/types.ts';

function ev(i: number): RuntimeTraceEvent {
  return { type: 'trace-started', traceId: `trace:${i}`, startedAt: i };
}

function recordingSend() {
  const batches: RuntimeTraceEvent[][] = [];
  return {
    batches,
    send: async (events: RuntimeTraceEvent[]) => {
      batches.push(events);
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BASE = { endpoint: 'http://127.0.0.1:1/v1/events', token: 't'.repeat(64) };

describe('HttpTraceSink batching', () => {
  it('queues events until flush and sends them in order', async () => {
    const rec = recordingSend();
    const sink = createHttpTraceSink({ ...BASE, send: rec.send, flushIntervalMs: 60_000 });
    sink.ingest(ev(1));
    sink.ingest(ev(2));
    assert.equal(rec.batches.length, 0);
    await sink.flush();
    assert.deepEqual(rec.batches, [[ev(1), ev(2)]]);
    assert.equal(sink.getStats().sent, 2);
    await sink.close();
  });

  it('splits into batches of maxBatchSize', async () => {
    const rec = recordingSend();
    const sink = createHttpTraceSink({
      ...BASE,
      send: rec.send,
      flushIntervalMs: 60_000,
      maxBatchSize: 2,
    });
    for (let i = 0; i < 5; i++) {
      sink.ingest(ev(i));
    }
    await sink.flush();
    assert.deepEqual(
      rec.batches.map((b) => b.length),
      [2, 2, 1],
    );
    await sink.close();
  });

  it('flushes automatically on the interval', async () => {
    const rec = recordingSend();
    const sink = createHttpTraceSink({ ...BASE, send: rec.send, flushIntervalMs: 20 });
    sink.ingest(ev(1));
    await sleep(80);
    assert.equal(rec.batches.length, 1);
    await sink.close();
  });

  it('flushes early once a full batch is queued', async () => {
    const rec = recordingSend();
    const sink = createHttpTraceSink({
      ...BASE,
      send: rec.send,
      flushIntervalMs: 60_000,
      maxBatchSize: 3,
    });
    for (let i = 0; i < 3; i++) {
      sink.ingest(ev(i));
    }
    await sleep(10);
    assert.equal(rec.batches.length, 1);
    await sink.close();
  });

  it('never sends a batch concurrently with another', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const sink = createHttpTraceSink({
      ...BASE,
      flushIntervalMs: 60_000,
      maxBatchSize: 1,
      send: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(5);
        inFlight--;
      },
    });
    for (let i = 0; i < 4; i++) {
      sink.ingest(ev(i));
    }
    await Promise.all([sink.flush(), sink.flush()]);
    assert.equal(maxInFlight, 1);
    assert.equal(sink.getStats().sent, 4);
    await sink.close();
  });
});

describe('HttpTraceSink failure handling', () => {
  it('never throws from ingest, counts failed batches as dropped, reports via onError', async () => {
    const errors: unknown[] = [];
    const sink = createHttpTraceSink({
      ...BASE,
      flushIntervalMs: 60_000,
      send: async () => {
        throw new Error('ECONNREFUSED');
      },
      onError: (e) => errors.push(e),
    });
    sink.ingest(ev(1));
    sink.ingest(ev(2));
    await sink.flush(); // must resolve, not reject
    const stats = sink.getStats();
    assert.equal(stats.failedBatches, 1);
    assert.equal(stats.dropped, 2);
    assert.equal(stats.sent, 0);
    assert.equal(errors.length, 1);
    await sink.close();
  });

  it('a throwing onError callback does not escape', async () => {
    const sink = createHttpTraceSink({
      ...BASE,
      flushIntervalMs: 60_000,
      send: async () => {
        throw new Error('down');
      },
      onError: () => {
        throw new Error('callback bug');
      },
    });
    sink.ingest(ev(1));
    await sink.flush();
    await sink.close();
  });

  it('drops events past maxQueueSize instead of growing without bound', async () => {
    const rec = recordingSend();
    const sink = createHttpTraceSink({
      ...BASE,
      send: rec.send,
      flushIntervalMs: 60_000,
      maxBatchSize: 1000,
      maxQueueSize: 3,
    });
    for (let i = 0; i < 5; i++) {
      sink.ingest(ev(i));
    }
    assert.equal(sink.getStats().dropped, 2);
    assert.equal(sink.getStats().queued, 3);
    await sink.flush();
    assert.deepEqual(rec.batches, [[ev(0), ev(1), ev(2)]]);
    await sink.close();
  });

  it('close flushes remaining events and later ingests are dropped', async () => {
    const rec = recordingSend();
    const sink = createHttpTraceSink({ ...BASE, send: rec.send, flushIntervalMs: 60_000 });
    sink.ingest(ev(1));
    await sink.close();
    assert.equal(rec.batches.length, 1);
    sink.ingest(ev(2));
    await sink.flush();
    assert.equal(rec.batches.length, 1);
    assert.equal(sink.getStats().dropped, 1);
  });

  it('rejects invalid option values', () => {
    assert.throws(() => createHttpTraceSink({ ...BASE, maxBatchSize: 0 }), /maxBatchSize/);
    assert.throws(() => createHttpTraceSink({ ...BASE, maxQueueSize: -1 }), /maxQueueSize/);
    assert.throws(() => createHttpTraceSink({ ...BASE, flushIntervalMs: 0 }), /flushIntervalMs/);
  });
});

describe('HttpTraceSink default HTTP sender', () => {
  async function stubServer(
    status: number,
  ): Promise<{ server: Server; url: string; requests: { headers: Record<string, unknown>; body: string }[] }> {
    const requests: { headers: Record<string, unknown>; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        requests.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
        res.statusCode = status;
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    return { server, url: `http://127.0.0.1:${addr.port}/v1/events`, requests };
  }

  it('POSTs JSON with a Bearer token', async () => {
    const stub = await stubServer(202);
    try {
      const sink = createHttpTraceSink({ endpoint: stub.url, token: BASE.token, flushIntervalMs: 60_000 });
      sink.ingest(ev(1));
      await sink.flush();
      assert.equal(stub.requests.length, 1);
      const r = stub.requests[0]!;
      assert.equal(r.headers['authorization'], `Bearer ${BASE.token}`);
      assert.match(String(r.headers['content-type']), /^application\/json/);
      assert.deepEqual(JSON.parse(r.body), { events: [ev(1)] });
      assert.equal(sink.getStats().sent, 1);
      await sink.close();
    } finally {
      stub.server.close();
    }
  });

  it('treats non-2xx responses as failures', async () => {
    const stub = await stubServer(401);
    try {
      const sink = createHttpTraceSink({ endpoint: stub.url, token: BASE.token, flushIntervalMs: 60_000 });
      sink.ingest(ev(1));
      await sink.flush();
      assert.equal(sink.getStats().failedBatches, 1);
      await sink.close();
    } finally {
      stub.server.close();
    }
  });

  it('does not throw when nothing is listening', async () => {
    const sink = createHttpTraceSink({
      endpoint: 'http://127.0.0.1:9/v1/events',
      token: BASE.token,
      flushIntervalMs: 60_000,
      requestTimeoutMs: 500,
    });
    sink.ingest(ev(1));
    await sink.flush();
    assert.equal(sink.getStats().failedBatches, 1);
    await sink.close();
  });
});
