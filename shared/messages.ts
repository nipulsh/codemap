import { z } from 'zod';
import {
  FilterStateSchema,
  GraphPatchSchema,
  GraphSnapshotSchema,
  SearchResultSchema,
} from './graph';
import { GitStatusPayloadSchema, LiveChangesSchema } from './liveChanges';
import {
  MAX_FUNCTION_NAME_LENGTH,
  MAX_FUNCTION_TRACE_DEPTH,
  RouteTraceDataSchema,
  StaticFunctionTraceSchema,
} from './routeTrace';
import { TraceOverlaySchema } from './traceOverlay';
import {
  MAX_VARIABLE_KEY_LENGTH,
  MAX_VARIABLE_TRACE_DEPTH,
  VariableCatalogEntrySchema,
  VariableFlowTraceSchema,
} from './variableFlow';
import { RuntimeTraceSummarySchema } from './runtimeTrace';
import {
  IndexCleanedSchema,
  IndexSearchResultSchema,
  IndexStatusSchema,
  MAX_INDEX_QUERY,
} from './symbolIndex';

/** One import relation found by "Trace imports & exports" (see src/explorer/importTraceQuery.ts). */
export const TraceRefSchema = z.object({
  path: z.string(),
  external: z.boolean(),
  kind: z.enum(['imports', 'dynamicImport']),
  names: z.array(z.string()),
  users: z.array(z.string()),
  via: z.string().optional(),
  reExport: z.boolean().optional(),
});
export type TraceRefWire = z.infer<typeof TraceRefSchema>;

export const ExtensionToWebviewSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('graph:full'),
    payload: GraphSnapshotSchema,
  }),
  z.object({
    type: z.literal('graph:patch'),
    payload: GraphPatchSchema,
  }),
  z.object({
    type: z.literal('graph:changes'),
    payload: LiveChangesSchema,
  }),
  z.object({
    // Git status of workspace files → node border colours.
    type: z.literal('git:status'),
    payload: GitStatusPayloadSchema,
  }),
  z.object({
    type: z.literal('graph:focus'),
    payload: z.object({ nodeId: z.string() }),
  }),
  z.object({
    type: z.literal('index:status'),
    payload: IndexStatusSchema,
  }),
  z.object({
    type: z.literal('index:results'),
    payload: z.object({ query: z.string(), results: z.array(IndexSearchResultSchema) }),
  }),
  z.object({
    type: z.literal('index:cleaned'),
    payload: IndexCleanedSchema,
  }),
  z.object({
    type: z.literal('search:results'),
    payload: z.array(SearchResultSchema),
  }),
  z.object({
    type: z.literal('progress'),
    payload: z.object({
      message: z.string(),
      percent: z.number().min(0).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('error'),
    payload: z.object({
      message: z.string(),
      scope: z.string(),
    }),
  }),
  z.object({
    type: z.literal('trace:result'),
    payload: z.object({
      requestId: z.number().int(),
      nodeId: z.string(),
      imports: z.array(TraceRefSchema),
      importedBy: z.array(TraceRefSchema),
      scanned: z.number().int().nonnegative(),
      partial: z.boolean(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('routeTrace:data'),
    payload: RouteTraceDataSchema,
  }),
  z.object({
    type: z.literal('functionFlow:data'),
    payload: z.object({
      requestId: z.number().int().nonnegative(),
      trace: StaticFunctionTraceSchema,
    }),
  }),
  z.object({
    type: z.literal('variableCatalog:data'),
    payload: z.object({
      variables: z.array(VariableCatalogEntrySchema),
      /** Source files scanned to build the list. */
      scanned: z.number().int().nonnegative(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('variableFlow:data'),
    payload: z.object({
      requestId: z.number().int().nonnegative(),
      trace: VariableFlowTraceSchema,
    }),
  }),
  z.object({
    type: z.literal('runtimeTrace:overlay'),
    payload: TraceOverlaySchema,
  }),
  z.object({
    type: z.literal('runtimeTrace:list'),
    payload: z.object({
      runtimeTraces: z.array(RuntimeTraceSummarySchema),
    }),
  }),
]);
export type ExtensionToWebview = z.infer<typeof ExtensionToWebviewSchema>;

export const WebviewToExtensionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('trace:query'),
    payload: z.object({ nodeId: z.string().max(4096), requestId: z.number().int() }),
  }),
  z.object({
    type: z.literal('index:search'),
    payload: z.object({ query: z.string().max(MAX_INDEX_QUERY) }),
  }),
  z.object({
    type: z.literal('index:clean'),
  }),
  z.object({
    type: z.literal('symbol:reveal'),
    payload: z.object({
      filePath: z.string(),
      qualifiedName: z.string(),
      kind: z.string(),
      line: z.number().int(),
    }),
  }),
  z.object({
    type: z.literal('node:open'),
    payload: z.object({
      filePath: z.string(),
      line: z.number().optional(),
    }),
  }),
  z.object({
    // First click on a changed file: open (reveal + parse) the files that import it, so its arrows draw.
    type: z.literal('files:reveal'),
    payload: z.object({
      paths: z.array(z.string().min(1).max(4096)).max(20),
    }),
  }),
  z.object({
    // Right-click → Summarize on a file node; the host checks it is in the workspace.
    type: z.literal('file:summarize'),
    payload: z.object({
      filePath: z.string().min(1).max(4096),
      // Set for function / component / class / method nodes: summarize that one declaration.
      symbol: z
        .object({
          name: z.string().min(1).max(512),
          line: z.number().int().positive().optional(),
        })
        .optional(),
    }),
  }),
  z.object({
    type: z.literal('node:select'),
    payload: z.object({
      nodeId: z.string(),
    }),
  }),
  z.object({
    type: z.literal('search:query'),
    payload: z.object({
      query: z.string(),
    }),
  }),
  z.object({
    type: z.literal('filter:update'),
    payload: FilterStateSchema,
  }),
  z.object({
    type: z.literal('folder:expand'),
    payload: z.object({
      path: z.string(),
    }),
  }),
  z.object({
    type: z.literal('folder:collapse'),
    payload: z.object({
      path: z.string(),
    }),
  }),
  z.object({
    type: z.literal('file:expand'),
    payload: z.object({
      path: z.string(),
    }),
  }),
  z.object({
    type: z.literal('file:collapse'),
    payload: z.object({
      path: z.string(),
    }),
  }),
  z.object({
    type: z.literal('function:expand'),
    payload: z.object({
      nodeId: z.string(),
    }),
  }),
  z.object({
    type: z.literal('function:collapse'),
    payload: z.object({
      nodeId: z.string(),
    }),
  }),
  z.object({
    type: z.literal('graph:refresh'),
  }),
  z.object({
    type: z.literal('ready'),
  }),
  z.object({
    type: z.literal('routeTrace:request'),
  }),
  z.object({
    type: z.literal('functionFlow:request'),
    payload: z.object({
      requestId: z.number().int().nonnegative(),
      filePath: z.string().min(1).max(4096),
      functionName: z.string().min(1).max(MAX_FUNCTION_NAME_LENGTH),
      maxDepth: z.number().int().min(1).max(MAX_FUNCTION_TRACE_DEPTH).optional(),
    }),
  }),
  z.object({
    type: z.literal('variableCatalog:request'),
  }),
  z.object({
    type: z.literal('variableFlow:request'),
    payload: z.object({
      requestId: z.number().int().nonnegative(),
      key: z.string().min(1).max(MAX_VARIABLE_KEY_LENGTH),
      maxDepth: z.number().int().min(1).max(MAX_VARIABLE_TRACE_DEPTH).optional(),
    }),
  }),
  z.object({
    type: z.literal('runtimeTrace:refresh'),
  }),
  z.object({
    type: z.literal('runtimeTrace:select'),
    payload: z.object({
      routeId: z.string(),
      traceId: z.string(),
    }),
  }),
  z.object({
    type: z.literal('viewMode:set'),
    payload: z.object({
      mode: z.enum(['architecture', 'route-trace']),
    }),
  }),
]);
export type WebviewToExtension = z.infer<typeof WebviewToExtensionSchema>;

export function parseExtensionToWebview(data: unknown): ExtensionToWebview {
  return ExtensionToWebviewSchema.parse(data);
}

export function parseWebviewToExtension(data: unknown): WebviewToExtension {
  return WebviewToExtensionSchema.parse(data);
}

export function safeParseExtensionToWebview(data: unknown) {
  return ExtensionToWebviewSchema.safeParse(data);
}

export function safeParseWebviewToExtension(data: unknown) {
  return WebviewToExtensionSchema.safeParse(data);
}
