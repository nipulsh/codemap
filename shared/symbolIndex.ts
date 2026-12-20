import { z } from 'zod';

export const IndexStatusSchema = z.object({
  available: z.boolean(),
  reason: z.string().optional(),
  indexed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  running: z.boolean(),
});
export type IndexStatusWire = z.infer<typeof IndexStatusSchema>;

export const IndexSearchResultSchema = z.object({
  key: z.string(),
  name: z.string(),
  qualifiedName: z.string(),
  kind: z.string(),
  parameters: z.array(z.string()),
  filePath: z.string(),
  relativePath: z.string(),
  line: z.number().int(),
  exported: z.boolean(),
});
export type IndexSearchResult = z.infer<typeof IndexSearchResultSchema>;

export const IndexCleanedSchema = z.object({
  removedHistory: z.number().int().nonnegative(),
  removedMissingFiles: z.number().int().nonnegative(),
  removedRecords: z.number().int().nonnegative(),
  reindexQueued: z.number().int().nonnegative(),
});
export type IndexCleanedWire = z.infer<typeof IndexCleanedSchema>;

/** Longest query the host accepts (also the webview's limit). */
export const MAX_INDEX_QUERY = 200;

/** One-line summary of a Clean run (toolbar toast and command message). */
export function cleanSummary(r: IndexCleanedWire): string {
  if (r.removedHistory === 0 && r.removedMissingFiles === 0 && r.reindexQueued === 0) {
    return 'Index already clean';
  }
  const parts = [`${r.removedHistory} old versions and ${r.removedMissingFiles} deleted files removed`];
  if (r.reindexQueued > 0) {
    parts.push(`re-indexing ${r.reindexQueued} changed files`);
  }
  return `Index cleaned: ${parts.join(' · ')}`;
}
