import * as ts from 'typescript';
import type { ImportSpec, SymbolInfo } from './types';

/** Where an imported binding is used: by which top-level symbols, and/or at module level. */
export interface BindingUse {
  /** Local name in this file (`import { a as b }` → `b`). */
  local: string;
  /** Innermost graph symbols (by name + kind) whose body references it. */
  users: Array<{ name: string; kind: string }>;
  /** Referenced outside every symbol (e.g. `router.get('/', handler)`). */
  topLevel: boolean;
}

/** An identifier that refers to a binding (not a property / key / declaration name). */
export function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) {
    return false;
  }
  if (ts.isPropertyAccessExpression(p) && p.name === id) {
    return false;
  }
  if (ts.isQualifiedName(p) && p.right === id) {
    return false;
  }
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) ||
    ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) ||
    ts.isEnumMember(p) || ts.isJsxAttribute(p)) && p.name === id) {
    return false;
  }
  if ((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) ||
    ts.isParameter(p) || ts.isBindingElement(p) || ts.isInterfaceDeclaration(p) ||
    ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p)) && p.name === id) {
    return false;
  }
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) {
    return false;
  }
  if (ts.isExportSpecifier(p) && p.propertyName === undefined && p.parent.parent.moduleSpecifier) {
    return false; // `export { x } from './m'` names the other module's export, not our binding
  }
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) {
    return false;
  }
  return true;
}

/**
 * For every imported binding, which symbols use it. No scope analysis: a local
 * variable that shadows an import name is counted as a use.
 */
export function extractBindingUses(sf: ts.SourceFile, imports: ImportSpec[], symbols: SymbolInfo[]): BindingUse[] {
  const locals = new Set(imports.flatMap((i) => (i.bindings ?? []).map((b) => b.local)));
  if (locals.size === 0) {
    return [];
  }
  const found = new Map<string, { users: Map<string, { name: string; kind: string }>; topLevel: boolean }>();

  const ownerAt = (pos: number): SymbolInfo | undefined => {
    let best: SymbolInfo | undefined;
    for (const s of symbols) {
      if (s.start <= pos && pos < s.end && (!best || s.end - s.start < best.end - best.start)) {
        best = s;
      }
    }
    return best;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      return;
    }
    if (ts.isIdentifier(node) && locals.has(node.text) && isReference(node)) {
      const entry = found.get(node.text) ?? { users: new Map(), topLevel: false };
      found.set(node.text, entry);
      const owner = ownerAt(node.getStart(sf));
      if (owner) {
        entry.users.set(`${owner.kind}:${owner.name}`, { name: owner.name, kind: owner.kind });
      } else {
        entry.topLevel = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return [...found].map(([local, e]) => ({ local, users: [...e.users.values()], topLevel: e.topLevel }));
}
