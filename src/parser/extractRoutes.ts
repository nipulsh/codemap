import * as ts from 'typescript';
import type { ImportSpec, SymbolInfo } from './types';
import type {
  HttpMethod,
  RouteConfidence,
  RouteDefinition,
  RouteFramework,
} from '../routes/types';
import { normalizePath } from '../utils/path';

const HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
  'all',
]);

const EXPRESS_MODULE_SPECIFIERS = new Set(['express', 'express/lib/express']);

function lineOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function normalizeRoutePath(prefix: string | undefined, routePath: string): string {
  const p = (prefix ?? '').replace(/\/+$/, '');
  const r = routePath.startsWith('/') ? routePath : `/${routePath}`;
  if (!p) {
    return r;
  }
  return `${p}${r}`.replace(/\/+/g, '/');
}

function methodUpper(name: string): HttpMethod {
  return name.toUpperCase() as HttpMethod;
}

function buildRouteId(
  method: HttpMethod,
  path: string,
  sourceFile: string,
  line: number,
  framework: RouteFramework = 'express',
): string {
  return `route:${framework}:${method}:${path}:${normalizePath(sourceFile)}:${line}`;
}

function isExpressCall(node: ts.CallExpression): boolean {
  return (
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'express' &&
    node.arguments.length === 0
  );
}

function isExpressRouterCall(node: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(node.expression)) {
    return false;
  }
  return (
    node.expression.name.text === 'Router' &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'express'
  );
}

function isRouterIdentifierCall(
  node: ts.CallExpression,
  bindings: Map<string, string>,
): boolean {
  if (!ts.isIdentifier(node.expression)) {
    return false;
  }
  const imported = bindings.get(node.expression.text);
  return imported === 'Router' || imported === 'default';
}

function isExpressModuleSpecifier(specifier: string): boolean {
  return (
    EXPRESS_MODULE_SPECIFIERS.has(specifier) ||
    specifier === 'express' ||
    /^express\//.test(specifier)
  );
}

function collectExpressImportBindings(
  sourceFile: ts.SourceFile,
): Map<string, string> {
  const bindings = new Map<string, string>();

  for (const stmt of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !stmt.moduleSpecifier ||
      !ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      continue;
    }
    if (!isExpressModuleSpecifier(stmt.moduleSpecifier.text)) {
      continue;
    }

    const clause = stmt.importClause;
    if (!clause) {
      continue;
    }
    if (clause.name) {
      bindings.set(clause.name.text, 'default');
    }
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const local = el.name.text;
        const imported = el.propertyName?.text ?? local;
        bindings.set(local, imported);
      }
    }
  }

  return bindings;
}

function isExpressInitializer(
  init: ts.Expression,
  bindings: Map<string, string>,
): boolean {
  if (ts.isCallExpression(init)) {
    if (isExpressCall(init)) {
      return true;
    }
    if (isExpressRouterCall(init)) {
      return true;
    }
    if (isRouterIdentifierCall(init, bindings)) {
      return true;
    }
  }
  return false;
}

function getStringLiteralArg(expr: ts.Expression): string | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return undefined;
}

function resolveHandler(
  arg: ts.Expression,
  sourceFile: ts.SourceFile,
  symbols: SymbolInfo[],
): { handlerSymbol?: string; handlerLine?: number; handlerResolved: boolean } {
  const filePath = normalizePath(sourceFile.fileName);

  if (ts.isIdentifier(arg)) {
    const sym = symbols.find((s) => s.name === arg.text);
    return {
      handlerSymbol: arg.text,
      handlerLine: sym?.line,
      handlerResolved: !!sym,
    };
  }

  if (ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.name)) {
    const member = arg.name.text;
    const obj = ts.isIdentifier(arg.expression)
      ? arg.expression.text
      : undefined;
    const handlerSymbol = obj ? `${obj}.${member}` : member;
    const sym = symbols.find((s) => s.name === member || s.name === obj);
    return {
      handlerSymbol,
      handlerLine: sym?.line,
      handlerResolved: !!sym,
    };
  }

  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
    const line = lineOf(sourceFile, arg.getStart(sourceFile));
    return {
      handlerSymbol: `${filePath}:${line}:inline-handler`,
      handlerLine: line,
      handlerResolved: true,
    };
  }

  return { handlerResolved: false };
}

function findHandlerArgument(
  args: ts.NodeArray<ts.Expression>,
): ts.Expression | undefined {
  for (let i = args.length - 1; i >= 1; i--) {
    const arg = args[i];
    if (
      ts.isIdentifier(arg) ||
      ts.isPropertyAccessExpression(arg) ||
      ts.isArrowFunction(arg) ||
      ts.isFunctionExpression(arg)
    ) {
      return arg;
    }
  }
  return undefined;
}

function getReceiverIdentifier(
  expr: ts.PropertyAccessExpression,
): string | undefined {
  if (ts.isIdentifier(expr.expression)) {
    return expr.expression.text;
  }
  return undefined;
}

export interface ExtractExpressRoutesOptions {
  filePath: string;
  content: string;
  symbols?: SymbolInfo[];
  imports?: ImportSpec[];
}

/**
 * Extract Express HTTP routes from a single source file using AST analysis.
 */
export function extractExpressRoutes(
  options: ExtractExpressRoutesOptions,
): RouteDefinition[] {
  const sourceFile = parseRouteSource(options.filePath, options.content);
  return extractExpressFromSource(sourceFile, options);
}

function parseRouteSource(filePath: string, content: string): ts.SourceFile {
  const normalizedFile = normalizePath(filePath);
  return ts.createSourceFile(
    normalizedFile,
    content,
    ts.ScriptTarget.ES2022,
    true,
    /\.[jt]sx$/.test(normalizedFile) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function extractExpressFromSource(
  sourceFile: ts.SourceFile,
  options: ExtractExpressRoutesOptions,
): RouteDefinition[] {
  const { filePath, symbols = [] } = options;
  const normalizedFile = normalizePath(filePath);

  const expressBindings = collectExpressImportBindings(sourceFile);
  const expressVariables = new Set<string>();
  const mountPrefixes = new Map<string, { prefix?: string; unresolved: boolean }>();

  // Pass 1: detect express app/router variables (at any depth: `createApp()` factories)
  const visitForVariables = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isExpressInitializer(node.initializer, expressBindings)
    ) {
      expressVariables.add(node.name.text);
      mountPrefixes.set(node.name.text, { prefix: '', unresolved: false });
    }
    ts.forEachChild(node, visitForVariables);
  };
  visitForVariables(sourceFile);

  // Pass 2: resolve app.use("/prefix", router) mounts (may run multiple passes for nesting)
  const useCalls: Array<{
    parentVar: string;
    childVar: string;
    prefix?: string;
    unresolved: boolean;
    line: number;
  }> = [];

  const visitForMounts = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = getReceiverIdentifier(node.expression);
      const method = node.expression.name.text;

      if (receiver && method === 'use' && expressVariables.has(receiver)) {
        const args = node.arguments;
        if (args.length >= 2) {
          const prefixLit = getStringLiteralArg(args[0]);
          const childArg = args[1];
          if (ts.isIdentifier(childArg)) {
            useCalls.push({
              parentVar: receiver,
              childVar: childArg.text,
              prefix: prefixLit,
              unresolved: prefixLit === undefined,
              line: lineOf(sourceFile, node.getStart(sourceFile)),
            });
            expressVariables.add(childArg.text);
            if (!mountPrefixes.has(childArg.text)) {
              mountPrefixes.set(childArg.text, { prefix: undefined, unresolved: false });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visitForMounts);
  };
  visitForMounts(sourceFile);

  // Resolve mount prefix chains
  function resolveMountPrefix(varName: string, visited = new Set<string>()): {
    prefix?: string;
    unresolved: boolean;
  } {
    if (visited.has(varName)) {
      return { prefix: undefined, unresolved: true };
    }
    visited.add(varName);

    const direct = mountPrefixes.get(varName);
    const mountsTo = useCalls.filter((u) => u.childVar === varName);

    if (mountsTo.length === 0) {
      return direct ?? { prefix: '', unresolved: false };
    }

    // Use the last mount in source order for this child
    const mount = mountsTo[mountsTo.length - 1];
    if (mount.unresolved) {
      return { prefix: undefined, unresolved: true };
    }

    const parent = resolveMountPrefix(mount.parentVar, visited);
    if (parent.unresolved) {
      return { prefix: undefined, unresolved: true };
    }

    const combined = normalizeRoutePath(parent.prefix, mount.prefix ?? '');
    return { prefix: combined, unresolved: false };
  }

  for (const child of expressVariables) {
    mountPrefixes.set(child, resolveMountPrefix(child));
  }

  // Pass 3: extract route registrations
  const routes: RouteDefinition[] = [];

  const visitForRoutes = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const receiver = getReceiverIdentifier(node.expression);
      const methodName = node.expression.name.text;

      if (
        !receiver ||
        !HTTP_METHODS.has(methodName) ||
        !expressVariables.has(receiver)
      ) {
        ts.forEachChild(node, visitForRoutes);
        return;
      }

      const args = node.arguments;
      if (args.length < 2) {
        ts.forEachChild(node, visitForRoutes);
        return;
      }

      const routePathLit = getStringLiteralArg(args[0]);
      if (routePathLit === undefined) {
        ts.forEachChild(node, visitForRoutes);
        return;
      }

      const line = lineOf(sourceFile, node.getStart(sourceFile));
      const mount = mountPrefixes.get(receiver) ?? { prefix: '', unresolved: false };
      const fullPath = mount.unresolved
        ? routePathLit
        : normalizeRoutePath(mount.prefix, routePathLit);

      const handlerArg = findHandlerArgument(args);
      const handler = handlerArg
        ? resolveHandler(handlerArg, sourceFile, symbols)
        : { handlerResolved: false };

      let confidence: RouteConfidence = 'high';
      if (mount.unresolved) {
        confidence = 'low';
      } else if (!handler.handlerResolved) {
        confidence = 'medium';
      }

      const method = methodUpper(methodName);

      routes.push({
        id: buildRouteId(method, fullPath, normalizedFile, line),
        method,
        path: fullPath,
        framework: 'express',
        sourceFile: normalizedFile,
        line,
        handlerSymbol: handler.handlerSymbol,
        handlerLine: handler.handlerLine,
        routerVariable: receiver,
        mountPrefix: mount.prefix || undefined,
        confidence,
        handlerResolved: handler.handlerResolved,
        unresolvedMount: mount.unresolved || undefined,
      });
    }
    ts.forEachChild(node, visitForRoutes);
  };
  visitForRoutes(sourceFile);

  routes.sort((a, b) => {
    const cmp = a.sourceFile.localeCompare(b.sourceFile);
    return cmp !== 0 ? cmp : a.line - b.line;
  });

  return routes;
}

// ---------------------------------------------------------------------------
// JS/TS beyond Express: Fastify, Koa, Hono, NestJS, Next.js, and `app` / `router`
// received as a parameter. Static, one file at a time, no type checker.
// ---------------------------------------------------------------------------

export interface ExtractRoutesOptions extends ExtractExpressRoutesOptions {
  /** Workspace-relative path with `/` separators; needed for Next.js file routing. */
  relativePath?: string;
}

/** `/a` + `b/` + `/c` -> `/a/b/c`; no trailing slash except the root. */
function joinPaths(...parts: Array<string | undefined>): string {
  const segments: string[] = [];
  for (const part of parts) {
    for (const segment of (part ?? '').split('/')) {
      if (segment) {
        segments.push(segment);
      }
    }
  }
  return `/${segments.join('/')}`;
}

function moduleFramework(specifier: string): RouteFramework | undefined {
  if (specifier === 'fastify') {
    return 'fastify';
  }
  if (specifier === '@koa/router' || specifier === 'koa-router') {
    return 'koa';
  }
  if (specifier === 'hono' || specifier.startsWith('hono/') || specifier.startsWith('@hono/')) {
    return 'hono';
  }
  if (isExpressModuleSpecifier(specifier) || specifier === 'express-serve-static-core') {
    return 'express';
  }
  return undefined;
}

/** Parameter names that conventionally hold an app / router / plugin instance. */
const SERVER_PARAM_NAMES = new Set(['app', 'router', 'server', 'api', 'fastify', 'instance']);
/** Same, for names imported from another file (`import { app } from './app'`). */
// `api` is left out on purpose: `import { api } from './client'` is nearly always an HTTP client.
const SERVER_IMPORT_NAMES = new Set(['app', 'router', 'server']);

const PARAM_TYPE_FRAMEWORK: Record<string, RouteFramework | 'router'> = {
  Express: 'express',
  Application: 'express',
  IRouter: 'express',
  Router: 'router',
  FastifyInstance: 'fastify',
  Hono: 'hono',
  OpenAPIHono: 'hono',
};

type Evidence = 'declared' | 'plugin' | 'typed' | 'name';

interface ServerInfo {
  framework: RouteFramework;
  /** Prefix every route on this server gets (undefined = could not be resolved). */
  prefix: string | undefined;
  evidence: Evidence;
}

interface Binding {
  module: string;
  imported: string;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isAwaitExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

/** Local name -> module it came from, for imports and `require()` at the top level. */
function collectBindings(sourceFile: ts.SourceFile): Map<string, Binding> {
  const bindings = new Map<string, Binding>();
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const module = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (clause.name) {
        bindings.set(clause.name.text, { module, imported: 'default' });
      }
      const named = clause.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          bindings.set(el.name.text, { module, imported: el.propertyName?.text ?? el.name.text });
        }
      } else if (named && ts.isNamespaceImport(named)) {
        bindings.set(named.name.text, { module, imported: '*' });
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer && unwrapExpression(decl.initializer);
        if (
          init &&
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          init.expression.text === 'require' &&
          init.arguments.length === 1 &&
          ts.isStringLiteral(init.arguments[0])
        ) {
          const module = init.arguments[0].text;
          if (ts.isIdentifier(decl.name)) {
            bindings.set(decl.name.text, { module, imported: 'default' });
          } else if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (ts.isIdentifier(el.name)) {
                bindings.set(el.name.text, {
                  module,
                  imported: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text,
                });
              }
            }
          }
        }
      }
    }
  }
  return bindings;
}

function stringProperty(obj: ts.ObjectLiteralExpression, names: string[]): string | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
      names.includes(prop.name.text)
    ) {
      const lit = getStringLiteralArg(prop.initializer);
      if (lit !== undefined) {
        return lit;
      }
    }
  }
  return undefined;
}

function objectProperty(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) {
      return prop.name;
    }
  }
  return undefined;
}

function extractFrameworkRoutes(
  sourceFile: ts.SourceFile,
  options: ExtractRoutesOptions,
): RouteDefinition[] {
  const { symbols = [] } = options;
  const normalizedFile = normalizePath(options.filePath);
  const bindings = collectBindings(sourceFile);

  const hints = new Set<RouteFramework>();
  for (const b of bindings.values()) {
    const fw = moduleFramework(b.module);
    if (fw) {
      hints.add(fw);
    }
  }
  const hintedFramework: RouteFramework =
    (['fastify', 'hono', 'koa', 'express'] as const).find((f) => hints.has(f)) ?? 'express';

  // Declared servers: `const app = Fastify()`, `new Router({ prefix })`, `new Hono()`.
  // Keyed by the scope that declares them, so two functions can each have their own `router`.
  interface ServerDecl {
    name: string;
    framework: RouteFramework;
    base: string | undefined;
    scope: ts.Node;
  }
  const decls: ServerDecl[] = [];
  const mounts: Array<{ node: ts.Node; parent: string; child: string; prefix: string | undefined }> = [];
  const registers: Array<{ node: ts.CallExpression; receiver: string; fn: ts.Node; prefix: string | undefined }> = [];
  const functionsByName = new Map<string, ts.Node>();

  const serverInit = (init: ts.Expression): { framework: RouteFramework; base: string | undefined } | undefined => {
    let e = unwrapExpression(init);
    let base: string | undefined = '';
    if (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      e.expression.name.text === 'basePath' &&
      e.arguments.length === 1
    ) {
      base = getStringLiteralArg(e.arguments[0]);
      e = unwrapExpression(e.expression.expression);
    }
    if (!(ts.isNewExpression(e) || ts.isCallExpression(e)) || !ts.isIdentifier(e.expression)) {
      return undefined;
    }
    const name = e.expression.text;
    const binding = bindings.get(name);
    const fw = binding ? moduleFramework(binding.module) : undefined;
    const isNew = ts.isNewExpression(e);
    const args = e.arguments ?? [];
    if (fw === 'fastify' || (!binding && (name === 'Fastify' || name === 'fastify') && !isNew)) {
      return { framework: 'fastify', base };
    }
    if (fw === 'hono' || (!binding && name === 'Hono' && isNew)) {
      return { framework: 'hono', base };
    }
    if (fw === 'koa') {
      const prefix = args[0] && ts.isObjectLiteralExpression(args[0]) ? stringProperty(args[0], ['prefix']) : '';
      return { framework: 'koa', base: prefix };
    }
    return undefined;
  };

  const scopeOf = (node: ts.Node): ts.Node => {
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
      if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) {
        return cur;
      }
    }
    return sourceFile;
  };
  /** The declaration of `name` visible from `from`: innermost scope first, latest declaration first. */
  const lookupDecl = (from: ts.Node, name: string): ServerDecl | undefined => {
    for (let cur: ts.Node | undefined = from; cur; cur = cur.parent) {
      if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) {
        for (let i = decls.length - 1; i >= 0; i--) {
          if (decls[i].scope === cur && decls[i].name === name) {
            return decls[i];
          }
        }
      }
    }
    return undefined;
  };

  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const info = serverInit(node.initializer);
      if (info) {
        decls.push({ name: node.name.text, scope: scopeOf(node), ...info });
      }
      const init = unwrapExpression(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        functionsByName.set(node.name.text, init);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      functionsByName.set(node.name.text, node);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const receiver = node.expression.expression.text;
      const method = node.expression.name.text;
      const args = node.arguments;
      if (method === 'register' && args.length >= 1) {
        const opts = args[1] && ts.isObjectLiteralExpression(args[1]) ? args[1] : undefined;
        const prefix = opts && objectProperty(opts, 'prefix') ? stringProperty(opts, ['prefix']) : '';
        registers.push({ node, receiver, fn: unwrapExpression(args[0]), prefix });
      } else if (method === 'route' && args.length === 2 && ts.isIdentifier(args[1])) {
        mounts.push({ node, parent: receiver, child: args[1].text, prefix: getStringLiteralArg(args[0]) });
      } else if (method === 'use' && args.length >= 1) {
        const last = unwrapExpression(args[args.length - 1]);
        if (
          ts.isCallExpression(last) &&
          ts.isPropertyAccessExpression(last.expression) &&
          last.expression.name.text === 'routes' &&
          ts.isIdentifier(last.expression.expression)
        ) {
          mounts.push({
            node,
            parent: receiver,
            child: last.expression.expression.text,
            prefix: args.length >= 2 ? getStringLiteralArg(args[0]) : '',
          });
        }
      } else if (method === 'prefix' && args.length === 1) {
        const info = lookupDecl(node, receiver);
        if (info?.framework === 'koa') {
          info.base = getStringLiteralArg(args[0]);
        }
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);
  // A plugin function can be declared after the register() call that names it.
  for (const reg of registers) {
    if (ts.isIdentifier(reg.fn)) {
      reg.fn = functionsByName.get(reg.fn.text) ?? reg.fn;
    }
  }

  const declaredPrefix = (info: ServerDecl, seen = new Set<ServerDecl>()): string | undefined => {
    if (seen.has(info) || info.base === undefined) {
      return undefined;
    }
    seen.add(info);
    let parentDecl: ServerDecl | undefined;
    const mount = [...mounts].reverse().find((m) => {
      parentDecl = lookupDecl(m.node, m.parent);
      return lookupDecl(m.node, m.child) === info && parentDecl !== undefined;
    });
    if (!mount || !parentDecl) {
      return joinPaths(info.base);
    }
    const parent = declaredPrefix(parentDecl, seen);
    if (parent === undefined || mount.prefix === undefined) {
      return undefined;
    }
    return joinPaths(parent, mount.prefix, info.base);
  };

  /**
   * What a parameter's type annotation says about it: a framework, `'other'`
   * (typed as something that is not a server: AxiosInstance, a PixiJS
   * Application, ...), or nothing (no annotation, `any`, an object type, or a
   * project type that looks like an app: fall back to the name).
   */
  const typedFramework = (type: ts.TypeNode | undefined): RouteFramework | 'other' | undefined => {
    if (!type || !ts.isTypeReferenceNode(type)) {
      return undefined;
    }
    const typeName = type.typeName;
    const n = ts.isQualifiedName(typeName) ? typeName.right.text : typeName.text;
    let leftmost: ts.EntityName = typeName;
    while (ts.isQualifiedName(leftmost)) {
      leftmost = leftmost.left;
    }
    const imp = bindings.get(leftmost.text);
    if (imp && !moduleFramework(imp.module) && !imp.module.startsWith('.')) {
      return 'other'; // a type from some other package
    }
    const known = PARAM_TYPE_FRAMEWORK[n];
    if (known) {
      return known === 'router' ? (hints.has('koa') ? 'koa' : 'express') : known;
    }
    return /(?:App|Application|Router|Server)$/.test(n) && (!imp || imp.module.startsWith('.')) ? undefined : 'other';
  };

  /** Could `arg` be a request handler? A function, or something this file defines or imports. */
  const handlerShapeOk = (arg: ts.Expression | undefined): boolean => {
    if (!arg) {
      return false;
    }
    const e = unwrapExpression(arg);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
      return true;
    }
    const known = (name: string): boolean => functionsByName.has(name) || bindings.has(name);
    if (ts.isIdentifier(e)) {
      return known(e.text);
    }
    if (ts.isPropertyAccessExpression(e)) {
      let root: ts.Expression = e;
      while (ts.isPropertyAccessExpression(root)) {
        root = root.expression;
      }
      return root.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(root) && known(root.text));
    }
    if (ts.isCallExpression(e)) {
      return e.arguments.some(handlerShapeOk); // wrap(async (req, res) => ...)
    }
    return false;
  };

  /** One entry per `register(fn, { prefix })` call that names `fn`: a plugin can be mounted several times. */
  const pluginInfo = (fn: ts.Node, seen: Set<ts.Node>): ServerInfo[] => {
    if (seen.has(fn)) {
      return [];
    }
    seen.add(fn);
    const infos: ServerInfo[] = [];
    for (const reg of registers) {
      if (reg.fn !== fn) {
        continue;
      }
      for (const parent of resolveReceiver(reg.node, reg.receiver, seen)) {
        if (parent.framework !== 'fastify') {
          continue;
        }
        const prefix =
          parent.prefix === undefined || reg.prefix === undefined ? undefined : joinPaths(parent.prefix, reg.prefix);
        infos.push({ framework: 'fastify', prefix, evidence: 'plugin' });
      }
    }
    return infos;
  };

  const resolveReceiver = (from: ts.Node, name: string, seen = new Set<ts.Node>()): ServerInfo[] => {
    for (let cur: ts.Node | undefined = from.parent; cur; cur = cur.parent) {
      if (!ts.isFunctionLike(cur)) {
        continue;
      }
      const params = cur.parameters;
      const param = params.find((p) => ts.isIdentifier(p.name) && p.name.text === name);
      if (!param) {
        continue;
      }
      if (params[0] === param) {
        const plugins = pluginInfo(cur, seen);
        if (plugins.length > 0) {
          return plugins;
        }
      }
      const typed = typedFramework(param.type);
      if (typed === 'other') {
        return [];
      }
      if (typed) {
        return [{ framework: typed, prefix: '', evidence: 'typed' }];
      }
      if (SERVER_PARAM_NAMES.has(name)) {
        // `fastify` is a Fastify instance whatever the file imports; the other names follow the imports.
        return [{ framework: name === 'fastify' ? 'fastify' : hintedFramework, prefix: '', evidence: 'name' }];
      }
      return []; // a parameter of some other kind shadows the name
    }
    const decl = lookupDecl(from, name);
    if (decl) {
      return [{ framework: decl.framework, prefix: declaredPrefix(decl), evidence: 'declared' }];
    }
    const imp = bindings.get(name);
    if (imp && SERVER_IMPORT_NAMES.has(name) && !moduleFramework(imp.module)) {
      return [{ framework: hintedFramework, prefix: '', evidence: 'name' }];
    }
    return [];
  };

  const routes: RouteDefinition[] = [];
  const push = (
    server: ServerInfo,
    receiver: string,
    method: HttpMethod,
    path: string,
    node: ts.Node,
    handler: ReturnType<typeof resolveHandler>,
  ): void => {
    const unresolved = server.prefix === undefined;
    const fullPath = joinPaths(server.prefix, path);
    const line = lineOf(sourceFile, node.getStart(sourceFile));
    let confidence: RouteConfidence = 'high';
    if (unresolved) {
      confidence = 'low';
    } else if (!handler.handlerResolved || server.evidence === 'name') {
      confidence = 'medium';
    }
    routes.push({
      id: buildRouteId(method, fullPath, normalizedFile, line, server.framework),
      method,
      path: fullPath,
      framework: server.framework,
      sourceFile: normalizedFile,
      line,
      handlerSymbol: handler.handlerSymbol,
      handlerLine: handler.handlerLine,
      routerVariable: receiver,
      mountPrefix: server.prefix && server.prefix !== '/' ? server.prefix : undefined,
      confidence,
      handlerResolved: handler.handlerResolved,
      unresolvedMount: unresolved || undefined,
    });
  };

  const pathOk = (lit: string, evidence: Evidence): boolean =>
    evidence === 'declared' || evidence === 'plugin' || lit.startsWith('/') || lit.startsWith('*');

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const receiver = node.expression.expression.text;
      const name = node.expression.name.text;
      const args = node.arguments;

      if (HTTP_METHODS.has(name) && args.length >= 2) {
        const lit = getStringLiteralArg(args[0]);
        const servers = lit === undefined ? [] : resolveReceiver(node, receiver);
        for (const server of servers) {
          // Found only by its name: demand a handler-shaped last argument, so
          // `api.get('/users', { params })` and `api.post('/login', data)` are not routes.
          if (
            lit !== undefined &&
            pathOk(lit, server.evidence) &&
            (server.evidence !== 'name' || handlerShapeOk(args[args.length - 1]))
          ) {
            const handlerArg = findHandlerArgument(args);
            const handler = handlerArg ? resolveHandler(handlerArg, sourceFile, symbols) : { handlerResolved: false };
            push(server, receiver, methodUpper(name), lit, node, handler);
          }
        }
      } else if (name === 'route' && args.length === 1 && ts.isObjectLiteralExpression(args[0])) {
        for (const server of resolveReceiver(node, receiver)) {
          if (server.framework !== 'fastify') {
            continue;
          }
          const obj = args[0];
          const url = stringProperty(obj, ['url', 'path']);
          const methodNode = objectProperty(obj, 'method');
          const methods: string[] = [];
          if (methodNode) {
            const m = unwrapExpression(methodNode);
            const literals = ts.isArrayLiteralExpression(m) ? [...m.elements] : [m];
            for (const el of literals) {
              const v = getStringLiteralArg(el);
              if (v) {
                methods.push(v.toLowerCase());
              }
            }
          }
          const handlerNode = objectProperty(obj, 'handler');
          const handler = handlerNode ? resolveHandler(handlerNode, sourceFile, symbols) : { handlerResolved: false };
          if (url !== undefined) {
            for (const m of methods) {
              if (HTTP_METHODS.has(m)) {
                push(server, receiver, methodUpper(m), url, node, handler);
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return routes;
}

const NEST_METHOD_DECORATORS: Record<string, HttpMethod> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  Options: 'OPTIONS',
  Head: 'HEAD',
  All: 'ALL',
};

function decoratorCall(
  node: ts.Node,
  accept: (name: string) => boolean,
): { name: string; args: readonly ts.Expression[] } | undefined {
  if (!ts.canHaveDecorators(node)) {
    return undefined;
  }
  for (const dec of ts.getDecorators(node) ?? []) {
    const expr = dec.expression;
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && accept(expr.expression.text)) {
      return { name: expr.expression.text, args: expr.arguments };
    }
    if (ts.isIdentifier(expr) && accept(expr.text)) {
      return { name: expr.text, args: [] };
    }
  }
  return undefined;
}

function nestPath(args: readonly ts.Expression[]): string {
  const first = args[0];
  if (!first) {
    return '';
  }
  const lit = getStringLiteralArg(first);
  if (lit !== undefined) {
    return lit;
  }
  if (ts.isArrayLiteralExpression(first) && first.elements[0]) {
    return getStringLiteralArg(first.elements[0]) ?? '';
  }
  if (ts.isObjectLiteralExpression(first)) {
    return stringProperty(first, ['path']) ?? '';
  }
  return '';
}

function extractNestRoutes(sourceFile: ts.SourceFile, options: ExtractRoutesOptions): RouteDefinition[] {
  const normalizedFile = normalizePath(options.filePath);
  const routes: RouteDefinition[] = [];
  const visit = (node: ts.Node): void => {
    const controller = ts.isClassDeclaration(node) ? decoratorCall(node, (n) => n === 'Controller') : undefined;
    if (ts.isClassDeclaration(node) && controller) {
      const className = node.name?.text ?? 'default';
      const base = nestPath(controller.args);
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) {
          continue;
        }
        const dec = decoratorCall(member, (n) => n in NEST_METHOD_DECORATORS);
        if (!dec) {
          continue;
        }
        const method = NEST_METHOD_DECORATORS[dec.name];
        const path = joinPaths(base, nestPath(dec.args));
        const line = lineOf(sourceFile, member.name.getStart(sourceFile));
        routes.push({
          id: buildRouteId(method, path, normalizedFile, line, 'nestjs'),
          method,
          path,
          framework: 'nestjs',
          sourceFile: normalizedFile,
          line,
          handlerSymbol: `${className}.${member.name.text}`,
          handlerLine: line,
          routerVariable: className,
          mountPrefix: base ? joinPaths(base) : undefined,
          confidence: 'high',
          handlerResolved: true,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return routes;
}

const NEXT_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);

/** `[id]` -> `:id`, `[...slug]` / `[[...slug]]` -> `:slug*`; groups, slots and private folders are not part of the URL. */
function nextSegments(segments: string[]): string[] | undefined {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.startsWith('_')) {
      return undefined; // private folder: not routable
    }
    if (/^\(.*\)$/.test(seg) || seg.startsWith('@')) {
      continue;
    }
    const catchAll = /^\[\[?\.\.\.(.+?)\]?\]$/.exec(seg);
    if (catchAll) {
      out.push(`:${catchAll[1]}*`);
      continue;
    }
    const dynamic = /^\[(.+)\]$/.exec(seg);
    out.push(dynamic ? `:${dynamic[1]}` : seg);
  }
  return out;
}

/** Folders that mean "ordinary code", so an `app/` or `pages/` below one of them is not a Next.js router root. */
const NON_ROUTER_PARENTS = new Set([
  'lib', 'libs', 'util', 'utils', 'helpers', 'components', 'shared', 'common', 'node_modules',
  'test', 'tests', '__tests__', 'fixtures', 'dist', 'build', 'out',
]);

/**
 * Index of the Next.js router root folder in `segments`: the first `name`
 * folder (`app` / `pages`) that is at the workspace root, directly under
 * `src`, or below only non-code folders (monorepo: `apps/web/app`).
 * `requireNext` is the folder that must follow (`pages` is followed by `api`).
 */
function routerRootIndex(segments: string[], name: string, requireNext?: string): number {
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] !== name || (requireNext && segments[i + 1] !== requireNext)) {
      continue;
    }
    const before = segments.slice(0, i);
    if (i === 0 || segments[i - 1] === 'src' || !before.some((seg) => NON_ROUTER_PARENTS.has(seg))) {
      return i;
    }
  }
  return -1;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === kind);
}

function extractNextRoutes(sourceFile: ts.SourceFile, options: ExtractRoutesOptions): RouteDefinition[] {
  const rel = options.relativePath?.replace(/\\/g, '/');
  if (!rel) {
    return [];
  }
  const segments = rel.split('/');
  const file = segments.pop() ?? '';
  const normalizedFile = normalizePath(options.filePath);
  const symbols = options.symbols ?? [];
  const routes: RouteDefinition[] = [];

  const add = (
    method: HttpMethod,
    path: string,
    line: number,
    handlerSymbol: string | undefined,
    resolved: boolean,
  ): void => {
    routes.push({
      id: buildRouteId(method, path, normalizedFile, line, 'nextjs'),
      method,
      path,
      framework: 'nextjs',
      sourceFile: normalizedFile,
      line,
      handlerSymbol,
      handlerLine: symbols.find((s) => s.name === handlerSymbol)?.line ?? line,
      confidence: resolved ? 'high' : 'medium',
      handlerResolved: resolved,
    });
  };

  // App router: app/**/route.ts exports one function per HTTP method.
  if (/^route\.[cm]?[jt]sx?$/.test(file)) {
    const appIndex = routerRootIndex(segments, 'app');
    const url = appIndex < 0 ? undefined : nextSegments(segments.slice(appIndex + 1));
    if (!url) {
      return [];
    }
    const path = joinPaths(...url);
    for (const stmt of sourceFile.statements) {
      if (
        ts.isFunctionDeclaration(stmt) &&
        stmt.name &&
        hasModifier(stmt, ts.SyntaxKind.ExportKeyword) &&
        NEXT_METHODS.has(stmt.name.text)
      ) {
        add(stmt.name.text as HttpMethod, path, lineOf(sourceFile, stmt.name.getStart(sourceFile)), stmt.name.text, true);
      } else if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && NEXT_METHODS.has(decl.name.text)) {
            add(decl.name.text as HttpMethod, path, lineOf(sourceFile, decl.name.getStart(sourceFile)), decl.name.text, true);
          }
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          if (NEXT_METHODS.has(el.name.text)) {
            add(
              el.name.text as HttpMethod,
              path,
              lineOf(sourceFile, el.getStart(sourceFile)),
              el.propertyName?.text ?? el.name.text,
              true,
            );
          }
        }
      }
    }
    return routes;
  }

  // Pages router: pages/api/**: the default export handles every method.
  const pagesIndex = routerRootIndex(segments, 'pages', 'api');
  if (pagesIndex < 0 || /\.d\.ts$/.test(file) || file.startsWith('_')) {
    return [];
  }
  const name = file.replace(/\.[cm]?[jt]sx?$/, '');
  const url = nextSegments([...segments.slice(pagesIndex + 1), name === 'index' ? '' : name].filter((s) => s !== ''));
  if (!url) {
    return [];
  }
  const path = joinPaths(...url);
  for (const stmt of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(stmt) &&
      hasModifier(stmt, ts.SyntaxKind.ExportKeyword) &&
      hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
    ) {
      const line = lineOf(sourceFile, stmt.getStart(sourceFile));
      add('ALL', path, line, stmt.name?.text ?? `${normalizedFile}:${line}:inline-handler`, true);
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = unwrapExpression(stmt.expression);
      const line = lineOf(sourceFile, stmt.getStart(sourceFile));
      if (ts.isIdentifier(expr)) {
        add('ALL', path, line, expr.text, symbols.some((s) => s.name === expr.text));
      } else if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
        add('ALL', path, line, `${normalizedFile}:${line}:inline-handler`, true);
      } else {
        add('ALL', path, line, undefined, false); // e.g. export default withAuth(handler)
      }
    }
  }
  return routes;
}

/**
 * Extract HTTP routes from one JS/TS file: Express, Fastify, Koa, Hono,
 * NestJS and Next.js (app and pages router), including `app` / `router`
 * received as a function parameter. The Express part is exactly
 * `extractExpressRoutes`; the other frameworks are added to it.
 */
export function extractRoutes(options: ExtractRoutesOptions): RouteDefinition[] {
  const sourceFile = parseRouteSource(options.filePath, options.content);
  const expressRoutes = extractExpressFromSource(sourceFile, options);
  const expressCount = expressRoutes.length;
  const all = [
    ...expressRoutes,
    ...extractFrameworkRoutes(sourceFile, options),
    ...extractNestRoutes(sourceFile, options),
    ...extractNextRoutes(sourceFile, options),
  ];
  // The Express pass owns `express` routes on its own receivers; the generic pass may see the
  // same call again (e.g. a shadowing `app` parameter) with a different resolved prefix.
  const expressOwned = new Set(
    all.slice(0, expressCount).map((r) => `${r.sourceFile}:${r.line}:${r.method}:${r.routerVariable}`),
  );
  const seen = new Set<string>();
  const routes = all.filter((r, index) => {
    if (index >= expressCount && r.framework === 'express' && expressOwned.has(`${r.sourceFile}:${r.line}:${r.method}:${r.routerVariable}`)) {
      return false;
    }
    const key = `${r.sourceFile}:${r.line}:${r.method}:${r.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  routes.sort((a, b) => {
    const cmp = a.sourceFile.localeCompare(b.sourceFile);
    return cmp !== 0 ? cmp : a.line - b.line;
  });
  return routes;
}
