import { z } from 'zod';
import { RuntimeTraceEventSchema } from '../types';

/**
 * Wire protocol between an instrumented app (separate process) and the
 * extension host's ingest server. Kept dependency-free apart from zod so the
 * client bundle stays small.
 */

/** POST target for event batches. */
export const TRACE_INGEST_PATH = '/v1/events';

/** Full ingest URL, e.g. `http://127.0.0.1:53111/v1/events`. */
export const ENV_TRACE_ENDPOINT = 'CODEMAP_TRACE_ENDPOINT';
/** Bearer token the ingest server requires. */
export const ENV_TRACE_TOKEN = 'CODEMAP_TRACE_TOKEN';
/** Override for where the client looks for the endpoint file. */
export const ENV_TRACE_ENDPOINT_FILE = 'CODEMAP_TRACE_ENDPOINT_FILE';

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_EVENTS_PER_BATCH = 2000;
/** Tokens shorter than this are refused: they must be unguessable. */
export const MIN_TOKEN_LENGTH = 32;

export const IngestBatchSchema = z.object({
  events: z.array(RuntimeTraceEventSchema),
});

export type IngestBatch = z.infer<typeof IngestBatchSchema>;

export interface IngestResponse {
  accepted: number;
  issues: number;
}

export interface TraceEndpointInfo {
  /** Full ingest URL (loopback only). */
  url: string;
  token: string;
  port: number;
}
