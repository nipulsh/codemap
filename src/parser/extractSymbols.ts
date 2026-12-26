import * as ts from 'typescript';
import type { CalleeRef, ImportSpec, SymbolInfo, SymbolKind } from './types';

function lineOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function isExported(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

export function looksLikeComponent(
  name: string,
  node: ts.Node,
  sourceFile: ts.SourceFile,
): boolean {
  if (!/^[A-Z]/.test(name)) {
    return false;
  }
  const text = node.getText(sourceFile);
  return (
    /React\.(FC|FunctionComponent|Component)/.test(text) ||
    /<[A-Za-z]/.test(text) ||
    /jsx|tsx/i.test(sourceFile.fileName)
  );
}

function pushSymbol(
  symbols: SymbolInfo[],
  sourceFile: ts.SourceFile,
  name: string,
  kind: SymbolKind,
  node: ts.Node,
  exported: boolean,
): void {
  symbols.push({
    name,
    kind,
    line: lineOf(sourceFile, node.getStart(sourceFile)),
    exported,
    start: node.getStart(sourceFile),
    end: node.getEnd(),
  });
}

/**
 * Extract top-level functions, classes, interfaces, enums, and React components.
 */
export function extractSymbols(sourceFile: ts.SourceFile): SymbolInfo[] {
  const symbols: SymbolInfo[] = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const kind: SymbolKind =
        looksLikeComponent(name, stmt, sourceFile) ? 'Component' : 'Function';
      pushSymbol(symbols, sourceFile, name, kind, stmt, isExported(stmt));
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const kind: SymbolKind =
        looksLikeComponent(name, stmt, sourceFile) ? 'Component' : 'Class';
      pushSymbol(symbols, sourceFile, name, kind, stmt, isExported(stmt));
      continue;
    }

    if (ts.isInterfaceDeclaration(stmt)) {
      pushSymbol(
        symbols,
        sourceFile,
        stmt.name.text,
        'Interface',
        stmt,
        isExported(stmt),
      );
      continue;
    }

    if (ts.isEnumDeclaration(stmt)) {
      pushSymbol(
        symbols,
        sourceFile,
        stmt.name.text,
        'Enum',
        stmt,
        isExported(stmt),
      );
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const exported = isExported(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) {
          continue;
        }
        const name = decl.name.text;
        const init = decl.initializer;
        if (
          ts.isArrowFunction(init) ||
          ts.isFunctionExpression(init)
        ) {
          const kind: SymbolKind =
            looksLikeComponent(name, decl, sourceFile)
              ? 'Component'
              : 'Function';
          pushSymbol(symbols, sourceFile, name, kind, decl, exported);
        } else if (
          ts.isCallExpression(init) &&
          /^[A-Z]/.test(name)
        ) {
          // const Foo = memo(() => ...) / forwardRef(...)
          const text = init.getText(sourceFile);
          if (
            /memo|forwardRef|styled/.test(text) ||
            looksLikeComponent(name, decl, sourceFile)
          ) {
            pushSymbol(symbols, sourceFile, name, 'Component', decl, exported);
          }
        }
      }
    }
  }

  return symbols;
}

interface ImportBinding {
  localName: string;
  importedName: string;
  resolvedPath?: string;
  /** Module specifier as written (`'react'`, `'./Banner'`). */
  specifier?: string;
}

function collectImportBindings(imports: ImportSpec[]): Map<string, ImportBinding> {
  const map = new Map<string, ImportBinding>();
  for (const imp of imports) {
    for (const name of imp.names) {
      if (name === '*' || name === 'default') {
        // default: often imported as a local alias we don't track without AST;
        // handled via AST walk below when we have the source.
        continue;
      }
      map.set(name, {
        localName: name,
        importedName: name,
        resolvedPath: imp.resolvedPath,
        specifier: imp.specifier,
      });
    }
  }
  return map;
}

function collectImportBindingsFromAst(
  sourceFile: ts.SourceFile,
  imports: ImportSpec[],
): Map<string, ImportBinding> {
  const bySpecifier = new Map(
    imports.map((i) => [i.specifier, i] as const),
  );
  const map = new Map<string, ImportBinding>();

  for (const stmt of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !stmt.moduleSpecifier ||
      !ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      continue;
    }
    const specifier = stmt.moduleSpecifier.text;
    const imp = bySpecifier.get(specifier);
    const resolvedPath = imp?.resolvedPath;
    const clause = stmt.importClause;
    if (!clause) {
      continue;
    }
    if (clause.name) {
      map.set(clause.name.text, {
        localName: clause.name.text,
        importedName: 'default',
        resolvedPath,
        specifier,
      });
    }
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        map.set(clause.namedBindings.name.text, {
          localName: clause.namedBindings.name.text,
          importedName: '*',
          resolvedPath,
          specifier,
        });
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const local = el.name.text;
          const imported = el.propertyName?.text ?? local;
          map.set(local, {
            localName: local,
            importedName: imported,
            resolvedPath,
            specifier,
          });
        }
      }
    }
  }

  // Fallback for names from ImportSpec
  for (const [k, v] of collectImportBindings(imports)) {
    if (!map.has(k)) {
      map.set(k, v);
    }
  }

  return map;
}

function calleeNameFromExpression(
  expr: ts.Expression,
): { name: string; memberOf?: string } | undefined {
  if (ts.isIdentifier(expr)) {
    return { name: expr.text };
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    if (ts.isIdentifier(expr.expression)) {
      return { name: expr.name.text, memberOf: expr.expression.text };
    }
    return { name: expr.name.text };
  }
  return undefined;
}

/** Strip `x!`, `(x)` and `x as T` wrappers around a receiver expression. */
function unwrap(expr: ts.Expression): ts.Expression {
  let e = expr;
  for (;;) {
    if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) {
      e = e.expression;
    } else if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) {
      e = e.expression;
    } else {
      return e;
    }
  }
}

/** `Foo`, `Foo<T>`, `Foo | undefined` → `Foo`; anything else → undefined. */
function typeName(type: ts.TypeNode | undefined): string | undefined {
  if (!type) {
    return undefined;
  }
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    return type.typeName.text;
  }
  if (ts.isParenthesizedTypeNode(type)) {
    return typeName(type.type);
  }
  if (ts.isUnionTypeNode(type)) {
    const named = type.types
      .map((t) => typeName(t))
      .filter((n): n is string => n !== undefined);
    return named.length === 1 ? named[0] : undefined;
  }
  return undefined;
}

/** Class a value expression is an instance of: `new Foo()`, `x as Foo`. */
function ownerOfValue(expr: ts.Expression | undefined): string | undefined {
  if (!expr) {
    return undefined;
  }
  if (ts.isAsExpression(expr)) {
    return typeName(expr.type);
  }
  const e = unwrap(expr);
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression)) {
    return e.expression.text;
  }
  return undefined;
}

function declaredOwner(
  type: ts.TypeNode | undefined,
  init: ts.Expression | undefined,
): string | undefined {
  return typeName(type) ?? ownerOfValue(init);
}

/**
 * Top-level names in a file that hold an instance of a class, plus what the
 * default export is (`export default class X`, `export default new X()`).
 * Lets `importedSingleton.method()` resolve to `Class.method` in that file.
 */
export function instanceOwners(sourceFile: ts.SourceFile): Map<string, string> {
  const owners = new Map<string, string>();
  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) {
          continue;
        }
        const owner = declaredOwner(decl.type, decl.initializer);
        if (owner) {
          owners.set(decl.name.text, owner);
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const mods = ts.getModifiers(stmt) ?? [];
      if (mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
        owners.set('default', stmt.name.text);
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const value = unwrap(stmt.expression);
      const owner = ownerOfValue(stmt.expression);
      if (owner) {
        owners.set('default', owner);
      } else if (ts.isIdentifier(value)) {
        owners.set('default', owners.get(value.text) ?? value.text);
      }
    }
  }
  return owners;
}

function topLevelClassNames(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if ((ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) && stmt.name) {
      names.add(stmt.name.text);
    }
  }
  return names;
}

/** Field name → class, from typed fields, `= new X()`, parameter properties and constructor assignments. */
function classFieldOwners(cls: ts.ClassLikeDeclaration): Map<string, string> {
  const fields = new Map<string, string>();
  for (const member of cls.members) {
    if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
      const owner = declaredOwner(member.type, member.initializer);
      if (owner) {
        fields.set(member.name.text, owner);
      }
    }
    if (ts.isConstructorDeclaration(member)) {
      const params = new Map<string, string>();
      for (const p of member.parameters) {
        if (!ts.isIdentifier(p.name)) {
          continue;
        }
        const owner = typeName(p.type);
        if (owner) {
          params.set(p.name.text, owner);
          if (ts.isParameterPropertyDeclaration(p, member)) {
            fields.set(p.name.text, owner);
          }
        }
      }
      const visit = (node: ts.Node): void => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(node.left) &&
          node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
          !fields.has(node.left.name.text)
        ) {
          const right = unwrap(node.right);
          const owner =
            ownerOfValue(node.right) ??
            (ts.isIdentifier(right) ? params.get(right.text) : undefined);
          if (owner) {
            fields.set(node.left.name.text, owner);
          }
        }
        ts.forEachChild(node, visit);
      };
      if (member.body) {
        visit(member.body);
      }
    }
  }
  return fields;
}

/** Parameter / local variable name → class, for one function (flat scope). */
function localOwners(fn: ts.Node, body: ts.Node): Map<string, string> {
  const locals = new Map<string, string>();
  const params =
    ts.isFunctionLike(fn) ? fn.parameters : undefined;
  for (const p of params ?? []) {
    if (ts.isIdentifier(p.name)) {
      const owner = declaredOwner(p.type, p.initializer);
      if (owner) {
        locals.set(p.name.text, owner);
      }
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const owner = declaredOwner(node.type, node.initializer);
      if (owner) {
        locals.set(node.name.text, owner);
      }
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.parent !== fn) {
      const owner = typeName(node.type);
      if (owner) {
        locals.set(node.name.text, owner);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return locals;
}

/** The function-like node behind a declaration (`const f = () => …`, `memo(() => …)`, `x = () => …`). */
function functionOf(node: ts.Node): ts.Node {
  const init =
    ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)
      ? node.initializer
      : undefined;
  if (!init) {
    return node;
  }
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
    return init;
  }
  if (ts.isCallExpression(init)) {
    const fn = init.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
    if (fn) {
      return fn;
    }
  }
  return node;
}

interface TargetFunction {
  node: ts.Node;
  /** Enclosing class, for `this.x()` and `this.field.x()`. */
  cls?: ts.ClassLikeDeclaration;
  className?: string;
}

/**
 * Resolve immediate callees inside a named function. `functionName` is a
 * top-level function / const, or `Owner.member` for a class member (method,
 * accessor, constructor, arrow-function property) or an object-literal member.
 *
 * Member calls resolve to `Class.method` when the receiver's class is known:
 * `this.m()`, `this.field.m()` (typed fields, `= new X()`, constructor
 * parameter properties / assignments), typed parameters and locals,
 * `new X().m()`, static `X.m()`, and imported names (`Imported.m`, mapped to
 * the class later by the resolver when the import is an instance).
 * Does not parse other files.
 */
export function resolveFunctionCallees(
  sourceFile: ts.SourceFile,
  functionName: string,
  imports: ImportSpec[],
  localSymbols: SymbolInfo[],
): CalleeRef[] {
  const bindings = collectImportBindingsFromAst(sourceFile, imports);
  const localNames = new Set(localSymbols.map((s) => s.name));
  const localClasses = topLevelClassNames(sourceFile);
  const callees: CalleeRef[] = [];
  const seen = new Set<string>();

  const target = findFunctionNode(sourceFile, functionName);
  if (!target) {
    return [];
  }

  const body = getBody(target.node);
  if (!body) {
    return [];
  }

  const fields = target.cls ? classFieldOwners(target.cls) : new Map<string, string>();
  const locals = localOwners(functionOf(target.node), body);

  const push = (callee: CalleeRef): void => {
    const key = `${callee.targetFile ?? ''}:${callee.name}:${callee.local}`;
    if (!seen.has(key)) {
      seen.add(key);
      callees.push(callee);
    }
  };

  /** Callee for `owner.member()` when `owner` is a class / interface name. */
  const typedCallee = (
    owner: string,
    member: string,
    line: number,
    isAwait: boolean,
  ): CalleeRef | undefined => {
    if (localClasses.has(owner)) {
      return { name: `${owner}.${member}`, local: true, async: isAwait || undefined, line };
    }
    const binding = bindings.get(owner);
    if (binding?.resolvedPath && binding.importedName !== '*') {
      return {
        name: `${binding.importedName}.${member}`,
        targetFile: binding.resolvedPath,
        importedName: binding.importedName,
        local: false,
        async: isAwait || undefined,
        line,
      };
    }
    return undefined;
  };

  const memberCallee = (
    expr: ts.PropertyAccessExpression,
    thisAvailable: boolean,
    line: number,
    isAwait: boolean,
  ): CalleeRef | undefined => {
    if (!ts.isIdentifier(expr.name)) {
      return undefined;
    }
    const member = expr.name.text;
    const receiver = unwrap(expr.expression);
    if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
      return thisAvailable && target.className
        ? { name: `${target.className}.${member}`, local: true, async: isAwait || undefined, line }
        : undefined;
    }
    if (
      ts.isPropertyAccessExpression(receiver) &&
      unwrap(receiver.expression).kind === ts.SyntaxKind.ThisKeyword &&
      thisAvailable
    ) {
      const owner = fields.get(receiver.name.text);
      return owner ? typedCallee(owner, member, line, isAwait) : undefined;
    }
    if (ts.isNewExpression(receiver) && ts.isIdentifier(receiver.expression)) {
      return typedCallee(receiver.expression.text, member, line, isAwait);
    }
    if (ts.isIdentifier(receiver)) {
      const owner = locals.get(receiver.text);
      if (owner) {
        return typedCallee(owner, member, line, isAwait);
      }
      if (localClasses.has(receiver.text)) {
        return typedCallee(receiver.text, member, line, isAwait);
      }
      const binding = bindings.get(receiver.text);
      if (binding?.resolvedPath && binding.importedName !== '*') {
        return typedCallee(receiver.text, member, line, isAwait);
      }
    }
    return undefined;
  };

  /**
   * What `name` / `memberOf.name` refers to: an import (file + module), a
   * top-level symbol here, or nothing known (a global, a value's method).
   */
  const refFor = (info: { name: string; memberOf?: string }): Omit<CalleeRef, 'line'> => {
    if (info.memberOf) {
      const ns = bindings.get(info.memberOf);
      if (ns?.importedName === '*') {
        return {
          name: info.name,
          ...(ns.resolvedPath ? { targetFile: ns.resolvedPath, importedName: info.name } : {}),
          local: false,
          ...(ns.specifier ? { module: ns.specifier } : {}),
        };
      }
      if (localNames.has(info.memberOf)) {
        // member of a local non-class value (e.g. an object literal)
        return { name: `${info.memberOf}.${info.name}`, local: true };
      }
      return { name: info.name, local: false };
    }
    const binding = bindings.get(info.name);
    if (binding) {
      return {
        name: binding.importedName === 'default' || binding.importedName === '*' ? info.name : binding.importedName,
        ...(binding.resolvedPath
          ? { targetFile: binding.resolvedPath, importedName: binding.importedName }
          : {}),
        local: false,
        ...(binding.specifier ? { module: binding.specifier } : {}),
      };
    }
    return { name: info.name, local: localNames.has(info.name) || localClasses.has(info.name) };
  };

  /** `<Banner />`, `<UI.Item />`, `<motion.div />`; HTML tags (`<div>`) are not uses. */
  const jsxRef = (tag: ts.JsxTagNameExpression): { name: string; memberOf?: string } | undefined => {
    if (ts.isIdentifier(tag)) {
      return /^[A-Z]/.test(tag.text) ? { name: tag.text } : undefined;
    }
    if (
      ts.isPropertyAccessExpression(tag) &&
      ts.isIdentifier(tag.expression) &&
      ts.isIdentifier(tag.name)
    ) {
      const ns = bindings.get(tag.expression.text);
      return ns?.importedName === '*'
        ? { name: tag.name.text, memberOf: tag.expression.text }
        : { name: `${tag.expression.text}.${tag.name.text}` };
    }
    return undefined;
  };

  const visit = (node: ts.Node, thisAvailable: boolean): void => {
    // `this` is rebound inside non-arrow functions.
    if (
      node !== body &&
      (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node))
    ) {
      ts.forEachChild(node, (c) => visit(c, false));
      return;
    }
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const ref = jsxRef(node.tagName);
      if (ref) {
        const r = refFor(ref);
        push({ ...r, local: r.local && !r.targetFile, via: 'jsx', line: lineOf(sourceFile, node.getStart(sourceFile)) });
      }
    } else if (ts.isNewExpression(node)) {
      const info = calleeNameFromExpression(node.expression);
      if (info) {
        const r = refFor(info);
        push({ ...r, local: r.local && !r.targetFile, via: 'new', line: lineOf(sourceFile, node.getStart(sourceFile)) });
      }
    } else if (ts.isCallExpression(node)) {
      if (ts.isElementAccessExpression(node.expression)) {
        const text = node.expression.getText(sourceFile);
        const key = `dynamic:${text}`;
        if (!seen.has(key)) {
          seen.add(key);
          callees.push({
            name: text,
            local: true,
            line: lineOf(sourceFile, node.getStart(sourceFile)),
          });
        }
        ts.forEachChild(node, (c) => visit(c, thisAvailable));
        return;
      }

      const line = lineOf(sourceFile, node.getStart(sourceFile));
      const isAwaitCall = ts.isAwaitExpression(node.parent);
      const typed = ts.isPropertyAccessExpression(node.expression)
        ? memberCallee(node.expression, thisAvailable, line, isAwaitCall)
        : undefined;
      if (typed) {
        push(typed);
        ts.forEachChild(node, (c) => visit(c, thisAvailable));
        return;
      }

      const info = calleeNameFromExpression(node.expression);
      if (info) {
        const isAwait =
          isAwaitCall ||
          (ts.isPropertyAccessExpression(node.expression) &&
            info.name === 'then');

        const { name, targetFile, importedName, local, module } = refFor(info);

        // Skip builtins / noise
        if (
          !['console', 'require', 'fetch', 'JSON', 'Math', 'Object', 'Array', 'Promise', 'Error'].includes(
            info.memberOf ?? info.name,
          ) &&
          !(info.memberOf === 'console')
        ) {
          push({
            name,
            targetFile,
            ...(importedName ? { importedName } : {}),
            local: local && !targetFile,
            async: isAwait || undefined,
            line,
            ...(module ? { module } : {}),
          });
        }
      }
    }
    ts.forEachChild(node, (c) => visit(c, thisAvailable));
  };

  visit(body, true);
  return callees;
}

function memberMatches(
  member: ts.ClassElement | ts.ObjectLiteralElementLike,
  name: string,
): boolean {
  if (ts.isConstructorDeclaration(member)) {
    return name === 'constructor';
  }
  const memberName = member.name;
  if (!memberName) {
    return false;
  }
  const text =
    ts.isIdentifier(memberName) || ts.isStringLiteral(memberName) || ts.isPrivateIdentifier(memberName)
      ? memberName.text
      : undefined;
  if (text !== name) {
    return false;
  }
  if (
    ts.isMethodDeclaration(member) ||
    ts.isGetAccessorDeclaration(member) ||
    ts.isSetAccessorDeclaration(member)
  ) {
    return true;
  }
  if (ts.isPropertyDeclaration(member) || ts.isPropertyAssignment(member)) {
    const init = member.initializer;
    return !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
  }
  return false;
}

function findMember(
  sourceFile: ts.SourceFile,
  owner: string,
  member: string,
): TargetFunction | undefined {
  for (const stmt of sourceFile.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === owner) {
      const found = stmt.members.find((m) => memberMatches(m, member));
      return found ? { node: found, cls: stmt, className: owner } : undefined;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== owner || !decl.initializer) {
          continue;
        }
        const init = unwrap(decl.initializer);
        if (ts.isClassExpression(init)) {
          const found = init.members.find((m) => memberMatches(m, member));
          return found ? { node: found, cls: init, className: owner } : undefined;
        }
        if (ts.isObjectLiteralExpression(init)) {
          const found = init.properties.find((p) => memberMatches(p, member));
          return found ? { node: found } : undefined;
        }
      }
    }
  }
  return undefined;
}

function findFunctionNode(
  sourceFile: ts.SourceFile,
  functionName: string,
): TargetFunction | undefined {
  const dot = functionName.indexOf('.');
  if (dot > 0) {
    return findMember(sourceFile, functionName.slice(0, dot), functionName.slice(dot + 1));
  }
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === functionName) {
      return { node: stmt };
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.name.text === functionName &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) ||
            ts.isFunctionExpression(decl.initializer) ||
            ts.isCallExpression(decl.initializer))
        ) {
          return { node: decl };
        }
      }
    }
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === functionName) {
      return { node: stmt, cls: stmt, className: functionName };
    }
  }
  return undefined;
}

function getBody(node: ts.Node): ts.Node | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    return node.body ?? node;
  }
  if (
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return node.body;
  }
  if ((ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer) {
    const init = node.initializer;
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
      return init.body;
    }
    return undefined;
  }
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const init = node.initializer;
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
      return init.body;
    }
    if (ts.isCallExpression(init)) {
      // memo(() => ...) — dig into first arrow/function arg
      for (const arg of init.arguments) {
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
          return arg.body;
        }
      }
      return init;
    }
  }
  if (ts.isClassDeclaration(node)) {
    return node;
  }
  return node;
}
