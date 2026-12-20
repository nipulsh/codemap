import * as ts from 'typescript';
import type { AccessKind, VariableKind } from '../../shared/variableFlow';

/**
 * Per-file building blocks for the Variables tab (see
 * src/routes/VariableFlowService.ts): a parsed file with an on-demand,
 * single-file type checker used only for scope resolution, the catalog of
 * state / module-level variables a file declares, and the syntax helpers the
 * flow tracer classifies accesses with.
 *
 * The checker runs without lib files or module resolution: it resolves which
 * declaration an identifier refers to (shadowing, parameters, hoisting,
 * import aliases) and nothing else, so it costs about one extra parse.
 */

/** Files above this size are treated as generated and skipped. */
export const MAX_VARIABLE_FILE_BYTES = 1_000_000;

export class FileModel {
  private sfCache: ts.SourceFile | undefined;
  private checkerCache: ts.TypeChecker | undefined;

  constructor(
    readonly filePath: string,
    readonly text: string,
    private readonly onParse?: () => void,
  ) {}

  get sf(): ts.SourceFile {
    if (!this.sfCache) {
      this.sfCache = ts.createSourceFile(
        this.filePath,
        this.text,
        ts.ScriptTarget.Latest,
        true,
        scriptKindOf(this.filePath),
      );
      this.onParse?.();
    }
    return this.sfCache;
  }

  get checker(): ts.TypeChecker {
    if (!this.checkerCache) {
      const sf = this.sf;
      const fileName = this.filePath;
      const host: ts.CompilerHost = {
        getSourceFile: (name) => (name === fileName ? sf : undefined),
        getDefaultLibFileName: () => 'lib.d.ts',
        writeFile: () => undefined,
        getCurrentDirectory: () => '/',
        getCanonicalFileName: (f) => f,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
        fileExists: (name) => name === fileName,
        readFile: () => undefined,
      };
      const program = ts.createProgram({
        rootNames: [fileName],
        options: {
          noLib: true,
          noResolve: true,
          allowJs: true,
          jsx: ts.JsxEmit.Preserve,
          types: [],
        },
        host,
      });
      this.checkerCache = program.getTypeChecker();
    }
    return this.checkerCache;
  }

  /** Declaration symbol an identifier refers to (shorthand `{ x }` included). */
  symbolAt(id: ts.Identifier): ts.Symbol | undefined {
    try {
      if (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id) {
        return this.checker.getShorthandAssignmentValueSymbol(id.parent);
      }
      return this.checker.getSymbolAtLocation(id);
    } catch {
      return undefined;
    }
  }

  line(node: ts.Node): number {
    return this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).line + 1;
  }

  column(node: ts.Node): number {
    return this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).character + 1;
  }

  /** Short one-line snippet: the enclosing statement when it fits, else the line. */
  snippet(node: ts.Node): string {
    let stmt: ts.Node | undefined = node;
    while (stmt && !isStatementLike(stmt)) {
      stmt = stmt.parent;
    }
    if (stmt) {
      const text = stmt.getText(this.sf);
      if (!text.includes('\n') && text.length <= 140) {
        return text.trim();
      }
    }
    const lineNo = this.line(node) - 1;
    const lineText = this.text.split(/\r?\n/)[lineNo] ?? '';
    const trimmed = lineText.trim();
    return trimmed.length > 140 ? `${trimmed.slice(0, 137)}…` : trimmed;
  }
}

function isStatementLike(n: ts.Node): boolean {
  return (
    ts.isExpressionStatement(n) ||
    ts.isVariableStatement(n) ||
    ts.isReturnStatement(n) ||
    ts.isIfStatement(n) ||
    ts.isPropertyDeclaration(n) ||
    ts.isJsxAttribute(n) ||
    ts.isPropertyAssignment(n)
  );
}

export function scriptKindOf(path: string): ts.ScriptKind {
  const lower = path.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return ts.ScriptKind.TSX;
  }
  if (lower.endsWith('.jsx')) {
    return ts.ScriptKind.JSX;
  }
  if (/\.(js|mjs|cjs)$/.test(lower)) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

/** Strip parentheses, `as`, `!`, `satisfies`, `<T>x` and `await`. */
export function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isAwaitExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    return cur;
  }
}

/** Is `child` wrapped by `parent` in a way that keeps the same value? */
export function isTransparentWrapper(parent: ts.Node, child: ts.Node): boolean {
  return (
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isTypeAssertionExpression(parent) ||
      ts.isAwaitExpression(parent)) &&
    parent.expression === child
  );
}

export function isFunctionLike(n: ts.Node): n is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n)
  );
}

function propName(name: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  if (!name) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function className(c: ts.ClassLikeDeclaration): string | undefined {
  if (c.name) {
    return c.name.text;
  }
  if (ts.isClassExpression(c) && ts.isVariableDeclaration(c.parent) && ts.isIdentifier(c.parent.name)) {
    return c.parent.name.text;
  }
  return undefined;
}

/** Name for a function-like node, or undefined when it is anonymous. */
export function functionName(fn: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(fn)) {
    return fn.name?.text;
  }
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) {
    const member = propName(fn.name);
    if (!member) {
      return undefined;
    }
    if (ts.isClassLike(fn.parent)) {
      const cls = className(fn.parent);
      return cls ? `${cls}.${member}` : member;
    }
    return qualifyObjectMember(fn.parent, member);
  }
  if (ts.isConstructorDeclaration(fn)) {
    const cls = className(fn.parent);
    return cls ? `${cls}.constructor` : 'constructor';
  }
  if (ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) {
    if (ts.isFunctionExpression(fn) && fn.name) {
      return fn.name.text;
    }
    let p: ts.Node = fn.parent;
    while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) {
      p = p.parent;
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
      return p.name.text;
    }
    if (ts.isPropertyAssignment(p)) {
      const member = propName(p.name);
      return member ? qualifyObjectMember(p.parent, member) : undefined;
    }
    if (ts.isPropertyDeclaration(p) && ts.isClassLike(p.parent)) {
      const member = propName(p.name);
      const cls = className(p.parent);
      return member ? (cls ? `${cls}.${member}` : member) : undefined;
    }
    // Wrapped components: const X = memo(() => …) / forwardRef(…)
    if (ts.isCallExpression(p) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) {
      const callee = calleeName(p);
      if (callee === 'memo' || callee === 'forwardRef' || callee === 'observer') {
        return p.parent.name.text;
      }
    }
  }
  return undefined;
}

function qualifyObjectMember(obj: ts.Node, member: string): string {
  if (ts.isObjectLiteralExpression(obj)) {
    let p: ts.Node = obj.parent;
    while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) {
      p = p.parent;
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
      return `${p.name.text}.${member}`;
    }
  }
  return member;
}

export interface Site {
  name: string;
  /** Node that identifies the site (function-like, class member or the source file). */
  node: ts.Node;
}

/**
 * The place an access belongs to: the outermost named function around it
 * (components keep their inner handlers and effects), a class member, or
 * `(module)` for top-level code.
 */
export function siteOf(node: ts.Node): Site {
  let found: Site | undefined;
  let cur: ts.Node | undefined = node;
  while (cur && !ts.isSourceFile(cur)) {
    if (isFunctionLike(cur)) {
      const name = functionName(cur);
      if (name) {
        found = { name, node: cur };
      }
    } else if (ts.isPropertyDeclaration(cur) && ts.isClassLike(cur.parent) && !found) {
      const member = propName(cur.name);
      const cls = className(cur.parent);
      if (member && cls) {
        found = { name: `${cls}.${member}`, node: cur };
      }
    }
    cur = cur.parent;
  }
  if (found) {
    return found;
  }
  return { name: '(module)', node: node.getSourceFile() };
}

/** Only runs on some paths: if/else, ?:, &&, ||, ??, switch case, catch. */
export function isConditional(node: ts.Node, stopAt: ts.Node): boolean {
  let child: ts.Node = node;
  let parent: ts.Node | undefined = node.parent;
  while (parent && child !== stopAt && !ts.isSourceFile(child)) {
    if (ts.isIfStatement(parent) && (parent.thenStatement === child || parent.elseStatement === child)) {
      return true;
    }
    if (ts.isConditionalExpression(parent) && (parent.whenTrue === child || parent.whenFalse === child)) {
      return true;
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.right === child &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.AmpersandAmpersandEqualsToken,
        ts.SyntaxKind.BarBarEqualsToken,
        ts.SyntaxKind.QuestionQuestionEqualsToken,
      ].includes(parent.operatorToken.kind)
    ) {
      return true;
    }
    if (ts.isCaseClause(parent) || ts.isDefaultClause(parent) || ts.isCatchClause(parent)) {
      return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

/** `foo` for `foo()`, `bar` for `a.b.bar()`, inner callee for `create<T>()(…)`. */
export function calleeName(call: ts.CallExpression): string | undefined {
  let e: ts.Expression = call.expression;
  if (ts.isCallExpression(e)) {
    return calleeName(e);
  }
  e = unwrap(e);
  if (ts.isIdentifier(e)) {
    return e.text;
  }
  if (ts.isPropertyAccessExpression(e)) {
    return e.name.text;
  }
  return undefined;
}

export function calleeText(call: ts.CallExpression, sf: ts.SourceFile): string {
  return call.expression.getText(sf).replace(/\s+/g, '');
}

export function isNullishOrEmpty(e: ts.Expression | undefined): boolean {
  if (!e) {
    return false;
  }
  const u = unwrap(e);
  if (u.kind === ts.SyntaxKind.NullKeyword) {
    return true;
  }
  if (ts.isIdentifier(u) && u.text === 'undefined') {
    return true;
  }
  if (ts.isVoidExpression(u)) {
    return true;
  }
  if (ts.isArrayLiteralExpression(u) && u.elements.length === 0) {
    return true;
  }
  return false;
}

/** `x = x.filter(…)`: the new value drops items from the old one. */
function isFilterOf(e: ts.Expression, name: string): boolean {
  const u = unwrap(e);
  return (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    u.expression.name.text === 'filter' &&
    ts.isIdentifier(unwrap(u.expression.expression)) &&
    (unwrap(u.expression.expression) as ts.Identifier).text === name
  );
}

/** Kind of a whole-value reassignment `x = value`. */
export function reassignKind(value: ts.Expression, name: string): AccessKind {
  if (isNullishOrEmpty(value) || isFilterOf(value, name)) {
    return 'delete';
  }
  return 'update';
}

/** What a value expression does to the old value (setter / set() argument). */
function valueKind(value: ts.Expression | undefined, previous?: string): AccessKind {
  if (!value) {
    return 'delete';
  }
  const u = unwrap(value);
  if (isNullishOrEmpty(u)) {
    return 'delete';
  }
  if (previous && isFilterOf(u, previous)) {
    return 'delete';
  }
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === 'filter') {
    return 'delete';
  }
  if (ts.isObjectLiteralExpression(u) && u.properties.length > 0) {
    const values = u.properties.map((p) =>
      ts.isPropertyAssignment(p) ? p.initializer : undefined,
    );
    if (values.every((v) => v !== undefined && (isNullishOrEmpty(v) || valueKind(v) === 'delete'))) {
      return 'delete';
    }
  }
  return 'update';
}

/** `setX(v)`, `setX(prev => …)`, zustand `set({…})` / `set(s => ({…}))`. */
export function setterCallKind(arg: ts.Expression | undefined): AccessKind {
  if (!arg) {
    return 'delete';
  }
  const u = unwrap(arg);
  if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
    const prev = u.parameters[0] && ts.isIdentifier(u.parameters[0].name) ? u.parameters[0].name.text : undefined;
    const ret = returnedExpression(u);
    return ret ? valueKind(ret, prev) : 'update';
  }
  return valueKind(u);
}

export function returnedExpression(fn: ts.FunctionLikeDeclaration): ts.Expression | undefined {
  if (!fn.body) {
    return undefined;
  }
  if (!ts.isBlock(fn.body)) {
    return fn.body;
  }
  for (const s of fn.body.statements) {
    if (ts.isReturnStatement(s) && s.expression) {
      return s.expression;
    }
  }
  return undefined;
}

export const UPDATE_METHODS: ReadonlySet<string> = new Set([
  'push',
  'unshift',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
  'set',
  'add',
  'update',
]);
export const DELETE_METHODS: ReadonlySet<string> = new Set(['pop', 'shift', 'delete', 'clear', 'remove']);
/** Callbacks receive the elements (mutating them changes the collection). */
export const ELEMENT_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  'forEach',
  'map',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'some',
  'every',
  'flatMap',
  'reduce',
  'reduceRight',
]);
/** Return one element of the collection (an alias, not a copy). */
export const ELEMENT_RESULT_METHODS: ReadonlySet<string> = new Set(['find', 'findLast', 'at', 'get']);

export function spliceKind(call: ts.CallExpression): AccessKind {
  const count = call.arguments[1];
  if (call.arguments.length === 1 || !count) {
    return 'delete';
  }
  if (ts.isNumericLiteral(count) && count.text === '0') {
    return 'update';
  }
  return 'delete';
}

// ─── HTTP and database calls ────────────────────────────────────────────────

export interface HttpCall {
  method: string;
  url: string;
  call: ts.CallExpression;
  /** Argument index of the request body, if any. */
  bodyIndex?: number;
}

const HTTP_VERBS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

function urlOf(e: ts.Expression | undefined): string | undefined {
  if (!e) {
    return undefined;
  }
  const u = unwrap(e);
  let raw: string | undefined;
  if (ts.isStringLiteralLike(u)) {
    raw = u.text;
  } else if (ts.isTemplateExpression(u)) {
    raw = u.head.text + u.templateSpans.map((s) => `:param${s.literal.text}`).join('');
  } else {
    return undefined;
  }
  raw = raw.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
  if (!raw.startsWith('/')) {
    return undefined;
  }
  return raw.replace(/\/{2,}/g, '/');
}

function objectProp(obj: ts.Expression | undefined, name: string): ts.Expression | undefined {
  if (!obj) {
    return undefined;
  }
  const u = unwrap(obj);
  if (!ts.isObjectLiteralExpression(u)) {
    return undefined;
  }
  for (const p of u.properties) {
    if (ts.isPropertyAssignment(p) && propName(p.name) === name) {
      return p.initializer;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) {
      return p.name;
    }
  }
  return undefined;
}

/** `fetch(url)`, `axios.get(url)`, `api.post('/x', body)`, … with a literal URL. */
export function httpCallInfo(call: ts.CallExpression): HttpCall | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee) && ['fetch', '$fetch', 'ofetch', 'axios', 'ky'].includes(callee.text)) {
    const first = call.arguments[0];
    const config = first && ts.isObjectLiteralExpression(unwrap(first)) ? first : undefined;
    const url = urlOf(config ? objectProp(config, 'url') : first);
    if (!url) {
      return undefined;
    }
    const options = config ?? call.arguments[1];
    const m = objectProp(options, 'method');
    const method = m && ts.isStringLiteralLike(unwrap(m)) ? (unwrap(m) as ts.StringLiteral).text.toUpperCase() : 'GET';
    return { method, url, call };
  }
  if (ts.isPropertyAccessExpression(callee) && HTTP_VERBS.has(callee.name.text)) {
    const url = urlOf(call.arguments[0]);
    if (!url) {
      return undefined;
    }
    // app.get('/x', handler) registers a route; it does not send a request.
    const second = call.arguments[1] ? unwrap(call.arguments[1]) : undefined;
    if (second && (ts.isArrowFunction(second) || ts.isFunctionExpression(second))) {
      return undefined;
    }
    if (call.arguments.length > 2) {
      return undefined;
    }
    const method = callee.name.text.toUpperCase();
    const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
    return { method, url, call, bodyIndex: hasBody ? 1 : undefined };
  }
  return undefined;
}

/** First HTTP call inside a function body / subtree (depth-first, source order). */
export function findHttpCallIn(root: ts.Node | undefined): HttpCall | undefined {
  if (!root) {
    return undefined;
  }
  let found: HttpCall | undefined;
  const visit = (n: ts.Node) => {
    if (found) {
      return;
    }
    if (ts.isCallExpression(n)) {
      const info = httpCallInfo(n);
      if (info) {
        found = info;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return found;
}

export interface DbCall {
  /** `prisma.product.findMany`, `User.findById`, `db.query` */
  name: string;
  write: boolean;
  call: ts.CallExpression;
}

const DB_READ = new Set([
  'findMany', 'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy',
  'find', 'findOne', 'findById', 'findAll', 'findByPk', 'select', 'query', 'execute', 'from', 'get', 'all',
]);
const DB_WRITE = new Set([
  'create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany', 'insert', 'insertMany',
  'updateOne', 'deleteOne', 'findByIdAndUpdate', 'findByIdAndDelete', 'findOneAndUpdate', 'findOneAndDelete',
  'save', 'destroy', 'bulkCreate', 'run',
]);
const DB_RECEIVERS = /^(prisma|db|database|pool|client|knex|sequelize|connection|conn|supabase|sql|mongo|collection|repo|repository)$/i;

/** ORM / driver call, recognised by receiver name and method (heuristic). */
export function dbCallInfo(call: ts.CallExpression, sf: ts.SourceFile): DbCall | undefined {
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) {
    return undefined;
  }
  const op = callee.name.text;
  if (!DB_READ.has(op) && !DB_WRITE.has(op)) {
    return undefined;
  }
  let root: ts.Expression = callee.expression;
  while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) {
    root = ts.isPropertyAccessExpression(root) ? root.expression : root.expression;
  }
  root = unwrap(root);
  const rootName = ts.isIdentifier(root) ? root.text : root.kind === ts.SyntaxKind.ThisKeyword ? 'this' : '';
  const receiver = ts.isIdentifier(unwrap(callee.expression)) ? (unwrap(callee.expression) as ts.Identifier).text : '';
  const isModel = /^[A-Z][A-Za-z0-9]*$/.test(receiver) && !['Object', 'Array', 'Math', 'JSON', 'Promise', 'Reflect', 'Date', 'Number', 'String'].includes(receiver);
  const isDb = DB_RECEIVERS.test(rootName) || (rootName === 'this' && /prisma|db|repo/i.test(callee.expression.getText(sf)));
  if (!isDb && !isModel) {
    return undefined;
  }
  // Model.get / Model.all are rarely DB calls; keep them to known DB roots.
  if (isModel && !isDb && (op === 'get' || op === 'all' || op === 'from' || op === 'run' || op === 'select')) {
    return undefined;
  }
  return { name: calleeText(call, sf).replace(/\?\./g, '.'), write: DB_WRITE.has(op), call };
}

// ─── Query keys ──────────────────────────────────────────────────────────────

export const QUERY_READ_FNS: ReadonlySet<string> = new Set([
  'useQuery', 'useSuspenseQuery', 'useInfiniteQuery', 'useSuspenseInfiniteQuery', 'queryOptions',
  'infiniteQueryOptions', 'getQueryData', 'getQueryState', 'useSWR', 'useSWRImmutable', 'useIsFetching',
]);
export const QUERY_CREATE_FNS: ReadonlySet<string> = new Set([
  'prefetchQuery', 'prefetchInfiniteQuery', 'fetchQuery', 'fetchInfiniteQuery', 'ensureQueryData', 'preload',
]);
export const QUERY_UPDATE_FNS: ReadonlySet<string> = new Set([
  'invalidateQueries', 'refetchQueries', 'resetQueries', 'setQueryData', 'setQueriesData', 'mutate',
]);
export const QUERY_DELETE_FNS: ReadonlySet<string> = new Set(['removeQueries']);

export function queryFnKind(name: string): AccessKind | undefined {
  if (QUERY_READ_FNS.has(name)) {
    return 'read';
  }
  if (QUERY_CREATE_FNS.has(name)) {
    return 'create';
  }
  if (QUERY_UPDATE_FNS.has(name)) {
    return 'update';
  }
  if (QUERY_DELETE_FNS.has(name)) {
    return 'delete';
  }
  return undefined;
}

function firstStringOfArray(e: ts.Expression | undefined): string | undefined {
  if (!e) {
    return undefined;
  }
  const u = unwrap(e);
  if (ts.isArrayLiteralExpression(u)) {
    const first = u.elements[0];
    return first && ts.isStringLiteralLike(first) ? first.text : undefined;
  }
  return undefined;
}

/** Query key of a React Query / SWR call: `['todos', id]` → `todos`. */
export function queryKeyOf(call: ts.CallExpression): string | undefined {
  const name = calleeName(call);
  if (!name || !queryFnKind(name)) {
    return undefined;
  }
  const first = call.arguments[0];
  if (!first) {
    return undefined;
  }
  const u = unwrap(first);
  if (name.startsWith('useSWR') || name === 'mutate' || name === 'preload') {
    if (ts.isStringLiteralLike(u)) {
      return u.text;
    }
    return firstStringOfArray(u);
  }
  if (ts.isObjectLiteralExpression(u)) {
    return firstStringOfArray(objectProp(u, 'queryKey'));
  }
  return firstStringOfArray(u);
}

/** The fetcher of a query call: `queryFn`, or the second argument. */
export function queryFnOf(call: ts.CallExpression): ts.Node | undefined {
  const first = call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
  if (first && ts.isObjectLiteralExpression(first)) {
    return objectProp(first, 'queryFn');
  }
  return call.arguments[1];
}

export function formatQueryKey(key: string): string {
  return `['${key}']`;
}

// ─── Catalog ──────────────────────────────────────────────────────────────────

export interface VariableCandidate {
  name: string;
  kind: VariableKind;
  line: number;
  column: number;
  owner?: string;
  exported: boolean;
  /** Start of the declaring name (identifier / binding / property / call). */
  pos: number;
  queryKey?: string;
}

const STATE_HOOKS: Record<string, VariableKind> = {
  useState: 'react-state',
  useReducer: 'reducer-state',
  createSignal: 'signal',
};

const INIT_KINDS: Record<string, VariableKind> = {
  createSlice: 'redux-slice',
  createContext: 'context',
  atom: 'atom',
  atomFamily: 'atom',
  atomWithStorage: 'atom',
  signal: 'signal',
  ref: 'signal',
  shallowRef: 'signal',
  reactive: 'observable',
  observable: 'observable',
  makeAutoObservable: 'observable',
  writable: 'store',
  configureStore: 'store',
  createStore: 'store',
  defineStore: 'store',
};

const SLICE_MEMBERS = new Set(['actions', 'reducer', 'selectors', 'caseReducers']);

const NOT_VALUES = new Set(['require', 'lazy', 'memo', 'forwardRef', 'Symbol', 'styled', 'observer', 'createAsyncThunk']);

function hasModifier(n: ts.Node, kind: ts.SyntaxKind): boolean {
  return (ts.canHaveModifiers(n) ? ts.getModifiers(n) : undefined)?.some((m) => m.kind === kind) ?? false;
}

function isPrimitiveLiteral(e: ts.Expression): boolean {
  const u = unwrap(e);
  return (
    ts.isStringLiteralLike(u) ||
    ts.isNumericLiteral(u) ||
    ts.isBigIntLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isPrefixUnaryExpression(u) && ts.isNumericLiteral(u.operand)) ||
    ts.isRegularExpressionLiteral(u)
  );
}

function isFunctionValue(e: ts.Expression): boolean {
  const u = unwrap(e);
  return ts.isArrowFunction(u) || ts.isFunctionExpression(u) || ts.isClassExpression(u);
}

/** Local names exported by `export { a, b as c }` / `export default a`. */
export function exportedLocalNames(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        out.add((el.propertyName ?? el.name).text);
      }
    }
    if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      out.add(stmt.expression.text);
    }
  }
  return out;
}

function zustandCreate(init: ts.Expression, imports: Map<string, string>): boolean {
  const u = unwrap(init);
  if (!ts.isCallExpression(u)) {
    return false;
  }
  const name = calleeName(u);
  if (name !== 'create' && name !== 'createStore') {
    return false;
  }
  const mod = imports.get(name) ?? '';
  return mod.startsWith('zustand');
}

/** State containers, module-level values and class fields declared in a file. */
export function extractVariableCandidates(model: FileModel): VariableCandidate[] {
  const sf = model.sf;
  const out: VariableCandidate[] = [];
  const exportedNames = exportedLocalNames(sf);
  const imports = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const mod = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (clause.name) {
        imports.set(clause.name.text, mod);
      }
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          imports.set(el.name.text, mod);
        }
      }
    }
  }
  const push = (c: Omit<VariableCandidate, 'line' | 'column'>, at: ts.Node) =>
    out.push({ ...c, line: model.line(at), column: model.column(at) });

  // Module-level values.
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    const exportedStmt = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    for (const decl of stmt.declarationList.declarations) {
      if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) {
        continue;
      }
      const init = decl.initializer;
      if (init && isFunctionValue(init)) {
        continue;
      }
      let kind: VariableKind = 'module';
      if (init) {
        const u = unwrap(init);
        if (ts.isTaggedTemplateExpression(u)) {
          continue;
        }
        // Redux Toolkit slice members are functions, not state:
        // export const { add } = slice.actions / export default slice.reducer
        if (ts.isPropertyAccessExpression(u) && SLICE_MEMBERS.has(u.name.text)) {
          continue;
        }
        if (ts.isCallExpression(u)) {
          const callee = calleeName(u);
          if (callee && NOT_VALUES.has(callee)) {
            continue;
          }
          if (zustandCreate(u, imports)) {
            kind = 'zustand-store';
          } else if (callee && INIT_KINDS[callee]) {
            kind = INIT_KINDS[callee];
          } else if (callee && /^use[A-Z]/.test(callee)) {
            continue; // hook result at module level is not state we can track
          }
        }
        if (kind === 'module' && isConst && isPrimitiveLiteral(u)) {
          continue;
        }
        if (kind === 'module' && ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === 'require') {
          continue;
        }
      } else if (isConst) {
        continue;
      }
      const names: ts.Identifier[] = [];
      if (ts.isIdentifier(decl.name)) {
        names.push(decl.name);
      } else {
        for (const el of decl.name.elements) {
          if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
            names.push(el.name);
          }
        }
      }
      for (const id of names) {
        push(
          {
            name: id.text,
            kind,
            exported: exportedStmt || exportedNames.has(id.text),
            pos: id.getStart(sf),
          },
          id,
        );
      }
    }
  }

  const queryKeys = new Set<string>();
  const visit = (n: ts.Node) => {
    // useState / useReducer / createSignal anywhere.
    if (
      ts.isVariableDeclaration(n) &&
      ts.isArrayBindingPattern(n.name) &&
      n.initializer &&
      ts.isCallExpression(unwrap(n.initializer))
    ) {
      const call = unwrap(n.initializer) as ts.CallExpression;
      const hook = calleeName(call);
      const first = n.name.elements[0];
      if (hook && STATE_HOOKS[hook] && first && ts.isBindingElement(first) && ts.isIdentifier(first.name)) {
        push(
          {
            name: first.name.text,
            kind: STATE_HOOKS[hook],
            owner: siteOf(n).name === '(module)' ? undefined : siteOf(n).name,
            exported: false,
            pos: first.name.getStart(sf),
          },
          first.name,
        );
      }
    }
    // Class fields and constructor parameter properties.
    if (ts.isClassLike(n)) {
      const cls = className(n);
      if (cls) {
        const exported = hasModifier(n, ts.SyntaxKind.ExportKeyword) || exportedNames.has(cls);
        for (const m of n.members) {
          if (ts.isPropertyDeclaration(m)) {
            const member = propName(m.name);
            if (!member || (m.initializer && isFunctionValue(m.initializer)) || hasModifier(m, ts.SyntaxKind.DeclareKeyword)) {
              continue;
            }
            push({ name: `${cls}.${member}`, kind: 'class-field', owner: cls, exported, pos: m.name.getStart(sf) }, m.name);
          }
          if (ts.isConstructorDeclaration(m)) {
            for (const p of m.parameters) {
              if (ts.isParameterPropertyDeclaration(p, m) && ts.isIdentifier(p.name)) {
                push({ name: `${cls}.${p.name.text}`, kind: 'class-field', owner: cls, exported, pos: p.name.getStart(sf) }, p.name);
              }
            }
          }
        }
      }
    }
    if (ts.isCallExpression(n)) {
      const key = queryKeyOf(n);
      const name = calleeName(n);
      if (key && name && (QUERY_READ_FNS.has(name) || QUERY_CREATE_FNS.has(name)) && !queryKeys.has(key)) {
        queryKeys.add(key);
        push(
          { name: formatQueryKey(key), kind: 'query-key', exported: false, pos: n.getStart(sf), queryKey: key },
          n,
        );
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
