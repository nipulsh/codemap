import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { TraceCollector } from '../src/runtime/TraceCollector.ts';
import { TraceIngestServer } from '../src/runtime/transport/TraceIngestServer.ts';
import {
  TRACE_INGEST_PATH,
  DEFAULT_MAX_BODY_BYTES,
} from '../src/runtime/transport/protocol.ts';
import type { RuntimeTraceEvent } from '../src/runtime/types.ts';

interface RawResponse {
  status: number;
  body: string;
}

/** Raw HTTP helper so tests control every header (fetch forbids some, e.g. Host). */
function rawRequest(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path ?? TRACE_INGEST_PATH,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function completedTraceEvents(traceId = 'trace:t1'): RuntimeTraceEvent[] {
  return [
    { type: 'trace-started', traceId, startedAt: 1000, routeId: 'route:get:/x' },
    {
      type: 'span-started',
      traceId,
      spanId: 'span:a',
      functionName: 'handler',
      startedAt: 1001,
    },
    { type: 'span-completed', traceId, spanId: 'span:a', completedAt: 1005 },
    { type: 'trace-completed', traceId, completedAt: 1006 },
  ];
}

const servers: TraceIngestServer[] = [];

async function startServer(
  collector = new TraceCollector(),
  extra: Partial<ConstructorParameters<typeof TraceIngestServer>[0]> = {},
) {
  const server = new TraceIngestServer({ sink: collector, ...extra });
  servers.push(server);
  const info = await server.start();
  const headers = (overrides: Record<string, string> = {}) => ({
    'content-type': 'application/json',
    authorization: `Bearer ${info.token}`,
    ...overrides,
  });
  return { server, info, collector, headers };
}

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.stop();
  }
});

describe('TraceIngestServer lifecycle', () => {
  it('binds to loopback on an ephemeral port and reports a URL + token', async () => {
    const { info } = await startServer();
    assert.ok(info.port > 0);
    assert.equal(info.url, `http://127.0.0.1:${info.port}${TRACE_INGEST_PATH}`);
    assert.match(info.token, /^[0-9a-f]{64}$/);
  });

  it('generates a different token per server', async () => {
    const a = await startServer();
    const b = await startServer();
    assert.notEqual(a.info.token, b.info.token);
  });

  it('uses an explicit token when given', async () => {
    const { info } = await startServer(undefined, { token: 'x'.repeat(40) });
    assert.equal(info.token, 'x'.repeat(40));
  });

  it('rejects tokens that are too short to be secret', () => {
    assert.throws(
      () => new TraceIngestServer({ sink: new TraceCollector(), token: 'short' }),
      /token/i,
    );
  });

  it('start is idempotent and stop closes the port', async () => {
    const { server, info } = await startServer();
    const again = await server.start();
    assert.deepEqual(again, info);
    await server.stop();
    await assert.rejects(rawRequest(info.port, { body: '{}' }));
  });
});

describe('TraceIngestServer ingestion', () => {
  it('accepts a valid batch and completes the trace in the collector', async () => {
    const { info, collector, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: completedTraceEvents() }),
    });
    assert.equal(res.status, 202);
    assert.deepEqual(JSON.parse(res.body), { accepted: 4, issues: 0 });

    const traces = collector.getCompletedTraces();
    assert.equal(traces.length, 1);
    assert.equal(traces[0]!.routeId, 'route:get:/x');
    assert.equal(traces[0]!.spans.length, 1);
  });

  it('reports collector issues without rejecting the batch', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({
        events: [
          { type: 'span-completed', traceId: 'trace:nope', spanId: 's', completedAt: 1 },
        ],
      }),
    });
    assert.equal(res.status, 202);
    const parsed = JSON.parse(res.body) as { accepted: number; issues: number };
    assert.equal(parsed.accepted, 1);
    assert.ok(parsed.issues >= 1);
  });

  it('calls onBatch after each accepted batch', async () => {
    const seen: number[] = [];
    const { info, headers } = await startServer(undefined, {
      onBatch: (r) => seen.push(r.accepted),
    });
    await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: completedTraceEvents() }),
    });
    assert.deepEqual(seen, [4]);
  });

  it('accepts an empty batch', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 202);
  });
});

describe('TraceIngestServer request hardening', () => {
  it('rejects a missing token with 401 and ingests nothing', async () => {
    const { info, collector } = await startServer();
    const res = await rawRequest(info.port, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: completedTraceEvents() }),
    });
    assert.equal(res.status, 401);
    assert.equal(collector.getCompletedTraces().length, 0);
  });

  it('rejects a wrong token with 401', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ authorization: `Bearer ${'0'.repeat(64)}` }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 401);
  });

  it('rejects a token of a different length with 401 (no timingSafeEqual throw)', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ authorization: 'Bearer abc' }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 401);
  });

  it('rejects a non-Bearer authorization scheme with 401', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ authorization: `Basic ${info.token}` }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 401);
  });

  it('rejects a foreign Host header with 403 (DNS rebinding)', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ host: `evil.example:${info.port}` }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 403);
  });

  it('accepts localhost as Host', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ host: `localhost:${info.port}` }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 202);
  });

  it('rejects browser requests carrying an Origin header with 403', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ origin: 'https://evil.example' }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 403);
  });

  it('rejects non-JSON content types with 415', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ 'content-type': 'text/plain' }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 415);
  });

  it('accepts application/json with a charset parameter', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers({ 'content-type': 'application/json; charset=utf-8' }),
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(res.status, 202);
  });

  it('rejects unknown paths with 404', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      path: '/other',
      headers: headers(),
      body: '{}',
    });
    assert.equal(res.status, 404);
  });

  it('rejects non-POST methods with 405', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, { method: 'GET', headers: headers() });
    assert.equal(res.status, 405);
  });

  it('rejects oversized bodies with 413', async () => {
    const { info, headers } = await startServer(undefined, { maxBodyBytes: 1024 });
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: [], pad: 'x'.repeat(4096) }),
    });
    assert.equal(res.status, 413);
  });

  it('has a sane default body limit', () => {
    assert.ok(DEFAULT_MAX_BODY_BYTES >= 64 * 1024);
    assert.ok(DEFAULT_MAX_BODY_BYTES <= 8 * 1024 * 1024);
  });

  it('rejects malformed JSON with 400', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, { headers: headers(), body: '{"events": [' });
    assert.equal(res.status, 400);
  });

  it('rejects schema-invalid events with 400 and ingests none of the batch', async () => {
    const { info, collector, headers } = await startServer();
    const events = [
      ...completedTraceEvents(),
      { type: 'span-started', traceId: 'trace:t1' }, // missing spanId/startedAt
    ];
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events }),
    });
    assert.equal(res.status, 400);
    assert.equal(collector.getCompletedTraces().length, 0);
  });

  it('rejects batches over the event limit with 400', async () => {
    const { info, headers } = await startServer(undefined, { maxEventsPerBatch: 2 });
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: completedTraceEvents() }),
    });
    assert.equal(res.status, 400);
  });

  it('does not echo request content back in error responses', async () => {
    const { info, headers } = await startServer();
    const res = await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: [{ type: '<script>secret</script>' }] }),
    });
    assert.equal(res.status, 400);
    assert.ok(!res.body.includes('secret'));
  });

  it('counts rejected requests in stats', async () => {
    const { server, info, headers } = await startServer();
    await rawRequest(info.port, { headers: { 'content-type': 'application/json' }, body: '{}' });
    await rawRequest(info.port, {
      headers: headers(),
      body: JSON.stringify({ events: completedTraceEvents() }),
    });
    const stats = server.getStats();
    assert.equal(stats.requestsRejected, 1);
    assert.equal(stats.batchesAccepted, 1);
    assert.equal(stats.eventsAccepted, 4);
  });
});
