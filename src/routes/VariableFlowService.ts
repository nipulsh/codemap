import { readFileSync, statSync } from 'node:fs';
import * as ts from 'typescript';
import type { SourceFileInfo } from '../analysis/types';
import type { SourceTextReader } from '../analysis/SourceTextCache';
import { isReference } from '../parser/bindingUses';
import {
  calleeName,
  dbCallInfo,
  DELETE_METHODS,
  ELEMENT_CALLBACK_METHODS,
  ELEMENT_RESULT_METHODS,
  extractVariableCandidates,
  FileModel,
  findHttpCallIn,
  formatQueryKey,
  functionName,
  httpCallInfo,
  isConditional,
  isFunctionLike,
  isNullishOrEmpty,
  isTransparentWrapper,
  MAX_VARIABLE_FILE_BYTES,
  queryFnKind,
  queryFnOf,
  queryKeyOf,
  reassignKind,
  returnedExpression,
  setterCallKind,
  siteOf,
  spliceKind,
  unwrap,
  UPDATE_METHODS,
  type HttpCall,
  type Site,
  type VariableCandidate,
} from '../parser/variableAccess';
import { normalizePath } from '../utils/path';
import { relativeToRoot } from '../../shared/functionFlow';
import {
  DEFAULT_VARIABLE_TRACE_DEPTH,
  groupOfKind,
  MAX_VARIABLE_FLOW_NODES,
  MAX_VARIABLE_TRACE_DEPTH,
  summaryKind,
  VARIABLE_TRACE_LIMITATIONS,
  type AccessKind,
  type VariableAccessWire,
  type VariableCatalogEntryWire,
  type VariableEdgeKind,
  type VariableFlowEdgeWire,
  type VariableFlowNodeWire,
  type VariableFlowTraceWire,
} from '../../shared/variableFlow';
import type { RouteDefinition } from './types';

export interface VariableFlowInputs {
  workspaceRoot: string;
  files: SourceFileInfo[];
  routes?: RouteDefinition[];
  textReader?: SourceTextReader;
}

export interface VariableFlowRequest {
  key: string;
  maxDepth?: number;
}

/**
 * How a tracked binding behaves:
 * - value: the data itself (mutations, reads, passes)
 * - element: one item of a tracked collection (writes update `x[]`)
 * - setter: calling it replaces the value (useState setter, zustand set, dispatch)
 * - store-hook: a zustand hook (`useStore(sel)`, `.getState()`, `.setState()`)
 * - context: a React context (`useContext`, `<C.Provider value>`)
 * - atom: a jotai / recoil atom (`useAtom`, `useSetAtom`, …)
 * - slice: a Redux slice object (only `.actions` is followed)
 * - action: a Redux action creator (calls are dispatches)
 */
type Role = 'value' | 'element' | 'setter' | 'store-hook' | 'context' | 'atom' | 'slice' | 'action';

interface Track {
  file: string;
  name: string;
  symbol?: ts.Symbol;
  classField?: { classNode: ts.ClassLikeDeclaration; field: string; className: string };
  role: Role;
  /** Only `name.<prefix…>` references count (`props.items`, `req.body`). */
  prefix: string[];
  /** Path label of this binding inside the traced value (`items`, `[]`). */
  display: string[];
  /** Whole-value reassignment changes the traced variable (root bindings only). */
  rebindable: boolean;
  scope?: ts.Node;
  /** Accesses go to this site instead of the enclosing function. */
  siteOverride?: Site;
  fromNode: string;
  edge: { kind: VariableEdgeKind; label?: string; maybe?: boolean };
  depth: number;
  /** Skip this identifier (the declaration name itself). */
  declName?: ts.Node;
  /** For action creators: the reducer node, and its kind. */
  reducer?: { nodeId: string; kind: AccessKind; name: string };
  /** For slices: reducer node per action name. */
  reducers?: Map<string, { nodeId: string; kind: AccessKind }>;
}

interface Hit {
  at: ts.Node;
  kind: AccessKind;
  path?: string[];
  maybe?: boolean;
  text?: string;
}

const SKIP_NAME = /(^|\/)node_modules\/|\.min\.[cm]?js$|\.d\.ts$/;
const ATOM_PAIR_HOOKS = new Set(['useAtom', 'useRecoilState']);
const ATOM_SETTER_HOOKS = new Set(['useSetAtom', 'useSetRecoilState']);
const ATOM_VALUE_HOOKS = new Set(['useAtomValue', 'useRecoilValue']);
const SELECTOR_HOOKS = new Set(['useSelector', 'useAppSelector', 'createSelector', 'useTypedSelector']);
const MAX_NOTES = 25;

function joinPath(parts: readonly string[]): string | undefined {
  let out = '';
  for (const p of parts) {
    out += p.startsWith('[') ? p : out ? `.${p}` : p;
  }
  return out || undefined;
}

function routeMatches(routePath: string, url: string): boolean {
  const a = routePath.replace(/\/+$/, '').split('/');
  const b = url.replace(/\/+$/, '').split('/');
  if (a.length !== b.length) {
    return false;
  }
  return a.every((seg, i) => seg === b[i] || seg.startsWith(':') || b[i].startsWith(':') || seg === '*');
}

/**
 * Host side of the route tracer's "Variables" tab: the catalog of state and
 * module-level variables, and a static trace of where one is created, read,
 * updated and deleted, following it through aliases, function arguments,
 * returns, props, imports, store APIs and HTTP requests.
 *
 * Built from one workspace analysis; parsed files (and their scope checkers)
 * are cached until the service is dropped.
 */
export class VariableFlowService {
  private readonly models = new Map<string, FileModel | null>();
  private readonly fileInfo = new Map<string, SourceFileInfo>();
  private catalogCache: VariableCatalogEntryWire[] | undefined;
  private readonly candidates = new Map<string, { file: string; candidate: VariableCandidate }>();
  private importersIndex: Map<string, Array<{ file: string; local: string; imported: string }>> | undefined;
  /** Diagnostics for tests: files parsed so far. */
  filesParsed = 0;

  constructor(private readonly inputs: VariableFlowInputs) {
    for (const f of inputs.files) {
      this.fileInfo.set(normalizePath(f.absolutePath), f);
    }
  }

  // ─── files ──────────────────────────────────────────────────────────────

  private model(path: string): FileModel | undefined {
    const file = normalizePath(path);
    const hit = this.models.get(file);
    if (hit !== undefined) {
      return hit ?? undefined;
    }
    let model: FileModel | null = null;
    if (this.fileInfo.has(file) && !SKIP_NAME.test(file)) {
      try {
        let text: string;
        if (this.inputs.textReader) {
          text = this.inputs.textReader.read(file);
        } else {
          if (statSync(file).size > MAX_VARIABLE_FILE_BYTES) {
            throw new Error('too large');
          }
          text = readFileSync(file, 'utf8');
        }
        if (text.length <= MAX_VARIABLE_FILE_BYTES) {
          model = new FileModel(file, text, () => {
            this.filesParsed += 1;
          });
        }
      } catch {
        model = null;
      }
    }
    this.models.set(file, model);
    return model ?? undefined;
  }

  private rel(path: string): string {
    return relativeToRoot(path, this.inputs.workspaceRoot);
  }

  // ─── catalog ────────────────────────────────────────────────────────────

  catalog(): VariableCatalogEntryWire[] {
    if (this.catalogCache) {
      return this.catalogCache;
    }
    const steps = this.catalogSteps();
    let r = steps.next();
    while (!r.done) {
      r = steps.next();
    }
    return r.value;
  }

  /**
   * Same list as catalog(), but yields to the event loop every few files so a
   * large workspace does not freeze the extension host. Stops early (and
   * returns undefined) when `signal` aborts.
   */
  async catalogAsync(options: { signal?: AbortSignal; filesPerSlice?: number } = {}): Promise<VariableCatalogEntryWire[] | undefined> {
    if (this.catalogCache) {
      return this.catalogCache;
    }
    const every = Math.max(1, options.filesPerSlice ?? 40);
    const steps = this.catalogSteps();
    let r = steps.next();
    let n = 0;
    while (!r.done) {
      if (++n % every === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (options.signal?.aborted) {
          return undefined;
        }
      }
      r = steps.next();
    }
    return r.value;
  }

  /** Files the catalog looked at. */
  get scannedFiles(): number {
    return this.fileInfo.size;
  }

  private *catalogSteps(): Generator<void, VariableCatalogEntryWire[], void> {
    const entries: VariableCatalogEntryWire[] = [];
    const seenQuery = new Set<string>();
    this.candidates.clear();
    const files = [...this.fileInfo.keys()].sort();
    for (const file of files) {
      yield;
      const model = this.model(file);
      if (!model) {
        continue;
      }
      let found: VariableCandidate[];
      try {
        found = extractVariableCandidates(model);
      } catch {
        continue;
      }
      for (const c of found) {
        let key: string;
        if (c.kind === 'query-key') {
          if (seenQuery.has(c.queryKey!)) {
            continue;
          }
          seenQuery.add(c.queryKey!);
          key = `query:${c.queryKey}`;
        } else {
          key = `${file}#${c.line}:${c.column}:${c.name}`;
        }
        this.candidates.set(key, { file, candidate: c });
        entries.push({
          key,
          name: c.name,
          kind: c.kind,
          group: groupOfKind(c.kind),
          filePath: file,
          relativePath: this.rel(file),
          line: c.line,
          owner: c.owner,
          exported: c.exported,
        });
      }
    }
    entries.sort(
      (a, b) => `${a.name}\0${a.relativePath}`.localeCompare(`${b.name}\0${b.relativePath}`) || a.line - b.line,
    );
    this.catalogCache = entries;
    return entries;
  }

  // ─── trace ──────────────────────────────────────────────────────────────

  trace(request: VariableFlowRequest): VariableFlowTraceWire {
    this.catalog();
    const found = this.candidates.get(request.key);
    const maxDepth = Math.max(1, Math.min(request.maxDepth ?? DEFAULT_VARIABLE_TRACE_DEPTH, MAX_VARIABLE_TRACE_DEPTH));
    if (!found) {
      return {
        key: request.key,
        name: request.key.split(':').pop() ?? request.key,
        kind: 'module',
        nodes: [],
        edges: [],
        maxDepth,
        truncated: false,
        notes: [...VARIABLE_TRACE_LIMITATIONS],
        error: 'This variable is not in the current list. Refresh the Variables tab and pick it again.',
      };
    }
    const run = new TraceRun(this, found.file, found.candidate, maxDepth);
    try {
      run.start();
      run.drain();
    } catch (err) {
      return {
        ...run.result(request.key),
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return run.result(request.key);
  }

  // ─── workspace helpers used by a trace run ───────────────────────────────

  /** @internal */ getModel(path: string): FileModel | undefined {
    return this.model(path);
  }

  /** @internal */ getRoutes(): RouteDefinition[] {
    return this.inputs.routes ?? [];
  }

  /** @internal */ relative(path: string): string {
    return this.rel(path);
  }

  /** @internal */ allFiles(): string[] {
    return [...this.fileInfo.keys()].sort();
  }

  /** @internal Import bindings of `file` (local name → target file + imported name). */
  importOf(file: string, local: string): { target: string; imported: string } | undefined {
    const info = this.fileInfo.get(normalizePath(file));
    for (const imp of info?.imports ?? []) {
      if (!imp.resolvedPath || imp.isTypeOnly) {
        continue;
      }
      for (const b of imp.bindings ?? []) {
        if (b.local === local && !b.typeOnly) {
          return { target: normalizePath(imp.resolvedPath), imported: b.imported };
        }
      }
    }
    return undefined;
  }

  /** @internal Files importing `exportedName` from `file` (barrels and namespaces included). */
  importersOf(file: string, exportedName: string, hops = 0): Array<{ file: string; local: string; prefix: string[] }> {
    if (!this.importersIndex) {
      this.importersIndex = new Map();
      for (const [path, info] of this.fileInfo) {
        for (const imp of info.imports) {
          if (!imp.resolvedPath || imp.isTypeOnly) {
            continue;
          }
          const target = normalizePath(imp.resolvedPath);
          const list = this.importersIndex.get(target) ?? [];
          for (const b of imp.bindings ?? []) {
            if (!b.typeOnly) {
              list.push({ file: path, local: b.local, imported: b.imported });
            }
          }
          this.importersIndex.set(target, list);
        }
      }
    }
    const target = normalizePath(file);
    const out: Array<{ file: string; local: string; prefix: string[] }> = [];
    for (const imp of this.importersIndex.get(target) ?? []) {
      if (imp.imported === exportedName) {
        out.push({ file: imp.file, local: imp.local, prefix: [] });
      } else if (imp.imported === '*') {
        out.push({ file: imp.file, local: imp.local, prefix: [exportedName] });
      }
    }
    if (hops < 5) {
      for (const [path, info] of this.fileInfo) {
        for (const exp of info.exports) {
          if (!exp.isReExport || !exp.fromPath || normalizePath(exp.fromPath) !== target || exp.isTypeOnly) {
            continue;
          }
          if (exp.name === '*') {
            out.push(...this.importersOf(path, exportedName, hops + 1));
          } else if ((exp.sourceName ?? exp.name) === exportedName && !exp.namespace) {
            out.push(...this.importersOf(path, exp.name, hops + 1));
          }
        }
      }
    }
    return out;
  }

  /** @internal Re-export source of `name` in `file` (`export { x } from './a'`, `export *`). */
  reExportSources(file: string, name: string): Array<{ file: string; name: string }> {
    const info = this.fileInfo.get(normalizePath(file));
    const out: Array<{ file: string; name: string }> = [];
    for (const exp of info?.exports ?? []) {
      if (!exp.isReExport || !exp.fromPath || exp.isTypeOnly) {
        continue;
      }
      if (exp.name === name && !exp.namespace) {
        out.push({ file: normalizePath(exp.fromPath), name: exp.sourceName ?? name });
      } else if (exp.name === '*') {
        out.push({ file: normalizePath(exp.fromPath), name });
      }
    }
    return out;
  }
}

/** Declaration of a top-level name in a file, following re-exports and imports. */
interface DeclRef {
  file: string;
  model: FileModel;
  /** The declared name identifier. */
  nameNode: ts.Identifier;
  /** VariableDeclaration / FunctionDeclaration / ClassDeclaration / BindingElement / export default expression. */
  decl: ts.Node;
}

class TraceRun {
  private readonly nodes = new Map<string, VariableFlowNodeWire>();
  private readonly order: string[] = [];
  private readonly edges = new Map<string, VariableFlowEdgeWire>();
  private readonly queue: Track[] = [];
  private readonly visited = new Set<string>();
  private readonly notes = new Set<string>();
  private truncated = false;
  private rootId = '';
  private readonly kind;
  private readonly name;

  constructor(
    private readonly svc: VariableFlowService,
    private readonly file: string,
    private readonly cand: VariableCandidate,
    private readonly maxDepth: number,
  ) {
    this.kind = cand.kind;
    this.name = cand.name;
  }

  // ─── graph building ─────────────────────────────────────────────────────

  private addNode(node: Omit<VariableFlowNodeWire, 'accesses'> & { accesses?: VariableAccessWire[] }): VariableFlowNodeWire | undefined {
    const existing = this.nodes.get(node.id);
    if (existing) {
      if (node.depth < existing.depth && existing.role !== 'declaration') {
        existing.depth = node.depth;
      }
      return existing;
    }
    if (this.nodes.size >= MAX_VARIABLE_FLOW_NODES) {
      this.truncated = true;
      return undefined;
    }
    const full: VariableFlowNodeWire = { ...node, accesses: node.accesses ?? [] };
    this.nodes.set(node.id, full);
    this.order.push(node.id);
    return full;
  }

  private addEdge(source: string, target: string, kind: VariableEdgeKind, label?: string, maybe?: boolean): void {
    if (source === target || !this.nodes.has(source) || !this.nodes.has(target)) {
      return;
    }
    const id = `${source}->${target}:${kind}`;
    if (!this.edges.has(id)) {
      this.edges.set(id, { id, source, target, kind, label, maybe: maybe || undefined });
    }
  }

  private note(text: string): void {
    if (this.notes.size < MAX_NOTES) {
      this.notes.add(text);
    }
  }

  private siteNodeId(file: string, site: Site): string {
    return `${file}#${site.name}@${site.node.pos}`;
  }

  /** Graph node for the place `at` belongs to (created on first access). */
  private siteNode(track: Track, model: FileModel, at: ts.Node): VariableFlowNodeWire | undefined {
    const site = track.siteOverride ?? siteOf(at);
    const id = this.siteNodeId(model.filePath, site);
    const fresh = !this.nodes.has(id);
    const node = this.addNode({
      id,
      role: 'site',
      name: site.name,
      alias: track.prefix.length ? `${track.name}.${track.prefix.join('.')}` : track.name,
      filePath: model.filePath,
      relativePath: this.svc.relative(model.filePath),
      line: model.line(site.node === model.sf ? at : site.node),
      depth: track.depth + 1,
    });
    if (node && fresh) {
      this.addEdge(track.fromNode, id, track.edge.kind, track.edge.label, track.edge.maybe);
    } else if (node && !fresh) {
      this.addEdge(track.fromNode, id, track.edge.kind, track.edge.label, track.edge.maybe);
    }
    return node;
  }

  private emit(track: Track, model: FileModel, hit: Hit): VariableFlowNodeWire | undefined {
    const node = this.siteNode(track, model, hit.at);
    if (!node) {
      return undefined;
    }
    const site = track.siteOverride ?? siteOf(hit.at);
    const access: VariableAccessWire = {
      kind: hit.kind,
      line: model.line(hit.at),
      text: hit.text ?? model.snippet(hit.at),
      path: joinPath([...track.display, ...(hit.path ?? [])]),
      conditional: isConditional(hit.at, site.node) || undefined,
      maybe: hit.maybe || undefined,
    };
    const dup = node.accesses.some(
      (a) => a.kind === access.kind && a.line === access.line && a.text === access.text && a.path === access.path,
    );
    if (!dup) {
      node.accesses.push(access);
    }
    return node;
  }

  result(key: string): VariableFlowTraceWire {
    const nodes = this.order.map((id) => this.nodes.get(id)!);
    // Reducer nodes created before any access: give them their kind now.
    return {
      key,
      name: this.name,
      kind: this.kind,
      filePath: this.kind === 'query-key' ? undefined : this.file,
      nodes,
      edges: [...this.edges.values()],
      maxDepth: this.maxDepth,
      truncated: this.truncated,
      notes: [...VARIABLE_TRACE_LIMITATIONS, ...this.notes],
    };
  }

  // ─── queue ──────────────────────────────────────────────────────────────

  private enqueue(track: Track): void {
    if (track.depth >= this.maxDepth) {
      this.truncated = true;
      return;
    }
    this.queue.push(track);
  }

  drain(): void {
    let guard = 0;
    while (this.queue.length > 0) {
      const track = this.queue.shift()!;
      if (++guard > 5000) {
        this.truncated = true;
        break;
      }
      const model = this.svc.getModel(track.file);
      if (!model) {
        continue;
      }
      const declPos = track.classField
        ? `${track.classField.className}.${track.classField.field}`
        : track.symbol?.declarations?.[0]?.pos ?? track.name;
      const vkey = `${track.file}|${declPos}|${track.role}|${track.prefix.join('.')}|${track.siteOverride?.name ?? ''}`;
      if (this.visited.has(vkey)) {
        // Already traced: still connect the new path to it.
        const existing = this.visitedSites.get(vkey);
        for (const id of existing ?? []) {
          this.addEdge(track.fromNode, id, track.edge.kind, track.edge.label, track.edge.maybe);
        }
        continue;
      }
      this.visited.add(vkey);
      const before = new Set(this.nodes.keys());
      this.process(track, model);
      const touched = [...this.nodes.keys()].filter((k) => !before.has(k));
      this.visitedSites.set(vkey, touched.length ? touched.slice(0, 1) : []);
    }
  }

  private readonly visitedSites = new Map<string, string[]>();

  // ─── start ──────────────────────────────────────────────────────────────

  start(): void {
    const model = this.svc.getModel(this.file);
    if (!model) {
      throw new Error('The file could not be read.');
    }
    if (this.kind === 'query-key') {
      this.startQueryKey(model);
      return;
    }
    const at = findNodeAt(model.sf, this.cand.pos);
    if (!at) {
      throw new Error('The declaration was not found (the file changed?). Refresh the Variables tab.');
    }
    if (this.kind === 'class-field') {
      this.startClassField(model, at);
      return;
    }
    if (!ts.isIdentifier(at)) {
      throw new Error('Unsupported declaration.');
    }
    const symbol = model.symbolAt(at);
    const declSite = siteOf(at);
    const decl = this.addNode({
      id: this.siteNodeId(model.filePath, declSite),
      role: 'declaration',
      name: declSite.name,
      alias: this.name,
      filePath: model.filePath,
      relativePath: this.svc.relative(model.filePath),
      line: model.line(at),
      depth: 0,
      accesses: [{ kind: 'create', line: model.line(at), text: model.snippet(at) }],
    })!;
    this.rootId = decl.id;
    const base: Omit<Track, 'role' | 'name' | 'symbol'> = {
      file: model.filePath,
      prefix: [],
      display: [],
      rebindable: true,
      fromNode: decl.id,
      edge: { kind: 'use' },
      depth: 0,
      declName: at,
    };

    switch (this.kind) {
      case 'react-state':
      case 'reducer-state':
      case 'signal': {
        const pattern = at.parent?.parent;
        if (pattern && ts.isArrayBindingPattern(pattern)) {
          this.enqueue({ ...base, name: at.text, symbol, role: 'value', rebindable: false });
          const setterEl = pattern.elements[1];
          if (setterEl && ts.isBindingElement(setterEl) && ts.isIdentifier(setterEl.name)) {
            this.enqueue({
              ...base,
              name: setterEl.name.text,
              symbol: model.symbolAt(setterEl.name),
              role: 'setter',
              rebindable: false,
              declName: setterEl.name,
            });
          }
          const call = pattern.parent && ts.isVariableDeclaration(pattern.parent) && pattern.parent.initializer
            ? unwrap(pattern.parent.initializer)
            : undefined;
          if (this.kind === 'reducer-state' && call && ts.isCallExpression(call) && call.arguments[0]) {
            const reducer = this.resolveFunction(model, call.arguments[0]);
            if (reducer) {
              const site = { name: functionName(reducer.fn) ?? 'reducer', node: reducer.fn };
              const node = this.addNode({
                id: this.siteNodeId(reducer.model.filePath, site),
                role: 'site',
                name: site.name,
                alias: 'state',
                filePath: reducer.model.filePath,
                relativePath: this.svc.relative(reducer.model.filePath),
                line: reducer.model.line(reducer.fn),
                depth: 1,
                accesses: [{ kind: 'update', line: reducer.model.line(reducer.fn), text: 'reducer: returns the next state' }],
              });
              if (node) {
                this.addEdge(decl.id, node.id, 'reducer');
              }
            }
          }
        } else {
          this.enqueue({ ...base, name: at.text, symbol, role: 'value' });
        }
        break;
      }
      case 'redux-slice':
        this.startSlice(model, at, symbol, decl.id);
        break;
      case 'zustand-store':
        this.startZustand(model, at, decl.id);
        this.enqueue({ ...base, name: at.text, symbol, role: 'store-hook' });
        break;
      case 'context':
        this.enqueue({ ...base, name: at.text, symbol, role: 'context' });
        break;
      case 'atom':
        this.enqueue({ ...base, name: at.text, symbol, role: 'atom' });
        break;
      default:
        this.enqueue({ ...base, name: at.text, symbol, role: 'value' });
    }
  }

  private startClassField(model: FileModel, at: ts.Node): void {
    let cls: ts.Node | undefined = at;
    while (cls && !ts.isClassLike(cls)) {
      cls = cls.parent;
    }
    if (!cls || !ts.isClassLike(cls)) {
      throw new Error('Class not found.');
    }
    const [className, field] = this.name.split('.');
    const decl = this.addNode({
      id: `${model.filePath}#${this.name}@decl`,
      role: 'declaration',
      name: className,
      alias: `this.${field}`,
      filePath: model.filePath,
      relativePath: this.svc.relative(model.filePath),
      line: model.line(at),
      depth: 0,
      accesses: [{ kind: 'create', line: model.line(at), text: model.snippet(at) }],
    })!;
    this.rootId = decl.id;
    this.enqueue({
      file: model.filePath,
      name: field,
      classField: { classNode: cls, field, className },
      role: 'value',
      prefix: [],
      display: [],
      rebindable: true,
      fromNode: decl.id,
      edge: { kind: 'use' },
      depth: 0,
    });
  }

  // ─── processing one tracked binding ──────────────────────────────────────

  private process(track: Track, model: FileModel): void {
    const root = track.scope ?? model.sf;
    if (track.classField) {
      const { classNode, field, className } = track.classField;
      const visit = (n: ts.Node) => {
        if (
          ts.isPropertyAccessExpression(n) &&
          n.name.text === field &&
          ((n.expression.kind === ts.SyntaxKind.ThisKeyword && thisClass(n.expression) === classNode) ||
            (ts.isIdentifier(n.expression) && n.expression.text === className))
        ) {
          this.visitRef(track, model, n);
        }
        ts.forEachChild(n, visit);
      };
      visit(classNode);
      return;
    }
    if (!track.symbol) {
      return;
    }
    const target = track.symbol;
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n) && n.text === track.name && n !== track.declName && isReference(n)) {
        if (model.symbolAt(n) === target) {
          this.visitRefWithPrefix(track, model, n);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    if (track.depth === 0 || track.role === 'action') {
      this.followImporters(track, model);
    }
  }

  private visitRefWithPrefix(track: Track, model: FileModel, id: ts.Identifier): void {
    if (track.prefix.length === 0) {
      this.visitRef(track, model, id);
      return;
    }
    let cur: ts.Expression = id;
    for (let i = 0; i < track.prefix.length; i++) {
      const seg = track.prefix[i];
      let p = cur.parent;
      while (isTransparentWrapper(p, cur)) {
        cur = p as ts.Expression;
        p = p.parent;
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === cur && p.name.text === seg) {
        cur = p;
        continue;
      }
      if (
        ts.isElementAccessExpression(p) &&
        p.expression === cur &&
        ts.isStringLiteralLike(p.argumentExpression) &&
        p.argumentExpression.text === seg
      ) {
        cur = p;
        continue;
      }
      // const { items } = props
      if (ts.isVariableDeclaration(p) && p.initializer === cur && ts.isObjectBindingPattern(p.name)) {
        for (const el of p.name.elements) {
          const prop = el.propertyName ?? el.name;
          if (ts.isIdentifier(prop) && prop.text === seg && ts.isIdentifier(el.name)) {
            this.enqueue({
              ...track,
              name: el.name.text,
              symbol: model.symbolAt(el.name),
              prefix: track.prefix.slice(i + 1),
              scope: undefined,
              declName: el.name,
              edge: { kind: 'alias' },
              fromNode: this.siteNode(track, model, p)?.id ?? track.fromNode,
              depth: track.depth,
            });
          }
        }
      }
      return;
    }
    this.visitRef(track, model, cur);
  }

  /** Classify one reference to the tracked value and queue what it flows into. */
  private visitRef(track: Track, model: FileModel, ref: ts.Expression): void {
    let top: ts.Expression = ref;
    const path: string[] = [];
    let maybe = false;
    for (;;) {
      const p = top.parent;
      if (isTransparentWrapper(p, top)) {
        top = p as ts.Expression;
        continue;
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === top) {
        const call = p.parent;
        if (ts.isCallExpression(call) && call.expression === p) {
          this.methodCall(track, model, ref, path, p.name.text, call, maybe);
          return;
        }
        path.push(p.name.text);
        top = p;
        continue;
      }
      if (ts.isElementAccessExpression(p) && p.expression === top) {
        const arg = p.argumentExpression;
        if (ts.isNumericLiteral(arg)) {
          path.push('[]');
        } else if (ts.isStringLiteralLike(arg)) {
          path.push(arg.text);
        } else {
          path.push('[*]');
          maybe = true;
        }
        top = p;
        continue;
      }
      break;
    }
    const parent = top.parent;

    // Role-specific handling first.
    if (track.role === 'setter' && path.length === 0) {
      if (ts.isCallExpression(parent) && parent.expression === top) {
        const arg = parent.arguments[0];
        const node = this.emit(track, model, { at: parent, kind: setterCallKind(arg), maybe });
        if (node && arg) {
          this.linkSource(model, arg, node, track.depth + 1);
        }
        return;
      }
      this.followFlow(track, model, top, path, false);
      return;
    }
    if (track.role === 'slice') {
      // const { a, b } = slice.actions
      if (path.length === 1 && path[0] === 'actions' && ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
        for (const el of parent.name.elements) {
          const prop = el.propertyName ?? el.name;
          if (ts.isIdentifier(prop) && ts.isIdentifier(el.name)) {
            const reducer = track.reducers?.get(prop.text);
            this.queue.push({
              ...track,
              name: el.name.text,
              symbol: model.symbolAt(el.name),
              role: 'action',
              declName: el.name,
              reducer: reducer ? { ...reducer, name: prop.text } : undefined,
              depth: track.depth,
            });
          }
        }
      }
      return;
    }
    if (track.role === 'action') {
      if (ts.isCallExpression(parent) && parent.expression === top) {
        const dispatch = ts.isCallExpression(parent.parent) ? parent.parent : parent;
        const node = this.emit(track, model, {
          at: dispatch,
          kind: track.reducer?.kind ?? 'update',
          text: model.snippet(dispatch),
        });
        if (node && track.reducer) {
          this.addEdge(node.id, track.reducer.nodeId, 'dispatch', `dispatch(${track.reducer.name})`);
        }
        const payload = parent.arguments[0];
        if (node && payload) {
          this.linkSource(model, payload, node, node.depth + 1);
        }
      }
      return;
    }
    if (track.role === 'store-hook') {
      if (ts.isCallExpression(parent) && parent.expression === top) {
        const sel = parent.arguments[0] ? unwrap(parent.arguments[0]) : undefined;
        const selPath = sel && (ts.isArrowFunction(sel) || ts.isFunctionExpression(sel)) ? selectorPath(sel) : [];
        this.emit(track, model, { at: parent, kind: 'read', path: selPath });
      }
      return;
    }
    if (track.role === 'context') {
      if (path[0] === 'Provider' && (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent))) {
        this.emit(track, model, { at: parent, kind: 'update', text: model.snippet(parent).slice(0, 140) });
        return;
      }
      if (path[0] === 'Consumer') {
        this.emit(track, model, { at: top, kind: 'read' });
        return;
      }
      if (ts.isCallExpression(parent) && parent.arguments.includes(top)) {
        const cn = calleeName(parent);
        if (cn === 'useContext' || cn === 'use') {
          this.emit(track, model, { at: parent, kind: 'read' });
          return;
        }
      }
    }
    if (track.role === 'atom' && ts.isCallExpression(parent) && parent.arguments[0] === top) {
      const cn = calleeName(parent) ?? '';
      const holder = declarationOf(parent);
      if (ATOM_PAIR_HOOKS.has(cn) || ATOM_VALUE_HOOKS.has(cn) || ATOM_SETTER_HOOKS.has(cn)) {
        const node = this.emit(track, model, { at: parent, kind: 'read' });
        const from = node?.id ?? track.fromNode;
        if (holder && ts.isArrayBindingPattern(holder.name) && ATOM_PAIR_HOOKS.has(cn)) {
          const [v, s] = holder.name.elements;
          this.aliasBinding(track, model, v, 'value', from, []);
          this.aliasBinding(track, model, s, 'setter', from, []);
        } else if (holder && ts.isIdentifier(holder.name)) {
          this.aliasBinding(track, model, holder, ATOM_SETTER_HOOKS.has(cn) ? 'setter' : 'value', from, []);
        }
        return;
      }
      if (cn === 'set') {
        this.emit(track, model, { at: parent, kind: setterCallKind(parent.arguments[1]) });
        return;
      }
      if (cn === 'get') {
        this.emit(track, model, { at: parent, kind: 'read' });
        return;
      }
    }

    // Writes.
    // [a[0], a[1]] = … / ({ k: x.k } = src): a target inside a destructuring pattern.
    const pattern = destructuringAssignmentOf(top);
    if (pattern) {
      if (path.length > 0 || track.rebindable) {
        this.emit(track, model, { at: pattern, kind: 'update', path, maybe });
      }
      return;
    }
    if (ts.isBinaryExpression(parent) && parent.left === top && isAssignment(parent.operatorToken.kind)) {
      if (parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        // arr.length = 0 empties the array.
        if (path[path.length - 1] === 'length' && isZeroLiteral(parent.right)) {
          this.emit(track, model, { at: parent, kind: 'delete', path: path.slice(0, -1), maybe });
          return;
        }
        if (path.length === 0) {
          if (!track.rebindable) {
            return; // rebinding a local alias does not change the traced value
          }
          const node = this.emit(track, model, { at: parent, kind: reassignKind(parent.right, track.name), maybe });
          if (node) {
            this.linkSource(model, parent.right, node, track.depth + 1);
          }
          return;
        }
        const node = this.emit(track, model, {
          at: parent,
          kind: pathWriteKind(parent, model.sf),
          path,
          maybe,
        });
        if (node) {
          this.linkSource(model, parent.right, node, track.depth + 1);
        }
        return;
      }
      if (path.length > 0 || track.rebindable) {
        this.emit(track, model, { at: parent, kind: 'update', path, maybe });
      }
      return;
    }
    if (
      (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      if (path.length > 0 || track.rebindable) {
        this.emit(track, model, { at: parent, kind: 'update', path, maybe });
      }
      return;
    }
    if (ts.isDeleteExpression(parent)) {
      this.emit(track, model, { at: parent, kind: 'delete', path, maybe });
      return;
    }
    this.followFlow(track, model, top, path, maybe);
  }

  /** `x.method(…)` on the tracked value (after `path`). */
  private methodCall(
    track: Track,
    model: FileModel,
    ref: ts.Expression,
    path: string[],
    method: string,
    call: ts.CallExpression,
    maybe: boolean,
  ): void {
    if (track.role === 'store-hook') {
      if (path.length === 0 && method === 'setState') {
        this.emit(track, model, { at: call, kind: setterCallKind(call.arguments[0]) });
      } else if (path.length === 0 && (method === 'getState' || method === 'subscribe')) {
        this.emit(track, model, { at: call, kind: 'read', path: selectorFromGetState(call) });
      } else if (path.length === 0 && method === 'destroy') {
        this.emit(track, model, { at: call, kind: 'delete' });
      }
      return;
    }
    if (track.role === 'slice') {
      if (path.length === 1 && path[0] === 'actions') {
        const reducer = track.reducers?.get(method);
        const dispatch = ts.isCallExpression(call.parent) ? call.parent : call;
        const node = this.emit(track, model, { at: dispatch, kind: reducer?.kind ?? 'update' });
        if (node && reducer) {
          this.addEdge(node.id, reducer.nodeId, 'dispatch', `dispatch(${method})`);
        }
      }
      return;
    }
    if (track.role === 'setter' || track.role === 'action') {
      return;
    }
    if (track.role === 'context' || track.role === 'atom') {
      this.emit(track, model, { at: call, kind: 'read', path });
      return;
    }
    let kind: AccessKind = 'read';
    if (method === 'splice') {
      kind = spliceKind(call);
    } else if (UPDATE_METHODS.has(method)) {
      kind = 'update';
    } else if (DELETE_METHODS.has(method)) {
      kind = 'delete';
    }
    if (method === 'assign' && ts.isIdentifier(ref) && ref.text === 'Object') {
      kind = 'read';
    }
    // rows.find(…)!.q = 2 / map.get(k)!.push(x): the result is one element of
    // the value, so what happens to it next is what happens to the value.
    if (kind === 'read' && ELEMENT_RESULT_METHODS.has(method) && isChainedOn(call)) {
      this.visitRef({ ...track, role: 'element', display: [...track.display, ...path, '[]'] }, model, call);
      return;
    }
    const node =
      kind === 'read' && insideOwnWrite(ref, model.sf)
        ? this.siteNode(track, model, call)
        : this.emit(track, model, { at: call, kind, path, maybe });
    if (!node) {
      return;
    }
    if (kind === 'update' && call.arguments[0]) {
      this.linkSource(model, call.arguments[0], node, node.depth + 1);
    }
    // Callbacks get the elements: mutating them changes the collection.
    if (ELEMENT_CALLBACK_METHODS.has(method)) {
      const cb = call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
      if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
        const param = cb.parameters[method === 'reduce' || method === 'reduceRight' ? 1 : 0];
        if (param && ts.isIdentifier(param.name)) {
          this.queue.push({
            ...track,
            name: param.name.text,
            symbol: model.symbolAt(param.name),
            classField: undefined,
            role: 'element',
            prefix: [],
            display: [...track.display, ...path, '[]'],
            rebindable: false,
            scope: cb,
            declName: param.name,
            fromNode: node.id,
            edge: { kind: 'alias' },
            depth: track.depth,
          });
        }
      }
    }
    // find() / at() return one element (same object).
    if (ELEMENT_RESULT_METHODS.has(method)) {
      const holder = declarationOf(call);
      if (holder && ts.isIdentifier(holder.name)) {
        this.aliasBinding(
          { ...track, display: [...track.display, ...path, '[]'] },
          model,
          holder,
          'element',
          node.id,
          [],
        );
      }
    }
  }

  /** The value is read here; follow where it flows (alias, argument, prop, return, request). */
  private followFlow(track: Track, model: FileModel, top: ts.Expression, path: string[], maybe: boolean): void {
    let flow: ts.Expression = top;
    while (isTransparentWrapper(flow.parent, flow)) {
      flow = flow.parent as ts.Expression;
    }
    const parent = flow.parent;
    const isSetter = track.role === 'setter';
    const role: Role = isSetter ? 'setter' : track.role === 'element' || path.includes('[]') ? 'element' : 'value';
    const display = [...track.display, ...path];

    // Object.assign(x, …): x changes.
    if (ts.isCallExpression(parent) && parent.arguments[0] === flow && unwrap(parent.expression).getText(model.sf) === 'Object.assign') {
      this.emit(track, model, { at: parent, kind: 'update', path, maybe });
      return;
    }
    // Reading an element inside a callback is already the read of the
    // `items.map(…)` call; only writes and onward flows of elements count.
    const quiet =
      isSetter || (track.role === 'element' && track.scope !== undefined) || insideOwnWrite(top, model.sf);
    const node = quiet ? this.siteNode(track, model, flow) : this.emit(track, model, { at: flow, kind: 'read', path, maybe });
    if (!node) {
      return;
    }
    const from = node.id;

    // for (const r of x): r is each element of x.
    if (ts.isForOfStatement(parent) && parent.expression === flow) {
      this.followLoopElements(track, model, parent, display, from);
      return;
    }

    // Request body: fetch(url, { body: JSON.stringify(x) }) / api.post(url, x)
    const req = requestOf(flow);
    if (req) {
      this.linkRequest(model, req, node);
      return;
    }

    // const y = x / const { a } = x / const [a] = x
    if (ts.isVariableDeclaration(parent) && parent.initializer === flow) {
      if (ts.isIdentifier(parent.name)) {
        this.aliasBinding({ ...track, display }, model, parent, role, from, []);
      } else if (ts.isObjectBindingPattern(parent.name)) {
        for (const el of parent.name.elements) {
          const prop = el.propertyName ?? el.name;
          if (!el.dotDotDotToken && ts.isIdentifier(prop) && ts.isIdentifier(el.name)) {
            this.aliasBinding({ ...track, display: [...display, prop.text] }, model, el, isSetter ? 'setter' : 'value', from, []);
          }
        }
      } else {
        parent.name.elements.forEach((el) => {
          if (ts.isBindingElement(el) && ts.isIdentifier(el.name) && !el.dotDotDotToken) {
            this.aliasBinding({ ...track, display: [...display, '[]'] }, model, el, 'element', from, []);
          }
        });
      }
      return;
    }
    // y = x
    if (ts.isBinaryExpression(parent) && parent.right === flow && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = unwrap(parent.left);
      if (ts.isIdentifier(left)) {
        const sym = model.symbolAt(left);
        if (sym) {
          this.enqueue({
            ...track,
            name: left.text,
            symbol: sym,
            classField: undefined,
            role,
            prefix: [],
            display,
            rebindable: false,
            scope: undefined,
            declName: undefined,
            fromNode: from,
            edge: { kind: 'alias' },
            depth: node.depth,
          });
        }
      }
      return;
    }
    // f(x)
    if (ts.isCallExpression(parent) && parent.arguments.includes(flow)) {
      const index = parent.arguments.indexOf(flow);
      this.followIntoCall(track, model, parent, index, undefined, role, display, node);
      return;
    }
    // <C prop={x} />
    if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) {
      const attr = parent.parent;
      const element = attr.parent.parent;
      const prop = ts.isIdentifier(attr.name) ? attr.name.text : undefined;
      if (prop && (ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element))) {
        const fn = this.resolveFunction(model, element.tagName);
        if (fn) {
          this.followParam(fn, 0, prop, role, display, node, 'prop', `${prop}=`);
        }
      }
      return;
    }
    // f({ key: x }) / f({ x })
    if (
      (ts.isPropertyAssignment(parent) && parent.initializer === flow) ||
      (ts.isShorthandPropertyAssignment(parent) && parent.name === flow)
    ) {
      const obj = parent.parent;
      const prop = ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name) ? parent.name.text : undefined;
      if (prop && ts.isObjectLiteralExpression(obj) && ts.isCallExpression(obj.parent) && obj.parent.arguments.includes(obj)) {
        this.followIntoCall(track, model, obj.parent, obj.parent.arguments.indexOf(obj), prop, role, display, node);
      }
      return;
    }
    // return x / () => x
    if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === flow)) {
      let fn: ts.Node | undefined = parent;
      while (fn && !isFunctionLike(fn)) {
        fn = fn.parent;
      }
      if (fn && isFunctionLike(fn)) {
        this.followReturn(track, model, fn, role, display, node);
      }
    }
  }

  /** `for (const r of x)` / `for (const { k } of x)`: track the loop bindings as elements. */
  private followLoopElements(track: Track, model: FileModel, loop: ts.ForOfStatement, display: string[], from: string): void {
    const init = loop.initializer;
    if (!ts.isVariableDeclarationList(init) || init.declarations.length !== 1) {
      return;
    }
    const bind = (id: ts.Identifier, shown: string[]) =>
      this.queue.push({
        ...track,
        name: id.text,
        symbol: model.symbolAt(id),
        classField: undefined,
        role: 'element',
        prefix: [],
        display: shown,
        rebindable: false,
        scope: loop, // element reads are the loop's read
        declName: id,
        fromNode: from,
        edge: { kind: 'alias' },
        depth: track.depth,
      });
    const name = init.declarations[0].name;
    if (ts.isIdentifier(name)) {
      bind(name, [...display, '[]']);
    } else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        const prop = el.propertyName ?? el.name;
        if (!el.dotDotDotToken && ts.isIdentifier(prop) && ts.isIdentifier(el.name)) {
          bind(el.name, [...display, '[]', prop.text]);
        }
      }
    }
  }

  private aliasBinding(
    track: Track,
    model: FileModel,
    holder: ts.VariableDeclaration | ts.BindingElement | ts.ArrayBindingElement | undefined,
    role: Role,
    from: string,
    prefix: string[],
  ): void {
    if (!holder || !ts.isBindingElement(holder) && !ts.isVariableDeclaration(holder)) {
      return;
    }
    if (!ts.isIdentifier(holder.name)) {
      return;
    }
    const sym = model.symbolAt(holder.name);
    if (!sym) {
      return;
    }
    const fromNode = this.nodes.get(from);
    this.enqueue({
      ...track,
      name: holder.name.text,
      symbol: sym,
      classField: undefined,
      role,
      prefix,
      rebindable: false,
      scope: undefined,
      siteOverride: track.siteOverride,
      declName: holder.name,
      fromNode: from,
      edge: { kind: 'alias' },
      depth: fromNode?.depth ?? track.depth,
    });
  }

  private followIntoCall(
    track: Track,
    model: FileModel,
    call: ts.CallExpression,
    index: number,
    prop: string | undefined,
    role: Role,
    display: string[],
    node: VariableFlowNodeWire,
  ): void {
    const fn = this.resolveFunction(model, call.expression);
    if (!fn) {
      const callee = unwrap(call.expression);
      if (ts.isPropertyAccessExpression(callee) && !isBuiltinReceiver(callee)) {
        this.note(`Not followed: ${model.snippet(call).slice(0, 80)} (${this.svc.relative(model.filePath)}:${model.line(call)}) — method call.`);
      }
      return;
    }
    const label = `${functionName(fn.fn) ?? 'fn'}(${prop ? `{ ${prop} }` : `arg ${index + 1}`})`;
    this.followParam(fn, index, prop, role, display, node, 'argument', label);
  }

  private followParam(
    fn: { model: FileModel; fn: ts.FunctionLikeDeclaration },
    index: number,
    prop: string | undefined,
    role: Role,
    display: string[],
    node: VariableFlowNodeWire,
    edgeKind: VariableEdgeKind,
    label: string,
  ): void {
    const params = fn.fn.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'));
    const param = params[index];
    if (!param || param.dotDotDotToken) {
      return;
    }
    const base = {
      file: fn.model.filePath,
      display,
      rebindable: false,
      scope: fn.fn,
      fromNode: node.id,
      edge: { kind: edgeKind, label },
      depth: node.depth,
      role,
    };
    if (ts.isIdentifier(param.name)) {
      this.enqueue({
        ...base,
        name: param.name.text,
        symbol: fn.model.symbolAt(param.name),
        prefix: prop ? [prop] : [],
        declName: param.name,
      });
      return;
    }
    if (ts.isObjectBindingPattern(param.name)) {
      for (const el of param.name.elements) {
        const key = el.propertyName ?? el.name;
        if (!ts.isIdentifier(key) || !ts.isIdentifier(el.name)) {
          continue;
        }
        if (prop && key.text !== prop) {
          continue;
        }
        this.enqueue({
          ...base,
          name: el.name.text,
          symbol: fn.model.symbolAt(el.name),
          prefix: [],
          display: prop ? display : [...display, key.text],
          declName: el.name,
        });
      }
    }
  }

  private followReturn(
    track: Track,
    model: FileModel,
    fn: ts.FunctionLikeDeclaration,
    role: Role,
    display: string[],
    node: VariableFlowNodeWire,
  ): void {
    let nameNode: ts.Identifier | undefined;
    if (ts.isFunctionDeclaration(fn) && fn.name) {
      nameNode = fn.name;
    } else if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
      nameNode = fn.parent.name;
    }
    if (!nameNode) {
      return;
    }
    const sym = model.symbolAt(nameNode);
    const callSites: Array<{ model: FileModel; call: ts.CallExpression }> = [];
    const collect = (m: FileModel, name: string, target: ts.Symbol | undefined) => {
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name && (!target || m.symbolAt(n.expression) === target)) {
          callSites.push({ model: m, call: n });
        }
        ts.forEachChild(n, visit);
      };
      visit(m.sf);
    };
    collect(model, nameNode.text, sym);
    for (const exported of exportNamesOf(model.sf, nameNode.text)) {
      for (const imp of this.svc.importersOf(model.filePath, exported)) {
        const m = this.svc.getModel(imp.file);
        if (m && imp.prefix.length === 0) {
          collect(m, imp.local, undefined);
        }
      }
    }
    for (const { model: m, call } of callSites) {
      const holder = declarationOf(call);
      if (holder && ts.isIdentifier(holder.name)) {
        const sym2 = m.symbolAt(holder.name);
        if (sym2) {
          this.enqueue({
            ...track,
            file: m.filePath,
            name: holder.name.text,
            symbol: sym2,
            classField: undefined,
            role,
            prefix: [],
            display,
            rebindable: false,
            scope: undefined,
            siteOverride: undefined,
            declName: holder.name,
            fromNode: node.id,
            edge: { kind: 'return', label: `returned by ${nameNode.text}()` },
            depth: node.depth,
          });
        }
      }
    }
  }

  /** Exported top-level binding: follow every importer. */
  private followImporters(track: Track, model: FileModel): void {
    const decl = track.symbol?.declarations?.[0];
    if (!decl || !isTopLevel(decl)) {
      return;
    }
    for (const exported of exportNamesOf(model.sf, track.name)) {
      for (const imp of this.svc.importersOf(model.filePath, exported)) {
        const m = this.svc.getModel(imp.file);
        if (!m) {
          continue;
        }
        const id = findImportIdentifier(m.sf, imp.local);
        const sym = id ? m.symbolAt(id) : undefined;
        if (!sym) {
          continue;
        }
        this.queue.push({
          ...track,
          file: m.filePath,
          name: imp.local,
          symbol: sym,
          classField: undefined,
          prefix: imp.prefix,
          rebindable: false,
          scope: undefined,
          siteOverride: undefined,
          declName: id,
          edge: { kind: 'import', label: `import ${exported}` },
          depth: track.depth,
        });
      }
    }
  }

  // ─── function resolution ─────────────────────────────────────────────────

  /** Function a callee / JSX tag refers to: local, imported (through barrels), or `ns.fn`. */
  resolveFunction(model: FileModel, callee: ts.Node): { model: FileModel; fn: ts.FunctionLikeDeclaration } | undefined {
    const e = unwrap(callee as ts.Expression);
    if (ts.isIdentifier(e)) {
      const sym = model.symbolAt(e);
      const decl = sym?.declarations?.[0];
      if (!decl) {
        return undefined;
      }
      if (ts.isImportSpecifier(decl) || ts.isImportClause(decl)) {
        const imp = this.svc.importOf(model.filePath, e.text);
        if (!imp) {
          return undefined;
        }
        const target = this.exportedDecl(imp.target, imp.imported, 0);
        return target ? functionOfDecl(target.model, target.decl) : undefined;
      }
      return functionOfDecl(model, decl);
    }
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
      const sym = model.symbolAt(e.expression);
      const decl = sym?.declarations?.[0];
      if (decl && ts.isNamespaceImport(decl)) {
        const imp = this.svc.importOf(model.filePath, e.expression.text);
        if (imp) {
          const target = this.exportedDecl(imp.target, e.name.text, 0);
          return target ? functionOfDecl(target.model, target.decl) : undefined;
        }
      }
    }
    return undefined;
  }

  /** Declaration exported as `name` from `file`. */
  exportedDecl(file: string, name: string, hops: number): DeclRef | undefined {
    const model = this.svc.getModel(file);
    if (!model || hops > 6) {
      return undefined;
    }
    const sf = model.sf;
    for (const stmt of sf.statements) {
      const exported = hasExport(stmt);
      const isDefault = hasDefault(stmt);
      if (ts.isFunctionDeclaration(stmt) && stmt.name && ((exported && !isDefault && stmt.name.text === name) || (isDefault && name === 'default'))) {
        return { file, model, nameNode: stmt.name, decl: stmt };
      }
      if (ts.isFunctionDeclaration(stmt) && !stmt.name && isDefault && name === 'default') {
        return { file, model, nameNode: undefined as unknown as ts.Identifier, decl: stmt };
      }
      if (ts.isClassDeclaration(stmt) && stmt.name && ((exported && stmt.name.text === name) || (isDefault && name === 'default'))) {
        return { file, model, nameNode: stmt.name, decl: stmt };
      }
      if (ts.isVariableStatement(stmt) && exported) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === name) {
            return { file, model, nameNode: d.name, decl: d };
          }
          if (ts.isObjectBindingPattern(d.name)) {
            for (const el of d.name.elements) {
              if (ts.isIdentifier(el.name) && el.name.text === name) {
                return { file, model, nameNode: el.name, decl: el };
              }
            }
          }
        }
      }
      if (ts.isExportAssignment(stmt) && name === 'default') {
        const ex = unwrap(stmt.expression);
        if (ts.isIdentifier(ex)) {
          return this.localDecl(model, file, ex.text, hops);
        }
        return { file, model, nameNode: undefined as unknown as ts.Identifier, decl: ex };
      }
      if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.name.text === name) {
            return this.localDecl(model, file, (el.propertyName ?? el.name).text, hops);
          }
        }
      }
    }
    for (const src of this.svc.reExportSources(file, name)) {
      const found = this.exportedDecl(src.file, src.name, hops + 1);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  private localDecl(model: FileModel, file: string, local: string, hops: number): DeclRef | undefined {
    for (const stmt of model.sf.statements) {
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name?.text === local) {
        return { file, model, nameNode: stmt.name, decl: stmt };
      }
      if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === local) {
            return { file, model, nameNode: d.name, decl: d };
          }
        }
      }
    }
    const imp = this.svc.importOf(file, local);
    return imp ? this.exportedDecl(imp.target, imp.imported, hops + 1) : undefined;
  }

  // ─── backend: sources and requests ───────────────────────────────────────

  /** The value written at `site` came from an HTTP response: draw where from. */
  private linkSource(model: FileModel, value: ts.Expression, site: VariableFlowNodeWire, depth: number): void {
    const http = this.httpSourceOf(model, value, 0);
    if (!http) {
      return;
    }
    this.addSourceChain(model, http, site, depth);
  }

  private addSourceChain(model: FileModel, http: HttpCall, site: VariableFlowNodeWire, depth: number): void {
    const id = `source#${model.filePath}#${http.call.pos}`;
    const src = this.addNode({
      id,
      role: 'source',
      name: `${http.method} ${http.url}`,
      filePath: model.filePath,
      relativePath: this.svc.relative(model.filePath),
      line: model.line(http.call),
      depth,
      accesses: [],
    });
    if (!src) {
      return;
    }
    this.addEdge(src.id, site.id, 'source', 'value from');
    const route = this.routeNode(http, depth + 1);
    if (route) {
      this.addEdge(route.node.id, src.id, 'response', 'response');
      this.addDbNodes(route, depth + 2, 'read');
    }
  }

  private httpSourceOf(model: FileModel, value: ts.Expression, hops: number): HttpCall | undefined {
    if (hops > 6) {
      return undefined;
    }
    const e = unwrap(value);
    if (ts.isCallExpression(e)) {
      const info = httpCallInfo(e);
      if (info) {
        return info;
      }
      // res.json(), fetch(…).then(r => r.json()), (await axios.get(…)).data
      const callee = unwrap(e.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        return this.httpSourceOf(model, callee.expression, hops + 1);
      }
      return undefined;
    }
    if (ts.isPropertyAccessExpression(e)) {
      return this.httpSourceOf(model, e.expression, hops + 1);
    }
    if (ts.isIdentifier(e)) {
      const decl = model.symbolAt(e)?.declarations?.[0];
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        return this.httpSourceOf(model, decl.initializer, hops + 1);
      }
    }
    return undefined;
  }

  private routeNode(http: HttpCall, depth: number): { node: VariableFlowNodeWire; route: RouteDefinition; handler?: { model: FileModel; fn: ts.FunctionLikeDeclaration } } | undefined {
    const routes = this.svc.getRoutes();
    let route = routes.find((r) => r.method.toUpperCase() === http.method && routeMatches(r.path, http.url));
    let maybe = false;
    if (!route) {
      // A client base URL (axios.create({ baseURL: '/api' })) may hide a prefix.
      route = routes.find((r) => r.method.toUpperCase() === http.method && r.path.endsWith(http.url) && http.url.length > 1);
      maybe = !!route;
    }
    if (!route) {
      return undefined;
    }
    const sourceModel = this.svc.getModel(route.sourceFile);
    let handler: { model: FileModel; fn: ts.FunctionLikeDeclaration } | undefined;
    if (sourceModel && route.handlerSymbol) {
      const id = findIdentifierAtLine(sourceModel, route.handlerSymbol, route.handlerLine ?? route.line);
      handler = id ? this.resolveFunction(sourceModel, id) : undefined;
    }
    const handlerName = route.handlerSymbol ?? (handler ? functionName(handler.fn) : undefined) ?? 'handler';
    const node = this.addNode({
      id: `route#${route.id}`,
      role: 'route',
      name: `${route.method} ${route.path} → ${handlerName}`,
      filePath: handler?.model.filePath ?? normalizePath(route.sourceFile),
      relativePath: this.svc.relative(handler?.model.filePath ?? route.sourceFile),
      line: handler ? handler.model.line(handler.fn) : route.line,
      depth,
      accesses: [],
    });
    if (!node) {
      return undefined;
    }
    if (maybe) {
      this.note(`${http.method} ${http.url} matched ${route.path} by suffix (client base URL?).`);
    }
    return { node, route, handler };
  }

  /** ORM / driver calls in a handler (and functions it calls, two levels). */
  private addDbNodes(
    route: { node: VariableFlowNodeWire; handler?: { model: FileModel; fn: ts.FunctionLikeDeclaration } },
    depth: number,
    direction: 'read' | 'write',
  ): void {
    if (!route.handler) {
      return;
    }
    const seen = new Set<ts.Node>();
    const scan = (fn: { model: FileModel; fn: ts.FunctionLikeDeclaration }, level: number) => {
      if (seen.has(fn.fn) || level > 2) {
        return;
      }
      seen.add(fn.fn);
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n)) {
          const db = dbCallInfo(n, fn.model.sf);
          if (db && (direction === 'write' ? db.write : !db.write)) {
            const node = this.addNode({
              id: `db#${fn.model.filePath}#${n.pos}`,
              role: 'source',
              name: db.name,
              filePath: fn.model.filePath,
              relativePath: this.svc.relative(fn.model.filePath),
              line: fn.model.line(n),
              depth,
              accesses: [],
            });
            if (node) {
              if (direction === 'read') {
                this.addEdge(node.id, route.node.id, 'source', 'reads');
              } else {
                this.addEdge(route.node.id, node.id, 'request', 'writes');
              }
            }
          } else if (!db) {
            const next = this.resolveFunction(fn.model, n.expression);
            if (next) {
              scan(next, level + 1);
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      if (fn.fn.body) {
        visit(fn.fn.body);
      }
    };
    scan(route.handler, 0);
  }

  /** The value is sent in a request body: link the route and follow `req.body`. */
  private linkRequest(model: FileModel, http: HttpCall, site: VariableFlowNodeWire): void {
    const route = this.routeNode(http, site.depth + 1);
    if (!route) {
      this.note(`Sent to ${http.method} ${http.url}, but no matching backend route was found.`);
      return;
    }
    this.addEdge(site.id, route.node.id, 'request', `${http.method} body`);
    this.addDbNodes(route, route.node.depth + 1, 'write');
    const fn = route.handler;
    const req = fn?.fn.parameters[0];
    if (fn && req && ts.isIdentifier(req.name)) {
      this.enqueue({
        file: fn.model.filePath,
        name: req.name.text,
        symbol: fn.model.symbolAt(req.name),
        role: 'value',
        prefix: ['body'],
        display: [],
        rebindable: false,
        scope: fn.fn,
        declName: req.name,
        fromNode: route.node.id,
        edge: { kind: 'argument', label: `${req.name.text}.body` },
        depth: route.node.depth,
      });
    }
  }

  // ─── store adapters ──────────────────────────────────────────────────────

  private startSlice(model: FileModel, at: ts.Identifier, symbol: ts.Symbol | undefined, declId: string): void {
    const declaration = at.parent;
    const call = ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : undefined;
    const config = call && ts.isCallExpression(call) && call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
    const reducers = new Map<string, { nodeId: string; kind: AccessKind }>();
    let sliceName: string | undefined;
    if (config && ts.isObjectLiteralExpression(config)) {
      for (const p of config.properties) {
        const pname = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
        if (pname === 'name' && ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) {
          sliceName = p.initializer.text;
        }
        if (pname === 'reducers' && ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(unwrap(p.initializer))) {
          for (const r of (unwrap(p.initializer) as ts.ObjectLiteralExpression).properties) {
            const rname = r.name && (ts.isIdentifier(r.name) || ts.isStringLiteral(r.name)) ? r.name.text : undefined;
            const fn = ts.isMethodDeclaration(r)
              ? r
              : ts.isPropertyAssignment(r) && isFunctionLike(unwrap(r.initializer))
                ? (unwrap(r.initializer) as ts.FunctionLikeDeclaration)
                : undefined;
            if (rname && fn) {
              const id = this.reducerNode(model, rname, fn, declId);
              if (id) {
                reducers.set(rname, id);
              }
            }
          }
        }
        if (pname === 'extraReducers') {
          const body = ts.isPropertyAssignment(p) ? p.initializer : ts.isMethodDeclaration(p) ? p : undefined;
          if (body) {
            this.extraReducers(model, body, declId);
          }
        }
      }
    }
    if (symbol) {
      this.queue.push({
        file: model.filePath,
        name: at.text,
        symbol,
        role: 'slice',
        prefix: [],
        display: [],
        rebindable: false,
        fromNode: declId,
        edge: { kind: 'use' },
        depth: 0,
        declName: at,
        reducers,
      });
    }
    if (sliceName) {
      this.selectorReads(sliceName, declId);
    }
  }

  /** One reducer case: a node whose accesses are the `state` mutations inside it. */
  private reducerNode(
    model: FileModel,
    name: string,
    fn: ts.FunctionLikeDeclaration,
    declId: string,
  ): { nodeId: string; kind: AccessKind } | undefined {
    const site: Site = { name, node: fn };
    const id = this.siteNodeId(model.filePath, site);
    const node = this.addNode({
      id,
      role: 'site',
      name,
      alias: 'state',
      filePath: model.filePath,
      relativePath: this.svc.relative(model.filePath),
      line: model.line(fn),
      depth: 1,
    });
    if (!node) {
      return undefined;
    }
    this.addEdge(declId, id, 'reducer');
    const state = fn.parameters[0];
    if (state && ts.isIdentifier(state.name)) {
      // Classify synchronously so dispatch sites know the reducer's kind.
      const track: Track = {
        file: model.filePath,
        name: state.name.text,
        symbol: model.symbolAt(state.name),
        role: 'value',
        prefix: [],
        display: [],
        rebindable: false,
        scope: fn,
        siteOverride: site,
        fromNode: declId,
        edge: { kind: 'reducer' },
        depth: 0,
        declName: state.name,
      };
      this.process(track, model);
    }
    const ret = returnedExpression(fn);
    if (node.accesses.every((a) => a.kind === 'read') && ret) {
      node.accesses.push({ kind: 'update', line: model.line(ret), text: model.snippet(ret) });
    }
    const kind = summaryKind(node);
    return { nodeId: id, kind: kind === 'none' || kind === 'read' || kind === 'create' ? 'update' : kind };
  }

  private extraReducers(model: FileModel, body: ts.Node, declId: string): void {
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ['addCase', 'addMatcher'].includes(n.expression.name.text)) {
        const action = n.arguments[0];
        const fn = n.arguments[1] ? unwrap(n.arguments[1]) : undefined;
        if (action && fn && isFunctionLike(fn)) {
          const name = action.getText(model.sf).replace(/\s+/g, '');
          const reducer = this.reducerNode(model, name, fn, declId);
          if (reducer) {
            this.thunkSource(model, action, this.nodes.get(reducer.nodeId)!);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
  }

  /** `fetchX.fulfilled` where fetchX = createAsyncThunk(type, async () => fetch(…)). */
  private thunkSource(model: FileModel, action: ts.Expression, reducerNode: VariableFlowNodeWire): void {
    const a = unwrap(action);
    if (!ts.isPropertyAccessExpression(a) || a.name.text !== 'fulfilled') {
      return;
    }
    const base = unwrap(a.expression);
    if (!ts.isIdentifier(base)) {
      return;
    }
    let declModel = model;
    let decl: ts.Node | undefined = model.symbolAt(base)?.declarations?.[0];
    if (decl && (ts.isImportSpecifier(decl) || ts.isImportClause(decl))) {
      const imp = this.svc.importOf(model.filePath, base.text);
      const target = imp ? this.exportedDecl(imp.target, imp.imported, 0) : undefined;
      decl = target?.decl;
      declModel = target?.model ?? model;
    }
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) {
      return;
    }
    const init = unwrap(decl.initializer);
    if (!ts.isCallExpression(init) || calleeName(init) !== 'createAsyncThunk') {
      return;
    }
    const http = findHttpCallIn(init.arguments[1]);
    if (http) {
      this.addSourceChain(declModel, http, reducerNode, reducerNode.depth + 1);
    }
  }

  /** `useSelector(s => s.<slice>…)` and selector functions anywhere in the workspace. */
  private selectorReads(sliceName: string, declId: string): void {
    const needle = `.${sliceName}`;
    for (const file of this.svc.allFiles()) {
      const model = this.svc.getModel(file);
      if (!model || !model.text.includes(needle) || !/useSelector|useAppSelector|createSelector|getState|RootState|Selector/.test(model.text)) {
        continue;
      }
      const visit = (n: ts.Node) => {
        if (ts.isPropertyAccessExpression(n) && n.name.text === sliceName) {
          const base = unwrap(n.expression);
          const isParam = ts.isIdentifier(base) && model.symbolAt(base)?.declarations?.[0] !== undefined && ts.isParameter(model.symbolAt(base)!.declarations![0]);
          const isGetState = ts.isCallExpression(base) && calleeName(base) === 'getState';
          if (isParam || isGetState) {
            let inSelector = false;
            for (let p: ts.Node | undefined = n.parent; p && !ts.isSourceFile(p); p = p.parent) {
              if (ts.isCallExpression(p) && SELECTOR_HOOKS.has(calleeName(p) ?? '')) {
                inSelector = true;
                break;
              }
            }
            const path: string[] = [];
            let top: ts.Expression = n;
            while (ts.isPropertyAccessExpression(top.parent) && top.parent.expression === top) {
              path.push(top.parent.name.text);
              top = top.parent;
            }
            const track: Track = {
              file,
              name: sliceName,
              role: 'value',
              prefix: [],
              display: [],
              rebindable: false,
              fromNode: declId,
              edge: { kind: 'selector', maybe: !inSelector },
              depth: 0,
            };
            this.emit(track, model, { at: n, kind: 'read', path, maybe: !inSelector, text: model.snippet(n) });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(model.sf);
    }
  }

  private startZustand(model: FileModel, at: ts.Identifier, declId: string): void {
    const declaration = at.parent;
    let init = ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : undefined;
    let creator: ts.FunctionLikeDeclaration | undefined;
    while (init && ts.isCallExpression(init) && !creator) {
      const fnArg = [...init.arguments].map(unwrap).reverse().find((a) => isFunctionLike(a));
      if (fnArg) {
        creator = fnArg as ts.FunctionLikeDeclaration;
        // persist((set) => …) / devtools(…) wrap the real creator.
        const inner = unwrap(fnArg as ts.Expression);
        if (ts.isCallExpression(inner)) {
          init = inner;
          creator = undefined;
        }
      } else {
        const wrapped = init.arguments.map(unwrap).find((a) => ts.isCallExpression(a));
        init = wrapped as ts.CallExpression | undefined;
      }
    }
    const set = creator?.parameters[0];
    if (creator && set && ts.isIdentifier(set.name)) {
      this.queue.push({
        file: model.filePath,
        name: set.name.text,
        symbol: model.symbolAt(set.name),
        role: 'setter',
        prefix: [],
        display: [],
        rebindable: false,
        scope: creator,
        fromNode: declId,
        edge: { kind: 'use' },
        depth: 0,
        declName: set.name,
      });
    }
  }

  private startQueryKey(model: FileModel): void {
    const key = this.cand.queryKey!;
    const decl = this.addNode({
      id: `query#${key}`,
      role: 'declaration',
      name: formatQueryKey(key),
      alias: formatQueryKey(key),
      filePath: model.filePath,
      relativePath: this.svc.relative(model.filePath),
      line: this.cand.line,
      depth: 0,
      accesses: [],
    })!;
    this.rootId = decl.id;
    const literals = [`'${key}'`, `"${key}"`, `\`${key}\``];
    for (const file of this.svc.allFiles()) {
      const m = this.svc.getModel(file);
      if (!m || !literals.some((l) => m.text.includes(l))) {
        continue;
      }
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && queryKeyOf(n) === key) {
          const kind = queryFnKind(calleeName(n) ?? '')!;
          const track: Track = {
            file,
            name: key,
            role: 'value',
            prefix: [],
            display: [],
            rebindable: false,
            fromNode: decl.id,
            edge: { kind: 'use' },
            depth: 0,
          };
          const node = this.emit(track, m, { at: n, kind });
          const fetcher = queryFnOf(n);
          let http = fetcher ? findHttpCallIn(fetcher) : undefined;
          if (!http && (calleeName(n) ?? '').startsWith('useSWR') && key.startsWith('/')) {
            http = { method: 'GET', url: key.replace(/[?#].*$/, ''), call: n };
          }
          if (node && http && kind !== 'delete') {
            this.addSourceChain(m, http, node, node.depth + 1);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(m.sf);
    }
  }
}

// ─── free helpers ────────────────────────────────────────────────────────

/**
 * `x = x.filter(…)`, `x.items = [...x.items, y]`: the read of `x` on the
 * right only computes the write on the left, so it is folded into it.
 */
function insideOwnWrite(ref: ts.Node, sf: ts.SourceFile): boolean {
  const refText = ref.getText(sf);
  for (let cur: ts.Node = ref; cur.parent && !ts.isSourceFile(cur.parent); cur = cur.parent) {
    const p = cur.parent;
    if (isFunctionLike(p) || ts.isBlock(p)) {
      return false;
    }
    if (ts.isBinaryExpression(p) && p.right === cur && isAssignment(p.operatorToken.kind)) {
      return assignmentTargets(p.left).some((target) => {
        const left = target.getText(sf);
        return left === refText || left.startsWith(`${refText}.`) || left.startsWith(`${refText}[`);
      });
    }
  }
  return false;
}

/** The expressions an assignment writes: `x`, or every target of `[a, b.c, ...d] = …` / `({ k: e } = …)`. */
function assignmentTargets(left: ts.Expression): ts.Expression[] {
  const target = unwrap(left);
  if (ts.isArrayLiteralExpression(target)) {
    return target.elements.flatMap((el) =>
      ts.isOmittedExpression(el) ? [] : assignmentTargets(ts.isSpreadElement(el) ? el.expression : el),
    );
  }
  if (ts.isObjectLiteralExpression(target)) {
    return target.properties.flatMap((prop) => {
      if (ts.isPropertyAssignment(prop)) {
        return assignmentTargets(prop.initializer);
      }
      if (ts.isShorthandPropertyAssignment(prop)) {
        return [prop.name];
      }
      if (ts.isSpreadAssignment(prop)) {
        return assignmentTargets(prop.expression);
      }
      return [];
    });
  }
  // [a = 1] = … : the default does not change what is written.
  if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return assignmentTargets(target.left);
  }
  return [target];
}

/**
 * The assignment when `target` sits inside the destructuring pattern on its
 * left (`[a[0], b] = …`, `({ k: x.k, ...x.rest } = …)`), else undefined.
 */
function destructuringAssignmentOf(target: ts.Expression): ts.BinaryExpression | undefined {
  let cur: ts.Node = target;
  let inPattern = false;
  for (;;) {
    const p: ts.Node | undefined = cur.parent;
    if (!p) {
      return undefined;
    }
    if (ts.isParenthesizedExpression(p) && p.expression === cur) {
      cur = p;
    } else if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)) {
      cur = p;
      inPattern = true;
    } else if (
      (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) && p.expression === cur ||
      ts.isPropertyAssignment(p) && p.initializer === cur ||
      ts.isShorthandPropertyAssignment(p) && p.name === cur
    ) {
      cur = p;
    } else if (inPattern && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === cur) {
      // `[a = 1]` inside a pattern is a default; the outer `=` is the write.
      if (ts.isArrayLiteralExpression(p.parent) || ts.isObjectLiteralExpression(p.parent) || ts.isPropertyAssignment(p.parent)) {
        cur = p;
        continue;
      }
      return p;
    } else {
      return undefined;
    }
  }
}

/** `x.y` / `x[0]` / `x?.y` directly on `node` (through `!`, parentheses, `as`). */
function isChainedOn(node: ts.Expression): boolean {
  let cur: ts.Node = node;
  while (isTransparentWrapper(cur.parent, cur)) {
    cur = cur.parent;
  }
  const p = cur.parent;
  return (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur;
}

function isZeroLiteral(node: ts.Expression): boolean {
  const n = unwrap(node);
  return ts.isNumericLiteral(n) && Number(n.text) === 0;
}

/** `x.a = value`: delete when it empties or filters the same path, else update. */
function pathWriteKind(assign: ts.BinaryExpression, sf: ts.SourceFile): AccessKind {
  const right = unwrap(assign.right);
  if (right.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(right) && right.text === 'undefined') || ts.isVoidExpression(right)) {
    return 'delete';
  }
  if (
    ts.isCallExpression(right) &&
    ts.isPropertyAccessExpression(right.expression) &&
    right.expression.name.text === 'filter' &&
    right.expression.expression.getText(sf) === assign.left.getText(sf)
  ) {
    return 'delete';
  }
  return 'update';
}

function isAssignment(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function isBuiltinReceiver(e: ts.PropertyAccessExpression): boolean {
  const root = unwrap(e.expression);
  return ts.isIdentifier(root) && ['console', 'Math', 'JSON', 'Object', 'Array', 'Promise', 'Number', 'String', 'Reflect', 'Date'].includes(root.text);
}

function findNodeAt(sf: ts.SourceFile, pos: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (n: ts.Node) => {
    if (found || pos < n.pos || pos >= n.end) {
      return;
    }
    if (n.getStart(sf) === pos && (ts.isIdentifier(n) || ts.isPrivateIdentifier(n))) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function thisClass(thisNode: ts.Node): ts.ClassLikeDeclaration | undefined {
  for (let p: ts.Node | undefined = thisNode.parent; p; p = p.parent) {
    if (ts.isClassLike(p)) {
      return p;
    }
    if (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p)) {
      return undefined; // `this` rebinds inside plain functions
    }
  }
  return undefined;
}

/** `const x = <expr>` holding this expression (through await / parens). */
function declarationOf(e: ts.Expression): ts.VariableDeclaration | undefined {
  let cur: ts.Node = e;
  while (isTransparentWrapper(cur.parent, cur)) {
    cur = cur.parent;
  }
  return ts.isVariableDeclaration(cur.parent) && cur.parent.initializer === cur ? cur.parent : undefined;
}

/** `(s) => s.items.length` → ['items', 'length']. */
function selectorPath(fn: ts.ArrowFunction | ts.FunctionExpression): string[] {
  const p = fn.parameters[0];
  const body = returnedExpression(fn);
  if (!p || !ts.isIdentifier(p.name) || !body) {
    return [];
  }
  const parts: string[] = [];
  let e = unwrap(body);
  while (ts.isPropertyAccessExpression(e)) {
    parts.unshift(e.name.text);
    e = unwrap(e.expression);
  }
  return ts.isIdentifier(e) && e.text === p.name.text ? parts : [];
}

function selectorFromGetState(call: ts.CallExpression): string[] {
  const parts: string[] = [];
  let cur: ts.Node = call;
  while (ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur) {
    parts.push(cur.parent.name.text);
    cur = cur.parent;
  }
  return parts;
}

/** The HTTP call this expression is sent with as a request body, if any. */
function requestOf(e: ts.Expression): HttpCall | undefined {
  let cur: ts.Node = e;
  for (let i = 0; i < 6; i++) {
    const p = cur.parent;
    if (!p) {
      return undefined;
    }
    if (ts.isCallExpression(p) && p.arguments.includes(cur as ts.Expression)) {
      const info = httpCallInfo(p);
      if (info) {
        const index = p.arguments.indexOf(cur as ts.Expression);
        if (info.bodyIndex === index) {
          return info;
        }
        if (index === 1 && i > 0) {
          return info; // fetch(url, { body: … }) — reached through the options object
        }
        return undefined;
      }
      if (calleeName(p) !== 'stringify') {
        return undefined;
      }
    } else if (
      !(ts.isPropertyAssignment(p) && ['body', 'data', 'json'].includes(p.name.getText())) &&
      !ts.isObjectLiteralExpression(p) &&
      !ts.isShorthandPropertyAssignment(p) &&
      !isTransparentWrapper(p, cur)
    ) {
      return undefined;
    }
    cur = p;
  }
  return undefined;
}

function hasExport(stmt: ts.Statement): boolean {
  return (ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function hasDefault(stmt: ts.Statement): boolean {
  return (ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
}

function isTopLevel(decl: ts.Node): boolean {
  let n: ts.Node | undefined = decl;
  while (n && !ts.isSourceFile(n)) {
    if (isFunctionLike(n) || ts.isClassLike(n) || ts.isBlock(n)) {
      return false;
    }
    n = n.parent;
  }
  return true;
}

/** Names a top-level binding is exported under in its file. */
function exportNamesOf(sf: ts.SourceFile, local: string): string[] {
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) && hasExport(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === local) {
          out.push(local);
        } else if (ts.isObjectBindingPattern(d.name) && d.name.elements.some((el) => ts.isIdentifier(el.name) && el.name.text === local)) {
          out.push(local);
        }
      }
    }
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name?.text === local && hasExport(stmt)) {
      out.push(hasDefault(stmt) ? 'default' : local);
    }
    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if ((el.propertyName ?? el.name).text === local) {
          out.push(el.name.text);
        }
      }
    }
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals && ts.isIdentifier(stmt.expression) && stmt.expression.text === local) {
      out.push('default');
    }
  }
  return [...new Set(out)];
}

function findImportIdentifier(sf: ts.SourceFile, local: string): ts.Identifier | undefined {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) {
      continue;
    }
    const clause = stmt.importClause;
    if (clause.name?.text === local) {
      return clause.name;
    }
    const nb = clause.namedBindings;
    if (nb && ts.isNamespaceImport(nb) && nb.name.text === local) {
      return nb.name;
    }
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        if (el.name.text === local) {
          return el.name;
        }
      }
    }
  }
  return undefined;
}

function findIdentifierAtLine(model: FileModel, name: string, line: number): ts.Identifier | undefined {
  let found: ts.Identifier | undefined;
  let fallback: ts.Identifier | undefined;
  const visit = (n: ts.Node) => {
    if (found) {
      return;
    }
    if (ts.isIdentifier(n) && n.text === name && isReference(n)) {
      if (model.line(n) === line) {
        found = n;
        return;
      }
      fallback ??= n;
    }
    ts.forEachChild(n, visit);
  };
  visit(model.sf);
  return found ?? fallback;
}

/** Function behind a declaration: function decl, `const f = () => …`, memo/forwardRef wrappers. */
function functionOfDecl(model: FileModel, decl: ts.Node): { model: FileModel; fn: ts.FunctionLikeDeclaration } | undefined {
  if (isFunctionLike(decl)) {
    return { model, fn: decl };
  }
  if (ts.isVariableDeclaration(decl) && decl.initializer) {
    let init = unwrap(decl.initializer);
    if (ts.isCallExpression(init) && ['memo', 'forwardRef', 'observer', 'useCallback'].includes(calleeName(init) ?? '')) {
      init = init.arguments[0] ? unwrap(init.arguments[0]) : init;
    }
    if (isFunctionLike(init)) {
      return { model, fn: init };
    }
  }
  return undefined;
}
