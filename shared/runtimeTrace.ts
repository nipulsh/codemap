import { z } from 'zod';

export const RuntimeTraceSummarySchema = z.object({
  traceId: z.string(),
  routeId: z.string().optional(),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  durationMs: z.number().optional(),
  status: z.enum(['active', 'completed', 'error']),
  attributes: z
    .object({
      httpMethod: z.string().optional(),
      routePattern: z.string().optional(),
      statusCode: z.number().optional(),
    })
    .optional(),
});

export type RuntimeTraceSummaryWire = z.infer<typeof RuntimeTraceSummarySchema>;

export function formatRuntimeTraceSummary(summary: RuntimeTraceSummaryWire): string {
  const time = new Date(summary.startedAt).toLocaleTimeString();
  const duration =
    summary.durationMs !== undefined ? `${summary.durationMs}ms` : '—';
  const status = summary.attributes?.statusCode ?? (summary.status === 'error' ? 'ERR' : '—');
  const method = summary.attributes?.httpMethod ?? '';
  const path = summary.attributes?.routePattern ?? summary.routeId ?? summary.traceId;
  return `${time}  ${duration}  ${status}  ${method} ${path}`.trim();
}

export function sortRuntimeTraceSummaries(
  summaries: RuntimeTraceSummaryWire[],
): RuntimeTraceSummaryWire[] {
  return [...summaries].sort((a, b) => {
    const timeCmp = b.startedAt - a.startedAt;
    return timeCmp !== 0 ? timeCmp : a.traceId.localeCompare(b.traceId);
  });
}

export function summariesForRoute(
  summaries: RuntimeTraceSummaryWire[],
  routeId: string,
): RuntimeTraceSummaryWire[] {
  return sortRuntimeTraceSummaries(
    summaries.filter((s) => s.routeId === routeId),
  );
}

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()}:${path.replace(/\/+$/, '') || '/'}`;
}

/**
 * Fill missing `routeId`s by matching each trace's HTTP method + Express route
 * template against static routes. Lets apps in another process stay unaware
 * of CodeMap route IDs. Existing routeIds are kept; input is not mutated.
 */
export function resolveRuntimeTraceRouteIds(
  summaries: RuntimeTraceSummaryWire[],
  routes: Array<{ id: string; method: string; path: string }>,
): RuntimeTraceSummaryWire[] {
  const index = new Map<string, string>();
  for (const route of routes) {
    index.set(routeKey(route.method, route.path), route.id);
  }
  return summaries.map((summary) => {
    const method = summary.attributes?.httpMethod;
    const pattern = summary.attributes?.routePattern;
    if (summary.routeId || !method || !pattern) {
      return summary;
    }
    const routeId = index.get(routeKey(method, pattern));
    return routeId ? { ...summary, routeId } : summary;
  });
}
