import type { ImportSpec } from '../parser/types';
import { normalizePath } from '../utils/path';

/**
 * What each imported (workspace) file provides to the importer, for the
 * import-edge hover label: `route`, `beta as b`, `default as Svc`,
 * `* as util`, `type T`. Unresolved (package) imports are skipped; side-effect
 * and dynamic imports give an empty list.
 */
/** Hover label of one import binding: `a`, `a as b`, `default as X`, `* as ns`, `type T`. */
export function bindingLabel(b: { local: string; imported: string; typeOnly?: boolean }, typeOnly: boolean): string {
  const base = b.imported === '*' ? `* as ${b.local}` : b.imported === b.local ? b.local : `${b.imported} as ${b.local}`;
  return typeOnly || b.typeOnly ? `type ${base}` : base;
}

export function importNamesByPath(imports: ImportSpec[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const imp of imports) {
    if (!imp.resolvedPath) {
      continue;
    }
    const path = normalizePath(imp.resolvedPath);
    const list = out.get(path) ?? [];
    out.set(path, list);
    // `export * from` has the name '*' and no binding: nothing to show.
    const entries = imp.bindings?.length
      ? imp.bindings.map((b) => ({ name: bindingLabel(b, false), label: bindingLabel(b, imp.isTypeOnly) }))
      : imp.names.filter((n) => n !== '*').map((n) => ({ name: n, label: imp.isTypeOnly ? `type ${n}` : n }));
    for (const { name, label } of entries) {
      // `x` and `type x` for the same binding: keep the value import only.
      if (!list.includes(label) && !list.includes(name)) {
        list.push(label);
      }
    }
  }
  return out;
}
