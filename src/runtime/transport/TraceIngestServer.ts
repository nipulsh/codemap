import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { RuntimeEventSink } from '../instrumentation/types';
import type { CollectorResult } from '../types';
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_EVENTS_PER_BATCH,
  IngestBatchSchema,
  MIN_TOKEN_LENGTH,
  TRACE_INGEST_PATH,
  type IngestResponse,
  type TraceEndpointInfo,
} from './protocol';

const LOOPBACK_HOST = '127.0.0.1';
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

export interface TraceIngestServerOptions {
  /** Where accepted events go — normally the extension host's TraceCollector. */
  sink: RuntimeEventSink;
  /** 0 (default) picks a free ephemeral port. */
  port?: number;
  /** Shared secret; generated (32 random bytes, hex) when omitted. */
  token?: string;
  maxBodyBytes?: number;
  maxEventsPerBatch?: number;
  /** Called after each accepted batch (e.g. to refresh the UI). */
  onBatch?: (result: IngestResponse) => void;
}

export interface TraceIngestServerStats {
  batchesAccepted: number;
  eventsAccepted: number;
  requestsRejected: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Loopback-only HTTP endpoint that receives runtime trace events from an
 * instrumented app running in another process.
 *
 * Security model: binds 127.0.0.1 only; every request needs the Bearer token;
 * Host must be a loopback name (DNS-rebinding guard); requests with an Origin
 * header (browsers) are refused; bodies are size-capped and schema-validated
 * before any event is ingested. Error responses never echo request content.
 */
export class TraceIngestServer {
  private readonly token: string;
  private readonly tokenBuffer: Buffer;
  private readonly maxBodyBytes: number;
  private readonly maxEventsPerBatch: number;
  private server: Server | undefined;
  private info: TraceEndpointInfo | undefined;
  private starting: Promise<TraceEndpointInfo> | undefined;
  private readonly stats: TraceIngestServerStats = {
    batchesAccepted: 0,
    eventsAccepted: 0,
    requestsRejected: 0,
  };

  constructor(private readonly options: TraceIngestServerOptions) {
    const token = options.token ?? randomBytes(32).toString('hex');
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`Trace ingest token must be at least ${MIN_TOKEN_LENGTH} characters.`);
    }
    this.token = token;
    this.tokenBuffer = Buffer.from(token, 'utf8');
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxEventsPerBatch = options.maxEventsPerBatch ?? DEFAULT_MAX_EVENTS_PER_BATCH;
  }

  start(): Promise<TraceEndpointInfo> {
    if (this.info) {
      return Promise.resolve(this.info);
    }
    if (!this.starting) {
      this.starting = this.listen().finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  private listen(): Promise<TraceEndpointInfo> {
    const server = createServer((req, res) => this.handle(req, res));
    // Slow or stuck clients must not pin sockets open.
    server.requestTimeout = 10_000;
    server.headersTimeout = 5_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = 64;

    return new Promise<TraceEndpointInfo>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.close();
        const port = this.options.port ?? 0;
        reject(
          err.code === 'EADDRINUSE'
            ? new Error(`CodeMap trace server: port ${port} is already in use.`)
            : err,
        );
      };
      server.once('error', onError);
      server.listen(this.options.port ?? 0, LOOPBACK_HOST, () => {
        server.off('error', onError);
        const { port } = server.address() as AddressInfo;
        this.server = server;
        this.info = {
          url: `http://${LOOPBACK_HOST}:${port}${TRACE_INGEST_PATH}`,
          token: this.token,
          port,
        };
        resolve(this.info);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.starting) {
      await this.starting.catch(() => undefined);
    }
    const server = this.server;
    this.server = undefined;
    this.info = undefined;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  getInfo(): TraceEndpointInfo | undefined {
    return this.info;
  }

  getStats(): TraceIngestServerStats {
    return { ...this.stats };
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    this.process(req)
      .then((result) => {
        this.stats.batchesAccepted++;
        this.stats.eventsAccepted += result.accepted;
        this.respond(res, 202, result);
        try {
          this.options.onBatch?.(result);
        } catch {
          // A UI callback failure must not affect ingestion.
        }
      })
      .catch((err: unknown) => {
        this.stats.requestsRejected++;
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof HttpError ? err.message : 'Internal error';
        if (status === 413) {
          // Answer first, then drop the connection so the rest of the body is not read.
          res.setHeader('connection', 'close');
          res.once('finish', () => req.destroy());
        }
        this.respond(res, status, { error: message });
      });
  }

  private async process(req: IncomingMessage): Promise<IngestResponse> {
    this.checkHost(req);
    if (req.headers.origin !== undefined) {
      throw new HttpError(403, 'Browser requests are not accepted');
    }
    const path = (req.url ?? '').split('?')[0];
    if (path !== TRACE_INGEST_PATH) {
      throw new HttpError(404, 'Not found');
    }
    if (req.method !== 'POST') {
      throw new HttpError(405, 'Method not allowed');
    }
    this.checkToken(req);
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (contentType !== 'application/json') {
      throw new HttpError(415, 'Content-Type must be application/json');
    }

    const raw = await this.readBody(req);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'Malformed JSON');
    }
    const parsed = IngestBatchSchema.safeParse(json);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid event batch');
    }
    const events = parsed.data.events;
    if (events.length > this.maxEventsPerBatch) {
      throw new HttpError(400, `Too many events in batch (max ${this.maxEventsPerBatch})`);
    }

    let issues = 0;
    for (const event of events) {
      const result = this.options.sink.ingest(event) as CollectorResult | undefined;
      issues += result?.issues?.length ?? 0;
    }
    return { accepted: events.length, issues };
  }

  private checkHost(req: IncomingMessage): void {
    const host = req.headers.host ?? '';
    const hostname = host.startsWith('[')
      ? host.slice(0, host.indexOf(']') + 1)
      : host.split(':')[0]!;
    if (!ALLOWED_HOSTNAMES.has(hostname.toLowerCase())) {
      throw new HttpError(403, 'Forbidden host');
    }
  }

  private checkToken(req: IncomingMessage): void {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer (.+)$/.exec(header);
    const provided = Buffer.from(match?.[1] ?? '', 'utf8');
    const ok =
      provided.length === this.tokenBuffer.length &&
      timingSafeEqual(provided, this.tokenBuffer);
    if (!ok) {
      throw new HttpError(401, 'Unauthorized');
    }
  }

  private readBody(req: IncomingMessage): Promise<string> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > this.maxBodyBytes) {
      return Promise.reject(new HttpError(413, 'Payload too large'));
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      req.on('data', (chunk: Buffer) => {
        if (done) {
          return;
        }
        size += chunk.length;
        if (size > this.maxBodyBytes) {
          done = true;
          reject(new HttpError(413, 'Payload too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!done) {
          done = true;
          resolve(Buffer.concat(chunks).toString('utf8'));
        }
      });
      req.on('error', (err) => {
        if (!done) {
          done = true;
          reject(err);
        }
      });
    });
  }

  private respond(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent || res.destroyed) {
      return;
    }
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      ...res.getHeaders(),
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(payload);
  }
}
