import type { RuntimeTraceEvent } from '../types';
import type { RuntimeEventSink } from '../instrumentation/types';

export interface HttpTraceSinkOptions {
  /** Ingest URL, e.g. from the CodeMap extension's endpoint file. */
  endpoint: string;
  token: string;
  /** How often queued events are sent. Default 250ms. */
  flushIntervalMs?: number;
  /** Max events per POST; reaching it triggers an early flush. Default 500. */
  maxBatchSize?: number;
  /** Events beyond this many queued are dropped. Default 10 000. */
  maxQueueSize?: number;
  /** Per-request timeout. Default 2000ms. */
  requestTimeoutMs?: number;
  /** Called (never throwing into the app) when a batch fails to send. */
  onError?: (error: unknown) => void;
  /** Test seam: replaces the HTTP POST. */
  send?: (events: RuntimeTraceEvent[]) => Promise<void>;
}

export interface HttpTraceSinkStats {
  queued: number;
  sent: number;
  dropped: number;
  failedBatches: number;
}

export interface HttpTraceSink extends RuntimeEventSink {
  ingest(event: RuntimeTraceEvent): void;
  /** Send everything queued now. Never rejects. */
  flush(): Promise<void>;
  /** Flush, stop the timer, and drop any later events. Never rejects. */
  close(): Promise<void>;
  getStats(): HttpTraceSinkStats;
}

function positiveInt(name: string, value: number | undefined, fallback: number): number {
  const v = value ?? fallback;
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`HttpTraceSink: ${name} must be a positive number (got ${value}).`);
  }
  return v;
}

/**
 * App-side sink that forwards runtime events to the CodeMap extension over
 * loopback HTTP. Designed to be invisible to the host app: ingest() is
 * synchronous and never throws, sends are batched and serialized, the queue
 * is bounded, failures drop the batch (no retries), and the timer is unref'd
 * so it never keeps the process alive.
 */
export function createHttpTraceSink(options: HttpTraceSinkOptions): HttpTraceSink {
  const flushIntervalMs = positiveInt('flushIntervalMs', options.flushIntervalMs, 250);
  const maxBatchSize = positiveInt('maxBatchSize', options.maxBatchSize, 500);
  const maxQueueSize = positiveInt('maxQueueSize', options.maxQueueSize, 10_000);
  const requestTimeoutMs = positiveInt('requestTimeoutMs', options.requestTimeoutMs, 2000);
  const send = options.send ?? createFetchSender(options.endpoint, options.token, requestTimeoutMs);

  let queue: RuntimeTraceEvent[] = [];
  let closed = false;
  let draining: Promise<void> | undefined;
  const stats = { sent: 0, dropped: 0, failedBatches: 0 };

  const timer = setInterval(() => void flush(), flushIntervalMs);
  timer.unref?.();

  function reportError(error: unknown): void {
    try {
      options.onError?.(error);
    } catch {
      // Never let a diagnostics callback break the host app.
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      const batch = queue.slice(0, maxBatchSize);
      queue = queue.slice(batch.length);
      try {
        await send(batch);
        stats.sent += batch.length;
      } catch (error) {
        stats.failedBatches++;
        stats.dropped += batch.length;
        reportError(error);
      }
    }
  }

  function flush(): Promise<void> {
    if (!draining) {
      draining = drain().finally(() => {
        draining = undefined;
      });
      return draining;
    }
    // A drain is running; chain one more pass so events queued meanwhile go too.
    const current = draining;
    return current.then(() => flush());
  }

  function ingest(event: RuntimeTraceEvent): void {
    if (closed || queue.length >= maxQueueSize) {
      stats.dropped++;
      return;
    }
    queue.push(event);
    if (queue.length >= maxBatchSize && !draining) {
      void flush();
    }
  }

  async function close(): Promise<void> {
    if (closed) {
      return;
    }
    clearInterval(timer);
    await flush();
    closed = true;
  }

  return {
    ingest,
    flush,
    close,
    getStats: () => ({ queued: queue.length, ...stats }),
  };
}

function createFetchSender(
  endpoint: string,
  token: string,
  timeoutMs: number,
): (events: RuntimeTraceEvent[]) => Promise<void> {
  return async (events) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain the body so the socket can be reused.
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) {
      throw new Error(`CodeMap trace endpoint responded ${res.status}`);
    }
  };
}
