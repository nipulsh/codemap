import type { BindingUse } from '../parser/bindingUses';
import type { ExportSpec, ImportSpec, SymbolInfo } from '../parser/types';
import { normalizePath } from '../utils/path';
import { bindingLabel } from './importFlow';

/** The parts of a parse the trace needs (a `CachedFileParse` fits). */
export interface ParsedFile {
  imports: ImportSpec[];
  exports: ExportSpec[];
  bindingUses?: BindingUse[];
  symbols: SymbolInfo[];
}

/** One import relation of the traced file / symbol with another file (or package). */
export interface TraceRef {
  /** The other file (absolute), or the package specifier when `external`. */
  path: string;
  external: boolean;
  kind: 'imports' | 'dynamicImport';
  /** Imported names as written (`a`, `a as b`, `default as X`, `* as ns`, `type T`). */
  names: string[];
  /** Functions in the importing file that use those names; `(top level)` for module-level use. */
  users: string[];
  /** Importer reached the traced file through this barrel (it imported the barrel). */
  via?: string;
  /** The other file re-exports the traced file / symbol (`export … from`). */
  reExport?: boolean;
}

export interface ImportTrace {
  /** What the traced file / symbol imports. */
  imports: TraceRef[];
  /** Workspace files that import it (directly, through barrels) or re-export it. */
  importedBy: TraceRef[];
}

export const TOP_LEVEL = '(top level)';
const CALLABLE = new Set(['Function', 'Component', 'Method']);
const MAX_STEPS = 10_000;

function userLabel(u: { name: string; kind: string }): string {
  return CALLABLE.has(u.kind) ? `${u.name}()` : u.name;
}

function pushUnique(list: string[], items: Iterable<string>): void {
  for (const i of items) {
    if (!list.includes(i)) {
      list.push(i);
    }
  }
}

/** Users (functions / top level) of the given local bindings in a file. */
function usersOf(file: ParsedFile, locals: string[]): string[] {
  const out: string[] = [];
  let top = false;
  for (const local of locals) {
    const use = file.bindingUses?.find((u) => u.local === local);
    if (!use) {
      continue;
    }
    pushUnique(out, use.users.map(userLabel));
    top ||= use.topLevel;
  }
  if (top) {
    out.push(TOP_LEVEL);
  }
  return out;
}

function bindingsOf(imp: ImportSpec): Array<{ local: string; imported: string; typeOnly?: boolean }> {
  if (imp.bindings?.length) {
    return imp.bindings;
  }
  return imp.names.filter((n) => n !== '*').map((n) => ({ local: n, imported: n }));
}

/** Merges refs with the same other file / kind / barrel, keeping first-seen order. */
class RefSet {
  private readonly refs = new Map<string, TraceRef>();
  add(ref: TraceRef): void {
    const key = `${ref.kind}|${ref.path}|${ref.via ?? ''}|${ref.reExport ? 'r' : ''}`;
    const existing = this.refs.get(key);
    if (!existing) {
      this.refs.set(key, { ...ref, names: [...ref.names], users: [...ref.users] });
      return;
    }
    pushUnique(existing.names, ref.names);
    const top = existing.users.includes(TOP_LEVEL) || ref.users.includes(TOP_LEVEL);
    existing.users = existing.users.filter((u) => u !== TOP_LEVEL);
    pushUnique(existing.users, ref.users.filter((u) => u !== TOP_LEVEL));
    if (top) {
      existing.users.push(TOP_LEVEL);
    }
  }
  list(): TraceRef[] {
    return [...this.refs.values()];
  }
}

function importsOf(path: string, file: ParsedFile, symbol: string | undefined): TraceRef[] {
  const refs = new RefSet();
  for (const imp of file.imports) {
    const other = imp.resolvedPath ? normalizePath(imp.resolvedPath) : imp.specifier;
    const base = { path: other, external: !imp.resolvedPath, kind: imp.kind === 'dynamic' ? 'dynamicImport' : 'imports' } as const;
    if (other === path) {
      continue;
    }
    const bindings = bindingsOf(imp);
    if (symbol === undefined) {
      refs.add({ ...base, names: bindings.map((b) => bindingLabel(b, imp.isTypeOnly)), users: usersOf(file, bindings.map((b) => b.local)) });
      continue;
    }
    // A symbol imports what its own body uses.
    const used = bindings.filter((b) => file.bindingUses?.some((u) => u.local === b.local && u.users.some((x) => x.name === symbol)));
    if (used.length) {
      refs.add({ ...base, names: used.map((b) => bindingLabel(b, imp.isTypeOnly)), users: [] });
    }
  }
  return refs.list();
}

/** What a file makes importable from the traced target: everything, or some export names. */
interface Exposure {
  all: boolean;
  names: Set<string>;
}

function exportNamesOf(file: ParsedFile, symbol: string): Set<string> {
  const names = new Set<string>();
  for (const e of file.exports) {
    if (!e.isReExport && (e.localName ?? e.name) === symbol) {
      names.add(e.isDefault ? 'default' : e.name);
    }
  }
  return names;
}

/** Files that expose the target (itself, plus barrels re-exporting it, transitively). */
function exposures(
  path: string,
  start: Exposure,
  parses: Map<string, ParsedFile>,
  reExports: RefSet,
): Map<string, Exposure> {
  const out = new Map<string, Exposure>([[path, start]]);
  const queue = [path];
  let steps = 0;
  while (queue.length && steps++ < MAX_STEPS) {
    const from = queue.shift()!;
    const src = out.get(from)!;
    for (const [barrel, file] of parses) {
      if (barrel === path) {
        continue;
      }
      for (const e of file.exports) {
        if (!e.isReExport || !e.fromPath || normalizePath(e.fromPath) !== from) {
          continue;
        }
        const add: Exposure = { all: false, names: new Set() };
        let label: string | undefined;
        if (e.namespace) {
          add.names.add(e.name);
          label = `* as ${e.name}`;
        } else if (e.name === '*') {
          add.all = src.all;
          for (const n of src.names) {
            if (n !== 'default') {
              add.names.add(n);
            }
          }
          label = add.all || add.names.size ? '*' : undefined;
        } else {
          const source = e.sourceName ?? e.name;
          if (src.all || src.names.has(source)) {
            add.names.add(e.name);
            label = source === e.name ? e.name : `${source} as ${e.name}`;
          }
        }
        if (!label) {
          continue;
        }
        reExports.add({
          path: barrel,
          external: false,
          kind: 'imports',
          names: [label],
          users: [],
          reExport: true,
          ...(from !== path ? { via: from } : {}),
        });
        const cur = out.get(barrel);
        if (!cur) {
          out.set(barrel, add);
          queue.push(barrel);
          continue;
        }
        const before = cur.names.size + (cur.all ? 1 : 0);
        cur.all ||= add.all;
        for (const n of add.names) {
          cur.names.add(n);
        }
        if (cur.names.size + (cur.all ? 1 : 0) > before) {
          queue.push(barrel);
        }
      }
    }
  }
  return out;
}

function reExportsFrom(file: ParsedFile, from: string): boolean {
  return file.exports.some((e) => e.isReExport && !!e.fromPath && normalizePath(e.fromPath) === from);
}

function importedByOf(path: string, target: ParsedFile, symbol: string | undefined, parses: Map<string, ParsedFile>): TraceRef[] {
  const start: Exposure = symbol === undefined ? { all: true, names: new Set() } : { all: false, names: exportNamesOf(target, symbol) };
  if (!start.all && start.names.size === 0) {
    return []; // not exported
  }
  const refs = new RefSet();
  const exposed = exposures(path, start, parses, refs);
  for (const [importer, file] of parses) {
    if (importer === path) {
      continue;
    }
    for (const imp of file.imports) {
      const from = imp.resolvedPath ? normalizePath(imp.resolvedPath) : undefined;
      const ex = from ? exposed.get(from) : undefined;
      if (!from || !ex) {
        continue;
      }
      const via = from !== path ? { via: from } : {};
      const bindings = bindingsOf(imp);
      if (imp.kind === 'static' && !imp.bindings?.length && reExportsFrom(file, from)) {
        continue; // the parser's import entry for `export … from`: listed as a re-export already
      }
      if (imp.kind === 'dynamic' || bindings.length === 0) {
        if (ex.all) {
          refs.add({ path: importer, external: false, kind: imp.kind === 'dynamic' ? 'dynamicImport' : 'imports', names: [], users: [], ...via });
        }
        continue;
      }
      const hit = bindings.filter((b) => ex.all || b.imported === '*' || ex.names.has(b.imported));
      if (hit.length) {
        refs.add({
          path: importer,
          external: false,
          kind: 'imports',
          names: hit.map((b) => bindingLabel(b, imp.isTypeOnly)),
          users: usersOf(file, hit.map((b) => b.local)),
          ...via,
        });
      }
    }
  }
  return refs.list().sort((a, b) => a.path.localeCompare(b.path) || (a.via ?? '').localeCompare(b.via ?? ''));
}

/**
 * The real imports and importers of a file, or of one symbol in it, from the
 * parses of the whole workspace (not from what is drawn on the graph).
 */
export function traceImportsOf(target: { path: string; symbol?: string }, parses: Map<string, ParsedFile>): ImportTrace {
  const path = normalizePath(target.path);
  const file = parses.get(path);
  if (!file) {
    return { imports: [], importedBy: [] };
  }
  return {
    imports: importsOf(path, file, target.symbol),
    importedBy: importedByOf(path, file, target.symbol, parses),
  };
}
