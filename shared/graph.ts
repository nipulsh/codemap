import { z } from 'zod';

export const NodeKindSchema = z.enum([
  'Workspace',
  'Folder',
  'File',
  'Function',
  'Class',
  'Interface',
  'Enum',
  'Component',
  'Route',
]);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const EdgeKindSchema = z.enum([
  'hierarchy',
  'contains',
  'imports',
  'exports',
  'calls',
  'dynamicImport',
  'handles',
  'servedBy',
]);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const GraphNodeSchema = z.object({
  id: z.string(),
  kind: NodeKindSchema,
  label: z.string(),
  filePath: z.string().optional(),
  line: z.number().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  id: z.string(),
  kind: EdgeKindSchema,
  source: z.string(),
  target: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const GraphSnapshotSchema = z.object({
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
  generatedAt: z.number(),
  workspaceRoot: z.string().optional(),
});
export type GraphSnapshot = z.infer<typeof GraphSnapshotSchema>;

export const GraphPatchSchema = z.object({
  upsertNodes: z.array(GraphNodeSchema).default([]),
  removeNodeIds: z.array(z.string()).default([]),
  upsertEdges: z.array(GraphEdgeSchema).default([]),
  removeEdgeIds: z.array(z.string()).default([]),
});
export type GraphPatch = z.infer<typeof GraphPatchSchema>;

export const SearchResultSchema = z.object({
  id: z.string(),
  kind: NodeKindSchema,
  label: z.string(),
  filePath: z.string().optional(),
  line: z.number().optional(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const FilterStateSchema = z.object({
  hideNodeModules: z.boolean().default(true),
  hideNext: z.boolean().default(true),
  hideDist: z.boolean().default(true),
  hideBuild: z.boolean().default(true),
  hideCoverage: z.boolean().default(true),
  hideTestFiles: z.boolean().default(true),
  hideGenerated: z.boolean().default(true),
});
export type FilterState = z.infer<typeof FilterStateSchema>;

/**
 * Merge patches into one whose effect via `applyGraphPatch` equals applying
 * them in order. Used to send a single `graph:patch` per live-update batch.
 */
export function mergeGraphPatches(patches: GraphPatch[]): GraphPatch {
  const upsertNodes = new Map<string, GraphNode>();
  const removeNodeIds = new Set<string>();
  const upsertEdges = new Map<string, GraphEdge>();
  const removeEdgeIds = new Set<string>();

  for (const p of patches) {
    // applyGraphPatch runs removes before upserts within one patch.
    for (const id of p.removeNodeIds ?? []) {
      upsertNodes.delete(id);
      removeNodeIds.add(id);
    }
    for (const id of p.removeEdgeIds ?? []) {
      upsertEdges.delete(id);
      removeEdgeIds.add(id);
    }
    for (const n of p.upsertNodes ?? []) {
      upsertNodes.set(n.id, n);
    }
    for (const e of p.upsertEdges ?? []) {
      upsertEdges.set(e.id, e);
    }
  }

  return {
    upsertNodes: [...upsertNodes.values()],
    removeNodeIds: [...removeNodeIds],
    upsertEdges: [...upsertEdges.values()],
    removeEdgeIds: [...removeEdgeIds],
  };
}

/** Apply a graph patch onto a snapshot (immutable). Safe for webview + extension. */
export function applyGraphPatch(
  snapshot: GraphSnapshot,
  patch: GraphPatch,
): GraphSnapshot {
  const nodeMap = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const edgeMap = new Map(snapshot.edges.map((e) => [e.id, e]));

  for (const id of patch.removeNodeIds ?? []) {
    nodeMap.delete(id);
  }
  for (const id of patch.removeEdgeIds ?? []) {
    edgeMap.delete(id);
  }
  for (const n of patch.upsertNodes ?? []) {
    nodeMap.set(n.id, n);
  }
  for (const e of patch.upsertEdges ?? []) {
    edgeMap.set(e.id, e);
  }

  return {
    ...snapshot,
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
    generatedAt: Date.now(),
  };
}
