import type { Declaration } from '../parser/extractDeclarations';
import type { ExportSpec, ImportSpec } from '../parser/types';
import { normalizePath } from '../utils/path';
import type { SymbolRecord } from './SymbolIndex';

export interface ModuleInfo {
  exports: ExportSpec[];
  imports: ImportSpec[];
  declarations: Declaration[];
}

export interface ResolverDeps {
  /**
   * Exports/imports/declarations of one file, parsing it if the cache is not
   * fresh, and syncing its declarations into the index. Undefined if missing.
   */
  loadModule(path: string): Promise<ModuleInfo | undefined>;
  /** Active index record for a declaration. */
  findRecord(path: string, qualifiedName: string, kind?: string): SymbolRecord | undefined;
}

export type Resolution =
  | { status: 'resolved'; filePath: string; record: SymbolRecord }
  /** The name is a whole module (`export * as ns from`). */
  | { status: 'module'; filePath: string }
  | { status: 'unresolved'; reason: string };

const MAX_DEPTH = 32;

/**
 * Follows imports, renames, default exports and re-export chains to the file
 * that actually declares a symbol, then matches the active index record.
 * Parses only the files on the chain. Never guesses: anything it cannot
 * prove is `unresolved`.
 */
export class SymbolResolver {
  constructor(private readonly deps: ResolverDeps) {}

  /** Resolve `importedName` ('default' for default imports) as exported by `modulePath`. */
  resolve(modulePath: string, importedName: string): Promise<Resolution> {
    return this.resolveIn(normalizePath(modulePath), importedName, new Set(), 0);
  }

  private async resolveIn(path: string, name: string, visited: Set<string>, depth: number): Promise<Resolution> {
    if (/(^|\/)node_modules\//.test(path)) {
      return { status: 'unresolved', reason: 'external module' };
    }
    const visitKey = `${path}#${name}`;
    if (visited.has(visitKey)) {
      return { status: 'unresolved', reason: 'circular re-export' };
    }
    if (depth > MAX_DEPTH) {
      return { status: 'unresolved', reason: 're-export chain too deep' };
    }
    visited.add(visitKey);

    if (name === '*') {
      return { status: 'module', filePath: path };
    }
    const mod = await this.deps.loadModule(path);
    if (!mod) {
      return { status: 'unresolved', reason: 'file not found' };
    }

    // 1. Declared (or forwarded) by this module.
    const local = mod.exports.find((e) =>
      !e.isReExport && (name === 'default' ? !!e.isDefault : e.name === name && !e.isDefault),
    );
    if (local) {
      const localName = local.localName ?? (name === 'default' ? undefined : local.name);
      return this.resolveLocal(path, mod, localName, name === 'default', visited, depth);
    }

    // 2. Named re-export: export { x as name } from './m' / export * as name from './m'.
    const re = mod.exports.find((e) => e.isReExport && e.name === name);
    if (re) {
      if (!re.fromPath) {
        return { status: 'unresolved', reason: `cannot resolve module '${re.fromSpecifier ?? '?'}'` };
      }
      if (re.namespace) {
        return { status: 'module', filePath: normalizePath(re.fromPath) };
      }
      return this.resolveIn(normalizePath(re.fromPath), re.sourceName ?? name, visited, depth + 1);
    }

    // 3. export * from './m' (never forwards 'default').
    if (name !== 'default') {
      for (const star of mod.exports.filter((e) => e.isReExport && e.name === '*' && !e.namespace && e.fromPath)) {
        const r = await this.resolveIn(normalizePath(star.fromPath!), name, visited, depth + 1);
        if (r.status !== 'unresolved') {
          return r;
        }
      }
    }

    // 4. CommonJS (`exports.x = …`, `module.exports = …`): no ExportSpec, but the declaration is flagged.
    const cjs = mod.declarations.find((d) =>
      d.kind !== 'Method' && (name === 'default' ? d.defaultExport : d.exported && d.qualifiedName === name),
    );
    if (cjs && !mod.exports.length) {
      return this.match(path, cjs);
    }

    return { status: 'unresolved', reason: `'${name}' is not exported` };
  }

  private async resolveLocal(
    path: string,
    mod: ModuleInfo,
    localName: string | undefined,
    isDefault: boolean,
    visited: Set<string>,
    depth: number,
  ): Promise<Resolution> {
    const decl = localName
      ? mod.declarations.find((d) => d.qualifiedName === localName && d.kind !== 'Method')
      : mod.declarations.find((d) => d.defaultExport && d.kind !== 'Method');
    if (decl) {
      return this.match(path, decl);
    }
    if (localName) {
      // Forwarded import: import { a as b } from './m'; export { b }
      for (const imp of mod.imports) {
        const binding = imp.bindings?.find((b) => b.local === localName);
        if (binding) {
          if (!imp.resolvedPath) {
            return { status: 'unresolved', reason: `cannot resolve module '${imp.specifier}'` };
          }
          return this.resolveIn(normalizePath(imp.resolvedPath), binding.imported, visited, depth + 1);
        }
      }
    }
    return { status: 'unresolved', reason: isDefault ? 'default export is not a declaration' : `no declaration for '${localName}'` };
  }

  private match(path: string, decl: Declaration): Resolution {
    const record = this.deps.findRecord(path, decl.qualifiedName, decl.kind);
    return record
      ? { status: 'resolved', filePath: path, record }
      : { status: 'unresolved', reason: 'declaration not in index' };
  }
}
