/**
 * Identifies the parser that produced a cached parse. esbuild replaces
 * `__CODEMAP_PARSER_HASH__` with a hash of the `src/parser` sources (see
 * esbuild.mjs), so every parser change invalidates cached parses in SQLite
 * without a manual bump. Unbundled runs (tests via tsx) use "dev".
 *
 * Bump SCHEMA when the CachedFileParse shape changes in code outside
 * src/parser (the hash does not see those files).
 */
declare const __CODEMAP_PARSER_HASH__: string | undefined;

const SCHEMA = 2; // 2: bindingUses (function-first import edges)

export const PARSER_VERSION = `${SCHEMA}:${
  typeof __CODEMAP_PARSER_HASH__ === 'string' ? __CODEMAP_PARSER_HASH__ : 'dev'
}`;
