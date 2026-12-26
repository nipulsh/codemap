import type { RuntimeTraceEvent, TraceRequestAttributes } from '../types';
/** Resolves a static CodeMap route ID from safe HTTP routing metadata. */
export interface RouteResolutionContext {
  method: string;
  routePattern?: string;
  baseUrl?: string;
}

export type RouteResolver = (
  context: RouteResolutionContext,
) => string | undefined;

export interface ExpressInstrumentationOptions {
  /**
   * Where events go: an in-process TraceCollector, or a sink that forwards
   * them to the CodeMap extension (see createCodeMapTraceSink).
   */
  collector: RuntimeEventSink;
  routeResolver?: RouteResolver;
  /** When true, attach safe HTTP metadata (method, route pattern, status code). */
  includeRequestMetadata?: boolean;
}

export interface InstrumentationHandle {
  dispose(): void;
}

export interface SpanMetadata {
  symbolId?: string;
  functionName?: string;
  filePath?: string;
  line?: number;
}

/**
 * Anything that accepts runtime events. TraceCollector returns a
 * CollectorResult; transport sinks return nothing. Callers must not rely on
 * the return value.
 */
export interface RuntimeEventSink {
  ingest(event: RuntimeTraceEvent): unknown;
}

export type { TraceRequestAttributes } from '../types';
