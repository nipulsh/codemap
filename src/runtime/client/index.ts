/**
 * Public entry for instrumented apps (bundled to out/runtime/index.js).
 *
 *   const { connectExpressToCodeMap } = require('<codemap>/out/runtime');
 *   connectExpressToCodeMap(app); // before registering routes
 *
 * Connects to the CodeMap extension's trace server via CODEMAP_TRACE_ENDPOINT +
 * CODEMAP_TRACE_TOKEN, or the endpoint file the extension writes. With no
 * server found it is a no-op and the app runs unaffected.
 */
import type { Express } from 'express';
import type { RuntimeTraceEvent } from '../types';
import {
  instrumentExpress,
  type ExpressInstrumentationOptions,
  type InstrumentationHandle,
} from '../instrumentation/instrumentation';
import {
  createHttpTraceSink,
  type HttpTraceSink,
  type HttpTraceSinkOptions,
  type HttpTraceSinkStats,
} from '../transport/HttpTraceSink';
import { resolveTraceEndpoint } from '../transport/endpointFile';

export {
  instrumentExpress,
  withCodeMapSpan,
  withCodeMapSpanSync,
  createRouteResolverFromDefinitions,
} from '../instrumentation/instrumentation';
export type {
  ExpressInstrumentationOptions,
  InstrumentationHandle,
  RouteResolver,
  SpanMetadata,
  RuntimeEventSink,
} from '../instrumentation/instrumentation';
export { createHttpTraceSink } from '../transport/HttpTraceSink';
export type { HttpTraceSink, HttpTraceSinkStats } from '../transport/HttpTraceSink';
export {
  ENV_TRACE_ENDPOINT,
  ENV_TRACE_TOKEN,
  ENV_TRACE_ENDPOINT_FILE,
} from '../transport/protocol';

export interface CodeMapTraceSink extends HttpTraceSink {
  /** False when no CodeMap trace server was found (events are discarded). */
  readonly connected: boolean;
}

export interface CreateCodeMapTraceSinkOptions
  extends Omit<HttpTraceSinkOptions, 'endpoint' | 'token'> {
  env?: Record<string, string | undefined>;
  endpointFilePath?: string;
}

function createNoopSink(): CodeMapTraceSink {
  let dropped = 0;
  return {
    connected: false,
    ingest: (_event: RuntimeTraceEvent) => {
      dropped++;
    },
    flush: async () => undefined,
    close: async () => undefined,
    getStats: (): HttpTraceSinkStats => ({ queued: 0, sent: 0, dropped, failedBatches: 0 }),
  };
}

/** Sink connected to the running CodeMap extension, or a no-op sink if none is found. */
export function createCodeMapTraceSink(
  options: CreateCodeMapTraceSinkOptions = {},
): CodeMapTraceSink {
  const { env, endpointFilePath, ...sinkOptions } = options;
  const endpoint = resolveTraceEndpoint({ env, endpointFilePath });
  if (!endpoint) {
    return createNoopSink();
  }
  const sink = createHttpTraceSink({
    ...sinkOptions,
    endpoint: endpoint.url,
    token: endpoint.token,
  });
  return Object.assign(sink, { connected: true as const });
}

export interface ConnectExpressOptions
  extends CreateCodeMapTraceSinkOptions,
    Omit<ExpressInstrumentationOptions, 'collector'> {}

export interface CodeMapExpressConnection {
  sink: CodeMapTraceSink;
  handle: InstrumentationHandle;
  connected: boolean;
}

/**
 * One-call setup: create the sink and instrument the app. Request metadata
 * (method, route template, status — never headers/bodies) is on by default
 * so the extension can match traces to its static routes.
 */
export function connectExpressToCodeMap(
  app: Express,
  options: ConnectExpressOptions = {},
): CodeMapExpressConnection {
  const { routeResolver, includeRequestMetadata, ...sinkOptions } = options;
  const sink = createCodeMapTraceSink(sinkOptions);
  const handle = instrumentExpress(app, {
    collector: sink,
    routeResolver,
    includeRequestMetadata: includeRequestMetadata ?? true,
  });
  return { sink, handle, connected: sink.connected };
}
