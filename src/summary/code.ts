import * as ts from 'typescript';
import { builtinModules } from 'node:module';
import { extractDeclarations, type Declaration } from '../parser/extractDeclarations';
import { splitSentences } from './extractive';
import { redactSecrets } from './secrets';
import type { FileChanges, FileSummary, SummaryItem, SummarySymbol } from './types';
import { baseName, clip, emptySummary, fact, factsSection, lineCount, listSection, plural, stripBom, textSection } from './util';

const BUILTINS = new Set(builtinModules);

function scriptKind(fileName: string): ts.ScriptKind {
  const f = fileName.toLowerCase();
  if (f.endsWith('.tsx')) {
    return ts.ScriptKind.TSX;
  }
  if (f.endsWith('.jsx')) {
    return ts.ScriptKind.JSX;
  }
  if (/\.(js|mjs|cjs)$/.test(f)) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function languageLabel(fileName: string): string {
  const f = fileName.toLowerCase();
  if (/\.d\.(m|c)?ts$/.test(f)) {
    return 'TypeScript declarations';
  }
  if (f.endsWith('.tsx')) {
    return 'TypeScript (React)';
  }
  if (f.endsWith('.jsx')) {
    return 'JavaScript (React)';
  }
  if (/\.(js|mjs|cjs)$/.test(f)) {
    return 'JavaScript';
  }
  return 'TypeScript';
}

/** Comment text without delimiters and leading `*`; stops at the first `@tag`. */
function commentText(lines: string[]): string {
  const out: string[] = [];
  for (const l of lines) {
    const t = l
      .replace(/^\s*\/\*\*?/, '')
      .replace(/\*\/\s*$/, '')
      .replace(/^\s*\/\/\/?/, '')
      .replace(/^\s*\*(?!\/)/, '')
      .trim();
    if (t.startsWith('@')) {
      break;
    }
    out.push(t);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/** One-line tool comments (lint, coverage, compiler, region markers): not documentation. */
const DIRECTIVE_RE =
  /^\s*(?:\/\/|\/\*)\s*(?:eslint|prettier-ignore|istanbul|c8\b|v8\b|@ts-|tslint|jshint|jscs|biome-ignore|deno-lint-ignore|deno-fmt-ignore|oxlint|webpack[A-Z]|#?region\b|#?endregion\b|noinspection|sourceMappingURL|global\s|globals\s|jsx\s|@jsx)/;

function isDirectiveLine(line: string): boolean {
  return DIRECTIVE_RE.test(line) && (/^\s*\/\//.test(line) || /\*\/\s*$/.test(line));
}

/**
 * The comment block that ends on line `below - 1` (1-based `below`), with no
 * blank line in between. Returns its lines and the 0-based index it starts at.
 */
function commentAbove(lines: string[], below: number): { text: string; start: number } | undefined {
  let i = below - 2;
  // Skip decorator lines and tool directives (`// eslint-disable-next-line`).
  while (i >= 0 && (/^\s*@\w/.test(lines[i]) || isDirectiveLine(lines[i]))) {
    i--;
  }
  if (i < 0) {
    return undefined;
  }
  const end = i;
  if (/\*\/\s*$/.test(lines[i])) {
    while (i >= 0 && !/\/\*/.test(lines[i])) {
      i--;
    }
    if (i < 0 || end - i > 200) {
      return undefined;
    }
    return { text: commentText(lines.slice(i, end + 1)), start: i };
  }
  if (/^\s*\/\//.test(lines[i])) {
    while (i - 1 >= 0 && /^\s*\/\//.test(lines[i - 1]) && end - i < 50) {
      i--;
    }
    const text = commentText(lines.slice(i, end + 1));
    // Commented-out code is not documentation.
    return /[;{}]$|^(import|export|const|let|function)\b/.test(text) ? undefined : { text, start: i };
  }
  return undefined;
}

function firstSentence(text: string): string | undefined {
  const s = splitSentences(text)[0];
  return s ? clip(redactSecrets(s), 200) : undefined;
}

const REACT_CLASS_RE = /(^|\.)(Pure)?Component$/;
const COMPONENT_TYPE_RE = /\b(FC|VFC|FunctionComponent|ComponentType|ForwardRefExoticComponent|MemoExoticComponent|NamedExoticComponent)\b/;
const COMPONENT_WRAPPER_RE = /(^|\.)(memo|forwardRef|lazy|observer|styled)$/;

function containsJsx(node: ts.Node, budget: { n: number }): boolean {
  if (--budget.n < 0) {
    return false;
  }
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
    return true;
  }
  return ts.forEachChild(node, (c) => containsJsx(c, budget) || undefined) === true;
}

/**
 * Which top-level names are React components, by structure: classes that
 * extend (Pure)Component or have render(); functions that return JSX, are
 * typed as FC, or are wrapped in memo/forwardRef. One pass over the file.
 */
function reactShapes(sf: ts.SourceFile, fileBase: string): { classes: Map<string, boolean>; components: Set<string> } {
  const classes = new Map<string, boolean>();
  const components = new Set<string>();
  const budget = { n: 500_000 };
  const isDefault = (n: ts.Node) => (ts.canHaveModifiers(n) ? ts.getModifiers(n) : undefined)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  const checkClass = (cls: ts.ClassLikeDeclaration, name: string) => {
    const extendsReact = !!cls.heritageClauses?.some(
      (h) => h.token === ts.SyntaxKind.ExtendsKeyword && h.types.some((t) => REACT_CLASS_RE.test(t.expression.getText(sf))),
    );
    const hasRender = cls.members.some((m) => m.name !== undefined && ts.isIdentifier(m.name) && m.name.text === 'render');
    classes.set(name, extendsReact || hasRender);
  };
  const checkValue = (name: string, init: ts.Expression | undefined, type: ts.TypeNode | undefined) => {
    if (!init) {
      return;
    }
    if (ts.isClassExpression(init)) {
      checkClass(init, name);
      return;
    }
    const typed = type !== undefined && COMPONENT_TYPE_RE.test(type.getText(sf));
    const wrapped = ts.isCallExpression(init) && COMPONENT_WRAPPER_RE.test(init.expression.getText(sf).replace(/<.*$/s, ''));
    if (typed || wrapped || containsJsx(init, budget)) {
      components.add(name);
    }
  };
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt)) {
      checkClass(stmt, stmt.name?.text ?? fileBase);
    } else if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault(stmt) ? fileBase : undefined);
      if (name && stmt.body && containsJsx(stmt.body, budget)) {
        components.add(name);
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          checkValue(d.name.text, d.initializer, d.type);
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      checkValue(fileBase, stmt.expression, undefined);
    }
  }
  return { classes, components };
}

/** The file's leading comment, if it stands apart from the first declaration. */
function fileHeader(lines: string[]): { text: string; endLine: number } | undefined {
  let i = 0;
  // Skip blank lines, a shebang, directive prologues ('use client') and tool directives.
  while (
    i < lines.length &&
    (lines[i].trim() === '' || lines[i].startsWith('#!') || /^\s*(['"])use [\w-]+\1;?\s*$/.test(lines[i]) || isDirectiveLine(lines[i]))
  ) {
    i++;
  }
  const start = i;
  if (i >= lines.length) {
    return undefined;
  }
  if (/^\s*\/\*/.test(lines[i])) {
    while (i < lines.length && !/\*\//.test(lines[i])) {
      i++;
    }
  } else if (/^\s*\/\//.test(lines[i])) {
    while (i + 1 < lines.length && /^\s*\/\//.test(lines[i + 1])) {
      i++;
    }
  } else {
    return undefined;
  }
  if (i >= lines.length) {
    return undefined;
  }
  const next = lines.slice(i + 1).find((l) => l.trim() !== '');
  const blankAfter = (lines[i + 1] ?? '').trim() === '';
  const importAfter = next !== undefined && /^\s*(import\b|['"]use |const \w+ = require\()/.test(next);
  if (!blankAfter && !importAfter && next !== undefined) {
    return undefined;
  }
  const text = redactSecrets(commentText(lines.slice(start, i + 1)));
  return text ? { text: clip(text, 600), endLine: i + 1 } : undefined;
}

interface ImportInfo {
  spec: string;
  names: string[];
  line: number;
}

function collectImports(sf: ts.SourceFile): ImportInfo[] {
  const map = new Map<string, ImportInfo>();
  const add = (spec: string, node: ts.Node, names: string[] = []): void => {
    const existing = map.get(spec);
    if (existing) {
      existing.names.push(...names);
      return;
    }
    map.set(spec, { spec, names: [...names], line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
  };
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const names: string[] = [];
      const clause = stmt.importClause;
      if (clause?.name) {
        names.push(clause.name.text);
      }
      const nb = clause?.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        names.push(`* as ${nb.name.text}`);
      } else if (nb) {
        names.push(...nb.elements.map((e) => e.name.text));
      }
      add(stmt.moduleSpecifier.text, stmt, names);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      add(stmt.moduleSpecifier.text, stmt);
    } else if (ts.isImportEqualsDeclaration(stmt) && ts.isExternalModuleReference(stmt.moduleReference) && ts.isStringLiteral(stmt.moduleReference.expression)) {
      add(stmt.moduleReference.expression.text, stmt, [stmt.name.text]);
    }
  }
  // require() and import() anywhere in the file.
  let visited = 0;
  const walk = (node: ts.Node): void => {
    if (++visited > 200_000) {
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      add(node.arguments[0].text, node);
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return [...map.values()];
}

function importBadge(spec: string): string {
  if (spec.startsWith('.') || spec.startsWith('/')) {
    return 'local';
  }
  if (spec.startsWith('node:') || BUILTINS.has(spec) || BUILTINS.has(spec.split('/')[0])) {
    return 'built-in';
  }
  return 'package';
}

function enumMembers(sf: ts.SourceFile): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const stmt of sf.statements) {
    if (ts.isEnumDeclaration(stmt)) {
      out.set(
        stmt.name.text,
        stmt.members.map((m) => (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : m.name.getText(sf))),
      );
    }
  }
  return out;
}

/** A declaration's source span and, for functions, the function node (its body). */
interface DeclSpan {
  start: number;
  end: number;
  fn?: ts.SignatureDeclaration;
}

function unwrapFunction(init: ts.Expression | undefined): ts.SignatureDeclaration | undefined {
  let e = init;
  // memo(() => …), forwardRef(function X() {…}), observer(...): the first function argument.
  for (let i = 0; e && i < 3; i++) {
    while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))) {
      e = e.expression;
    }
    if (!e) {
      return undefined;
    }
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
      return e;
    }
    if (ts.isCallExpression(e)) {
      e = e.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a) || ts.isCallExpression(a));
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** Spans keyed `${line}|${name}` (and `${line}`) to match extractDeclarations' lines. */
function declarationSpans(sf: ts.SourceFile): Map<string, DeclSpan> {
  const out = new Map<string, DeclSpan>();
  const lineAt = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const add = (node: ts.Node, name: string | undefined, fn: ts.SignatureDeclaration | undefined) => {
    const start = lineAt(node.getStart(sf));
    const span = { start, end: lineAt(node.getEnd()), ...(fn ? { fn } : {}) };
    if (name) {
      out.set(`${start}|${name}`, span);
    }
    if (!out.has(String(start))) {
      out.set(String(start), span);
    }
  };
  const nameOf = (n: ts.PropertyName | ts.BindingName | undefined): string | undefined =>
    n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n)) ? n.text : undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node)) {
      add(node, node.name?.text ?? 'default', node);
    } else if (ts.isClassDeclaration(node)) {
      add(node, node.name?.text ?? 'default', undefined);
    } else if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      add(node, nameOf(node.name), node);
    } else if (ts.isConstructorDeclaration(node)) {
      add(node, 'constructor', node);
    } else if (ts.isVariableDeclaration(node)) {
      add(node, nameOf(node.name), unwrapFunction(node.initializer));
    } else if (ts.isPropertyAssignment(node)) {
      const fn = unwrapFunction(node.initializer);
      if (fn) {
        add(node, nameOf(node.name), fn);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Calls that say nothing about what a function does (array / promise plumbing). */
const NOISE_CALLS = new Set([
  'then', 'catch', 'finally', 'map', 'filter', 'forEach', 'reduce', 'some', 'every', 'find', 'findIndex', 'includes',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'concat', 'join', 'split', 'trim', 'json', 'toString',
  'keys', 'values', 'entries', 'has', 'get', 'set', 'add', 'delete', 'replace', 'startsWith', 'endsWith', 'indexOf',
  'String', 'Number', 'Boolean', 'Array', 'Object', 'JSON.stringify', 'JSON.parse', 'Math.max', 'Math.min', 'Promise.all',
]);
const NETWORK_ROOTS = new Set(['fetch', 'axios', 'ky', 'got', '$fetch', 'http', 'https', 'superagent', 'request']);
const DB_ROOTS = new Set(['db', 'prisma', 'knex', 'supabase', 'sql', 'pool', 'pg', 'mongoose', 'sequelize', 'drizzle', 'redis', 'collection']);
const FILE_ROOTS = new Set(['fs', 'fsp', 'fsPromises']);
const FILE_CALLS = /^(readFile|writeFile|appendFile|readdir|mkdir|rm|rmdir|unlink|copyFile|rename|stat)(Sync)?$/;
const STORAGE_ROOTS = new Set(['localStorage', 'sessionStorage', 'indexedDB', 'caches']);
const NAV_CALLS = /^(router\.(push|replace|back)|navigate|redirect|history\.(push|replace)|window\.location\.(assign|replace))$/;
const TIMER_CALLS = new Set(['setTimeout', 'setInterval', 'requestAnimationFrame', 'queueMicrotask']);
const MAX_DOES = 240;

/** `a.b.c` for a plain property chain, the last name otherwise; undefined for computed callees. */
function calleeName(e: ts.Expression): string | undefined {
  if (ts.isIdentifier(e)) {
    return e.text;
  }
  if (ts.isPropertyAccessExpression(e)) {
    const parts: string[] = [e.name.text];
    let cur: ts.Expression = e.expression;
    while (ts.isPropertyAccessExpression(cur)) {
      parts.unshift(cur.name.text);
      cur = cur.expression;
    }
    if (ts.isIdentifier(cur)) {
      parts.unshift(cur.text);
      return parts.join('.');
    }
    if (cur.kind === ts.SyntaxKind.ThisKeyword) {
      return ['this', ...parts].join('.');
    }
    return e.name.text;
  }
  return undefined;
}

function listOf(names: string[], max = 4): string {
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} +${names.length - max} more` : shown;
}

/**
 * What a function does, from its body: async, network / database / file /
 * storage access, state updates, hooks, navigation, timers, other calls,
 * logging, what it returns and whether it throws. Plain structural reading,
 * no model; nested function declarations are skipped.
 */
export function describeFunction(fn: ts.SignatureDeclaration, sf: ts.SourceFile): string | undefined {
  const body = (fn as { body?: ts.Node }).body;
  if (!body) {
    return undefined;
  }
  const seen = new Set<string>();
  const groups = {
    net: [] as string[], db: [] as string[], files: [] as string[], storage: [] as string[], state: [] as string[],
    hooks: [] as string[], nav: [] as string[], timers: [] as string[], calls: [] as string[],
  };
  const push = (group: keyof typeof groups, name: string) => {
    const key = `${group}:${name}`;
    if (!seen.has(key)) {
      seen.add(key);
      groups[group].push(name);
    }
  };
  let logs = false;
  let events = false;
  let throws = false;
  let returnsValue = false;
  let returnsJsx = false;
  const setters = new Set<string>();
  let budget = 20_000;

  // React state setters: const [x, setX] = useState(...) / useReducer → dispatch.
  const collectSetters = (n: ts.Node): void => {
    if (budget-- <= 0) {
      return;
    }
    if (
      ts.isVariableDeclaration(n) &&
      ts.isArrayBindingPattern(n.name) &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      /^(useState|useReducer|React\.useState|React\.useReducer)$/.test(calleeName(n.initializer.expression) ?? '')
    ) {
      const second = n.name.elements[1];
      if (second && ts.isBindingElement(second) && ts.isIdentifier(second.name)) {
        setters.add(second.name.text);
      }
    }
    ts.forEachChild(n, collectSetters);
  };
  collectSetters(body);
  budget = 20_000;

  const categorize = (name: string) => {
    const root = name.split('.')[0]!;
    const last = name.slice(name.lastIndexOf('.') + 1);
    if (setters.has(name) || (/^set[A-Z]\w*$/.test(name) && !TIMER_CALLS.has(name))) {
      push('state', name);
    } else if (/^use[A-Z]/.test(last) && (root === last || root === 'React')) {
      push('hooks', last);
    } else if (NETWORK_ROOTS.has(root)) {
      push('net', name);
    } else if (DB_ROOTS.has(root)) {
      push('db', name);
    } else if (FILE_ROOTS.has(root) || FILE_CALLS.test(name)) {
      push('files', name);
    } else if (STORAGE_ROOTS.has(root)) {
      push('storage', name);
    } else if (NAV_CALLS.test(name)) {
      push('nav', name);
    } else if (TIMER_CALLS.has(name)) {
      push('timers', name);
    } else if (root === 'console') {
      logs = true;
    } else if (last === 'addEventListener' || last === 'removeEventListener' || last === 'emit' || last === 'on') {
      events = true;
    } else if (!NOISE_CALLS.has(name) && !NOISE_CALLS.has(last)) {
      push('calls', name);
    }
  };

  const visit = (n: ts.Node, nested: boolean): void => {
    if (budget-- <= 0) {
      return;
    }
    if (n !== body && (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n))) {
      return;
    }
    const inner = nested || (n !== body && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n)));
    if (ts.isCallExpression(n)) {
      const name = calleeName(n.expression);
      if (name) {
        categorize(name);
      }
      // A state setter passed along (`.then(setUsers)`) still updates state.
      for (const a of n.arguments) {
        if (ts.isIdentifier(a) && setters.has(a.text)) {
          push('state', a.text);
        }
      }
    } else if (ts.isThrowStatement(n) && !nested) {
      throws = true;
    } else if (ts.isReturnStatement(n) && !nested && n.expression) {
      returnsValue = true;
      if (containsJsx(n.expression, { n: 5000 })) {
        returnsJsx = true;
      }
    }
    ts.forEachChild(n, (c) => visit(c, inner));
  };
  if (!ts.isBlock(body)) {
    // Concise arrow body: its expression is the return value.
    returnsValue = true;
    returnsJsx = containsJsx(body, { n: 5000 });
  }
  visit(body, false);

  const isAsync = !!ts.getModifiers(fn as ts.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
  const parts: string[] = [];
  if (isAsync) {
    parts.push('async');
  }
  if (groups.net.length) {parts.push(`talks to the network (${listOf(groups.net)})`);}
  if (groups.db.length) {parts.push(`uses the database (${listOf(groups.db)})`);}
  if (groups.files.length) {parts.push(`reads or writes files (${listOf(groups.files)})`);}
  if (groups.storage.length) {parts.push(`uses browser storage (${listOf(groups.storage)})`);}
  if (groups.state.length) {parts.push(`updates state (${listOf(groups.state)})`);}
  if (groups.hooks.length) {parts.push(`uses hooks ${listOf(groups.hooks, 5)}`);}
  if (groups.nav.length) {parts.push(`navigates (${listOf(groups.nav)})`);}
  if (groups.timers.length) {parts.push(`schedules work (${listOf(groups.timers)})`);}
  if (events) {parts.push('listens to or emits events');}
  if (groups.calls.length) {parts.push(`calls ${listOf(groups.calls, 6)}`);}
  if (logs) {parts.push('logs to the console');}
  if (returnsJsx) {parts.push('returns JSX');}
  else if (returnsValue) {parts.push('returns a value');}
  if (throws) {parts.push('can throw');}
  if (!parts.length) {
    return undefined;
  }
  const text = parts.join('; ');
  return clip(`${text[0]!.toUpperCase()}${text.slice(1)}.`, MAX_DOES);
}

function formatRanges(ranges: Array<[number, number]>, max = 8): string {
  const shown = ranges.slice(0, max).map(([a, b]) => (a === b ? String(a) : `${a}–${b}`));
  return `${ranges.length === 1 && ranges[0]![0] === ranges[0]![1] ? 'line' : 'lines'} ${shown.join(', ')}${
    ranges.length > max ? ` +${ranges.length - max} more` : ''
  }`;
}

const CHANGE_INTRO: Record<FileChanges['status'], string> = {
  untracked: 'New file, not in Git yet.',
  added: 'New file, staged in Git.',
  modified: 'Modified since the last commit.',
  staged: 'Changes staged in Git since the last commit.',
  renamed: 'Renamed since the last commit.',
  deleted: 'Deleted.',
  conflicted: 'Has merge conflicts.',
};

/** Intro + changed lines, for any kind of file. */
export function changeTexts(changes: FileChanges): string[] {
  const texts = [CHANGE_INTRO[changes.status]];
  if (changes.changedLines?.length) {
    texts.push(`Changed: ${formatRanges(changes.changedLines)}.`);
  }
  return texts;
}

export function summarizeCode(
  text: string,
  filePath: string,
  options: { changes?: FileChanges; symbol?: SummarySymbol } = {},
): FileSummary {
  const src = stripBom(text);
  if (src.trim() === '') {
    return { ...emptySummary(filePath, 'code', 'Empty file.') };
  }
  const fileName = baseName(filePath);
  const lang = languageLabel(fileName);
  const summary: FileSummary = { fileName, kind: 'code', title: fileName, headline: '', sections: [], notes: [] };

  let sf: ts.SourceFile;
  let decls: Declaration[];
  try {
    sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, scriptKind(fileName));
    decls = extractDeclarations(sf).sort((a, b) => a.line - b.line);
  } catch (err) {
    summary.headline = `${lang} file that could not be parsed.`;
    summary.notes.push(`Parse failed: ${err instanceof Error ? clip(err.message, 160) : 'unknown error'}`);
    return summary;
  }
  const diagnostics = (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length ?? 0;
  if (diagnostics > 0) {
    summary.notes.push(`The file has ${plural(diagnostics, 'syntax error')}; the summary may be incomplete.`);
  }

  const lines = src.split(/\r\n|\r|\n/);
  const header = fileHeader(lines);
  const doc = (line: number): string | undefined => {
    const c = commentAbove(lines, line);
    if (!c || (header && c.start < header.endLine)) {
      return undefined;
    }
    return firstSentence(c.text);
  };
  const withDetail = (item: SummaryItem, ...parts: Array<string | undefined>): SummaryItem => {
    const detail = parts.filter(Boolean).join(' ');
    return detail ? { ...item, detail } : item;
  };
  const exportBadge = (d: Declaration) => (d.exported || d.defaultExport ? { badge: 'exported' } : {});
  // Methods grouped by owner once (a per-declaration scan was O(n²) on big files).
  const methodsByOwner = new Map<string, string[]>();
  for (const m of decls) {
    if (m.kind === 'Method') {
      const owner = m.qualifiedName.slice(0, m.qualifiedName.length - m.name.length - 1);
      const list = methodsByOwner.get(owner);
      if (list) {
        list.push(m.name);
      } else {
        methodsByOwner.set(owner, [m.name]);
      }
    }
  }
  const methodsOf = (owner: string) => methodsByOwner.get(owner) ?? [];
  const enums = enumMembers(sf);
  const react = reactShapes(sf, fileName.replace(/\.[^.]+$/, '').replace(/\.d$/, ''));
  const spans = declarationSpans(sf);
  const spanOf = (d: Declaration) => spans.get(`${d.line}|${d.name}`) ?? spans.get(String(d.line));
  const doesOf = (d: Declaration): string | undefined => {
    const fn = spanOf(d)?.fn;
    try {
      return fn ? describeFunction(fn, sf) : undefined;
    } catch {
      return undefined;
    }
  };

  const by = (kinds: Declaration['kind'][]) => decls.filter((d) => kinds.includes(d.kind));
  const fnItem = (d: Declaration): SummaryItem => {
    const does = doesOf(d);
    return withDetail(
      { label: `${d.name}(${d.parameters.join(', ')})`, line: d.line, ...exportBadge(d), ...(does ? { does } : {}) },
      doc(d.line),
    );
  };

  // The parser calls any PascalCase function or class in a .tsx file a
  // component; here only real React shapes count (see reactShapes).
  const kindOf = (d: Declaration): 'component' | 'class' | 'function' | undefined => {
    if (d.kind !== 'Component' && d.kind !== 'Class' && d.kind !== 'Function') {
      return undefined;
    }
    const cls = react.classes.get(d.name);
    if (cls !== undefined) {
      return cls ? 'component' : 'class';
    }
    if (d.kind === 'Class') {
      return 'class';
    }
    return react.components.has(d.name) && /^[A-Z]/.test(d.name) ? 'component' : 'function';
  };
  if (options.symbol) {
    const target = findSymbol(decls, options.symbol);
    if (target) {
      return summarizeSymbol({
        target, decls, sf, src, filePath, fileName, lang, spanOf, fnItem, doc, kindOf, doesOf,
        imports: collectImports(sf), changes: options.changes, notes: summary.notes,
      });
    }
    summary.notes.push(`"${clip(options.symbol.name, 80)}" was not found in this file (renamed or removed?): showing the whole file.`);
  }

  const components = decls.filter((d) => kindOf(d) === 'component');
  const functions = decls.filter((d) => kindOf(d) === 'function');
  const classes = decls.filter((d) => kindOf(d) === 'class');
  const types = by(['Interface', 'TypeAlias']);
  const enumDecls = by(['Enum']);
  const objects = by(['Object']);
  const values = by(['Variable']).filter((d) => d.exported || d.defaultExport);

  if (header) {
    summary.sections.push(textSection('About this file', [header.text]));
  }
  if (components.length) {
    summary.sections.push(listSection(`Components (${components.length})`, components.map(fnItem)));
  }
  if (functions.length) {
    summary.sections.push(listSection(`Functions (${functions.length})`, functions.map(fnItem)));
  }
  if (classes.length) {
    summary.sections.push(
      listSection(
        `Classes (${classes.length})`,
        classes.map((c) => {
          const methods = methodsOf(c.name);
          return withDetail(
            { label: c.name, line: c.line, ...exportBadge(c) },
            doc(c.line),
            methods.length ? `Methods: ${clip(methods.join(', '), 300)}` : undefined,
          );
        }),
      ),
    );
  }
  if (types.length) {
    summary.sections.push(
      listSection(
        `Interfaces & types (${types.length})`,
        types.map((t) => withDetail({ label: t.name, line: t.line, ...exportBadge(t) }, doc(t.line))),
      ),
    );
  }
  if (enumDecls.length) {
    summary.sections.push(
      listSection(
        `Enums (${enumDecls.length})`,
        enumDecls.map((e) => {
          const members = enums.get(e.name) ?? [];
          return withDetail(
            { label: e.name, line: e.line, ...exportBadge(e) },
            doc(e.line),
            members.length ? `Members: ${clip(members.join(', '), 300)}` : undefined,
          );
        }),
      ),
    );
  }
  if (objects.length) {
    summary.sections.push(
      listSection(
        `Objects (${objects.length})`,
        objects.map((o) => {
          const methods = methodsOf(o.name);
          return withDetail(
            { label: o.name, line: o.line, ...exportBadge(o) },
            doc(o.line),
            methods.length ? `Functions: ${clip(methods.join(', '), 300)}` : undefined,
          );
        }),
      ),
    );
  }
  if (values.length) {
    summary.sections.push(
      listSection(
        `Exported values (${values.length})`,
        values.map((v) => withDetail({ label: v.name, line: v.line }, doc(v.line))),
      ),
    );
  }

  const imports = collectImports(sf);
  if (imports.length) {
    summary.sections.push(
      listSection(
        `Imports (${imports.length})`,
        imports.map((i) => ({
          label: i.spec,
          badge: importBadge(i.spec),
          line: i.line,
          ...(i.names.length ? { detail: clip(i.names.join(', '), 200) } : {}),
        })),
      ),
    );
  }

  const counts = [
    components.length && plural(components.length, 'component'),
    functions.length && plural(functions.length, 'function'),
    classes.length && plural(classes.length, 'class', 'classes'),
    types.length && plural(types.length, 'type'),
    enumDecls.length && plural(enumDecls.length, 'enum'),
    objects.length && plural(objects.length, 'object'),
  ].filter(Boolean);
  summary.headline = counts.length
    ? `${lang} module with ${counts.join(', ')}.`
    : `${lang} file with no functions, classes or components.`;

  if (options.changes) {
    const { section, counts: changeCounts } = whatChanged(options.changes, decls, spanOf, fnItem, kindOf, filePath, scriptKind(fileName));
    summary.sections.unshift(section);
    if (changeCounts) {
      summary.headline = `${summary.headline} Since the last commit: ${changeCounts}.`;
    }
  }

  const exported = decls.filter((d) => d.kind !== 'Method' && (d.exported || d.defaultExport));
  const defaultExport = decls.find((d) => d.defaultExport);
  summary.sections.push(
    factsSection('At a glance', [
      { label: 'Language', value: lang },
      { label: 'Lines', value: String(lineCount(src)) },
      { label: 'Exported', value: String(exported.length) },
      ...fact('Default export', defaultExport?.name),
      ...fact('Packages used', String(imports.filter((i) => importBadge(i.spec) === 'package').length)),
    ]),
  );
  return summary;
}

/** Declarations a change list is about: functions, components, classes, methods. */
function changeable(d: Declaration): boolean {
  return d.kind === 'Function' || d.kind === 'Component' || d.kind === 'Class' || d.kind === 'Method';
}

/**
 * "What changed" (first section): for a new file every function; for a
 * modified one the functions that are new (not at HEAD), changed (their lines
 * overlap the diff) or removed (at HEAD, gone now). Classes only count as new
 * or removed; their methods carry the changes.
 */
function whatChanged(
  changes: FileChanges,
  decls: Declaration[],
  spanOf: (d: Declaration) => DeclSpan | undefined,
  fnItem: (d: Declaration) => SummaryItem,
  kindOf: (d: Declaration) => 'component' | 'class' | 'function' | undefined,
  filePath: string,
  kind: ts.ScriptKind,
): { section: ReturnType<typeof listSection>; counts?: string } {
  const texts = changeTexts(changes);
  const relevant = decls.filter(changeable);
  const itemFor = (d: Declaration, badge: string): SummaryItem => {
    const base = fnItem(d);
    const label = kindOf(d) === 'class' ? d.name : base.label;
    return { ...base, label, badge };
  };

  if (changes.status === 'untracked' || changes.status === 'added') {
    const items = relevant.map((d) => itemFor(d, 'new'));
    return {
      section: withTexts(listSection(`What changed (${items.length})`, items), texts),
      counts: items.length ? `${items.length} new` : undefined,
    };
  }

  const ranges = changes.changedLines ?? [];
  const { added: addedSet, changed: changedSet, removed } = classifyChanges(changes, relevant, spanOf, filePath, kind);
  const items: SummaryItem[] = [];
  let added = 0;
  let changed = 0;
  for (const d of relevant) {
    if (addedSet.has(d)) {
      items.push(itemFor(d, 'new'));
      added++;
    } else if (changedSet.has(d)) {
      items.push(itemFor(d, 'changed'));
      changed++;
    }
  }
  for (const d of removed) {
    items.push({ label: d.kind === 'Class' ? d.name : `${d.name}(${d.parameters.join(', ')})`, badge: 'removed' });
  }
  if (!items.length && ranges.length) {
    texts.push('The changes are outside functions (imports, types or top-level code).');
  }
  const parts = [added && `${added} new`, changed && `${changed} changed`, removed.length && `${removed.length} removed`].filter(Boolean);
  return {
    section: withTexts(listSection(`What changed (${items.length})`, items), texts),
    counts: parts.length ? parts.join(', ') : undefined,
  };
}

/** Put text blocks before a section's list. */
function withTexts<S extends { blocks: Array<{ type: string }> }>(section: S, texts: string[]): S {
  const blocks = section.blocks.filter((b) => !(b.type === 'list' && (b as { items?: unknown[] }).items?.length === 0));
  return { ...section, blocks: [...texts.map((text) => ({ type: 'text' as const, text })), ...blocks] };
}

/**
 * Which declarations are new (not at HEAD), changed (their lines overlap the
 * diff; classes only count as new / removed) or removed (at HEAD, gone now).
 * `relevant` are the current declarations to classify (see `changeable`).
 */
function classifyChanges(
  changes: FileChanges,
  relevant: Declaration[],
  spanOf: (d: Declaration) => DeclSpan | undefined,
  filePath: string,
  kind: ts.ScriptKind,
): { added: Set<Declaration>; changed: Set<Declaration>; removed: Declaration[] } {
  if (changes.status === 'untracked' || changes.status === 'added') {
    return { added: new Set(relevant), changed: new Set(), removed: [] };
  }
  let oldDecls: Declaration[] | undefined;
  if (changes.oldText !== undefined) {
    try {
      // Same file name and kind as the current text, so an unnamed default export gets the same name.
      const old = ts.createSourceFile(filePath, changes.oldText, ts.ScriptTarget.Latest, true, kind);
      oldDecls = extractDeclarations(old).filter(changeable);
    } catch {
      oldDecls = undefined;
    }
  }
  const oldNames = oldDecls ? new Set(oldDecls.map((d) => d.qualifiedName)) : undefined;
  const newNames = new Set(relevant.map((d) => d.qualifiedName));
  const ranges = changes.changedLines ?? [];
  const overlaps = (d: Declaration) => {
    const span = spanOf(d);
    const start = span?.start ?? d.line;
    const end = span?.end ?? d.line;
    return ranges.some(([a, b]) => a <= end && b >= start);
  };
  const added = new Set<Declaration>();
  const changed = new Set<Declaration>();
  for (const d of relevant) {
    if (oldNames && !oldNames.has(d.qualifiedName)) {
      added.add(d);
    } else if (d.kind !== 'Class' && overlaps(d)) {
      changed.add(d);
    }
  }
  return { added, changed, removed: (oldDecls ?? []).filter((d) => !newNames.has(d.qualifiedName)) };
}

/** The declaration a symbol names: qualified name first, then simple name; nearest to its line. */
function findSymbol(decls: Declaration[], symbol: SummarySymbol): Declaration | undefined {
  const usable = decls.filter(changeable);
  let matches = usable.filter((d) => d.qualifiedName === symbol.name);
  if (!matches.length) {
    matches = usable.filter((d) => d.name === symbol.name);
  }
  if (matches.length <= 1 || symbol.line === undefined) {
    return matches[0];
  }
  const line = symbol.line;
  return matches.reduce((best, d) => (Math.abs(d.line - line) < Math.abs(best.line - line) ? d : best));
}

interface SymbolContext {
  target: Declaration;
  decls: Declaration[];
  sf: ts.SourceFile;
  src: string;
  filePath: string;
  fileName: string;
  lang: string;
  spanOf: (d: Declaration) => DeclSpan | undefined;
  fnItem: (d: Declaration) => SummaryItem;
  doc: (line: number) => string | undefined;
  kindOf: (d: Declaration) => 'component' | 'class' | 'function' | undefined;
  doesOf: (d: Declaration) => string | undefined;
  imports: ImportInfo[];
  changes?: FileChanges;
  notes: string[];
}

const MAX_SYMBOL_CALLS = 40;

/** Owner class of a method (`UserService` for `UserService.load`), else undefined. */
function ownerOf(d: Declaration): string | undefined {
  return d.kind === 'Method' ? d.qualifiedName.slice(0, d.qualifiedName.length - d.name.length - 1) : undefined;
}

/** Callee names of a function body, in order of first use (nested functions and callbacks included). */
function callNamesOf(fn: ts.SignatureDeclaration): string[] {
  const body = (fn as { body?: ts.Node }).body;
  if (!body) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  let budget = 20_000;
  const visit = (n: ts.Node): void => {
    if (budget-- <= 0) {
      return;
    }
    if (ts.isCallExpression(n)) {
      const name = calleeName(n.expression);
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return out;
}

/**
 * One function / component / class / method: what it does, what it calls
 * (in this file, imported from where, packages), who calls it in this file,
 * its methods (classes) and, with Git changes, whether it is new or changed.
 */
function summarizeSymbol(ctx: SymbolContext): FileSummary {
  const { target: d, decls, fileName, spanOf } = ctx;
  const span = spanOf(d);
  const start = span?.start ?? d.line;
  const end = span?.end ?? d.line;
  const shape = d.kind === 'Method' ? 'method' : (ctx.kindOf(d) ?? 'function');
  const isClass = shape === 'class';
  const fn = span?.fn;
  const isAsync = !!fn && !!ts.getModifiers(fn as ts.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
  const title = isClass ? d.qualifiedName : `${d.qualifiedName}(${d.parameters.join(', ')})`;
  const where = start === end ? `line ${start}` : `lines ${start}–${end}`;
  const words = [d.exported || d.defaultExport ? 'exported' : '', isAsync ? 'async' : '', shape].filter(Boolean).join(' ');
  const methods = decls.filter((m) => m.kind === 'Method' && ownerOf(m) === d.qualifiedName);
  const summary: FileSummary = {
    fileName,
    kind: 'code',
    title,
    headline: `${words[0]!.toUpperCase()}${words.slice(1)} in ${fileName}, ${where}${isClass ? `, ${plural(methods.length, 'method')}` : ''}.`,
    sections: [],
    notes: ctx.notes,
  };

  // Calls, resolved to this file or to the import that brings the name in.
  const importOf = new Map<string, ImportInfo>();
  for (const imp of ctx.imports) {
    for (const n of imp.names) {
      importOf.set(n.replace(/^\* as /, ''), imp);
    }
  }
  const topLevel = new Map(decls.filter((x) => x.kind !== 'Method').map((x) => [x.qualifiedName, x]));
  const byQualified = new Map(decls.map((x) => [x.qualifiedName, x]));
  const resolve = (name: string, owner: string | undefined): { item: SummaryItem; decl?: Declaration } | undefined => {
    if (name.startsWith('this.') && owner) {
      const m = byQualified.get(`${owner}.${name.slice(5)}`);
      return m ? { item: { label: `${name}()`, badge: 'this file', line: m.line }, decl: m } : undefined;
    }
    const local = byQualified.get(name) ?? (name.includes('.') ? undefined : topLevel.get(name));
    if (local && local.kind !== 'Variable' && local.kind !== 'Object') {
      return { item: { label: `${name}()`, badge: 'this file', line: local.line }, decl: local };
    }
    const imp = importOf.get(name.split('.')[0]!);
    if (imp) {
      return { item: { label: `${name}()`, badge: importBadge(imp.spec), line: imp.line, detail: `from ${imp.spec}` } };
    }
    return undefined;
  };
  const callsFrom = (x: Declaration) => {
    const f = spanOf(x)?.fn;
    return f ? callNamesOf(f).map((n) => resolve(n, ownerOf(x))).filter((r): r is NonNullable<typeof r> => !!r) : [];
  };

  if (ctx.changes) {
    const relevant = decls.filter(changeable);
    const { added, changed } = classifyChanges(ctx.changes, relevant, spanOf, ctx.filePath, scriptKind(fileName));
    const texts =
      ctx.changes.status === 'untracked' || ctx.changes.status === 'added'
        ? changeTexts(ctx.changes)
        : [
            added.has(d)
              ? 'New since the last commit.'
              : changed.has(d) || (isClass && methods.some((m) => changed.has(m) || added.has(m)))
                ? 'Changed since the last commit.'
                : 'Not changed since the last commit.',
          ];
    summary.sections.push(textSection('What changed', texts));
  }

  const does = isClass ? undefined : ctx.doesOf(d);
  summary.sections.push(textSection('What it does', [ctx.doc(d.line), does].filter((t): t is string => !!t).concat(
    ctx.doc(d.line) || does ? [] : ['No description found.'],
  )));

  summary.sections.push(
    factsSection('At a glance', [
      { label: 'Kind', value: shape },
      { label: 'File', value: fileName },
      { label: 'Lines', value: start === end ? String(start) : `${start}–${end}` },
      ...(isClass ? [] : [{ label: 'Parameters', value: d.parameters.length ? d.parameters.join(', ') : 'none' }]),
      { label: 'Exported', value: d.defaultExport ? 'default export' : d.exported ? 'yes' : 'no' },
    ]),
  );

  if (isClass) {
    summary.sections.push(listSection(`Methods (${methods.length})`, methods.map(ctx.fnItem)));
  } else {
    const calls = callsFrom(d)
      .filter((r) => r.decl !== d)
      .map((r) => r.item);
    if (calls.length) {
      summary.sections.push(listSection(`Calls (${calls.length})`, calls, MAX_SYMBOL_CALLS));
    }
  }

  // Callers in this file (a class counts calls to any of its methods via `new`/static use only by name).
  const targets = new Set<Declaration>([d, ...(isClass ? methods : [])]);
  const callers = decls.filter(
    (x) => !targets.has(x) && changeable(x) && x.kind !== 'Class' && callsFrom(x).some((r) => r.decl && targets.has(r.decl)),
  );
  if (callers.length) {
    summary.sections.push(listSection(`Used in this file by (${callers.length})`, callers.map((x) => {
      const item = ctx.fnItem(x);
      return { label: item.label, line: item.line };
    })));
  }
  return summary;
}

