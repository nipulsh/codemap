import {
  mergeGraphPatches,
  type GraphEdge,
  type GraphNode,
  type GraphPatch,
  type GraphSnapshot,
  type NodeKind,
} from '../../shared/graph';
import {
  isEmptyLiveChanges,
  type LiveChanges,
} from '../../shared/liveChanges';
import type { FsEvent } from './fsEventBatcher';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { FolderCache } from '../cache/folderCache';
import { FileCache } from '../cache/fileCache';
import { FunctionCache } from '../cache/functionCache';
import {
  listDirectory,
  findNearestTsConfig,
  workspaceLabel,
} from '../scanner/listDirectory';
import type { TsConfigInfo } from '../scanner/types';
import { WorkerPoolDisposedError, type WorkerPool } from '../parser/workerPool';
import { bindingLabel, importNamesByPath } from './importFlow';
import { traceImportsOf, type ImportTrace, type ParsedFile } from './importTraceQuery';
import type { BindingUse } from '../parser/bindingUses';
import { isSourceFile } from '../scanner/ignore';
import { fileMtimeMs, hashContent } from '../utils/hash';
import { normalizePath, toPosix } from '../utils/path';
import { basename, dirname, relative } from 'node:path';
import {
  applyPatchToMaps,
  fileNodeId,
  folderNodeId,
  makeEdge,
  makeNode,
  symbolNodeId,
  workspaceNodeId,
} from '../graph/incremental';
import { BackgroundPrefetch } from './prefetch';
import type { CalleeRef, ExportSpec, FileParseResult, ImportSpec, SymbolInfo } from '../parser/types';
import type { IndexService } from '../index/IndexService';
import { startAutoClean, type AutoIndexClean } from '../index/AutoIndexClean';
import { BackgroundIndexer, listSourceFiles } from '../index/BackgroundIndexer';
import { SymbolResolver, type ModuleInfo } from '../index/SymbolResolver';
import type { SymbolRecord } from '../index/SymbolIndex';

export type ExplorerEmit = {
  full?: GraphSnapshot;
  patch?: GraphPatch;
  progress?: { message: string; percent?: number };
  error?: { message: string; scope: string };
  /** Live-update marks for one processed FS batch (emitted after its patch). */
  changes?: LiveChanges;
  /** Symbol index availability + background indexing progress. */
  indexStatus?: IndexStatus;
};

export interface IndexStatus {
  available: boolean;
  reason?: string;
  indexed: number;
  total: number;
  running: boolean;
}

/**
 * What expanding a file shows.
 * - `functions` (default): function/component names only, from a syntax-only
 *   parse. No import resolution, no import edges. Fast.
 * - `full`: every symbol kind plus resolved import edges (slower: loads
 *   tsconfig and resolves every import).
 */
export type FileDetail = 'functions' | 'full';

export interface ExplorerServiceOptions {
  /** Inject a FileCache (tests use a temp disk cache dir). */
  fileCache?: FileCache;
  fileDetail?: FileDetail;
  /** Persistent symbol index (SQLite). Omitted → no indexing, no cross-file resolution. */
  index?: IndexService;
  /**
   * The panel's action queue. User file / function expands take it only for
   * two short steps (mark "parsing", apply the result) and wait for the worker
   * outside it, so other expands and collapses are never blocked by a parse.
   * Default: run immediately (tests, no queue).
   */
  exclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Per-attempt limit for a user parse; a timed-out or failed attempt is retried once. */
  userParseTimeoutMs?: number;
}

/** Default per-attempt limit for user file / function parses. */
export const DEFAULT_USER_PARSE_TIMEOUT_MS = 60_000;

/** What a file expand / live sync needs from a parse, in either detail mode. */
interface FileView {
  symbols: SymbolInfo[];
  dependencyPaths: string[];
  dynamicImportPaths: string[];
  parseError?: string;
  /** Only in `full` mode. */
  exportNames?: string[];
  importCount?: number;
  /** Imported file → names it provides (import-edge hover label). */
  importNames?: Map<string, string[]>;
  /** For function-first import edges. */
  imports?: ImportSpec[];
  exports?: ExportSpec[];
  bindingUses?: BindingUse[];
}

/** What an opened file imports, kept so import edges can be re-routed as functions appear / disappear. */
interface ImportPlan {
  deps: string[];
  dyn: string[];
  imports: ImportSpec[];
  exports: ExportSpec[];
  bindingUses: BindingUse[];
  importNames: Map<string, string[]>;
}

const FUNCTION_KINDS: ReadonlySet<string> = new Set(['Function', 'Component']);

/** Trace scans at most this many source files (the result says `partial` beyond). */
export const MAX_TRACE_FILES = 5000;
const TRACE_PARSE_CHUNK = 40;

/** Result of the async half of a function expand. */
interface FunctionCalls {
  filePath: string;
  callees: CalleeRef[];
  resolved: Map<CalleeRef, { path: string; record?: SymbolRecord; unresolved?: string }>;
}

/**
 * Orchestrates lazy folder/file/function expansion with multi-layer caches.
 */
export class ExplorerService {
  private readonly folderCache = new FolderCache();
  private readonly fileCache: FileCache;
  private readonly fileDetail: FileDetail;
  private readonly index: IndexService | undefined;
  private readonly resolver: SymbolResolver;
  private indexer: BackgroundIndexer | undefined;
  private autoClean?: AutoIndexClean;
  private readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly userParseTimeoutMs: number;
  /** Node id → ticket of a user expand still waiting for its parse. */
  private readonly pendingExpands = new Map<string, { ticket: number; hadNode: boolean }>();
  /** Opened files → what they import (function-first import edges). */
  private readonly importPlans = new Map<string, ImportPlan>();
  private nextTicket = 1;
  private readonly functionCache = new FunctionCache();

  private readonly nodeMap = new Map<string, GraphNode>();
  private readonly edgeMap = new Map<string, GraphEdge>();
  private readonly expandedFolders = new Set<string>();
  private readonly expandedFiles = new Set<string>();
  private readonly expandedFunctions = new Set<string>();
  /** Children created under a parent (for collapse). */
  private readonly childrenOf = new Map<string, Set<string>>();

  private tsconfigs: TsConfigInfo[] = [];
  private prefetch: BackgroundPrefetch | undefined;
  private workspaceRoot = '';

  /** Content hash per parsed file — detects no-op saves. */
  private readonly fileHashes = new Map<string, string>();
  /** Body hash per symbol node — detects modified functions. */
  private readonly symbolHashes = new Map<string, string>();
  /** Non-null while patches are being collected into one batch. */
  private pendingPatches: GraphPatch[] | null = null;
  private batchDepth = 0;

  constructor(
    private readonly pool: WorkerPool,
    private readonly emit: (msg: ExplorerEmit) => void,
    options: ExplorerServiceOptions = {},
  ) {
    this.fileCache = options.fileCache ?? new FileCache();
    this.fileDetail = options.fileDetail ?? 'functions';
    this.index = options.index;
    this.exclusive = options.exclusive ?? ((fn) => fn());
    this.userParseTimeoutMs = options.userParseTimeoutMs ?? DEFAULT_USER_PARSE_TIMEOUT_MS;
    this.resolver = new SymbolResolver({
      loadModule: (path) => this.loadModule(path),
      findRecord: (path, qualifiedName, kind) => this.index?.findInFile(path, qualifiedName, kind),
    });
  }

  /** Current graph (read-only copy). */
  snapshot(): GraphSnapshot {
    return {
      nodes: [...this.nodeMap.values()],
      edges: [...this.edgeMap.values()],
      generatedAt: Date.now(),
      workspaceRoot: toPosix(this.workspaceRoot),
    };
  }

  /** True once `bootstrap` has built the graph for this workspace root. */
  isBootstrapped(workspaceRoot: string): boolean {
    return this.workspaceRoot !== '' && this.workspaceRoot === normalizePath(workspaceRoot);
  }

  /**
   * Post the current graph again, unchanged (expansions kept), plus the index
   * status: for a webview that reloaded and asks for the graph with `ready`.
   */
  resend(): void {
    this.emit({ full: this.snapshot() });
    this.emitIndexStatus();
  }

  async bootstrap(workspaceRoot: string): Promise<void> {
    await this.clearState();
    this.workspaceRoot = normalizePath(workspaceRoot);
    this.prefetch = new BackgroundPrefetch(
      this.pool,
      this.fileCache,
      () => this.tsconfigs,
      this.workspaceRoot,
      (path, hash, mtimeMs, result) => this.index?.record(path, hash, result.declarations, mtimeMs),
    );
    if (this.index?.available) {
      this.indexer = this.createIndexer();
      this.autoClean = startAutoClean(this.workspaceRoot, this.index, this.indexer, () => this.emitIndexStatus());
    }

    this.emit({
      progress: { message: 'Loading workspace…', percent: 10 },
    });

    const listing = listDirectory(this.workspaceRoot, this.workspaceRoot);
    this.folderCache.set(listing);
    this.mergeTsconfigs(listing.tsconfigs);

    const rootId = workspaceNodeId(this.workspaceRoot);
    const nodes: GraphNode[] = [
      makeNode(rootId, 'Workspace', workspaceLabel(this.workspaceRoot), {
        filePath: this.workspaceRoot,
        metadata: { expanded: true },
      }),
    ];
    const edges: GraphEdge[] = [];

    for (const folder of listing.folders) {
      const id = folderNodeId(folder.absolutePath);
      nodes.push(
        makeNode(id, 'Folder', folder.name, {
          filePath: folder.absolutePath,
          metadata: { expanded: false, relativePath: folder.relativePath },
        }),
      );
      edges.push(makeEdge('hierarchy', rootId, id));
      this.trackChild(rootId, id);
    }

    for (const file of listing.files) {
      const id = fileNodeId(file.absolutePath);
      nodes.push(
        makeNode(id, 'File', basename(file.absolutePath), {
          filePath: file.absolutePath,
          metadata: {
            expanded: false,
            relativePath: file.relativePath,
            parseable: isSourceFile(basename(file.absolutePath)),
          },
        }),
      );
      edges.push(makeEdge('hierarchy', rootId, id));
      this.trackChild(rootId, id);
    }

    for (const n of nodes) {
      this.nodeMap.set(n.id, n);
    }
    for (const e of edges) {
      this.edgeMap.set(e.id, e);
    }
    this.expandedFolders.add(this.workspaceRoot);

    this.emit({
      full: {
        nodes,
        edges,
        generatedAt: Date.now(),
        workspaceRoot: toPosix(this.workspaceRoot),
      },
    });
  }

  async refresh(): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) {
      return;
    }
    const expandedFolders = [...this.expandedFolders];
    const expandedFiles = [...this.expandedFiles];
    const expandedFunctions = [...this.expandedFunctions];

    await this.clearState();

    await this.bootstrap(root);

    for (const folder of expandedFolders) {
      if (folder !== root) {
        await this.expandFolder(folder);
      }
    }
    for (const file of expandedFiles) {
      await this.expandFileNow(file);
    }
    for (const fnId of expandedFunctions) {
      await this.expandFunctionNow(fnId);
    }
  }

  async expandFolder(path: string): Promise<void> {
    const dir = normalizePath(path);
    const parentId =
      dir === this.workspaceRoot
        ? workspaceNodeId(this.workspaceRoot)
        : folderNodeId(dir);

    if (this.expandedFolders.has(dir) && this.childrenOf.has(parentId)) {
      // Already expanded — mark node metadata
      const node = this.nodeMap.get(parentId);
      if (node) {
        this.patch({
          upsertNodes: [
            {
              ...node,
              metadata: { ...node.metadata, expanded: true },
            },
          ],
        });
      }
      return;
    }

    let listing = this.folderCache.get(dir);
    if (!listing) {
      listing = listDirectory(dir, this.workspaceRoot);
      this.folderCache.set(listing);
      this.mergeTsconfigs(listing.tsconfigs);
    }

    const upsertNodes: GraphNode[] = [];
    const upsertEdges: GraphEdge[] = [];

    const parent = this.nodeMap.get(parentId);
    if (parent) {
      upsertNodes.push({
        ...parent,
        metadata: { ...parent.metadata, expanded: true },
      });
    }

    for (const folder of listing.folders) {
      const id = folderNodeId(folder.absolutePath);
      if (!this.nodeMap.has(id)) {
        upsertNodes.push(
          makeNode(id, 'Folder', folder.name, {
            filePath: folder.absolutePath,
            metadata: {
              expanded: false,
              relativePath: folder.relativePath,
            },
          }),
        );
      }
      upsertEdges.push(makeEdge('hierarchy', parentId, id));
      this.trackChild(parentId, id);
    }

    for (const file of listing.files) {
      const id = fileNodeId(file.absolutePath);
      if (!this.nodeMap.has(id)) {
        upsertNodes.push(
          makeNode(id, 'File', basename(file.absolutePath), {
            filePath: file.absolutePath,
            metadata: {
              expanded: false,
              relativePath: file.relativePath,
              parseable: isSourceFile(basename(file.absolutePath)),
              lazy: false,
            },
          }),
        );
      }
      upsertEdges.push(makeEdge('hierarchy', parentId, id));
      this.trackChild(parentId, id);
    }

    this.expandedFolders.add(dir);
    this.patch({ upsertNodes, upsertEdges });

    // Background prefetch source files
    this.prefetch?.enqueueFiles(listing.files.map((f) => f.absolutePath));
  }

  async collapseFolder(path: string): Promise<void> {
    const dir = normalizePath(path);
    if (dir === this.workspaceRoot) {
      return;
    }
    const parentId = folderNodeId(dir);
    const { removeNodeIds, removeEdgeIds } = this.collectCollapse(parentId);
    this.cancelPending(removeNodeIds);

    this.expandedFolders.delete(dir);
    for (const id of removeNodeIds) {
      const node = this.nodeMap.get(id);
      if (node?.kind === 'Folder' && node.filePath) {
        this.expandedFolders.delete(normalizePath(node.filePath));
      }
      if (node?.kind === 'File' && node.filePath) {
        this.expandedFiles.delete(normalizePath(node.filePath));
      }
      if (
        node &&
        (node.kind === 'Function' ||
          node.kind === 'Class' ||
          node.kind === 'Interface' ||
          node.kind === 'Enum' ||
          node.kind === 'Component')
      ) {
        this.expandedFunctions.delete(id);
      }
    }

    const parent = this.nodeMap.get(parentId);
    const upsertNodes: GraphNode[] = parent
      ? [{ ...parent, metadata: { ...parent.metadata, expanded: false } }]
      : [];

    this.patch({ removeNodeIds, removeEdgeIds, upsertNodes });
    this.syncImportEdges();
  }

  /**
   * User file expand. Non-blocking: marks the node "parsing", waits for the
   * worker outside the action queue, then applies the result unless the file
   * was collapsed (or its folder) meanwhile. A failed or timed-out parse is
   * retried once.
   */
  async expandFile(path: string): Promise<void> {
    const filePath = normalizePath(path);
    if (!isSourceFile(basename(filePath))) {
      // Non-source: nothing to expand
      return;
    }
    const fid = fileNodeId(filePath);
    const ticket = await this.exclusive(async () => this.beginPending(fid));
    if (ticket === undefined) {
      return; // already parsing
    }
    let view: { parsed: FileView; text: string };
    try {
      view = await this.retryOnce(() => this.loadFileView(filePath));
    } catch (err) {
      await this.exclusive(async () => {
        this.endPending(fid, ticket, true);
      });
      throw err;
    }
    await this.exclusive(async () => {
      if (this.endPending(fid, ticket)) {
        this.applyFileView(filePath, view.parsed, view.text);
      }
    });
  }

  /** Internal expand for callers already inside the action queue (refresh, live updates, reveal). */
  private async expandFileNow(path: string): Promise<void> {
    const filePath = normalizePath(path);
    if (!isSourceFile(basename(filePath))) {
      return;
    }
    const { parsed, text } = await this.retryOnce(() => this.loadFileView(filePath));
    this.applyFileView(filePath, parsed, text);
  }

  /** Synchronous: put one parsed file on the graph. */
  private applyFileView(filePath: string, parsed: FileView, text: string): void {
    const fid = fileNodeId(filePath);
    const upsertNodes: GraphNode[] = [];
    const upsertEdges: GraphEdge[] = [];
    const removeEdgeIds: string[] = [];

    const fileNode = this.nodeMap.get(fid) ??
      makeNode(fid, 'File', basename(filePath), {
        filePath,
        metadata: { relativePath: toPosix(relative(this.workspaceRoot, filePath)) },
      });

    upsertNodes.push({
      ...fileNode,
      metadata: {
        ...fileNode.metadata,
        expanded: true,
        parsing: false,
        ...fileDetailMetadata(parsed),
        lazy: false,
      },
    });

    // Ensure file is attached to hierarchy if it was a stub
    if (!this.nodeMap.has(fid)) {
      const parentDir = filePath.includes('/')
        ? filePath.slice(0, filePath.lastIndexOf('/'))
        : this.workspaceRoot;
      const parentId =
        parentDir === this.workspaceRoot
          ? workspaceNodeId(this.workspaceRoot)
          : this.nodeMap.has(folderNodeId(parentDir))
            ? folderNodeId(parentDir)
            : workspaceNodeId(this.workspaceRoot);
      upsertEdges.push(makeEdge('hierarchy', parentId, fid));
      this.trackChild(parentId, fid);
    }

    for (const sym of parsed.symbols) {
      const sid = symbolNodeId(filePath, sym.name, sym.kind as NodeKind);
      this.symbolHashes.set(sid, symbolBodyHash(text, sym));
      if (!this.nodeMap.has(sid)) {
        upsertNodes.push(makeSymbolNode(filePath, sym));
      }
      upsertEdges.push(makeEdge('contains', fid, sid));
      this.trackChild(fid, sid);
    }

    // Import edges: syncImportEdges below (function-first, needs the symbol nodes in place).

    // Rewire call edges that targeted this file stub to concrete symbols
    const rewire = this.rewireCallsToFile(filePath, parsed.symbols);
    removeEdgeIds.push(...rewire.removeEdgeIds);
    upsertEdges.push(...rewire.upsertEdges);
    upsertNodes.push(...rewire.upsertNodes);

    this.expandedFiles.add(filePath);
    this.patch({ upsertNodes, upsertEdges, removeEdgeIds });
    this.importPlans.set(filePath, importPlanOf(parsed));
    this.syncImportEdges();
  }

  // ─── non-blocking user expands ─────────────────────────────

  /** Mark a node as parsing (shown expanded, so double-click again collapses = cancels). */
  private beginPending(nodeId: string): number | undefined {
    if (this.pendingExpands.has(nodeId)) {
      return undefined;
    }
    const ticket = this.nextTicket++;
    const node = this.nodeMap.get(nodeId);
    this.pendingExpands.set(nodeId, { ticket, hadNode: !!node });
    if (node) {
      this.patch({ upsertNodes: [{ ...node, metadata: { ...node.metadata, expanded: true, parsing: true } }] });
    }
    return ticket;
  }

  /**
   * Finish a pending expand. Returns false if it was cancelled (collapsed,
   * folder collapsed, node removed). With `failed`, resets the node.
   */
  private endPending(nodeId: string, ticket: number, failed = false): boolean {
    const pending = this.pendingExpands.get(nodeId);
    if (!pending || pending.ticket !== ticket) {
      return false;
    }
    this.pendingExpands.delete(nodeId);
    const node = this.nodeMap.get(nodeId);
    if (pending.hadNode && !node) {
      return false;
    }
    if (failed) {
      if (node) {
        this.patch({ upsertNodes: [{ ...node, metadata: { ...node.metadata, expanded: false, parsing: false } }] });
      }
      return false;
    }
    return true;
  }

  /** Forget pending expands of removed / collapsed nodes (their results are then dropped). */
  private cancelPending(nodeIds: Iterable<string>): void {
    for (const id of nodeIds) {
      this.pendingExpands.delete(id);
    }
  }

  /** One retry for a failed or timed-out parse (not after dispose). */
  private async retryOnce<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await this.withTimeout(fn());
    } catch (err) {
      if (err instanceof WorkerPoolDisposedError) {
        throw err;
      }
      return await this.withTimeout(fn());
    }
  }

  private withTimeout<T>(work: Promise<T>): Promise<T> {
    const ms = this.userParseTimeoutMs;
    if (!Number.isFinite(ms) || ms <= 0) {
      return work;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Parse did not finish within ${ms / 1000} s`)), ms);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  async collapseFile(path: string): Promise<void> {
    const filePath = normalizePath(path);
    const fid = fileNodeId(filePath);
    // Its symbols, plus import targets only this file showed. Edges out of the
    // file (contains / imports / dynamicImport) go with the collapse.
    const { removeNodeIds, removeEdgeIds } = this.collectCollapse(fid);

    this.expandedFiles.delete(filePath);
    for (const id of removeNodeIds) {
      this.expandedFunctions.delete(id);
      const node = this.nodeMap.get(id);
      if (node?.kind === 'File' && node.filePath) {
        this.expandedFiles.delete(normalizePath(node.filePath));
      }
    }

    this.cancelPending([fid, ...removeNodeIds]);
    const fileNode = this.nodeMap.get(fid);
    const upsertNodes: GraphNode[] = fileNode
      ? [
          {
            ...fileNode,
            metadata: { ...fileNode.metadata, expanded: false, parsing: false },
          },
        ]
      : [];

    this.patch({ removeNodeIds, removeEdgeIds, upsertNodes });
    this.syncImportEdges();
  }

  /** User function expand: same non-blocking scheme as `expandFile`. */
  async expandFunction(nodeId: string): Promise<void> {
    const node = this.nodeMap.get(nodeId);
    if (!node || !node.filePath) {
      return;
    }
    const ticket = await this.exclusive(async () => this.beginPending(nodeId));
    if (ticket === undefined) {
      return;
    }
    let work: FunctionCalls;
    try {
      work = await this.retryOnce(() => this.computeFunctionCalls(nodeId, node));
    } catch (err) {
      await this.exclusive(async () => {
        this.endPending(nodeId, ticket, true);
      });
      throw err;
    }
    await this.exclusive(async () => {
      const current = this.nodeMap.get(nodeId);
      if (this.endPending(nodeId, ticket) && current) {
        this.applyFunctionCalls(nodeId, current, work);
      }
    });
  }

  /** Internal function expand for callers already inside the action queue. */
  private async expandFunctionNow(nodeId: string): Promise<void> {
    const node = this.nodeMap.get(nodeId);
    if (!node || !node.filePath) {
      return;
    }
    const work = await this.retryOnce(() => this.computeFunctionCalls(nodeId, node));
    this.applyFunctionCalls(nodeId, this.nodeMap.get(nodeId) ?? node, work);
  }

  /** Async part: callees (index → cache → worker) and their resolved targets. No graph changes. */
  private async computeFunctionCalls(nodeId: string, node: GraphNode): Promise<FunctionCalls> {
    const filePath = normalizePath(node.filePath!);
    const functionName =
      (node.metadata?.symbolName as string | undefined) ?? node.label.replace(/\(\)$/, '');

    let cached = this.functionCache.get(nodeId);
    if (!cached) {
      // Index first: callees are stored per record version, so an unchanged
      // function needs no parse, even after a restart.
      const record = this.currentRecord(filePath, functionName, node.kind);
      let callees = record ? this.index?.getCallees(record.id) : undefined;
      if (!callees) {
        await this.ensureTsconfigFor(filePath);
        const result = await this.pool.resolveCalls({
          workspaceRoot: this.workspaceRoot,
          filePath,
          functionName,
          tsconfigs: this.tsconfigs,
        });
        callees = result.callees;
        if (record) {
          this.index?.setCallees(record.id, callees);
        }
      }
      cached = { nodeId, filePath, functionName, callees };
      this.functionCache.set(cached);
    }

    const resolved = new Map<CalleeRef, Awaited<ReturnType<ExplorerService['resolveCallee']>>>();
    for (const callee of cached.callees) {
      if (!callee.local && callee.targetFile) {
        resolved.set(callee, await this.resolveCallee(callee));
      }
    }
    return { filePath, callees: cached.callees, resolved };
  }

  /** Synchronous: draw a function's call edges from a computed `FunctionCalls`. */
  private applyFunctionCalls(nodeId: string, node: GraphNode, work: FunctionCalls): void {
    const { filePath } = work;
    const upsertNodes: GraphNode[] = [
      {
        ...node,
        metadata: { ...node.metadata, expanded: true, parsing: false },
      },
    ];
    const upsertEdges: GraphEdge[] = [];

    for (const callee of work.callees) {
      if (callee.local) {
        // Find local symbol node
        const localSym = this.findLocalSymbolNode(filePath, callee.name);
        if (localSym) {
          upsertEdges.push(
            makeEdge('calls', nodeId, localSym, {
              calleeName: callee.name,
              async: callee.async,
            }),
          );
          this.trackChild(nodeId, localSym);
        }
        continue;
      }

      const resolved = work.resolved.get(callee);
      if (callee.targetFile && resolved) {
        const targetPath = resolved.path;
        const targetExpanded = this.expandedFiles.has(targetPath);
        const targetName = resolved.record?.qualifiedName ?? callee.name;
        const targetSymId = this.findSymbolInFile(targetPath, targetName);
        const resolution: Record<string, unknown> = resolved.record
          ? {
              resolvedSymbol: resolved.record.qualifiedName,
              resolvedKind: resolved.record.kind,
              resolvedLine: resolved.record.line,
            }
          : resolved.unresolved
            ? { unresolved: resolved.unresolved }
            : {};

        if (targetExpanded && targetSymId) {
          upsertEdges.push(
            makeEdge('calls', nodeId, targetSymId, {
              calleeName: callee.name,
              async: callee.async,
              ...resolution,
            }),
          );
          this.trackChild(nodeId, targetSymId);
        } else {
          // Point at file stub
          const tid = fileNodeId(targetPath);
          if (!this.nodeMap.has(tid) && !upsertNodes.some((n) => n.id === tid)) {
            upsertNodes.push(
              makeNode(tid, 'File', basename(targetPath), {
                filePath: targetPath,
                metadata: {
                  expanded: false,
                  lazy: true,
                  collapsedTarget: true,
                  relativePath: toPosix(
                    relative(this.workspaceRoot, targetPath),
                  ),
                },
              }),
            );
          }
          upsertEdges.push(
            makeEdge('calls', nodeId, tid, {
              calleeName: callee.name,
              async: callee.async,
              collapsedTarget: true,
              ...resolution,
            }),
          );
          this.trackChild(nodeId, tid);
        }
      } else {
        // Unresolved external — create a lightweight function stub under same file? skip
      }
    }

    this.expandedFunctions.add(nodeId);
    this.patch({ upsertNodes, upsertEdges });
  }

  async collapseFunction(nodeId: string): Promise<void> {
    const removeEdgeIds: string[] = [];
    for (const [eid, e] of this.edgeMap) {
      if (e.kind === 'calls' && e.source === nodeId) {
        removeEdgeIds.push(eid);
      }
    }
    this.expandedFunctions.delete(nodeId);
    this.cancelPending([nodeId]);
    const node = this.nodeMap.get(nodeId);
    const upsertNodes: GraphNode[] = node
      ? [{ ...node, metadata: { ...node.metadata, expanded: false, parsing: false } }]
      : [];
    this.patch({ removeEdgeIds, upsertNodes });
  }

  /** Invalidate caches for a changed file; diff-update it if visible. */
  async onFileChanged(filePath: string): Promise<void> {
    const path = normalizePath(filePath);
    await this.applyFsChanges([
      { path, type: existsSync(path) ? 'changed' : 'deleted' },
    ]);
  }

  /** Re-list a folder and diff its children (no remove/re-add of survivors). */
  async onDirectoryChanged(dirPath: string): Promise<void> {
    const dir = normalizePath(dirPath);
    this.folderCache.invalidate(dir);
    if (!this.expandedFolders.has(dir)) {
      return;
    }
    this.beginBatch();
    try {
      this.syncFolderChildren(dir);
    } finally {
      this.endBatch();
    }
  }

  // ─── live updates ──────────────────────────────────────────

  /**
   * Apply one debounced batch of watcher events as a minimal diff:
   * - deleted paths: drop their nodes (and everything under them)
   * - created paths: reveal ancestor folders, attach the node, auto-expand
   *   new source files so their functions appear
   * - changed files: re-parse visible files; add/remove/flag symbols by body hash
   *
   * Emits one merged `patch`, then `changes` (ids to highlight).
   */
  async applyFsChanges(events: FsEvent[]): Promise<LiveChanges> {
    const added = new Set<string>();
    const modified = new Set<string>();
    if (!this.workspaceRoot) {
      return { added: [], modified: [] };
    }

    const byPath = new Map<string, FsEvent['type']>();
    for (const e of events) {
      const path = normalizePath(e.path);
      if (this.isInsideWorkspace(path)) {
        byPath.set(path, e.type);
      }
    }

    const deleted: string[] = [];
    const created: string[] = [];
    const changed: string[] = [];
    for (const [path, type] of byPath) {
      // Trust the disk over the event type: events can arrive out of order.
      if (type === 'deleted' || !existsSync(path)) {
        deleted.push(path);
      } else if (type === 'created') {
        created.push(path);
      } else {
        changed.push(path);
      }
    }
    created.sort((a, b) => pathDepth(a) - pathDepth(b) || a.localeCompare(b));

    this.beginBatch();
    try {
      for (const path of deleted) {
        await this.guard(path, () => this.handleDeleted(path));
      }
      for (const path of created) {
        await this.guard(path, () => this.handleCreated(path, added, modified));
      }
      for (const path of changed) {
        await this.guard(path, () => this.handleChanged(path, added, modified));
      }
    } finally {
      this.endBatch();
    }

    // Keep the index current for files the graph did not re-parse.
    for (const path of [...created, ...changed]) {
      if (!this.expandedFiles.has(path) && isSourceFile(basename(path))) {
        this.indexer?.enqueue(path);
      }
    }

    const result: LiveChanges = {
      added: [...added].filter((id) => this.nodeMap.has(id)),
      modified: [...modified].filter(
        (id) => this.nodeMap.has(id) && !added.has(id),
      ),
    };
    if (!isEmptyLiveChanges(result)) {
      this.emit({ changes: result });
    }
    return result;
  }

  private async guard(path: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.emit({
        error: {
          message: `${toPosix(relative(this.workspaceRoot, path))}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          scope: 'live-update',
        },
      });
    }
  }

  private isInsideWorkspace(path: string): boolean {
    return path.startsWith(this.workspaceRoot + '/');
  }

  private async handleDeleted(path: string): Promise<void> {
    this.folderCache.invalidate(path);
    this.folderCache.invalidate(dirname(path));
    await this.fileCache.invalidateAsync(path);
    this.functionCache.invalidateFile(path);
    this.index?.markPathDeleted(path);
    this.removePathNodes(path);
  }

  private async handleCreated(
    path: string,
    added: Set<string>,
    modified: Set<string>,
  ): Promise<void> {
    const isDir = statSync(path).isDirectory();
    const id = isDir ? folderNodeId(path) : fileNodeId(path);
    const before = this.nodeMap.get(id);
    if (before && !before.metadata?.lazy && this.isAttached(id)) {
      // Already on the canvas — a rename-over save, not a new file.
      if (!isDir) {
        await this.handleChanged(path, added, modified);
      }
      return;
    }

    this.revealPath(dirname(path));
    if (!this.nodeMap.has(id) || !this.isAttached(id)) {
      return; // parent could not be revealed (ignored / hidden dir)
    }
    added.add(id);

    if (!isDir && isSourceFile(basename(path))) {
      await this.fileCache.invalidateAsync(path);
      this.functionCache.invalidateFile(path);
      await this.expandFileNow(path);
      for (const sid of this.symbolIdsOf(fileNodeId(path))) {
        added.add(sid);
      }
    }
  }

  private async handleChanged(
    path: string,
    added: Set<string>,
    modified: Set<string>,
  ): Promise<void> {
    if (statSync(path).isDirectory()) {
      return;
    }
    const fid = fileNodeId(path);
    const prevHash = this.fileHashes.get(path);
    const nextHash = hashContent(readFileSync(path));
    if (prevHash === nextHash) {
      return; // saved without changes
    }
    await this.fileCache.invalidateAsync(path);
    this.functionCache.invalidateFile(path);

    if (!this.nodeMap.has(fid) || !this.isAttached(fid)) {
      this.fileHashes.delete(path);
      return; // not on the canvas
    }
    if (!this.expandedFiles.has(path)) {
      // Unknown previous hash → a watcher write event is the best signal.
      this.fileHashes.set(path, nextHash);
      modified.add(fid);
      return;
    }
    const changedSomething = await this.syncFileSymbols(path, added, modified);
    if (changedSomething) {
      modified.add(fid);
    }
  }

  /**
   * Put these files on the graph and open them (parse → their import lines),
   * revealing collapsed folders on the way. Paths outside the workspace,
   * missing files and non-source files are skipped. One merged patch; no
   * live marks (nothing changed on disk).
   */
  async revealFiles(paths: readonly string[]): Promise<void> {
    if (!this.workspaceRoot) {
      return;
    }
    this.beginBatch();
    try {
      for (const raw of paths) {
        const path = normalizePath(raw);
        if (!this.isInsideWorkspace(path) || !isSourceFile(basename(path)) || !existsSync(path)) {
          continue;
        }
        await this.guard(path, async () => {
          this.revealPath(dirname(path));
          const id = fileNodeId(path);
          if (this.nodeMap.has(id) && this.isAttached(id) && !this.expandedFiles.has(path)) {
            await this.expandFileNow(path);
          }
        });
      }
    } finally {
      this.endBatch();
    }
  }

  /** Expand folders from the workspace root down to `dir`, then diff `dir`. */
  private revealPath(dir: string): void {
    const chain: string[] = [];
    let cur = dir;
    while (cur !== this.workspaceRoot && this.isInsideWorkspace(cur)) {
      chain.unshift(cur);
      const next = dirname(cur);
      if (next === cur) {
        break;
      }
      cur = toPosix(next);
    }
    chain.unshift(this.workspaceRoot);

    for (let i = 0; i < chain.length; i++) {
      const folder = chain[i];
      const nodeId =
        folder === this.workspaceRoot
          ? workspaceNodeId(this.workspaceRoot)
          : folderNodeId(folder);
      if (!this.nodeMap.has(nodeId) || !this.isAttached(nodeId)) {
        return; // ancestor not representable (ignored / hidden)
      }
      // Expanded folders are re-listed so freshly created children attach.
      this.syncFolderChildren(folder);
    }
  }

  /**
   * Make `dir`'s hierarchy children match the disk listing. Survivors are
   * untouched (keeps positions + expansion); a collapsed folder is expanded.
   */
  private syncFolderChildren(dir: string): void {
    this.folderCache.invalidate(dir);
    const listing = listDirectory(dir, this.workspaceRoot);
    this.folderCache.set(listing);
    this.mergeTsconfigs(listing.tsconfigs);

    const parentId =
      dir === this.workspaceRoot
        ? workspaceNodeId(this.workspaceRoot)
        : folderNodeId(dir);
    const parent = this.nodeMap.get(parentId);
    const upsertNodes: GraphNode[] = [];
    const upsertEdges: GraphEdge[] = [];

    if (parent && !parent.metadata?.expanded) {
      upsertNodes.push({
        ...parent,
        metadata: { ...parent.metadata, expanded: true },
      });
    }

    const desired = new Map<string, GraphNode>();
    for (const folder of listing.folders) {
      const id = folderNodeId(folder.absolutePath);
      desired.set(
        id,
        makeNode(id, 'Folder', folder.name, {
          filePath: folder.absolutePath,
          metadata: { expanded: false, relativePath: folder.relativePath },
        }),
      );
    }
    for (const file of listing.files) {
      const id = fileNodeId(file.absolutePath);
      desired.set(
        id,
        makeNode(id, 'File', basename(file.absolutePath), {
          filePath: file.absolutePath,
          metadata: {
            expanded: false,
            relativePath: file.relativePath,
            parseable: isSourceFile(basename(file.absolutePath)),
            lazy: false,
          },
        }),
      );
    }

    // Remove hierarchy children that vanished from disk listing
    for (const e of [...this.edgeMap.values()]) {
      if (e.kind !== 'hierarchy' || e.source !== parentId || desired.has(e.target)) {
        continue;
      }
      const gone = this.nodeMap.get(e.target);
      if (gone?.filePath) {
        this.removePathNodes(normalizePath(gone.filePath));
      }
    }

    const newFiles: string[] = [];
    for (const [id, fresh] of desired) {
      const existing = this.nodeMap.get(id);
      if (!existing) {
        upsertNodes.push(fresh);
        if (fresh.kind === 'File' && fresh.filePath) {
          newFiles.push(fresh.filePath);
        }
      } else if (existing.metadata?.lazy) {
        upsertNodes.push({
          ...existing,
          metadata: { ...existing.metadata, ...fresh.metadata, expanded: !!existing.metadata?.expanded },
        });
      }
      if (!this.edgeMap.has(makeEdge('hierarchy', parentId, id).id)) {
        upsertEdges.push(makeEdge('hierarchy', parentId, id));
      }
      this.trackChild(parentId, id);
    }

    this.expandedFolders.add(dir);
    if (upsertNodes.length || upsertEdges.length) {
      this.patch({ upsertNodes, upsertEdges });
    }
    if (newFiles.length) {
      void this.prefetch?.enqueueFiles(newFiles);
    }
  }

  /**
   * Re-parse an expanded file and diff its symbols + import edges.
   * Returns true when anything visible changed.
   */
  private async syncFileSymbols(
    filePath: string,
    added: Set<string>,
    modified: Set<string>,
  ): Promise<boolean> {
    const fid = fileNodeId(filePath);
    const { parsed, text } = await this.loadFileView(filePath);
    let changed = false;

    const upsertNodes: GraphNode[] = [];
    const upsertEdges: GraphEdge[] = [];
    const removeEdgeIds: string[] = [];

    const fileNode = this.nodeMap.get(fid);
    if (fileNode) {
      upsertNodes.push({
        ...fileNode,
        metadata: {
          ...fileNode.metadata,
          ...fileDetailMetadata(parsed),
        },
      });
    }

    // ── symbols
    const nextSymbols = new Map<string, SymbolInfo>();
    for (const sym of parsed.symbols) {
      nextSymbols.set(symbolNodeId(filePath, sym.name, sym.kind as NodeKind), sym);
    }
    const prevSymbolIds = new Set(this.symbolIdsOf(fid));

    const removedSymbols = [...prevSymbolIds].filter((id) => !nextSymbols.has(id));
    if (removedSymbols.length) {
      changed = true;
      this.removeNodesExact(removedSymbols);
    }

    const refreshCalls: string[] = [];
    for (const [sid, sym] of nextSymbols) {
      const hash = symbolBodyHash(text, sym);
      const prevHash = this.symbolHashes.get(sid);
      this.symbolHashes.set(sid, hash);
      const existing = this.nodeMap.get(sid);
      if (!prevSymbolIds.has(sid)) {
        changed = true;
        added.add(sid);
        upsertNodes.push(existing ?? makeSymbolNode(filePath, sym));
        upsertEdges.push(makeEdge('contains', fid, sid));
        this.trackChild(fid, sid);
        continue;
      }
      if (prevHash !== hash) {
        changed = true;
        modified.add(sid);
        if (this.expandedFunctions.has(sid)) {
          refreshCalls.push(sid);
        }
      }
      if (existing && (existing.line !== sym.line || existing.label !== formatSymbolLabel(sym))) {
        upsertNodes.push({ ...existing, line: sym.line, label: formatSymbolLabel(sym) });
      }
    }

    const rewire = this.rewireCallsToFile(filePath, parsed.symbols);
    removeEdgeIds.push(...rewire.removeEdgeIds);
    upsertEdges.push(...rewire.upsertEdges);
    upsertNodes.push(...rewire.upsertNodes);

    this.patch({ upsertNodes, upsertEdges, removeEdgeIds });
    this.importPlans.set(filePath, importPlanOf(parsed));
    if (this.syncImportEdges()) {
      changed = true;
    }

    for (const sid of refreshCalls) {
      await this.collapseFunction(sid);
      await this.expandFunctionNow(sid);
    }
    return changed;
  }

  /** Symbol node ids attached to a file via `contains` edges. */
  private symbolIdsOf(fid: string): string[] {
    const ids: string[] = [];
    for (const e of this.edgeMap.values()) {
      if (e.kind === 'contains' && e.source === fid) {
        ids.push(e.target);
      }
    }
    return ids;
  }

  /** A node is on the canvas if it is the root or has an incoming hierarchy edge. */
  private isAttached(id: string): boolean {
    if (id === workspaceNodeId(this.workspaceRoot)) {
      return true;
    }
    for (const e of this.edgeMap.values()) {
      if (e.target === id && (e.kind === 'hierarchy' || e.kind === 'contains')) {
        return true;
      }
    }
    return false;
  }

  /** Remove every node whose filePath is `path` or lies under it. */
  private removePathNodes(path: string): void {
    const prefix = path + '/';
    const ids: string[] = [];
    for (const n of this.nodeMap.values()) {
      if (!n.filePath || n.kind === 'Workspace') {
        continue;
      }
      const fp = normalizePath(n.filePath);
      if (fp === path || fp.startsWith(prefix)) {
        ids.push(n.id);
      }
    }
    for (const p of [...this.fileHashes.keys()]) {
      if (p === path || p.startsWith(prefix)) {
        this.fileHashes.delete(p);
      }
    }
    for (const f of [...this.expandedFolders]) {
      if (f === path || f.startsWith(prefix)) {
        this.expandedFolders.delete(f);
      }
    }
    for (const f of [...this.expandedFiles]) {
      if (f === path || f.startsWith(prefix)) {
        this.expandedFiles.delete(f);
      }
    }
    this.removeNodesExact(ids);
  }

  /** Remove exactly these nodes and every edge touching them. */
  private removeNodesExact(ids: string[]): void {
    if (ids.length === 0) {
      return;
    }
    const gone = new Set(ids);
    const removeEdgeIds: string[] = [];
    for (const [eid, e] of this.edgeMap) {
      if (gone.has(e.source) || gone.has(e.target)) {
        removeEdgeIds.push(eid);
      }
    }
    for (const id of gone) {
      this.expandedFunctions.delete(id);
      this.symbolHashes.delete(id);
    }
    this.patch({ removeNodeIds: [...gone], removeEdgeIds });
  }

  async dispose(): Promise<void> {
    this.prefetch?.cancel();
    await this.clearState();
  }

  // ─── symbol index ──────────────────────────────────────────

  /**
   * Idle background pass that indexes every source file not yet indexed, so
   * search covers the whole workspace. Resolves when the pass ends.
   */
  async startIndexing(): Promise<void> {
    if (!this.indexer || !this.index?.available) {
      this.emitIndexStatus();
      return;
    }
    this.emitIndexStatus();
    await this.indexer.start();
  }

  /**
   * Make a search result visible: expand folders down to its file, expand the
   * file, and return the node to focus (the symbol for functions/components,
   * else the file). Undefined if the file is gone or cannot be shown.
   */
  async revealSymbol(filePath: string, qualifiedName: string, kind: string): Promise<string | undefined> {
    const path = normalizePath(filePath);
    if (!existsSync(path) || !this.isInsideWorkspace(path)) {
      return undefined;
    }
    this.beginBatch();
    try {
      this.revealPath(dirname(path));
      const fid = fileNodeId(path);
      if (!this.nodeMap.has(fid) || !this.isAttached(fid)) {
        return undefined;
      }
      if (!this.expandedFiles.has(path) && isSourceFile(basename(path))) {
        await this.expandFileNow(path);
      }
      if (FUNCTION_KINDS.has(kind) || this.fileDetail === 'full') {
        const sid = symbolNodeId(path, qualifiedName, kind as NodeKind);
        if (this.nodeMap.has(sid)) {
          return sid;
        }
      }
      return fid;
    } finally {
      this.endBatch();
    }
  }

  /** Queue files for background re-indexing (e.g. after Clean). */
  enqueueIndex(path: string): void {
    this.indexer?.enqueue(normalizePath(path));
  }

  /** Resolves when background indexing has nothing left to do. */
  async indexIdle(): Promise<void> {
    await this.indexer?.idle();
  }

  private createIndexer(): BackgroundIndexer {
    return new BackgroundIndexer({
      listSourceFiles: (signal) => listSourceFiles(this.workspaceRoot, signal),
      needsIndex: async (path) => {
        try {
          const row = this.index?.getFile(path);
          return !(row?.symbolsHash && row.mtimeMs === statSync(path).mtimeMs);
        } catch {
          return false; // vanished
        }
      },
      parseChunk: (paths) => this.parseAndIndex(paths),
      isBusy: () =>
        this.batchDepth > 0 ||
        ((this.pool as { stats?: () => { queuedHigh: number } }).stats?.().queuedHigh ?? 0) > 0,
      onStatus: () => this.emitIndexStatus(),
    });
  }

  private emitIndexStatus(): void {
    const s = this.indexer?.status() ?? { indexed: 0, total: 0, running: false };
    this.emit({
      indexStatus: {
        available: !!this.index?.available,
        ...(this.index?.available ? {} : { reason: this.index?.unavailableReason ?? 'symbol index disabled' }),
        ...s,
      },
    });
  }

  /** Full parse of a chunk (low priority unless the user waits); fills the parse cache and the index. */
  private async parseAndIndex(paths: string[], priority: 'high' | 'low' = 'low'): Promise<void> {
    const files: Array<{ absolutePath: string; content: string }> = [];
    const meta = new Map<string, { hash: string; mtimeMs: number }>();
    for (const absolutePath of paths) {
      try {
        const buf = readFileSync(absolutePath);
        meta.set(normalizePath(absolutePath), { hash: hashContent(buf), mtimeMs: fileMtimeMs(absolutePath) });
        files.push({ absolutePath, content: buf.toString('utf8').replace(/^\uFEFF/, '') });
      } catch {
        // deleted since listing
      }
    }
    if (files.length === 0) {
      return;
    }
    const results = await this.pool.parseFiles({
      workspaceRoot: this.workspaceRoot,
      files,
      tsconfigs: this.tsconfigs,
      priority,
    });
    for (const r of results) {
      const path = normalizePath(r.filePath);
      const m = meta.get(path);
      if (m) {
        await this.storeParse(path, m.hash, m.mtimeMs, r);
      }
    }
  }

  private async storeParse(path: string, hash: string, mtimeMs: number, r: FileParseResult): Promise<CachedParse> {
    const cached: CachedParse = {
      absolutePath: path,
      relativePath: toPosix(relative(this.workspaceRoot, path)),
      contentHash: hash,
      mtimeMs,
      imports: r.imports,
      exports: r.exports,
      symbols: r.symbols ?? [],
      declarations: r.declarations,
      dependencyPaths: r.dependencyPaths,
      dynamicImportPaths: r.dynamicImportPaths,
      bindingUses: r.bindingUses,
      parseError: r.error,
    };
    await this.fileCache.setAsync(cached);
    this.index?.record(path, hash, r.declarations, mtimeMs);
    return cached;
  }

  /** Resolver hook: exports/imports/declarations of a workspace source file. */
  private async loadModule(path: string): Promise<ModuleInfo | undefined> {
    if (!existsSync(path) || !isSourceFile(basename(path))) {
      return undefined;
    }
    const { parsed } = await this.ensureParsed(path);
    return { exports: parsed.exports, imports: parsed.imports, declarations: parsed.declarations ?? [] };
  }

  /** Active index record for a function, only if the index matches the file on disk. */
  private currentRecord(filePath: string, name: string, kind: string): SymbolRecord | undefined {
    if (!this.index?.available) {
      return undefined;
    }
    try {
      const hash = hashContent(readFileSync(filePath));
      if (this.index.getFile(filePath)?.symbolsHash !== hash) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    return this.index.findInFile(filePath, name, kind) ?? this.index.findInFile(filePath, name);
  }

  /** Where a cross-file callee really lives (through barrels, renames, defaults). */
  private async resolveCallee(callee: CalleeRef): Promise<
    { path: string; record?: SymbolRecord; unresolved?: string }
  > {
    const imported = normalizePath(callee.targetFile!);
    if (!this.index?.available) {
      return { path: imported };
    }
    const r = await this.resolver.resolve(imported, callee.importedName ?? callee.name);
    if (r.status === 'resolved') {
      return { path: r.filePath, record: r.record };
    }
    if (r.status === 'module') {
      return { path: r.filePath };
    }
    return { path: imported, unresolved: r.reason };
  }

  // ─── internals ─────────────────────────────────────────────

  private async clearState(): Promise<void> {
    this.pendingExpands.clear();
    this.nodeMap.clear();
    this.edgeMap.clear();
    this.expandedFolders.clear();
    this.expandedFiles.clear();
    this.importPlans.clear();
    this.expandedFunctions.clear();
    this.childrenOf.clear();
    this.fileHashes.clear();
    this.symbolHashes.clear();
    this.folderCache.clear();
    // Memory only: the persistent parse cache stays valid by content hash.
    this.fileCache.clearMemory();
    this.functionCache.clear();
    this.tsconfigs = [];
    this.prefetch?.cancel();
    this.prefetch = undefined;
    this.autoClean?.dispose();
    this.autoClean = undefined;
    this.indexer?.cancel();
    this.indexer = undefined;
  }

  private patch(partial: Partial<GraphPatch>): void {
    const patch: GraphPatch = {
      upsertNodes: partial.upsertNodes ?? [],
      removeNodeIds: partial.removeNodeIds ?? [],
      upsertEdges: partial.upsertEdges ?? [],
      removeEdgeIds: partial.removeEdgeIds ?? [],
    };
    applyPatchToMaps(this.nodeMap, this.edgeMap, patch);
    // Clean childrenOf for removed nodes (unless re-added in the same patch)
    const readded = new Set(patch.upsertNodes.map((n) => n.id));
    for (const id of patch.removeNodeIds ?? []) {
      if (readded.has(id)) {
        continue;
      }
      this.childrenOf.delete(id);
      for (const [, kids] of this.childrenOf) {
        kids.delete(id);
      }
    }
    if (this.pendingPatches) {
      this.pendingPatches.push(patch);
      return;
    }
    this.emit({ patch });
  }

  private beginBatch(): void {
    if (this.batchDepth++ === 0) {
      this.pendingPatches = [];
    }
  }

  /** Emit everything collected since beginBatch as one merged patch. */
  private endBatch(): void {
    if (--this.batchDepth > 0) {
      return;
    }
    const patches = this.pendingPatches ?? [];
    this.pendingPatches = null;
    if (patches.length === 0) {
      return;
    }
    const merged = mergeGraphPatches(patches);
    if (
      merged.upsertNodes.length ||
      merged.removeNodeIds.length ||
      merged.upsertEdges.length ||
      merged.removeEdgeIds.length
    ) {
      this.emit({ patch: merged });
    }
  }

  private trackChild(parentId: string, childId: string): void {
    if (!this.childrenOf.has(parentId)) {
      this.childrenOf.set(parentId, new Set());
    }
    this.childrenOf.get(parentId)!.add(childId);
  }

  /**
   * What collapsing `rootId` (a folder or file) removes. Candidates are every
   * node it owns, directly or not (`childrenOf`: hierarchy children, symbols,
   * import targets, call targets). A candidate stays when an owner outside the
   * collapse still holds it (e.g. a file another open folder lists, a callee in
   * another open file, a file an open file elsewhere imports), together with
   * what that kept node owns. Edges out of `rootId` and edges touching removed
   * nodes go. Does not mutate state; `patch` cleans `childrenOf`.
   */
  // ─── import trace (whole workspace) ─────────────────────────

  /**
   * "Trace imports & exports" for a file or symbol node: its real imports and
   * every workspace file that imports it (through barrels too), from the
   * parses of all source files, not only what is open on the graph. Cached
   * parses are reused; the rest are parsed (and cached) now.
   */
  async traceImports(nodeId: string): Promise<ImportTrace & { nodeId: string; scanned: number; partial: boolean }> {
    const empty = { nodeId, imports: [], importedBy: [], scanned: 0, partial: false };
    const node = this.nodeMap.get(nodeId);
    if (!node?.filePath || !isSourceFile(basename(node.filePath)) || !existsSync(node.filePath)) {
      return empty;
    }
    const path = normalizePath(node.filePath);
    const symbol =
      node.kind === 'File'
        ? undefined
        : ((node.metadata?.symbolName as string | undefined) ?? node.label.replace(/\(\)$/, ''));
    let files = await listSourceFiles(this.workspaceRoot);
    const partial = files.length > MAX_TRACE_FILES;
    if (partial) {
      files = files.slice(0, MAX_TRACE_FILES);
    }
    if (!files.includes(path)) {
      files.push(path);
    }
    await this.ensureTsconfigFor(path);
    const parses = await this.parsesFor(files);
    return { nodeId, ...traceImportsOf({ path, symbol }, parses), scanned: parses.size, partial };
  }

  /** Fresh parses of `paths`: cache hits as they are, misses parsed in chunks. */
  private async parsesFor(paths: string[]): Promise<Map<string, ParsedFile>> {
    const out = new Map<string, ParsedFile>();
    const misses: string[] = [];
    const lookup = async (p: string): Promise<boolean> => {
      try {
        const hit = await this.fileCache.getIfFreshAsync(p, hashContent(readFileSync(p)));
        if (hit) {
          out.set(p, hit);
          return true;
        }
      } catch {
        // vanished / unreadable: skipped
        return true;
      }
      return false;
    };
    for (const p of paths) {
      if (!(await lookup(p))) {
        misses.push(p);
      }
    }
    for (let i = 0; i < misses.length; i += TRACE_PARSE_CHUNK) {
      const chunk = misses.slice(i, i + TRACE_PARSE_CHUNK);
      await this.parseAndIndex(chunk, 'high');
      for (const p of chunk) {
        await lookup(p);
      }
    }
    return out;
  }

  // ─── function-first import edges ───────────────────────────

  /**
   * Rebuild every import edge from the opened files' import plans. Each end is
   * the most specific node on the canvas: the function that uses the import
   * (else the importing file), the exported function (else the exporting
   * file). Edges with the same ends merge and list all names. Returns true if
   * edges were added or removed (not just relabelled).
   */
  private syncImportEdges(): boolean {
    for (const path of [...this.importPlans.keys()]) {
      if (!this.expandedFiles.has(path) || !this.nodeMap.has(fileNodeId(path))) {
        this.importPlans.delete(path);
      }
    }
    const upsertNodes: GraphNode[] = [];
    const desired = new Map<string, GraphEdge>();
    for (const [path, plan] of this.importPlans) {
      for (const e of this.importEdgesOf(path, plan, upsertNodes)) {
        desired.set(e.id, e);
      }
    }
    const removeEdgeIds: string[] = [];
    const upsertEdges: GraphEdge[] = [];
    let structural = upsertNodes.length > 0;
    for (const [eid, e] of this.edgeMap) {
      if ((e.kind === 'imports' || e.kind === 'dynamicImport') && !desired.has(eid)) {
        removeEdgeIds.push(eid);
        structural = true;
      }
    }
    for (const [eid, e] of desired) {
      const existing = this.edgeMap.get(eid);
      if (!existing) {
        upsertEdges.push(e);
        structural = true;
      } else if (JSON.stringify(existing.metadata?.names ?? []) !== JSON.stringify(e.metadata?.names ?? [])) {
        upsertEdges.push(e);
      }
    }
    if (upsertNodes.length || upsertEdges.length || removeEdgeIds.length) {
      this.patch({ upsertNodes, upsertEdges, removeEdgeIds });
    }
    return structural;
  }

  private importEdgesOf(path: string, plan: ImportPlan, upsertNodes: GraphNode[]): GraphEdge[] {
    const fid = fileNodeId(path);
    const groups = new Map<string, { kind: 'imports' | 'dynamicImport'; source: string; target: string; names: string[] }>();
    const add = (kind: 'imports' | 'dynamicImport', source: string, target: string, names: string[]) => {
      const key = `${kind}|${source}|${target}`;
      const g = groups.get(key) ?? { kind, source, target, names: [] };
      groups.set(key, g);
      for (const n of names) {
        if (!g.names.includes(n)) {
          g.names.push(n);
        }
      }
    };
    const fileOf = (dep: string): string => {
      const tid = fileNodeId(dep);
      if (!this.nodeMap.has(tid) && !upsertNodes.some((n) => n.id === tid)) {
        upsertNodes.push(
          makeNode(tid, 'File', basename(dep), {
            filePath: dep,
            metadata: { expanded: false, lazy: true, relativePath: toPosix(relative(this.workspaceRoot, dep)) },
          }),
        );
      }
      // Owned by this file: collapsing it (or its folder) removes the target
      // unless something else still visible shows it (collectCollapse).
      this.trackChild(fid, tid);
      return tid;
    };
    const uses = new Map(plan.bindingUses.map((u) => [u.local, u]));
    const deps = new Set(plan.deps);
    const routed = new Set<string>();

    for (const imp of plan.imports) {
      if (imp.kind !== 'static' || !imp.resolvedPath) {
        continue;
      }
      const dep = normalizePath(imp.resolvedPath);
      if (!deps.has(dep)) {
        continue; // e.g. also imported dynamically: drawn as one dynamic edge
      }
      routed.add(dep);
      const depFile = fileOf(dep);
      const bindings = imp.bindings?.length
        ? imp.bindings
        : imp.names.filter((n) => n !== '*').map((n) => ({ local: n, imported: n, typeOnly: false }));
      if (bindings.length === 0) {
        add('imports', fid, depFile, []); // side-effect import
        continue;
      }
      for (const b of bindings) {
        const label = bindingLabel(b, imp.isTypeOnly);
        const typeOnly = imp.isTypeOnly || b.typeOnly === true;
        const target = (typeOnly ? undefined : this.exportedFunctionNode(dep, b.imported)) ?? depFile;
        const use = uses.get(b.local);
        const sources = new Set<string>();
        for (const u of use?.users ?? []) {
          const sid = symbolNodeId(path, u.name, u.kind as NodeKind);
          sources.add(this.nodeMap.has(sid) ? sid : fid);
        }
        if (!use || use.topLevel || sources.size === 0) {
          sources.add(fid);
        }
        for (const source of sources) {
          add('imports', source, target, [label]);
        }
      }
    }
    for (const dep of plan.deps) {
      if (!routed.has(dep)) {
        add('imports', fid, fileOf(dep), plan.importNames.get(dep) ?? []);
      }
    }
    for (const dep of plan.dyn) {
      add('dynamicImport', fid, fileOf(dep), plan.importNames.get(dep) ?? []);
    }
    return [...groups.values()].map((g) => makeEdge(g.kind, g.source, g.target, { names: g.names }));
  }

  /** The function node an opened file exports under `imported` (`default` → its declaration). */
  private exportedFunctionNode(dep: string, imported: string): string | undefined {
    const plan = this.importPlans.get(dep);
    if (!plan || imported === '*') {
      return undefined;
    }
    const exp = plan.exports.find((e) => (imported === 'default' ? e.isDefault : e.name === imported));
    if (exp?.isReExport) {
      return undefined;
    }
    const name = exp?.localName ?? (imported === 'default' ? undefined : imported);
    if (!name) {
      return undefined;
    }
    for (const kind of ['Function', 'Component'] as NodeKind[]) {
      const id = symbolNodeId(dep, name, kind);
      if (this.nodeMap.has(id)) {
        return id;
      }
    }
    return undefined;
  }

  private collectCollapse(rootId: string): { removeNodeIds: string[]; removeEdgeIds: string[] } {
    const candidates = new Set<string>();
    const stack = [...(this.childrenOf.get(rootId) ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === rootId || candidates.has(id)) {
        continue;
      }
      candidates.add(id);
      stack.push(...(this.childrenOf.get(id) ?? []));
    }

    // Mark: candidates reachable from an owner that is not being collapsed.
    const kept = new Set<string>();
    const mark: string[] = [];
    for (const [owner, kids] of this.childrenOf) {
      if (owner === rootId || candidates.has(owner) || !this.nodeMap.has(owner)) {
        continue;
      }
      for (const kid of kids) {
        if (candidates.has(kid)) {
          mark.push(kid);
        }
      }
    }
    while (mark.length) {
      const id = mark.pop()!;
      if (kept.has(id)) {
        continue;
      }
      kept.add(id);
      for (const kid of this.childrenOf.get(id) ?? []) {
        if (candidates.has(kid)) {
          mark.push(kid);
        }
      }
    }

    // Sweep.
    const removed = new Set([...candidates].filter((id) => !kept.has(id)));
    const removeEdgeIds: string[] = [];
    for (const [eid, e] of this.edgeMap) {
      if (e.source === rootId || removed.has(e.source) || removed.has(e.target)) {
        removeEdgeIds.push(eid);
      }
    }
    this.childrenOf.delete(rootId);
    return { removeNodeIds: [...removed], removeEdgeIds };
  }

  private mergeTsconfigs(configs: TsConfigInfo[]): void {
    for (const c of configs) {
      if (!this.tsconfigs.some((t) => t.configPath === c.configPath)) {
        this.tsconfigs.push(c);
      }
    }
  }

  private async ensureTsconfigFor(filePath: string): Promise<void> {
    if (this.tsconfigs.length > 0) {
      // Still try nearest if none covers
      const nearest = findNearestTsConfig(filePath);
      if (nearest) {
        this.mergeTsconfigs([nearest]);
      }
      return;
    }
    const nearest = findNearestTsConfig(filePath);
    if (nearest) {
      this.mergeTsconfigs([nearest]);
    }
  }

  /**
   * Parse result for file expand / live sync. In `functions` mode this is a
   * syntax-only parse (or the prefetch cache when it is already fresh),
   * filtered to functions and components, with no import data.
   */
  private async loadFileView(filePath: string): Promise<{ parsed: FileView; text: string }> {
    // Both modes use the full parse: it resolves imports, so the expanded file
    // stays connected to the files it imports (a barrel, routes or types file
    // has no functions, and without import edges it showed nothing at all).
    // The parse is cached in memory + SQLite, so re-expands are free.
    const { parsed, text } = await this.ensureParsed(filePath);
    const full = this.fileDetail === 'full';
    return {
      text,
      parsed: {
        symbols: full ? parsed.symbols : parsed.symbols.filter((s) => FUNCTION_KINDS.has(s.kind)),
        dependencyPaths: parsed.dependencyPaths,
        dynamicImportPaths: parsed.dynamicImportPaths,
        parseError: parsed.parseError,
        exportNames: full ? parsed.exports.map((e) => e.name) : undefined,
        importCount: full ? parsed.imports.length : undefined,
        importNames: importNamesByPath(parsed.imports),
        imports: parsed.imports,
        exports: parsed.exports,
        bindingUses: parsed.bindingUses ?? [],
      },
    };
  }

  private async ensureParsed(
    filePath: string,
  ): Promise<{ parsed: CachedParse; text: string }> {
    const path = normalizePath(filePath);
    const buf = readFileSync(path);
    const hash = hashContent(buf);
    const mtime = fileMtimeMs(path);
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    this.fileHashes.set(path, hash);

    const fresh = await this.fileCache.getIfFreshAsync(path, hash);
    if (fresh) {
      this.index?.record(path, hash, fresh.declarations, mtime);
      return { parsed: fresh, text };
    }

    await this.ensureTsconfigFor(path);
    const result = await this.pool.parseFile({
      workspaceRoot: this.workspaceRoot,
      file: { absolutePath: path, content: text },
      tsconfigs: this.tsconfigs,
    });
    const cached = await this.storeParse(path, hash, mtime, result);
    return { parsed: cached, text };
  }

  private findLocalSymbolNode(filePath: string, name: string): string | undefined {
    for (const kind of [
      'Function',
      'Component',
      'Class',
      'Interface',
      'Enum',
    ] as NodeKind[]) {
      const id = symbolNodeId(filePath, name, kind);
      if (this.nodeMap.has(id)) {
        return id;
      }
    }
    // Method-style names
    const simple = name.includes('.') ? name.split('.').pop()! : name;
    if (simple !== name) {
      return this.findLocalSymbolNode(filePath, simple);
    }
    return undefined;
  }

  private findSymbolInFile(filePath: string, name: string): string | undefined {
    return this.findLocalSymbolNode(filePath, name);
  }

  private rewireCallsToFile(
    filePath: string,
    symbols: SymbolInfo[],
  ): {
    removeEdgeIds: string[];
    upsertEdges: GraphEdge[];
    upsertNodes: GraphNode[];
  } {
    const fileStubId = fileNodeId(filePath);
    const removeEdgeIds: string[] = [];
    const upsertEdges: GraphEdge[] = [];
    const upsertNodes: GraphNode[] = [];
    const symbolByName = new Map(symbols.map((s) => [s.name, s]));

    for (const [eid, e] of this.edgeMap) {
      if (e.kind !== 'calls' || e.target !== fileStubId) {
        continue;
      }
      const calleeName = e.metadata?.calleeName as string | undefined;
      if (!calleeName) {
        continue;
      }
      const sym = symbolByName.get(calleeName);
      if (!sym) {
        continue;
      }
      const sid = symbolNodeId(filePath, sym.name, sym.kind as NodeKind);
      if (!this.nodeMap.has(sid) && !upsertNodes.some((n) => n.id === sid)) {
        // Will be added by expandFile symbol loop; ensure exists
        upsertNodes.push(
          makeNode(sid, sym.kind as NodeKind, formatSymbolLabel(sym), {
            filePath,
            line: sym.line,
            metadata: {
              expanded: false,
              symbolName: sym.name,
              exported: sym.exported,
            },
          }),
        );
      }
      removeEdgeIds.push(eid);
      const newEdge = makeEdge('calls', e.source, sid, {
        ...e.metadata,
        calleeName,
        rewired: true,
      });
      // Avoid duplicate edge ids colliding — remove old first
      upsertEdges.push(newEdge);
    }

    return { removeEdgeIds, upsertEdges, upsertNodes };
  }
}

type CachedParse = import('../cache/fileCache').CachedFileParse;

function makeSymbolNode(filePath: string, sym: SymbolInfo): GraphNode {
  return makeNode(
    symbolNodeId(filePath, sym.name, sym.kind as NodeKind),
    sym.kind as NodeKind,
    formatSymbolLabel(sym),
    {
      filePath,
      line: sym.line,
      metadata: {
        expanded: false,
        symbolName: sym.name,
        exported: sym.exported,
      },
    },
  );
}

/** Hash of a symbol's source text; differs when its body is edited. */
export function symbolBodyHash(text: string, sym: SymbolInfo): string {
  const start = Math.max(0, Math.min(sym.start ?? 0, text.length));
  const end = Math.max(start, Math.min(sym.end ?? text.length, text.length));
  return hashContent(`${sym.kind}|${sym.exported}|${text.slice(start, end)}`);
}

function pathDepth(p: string): number {
  return p.split('/').length;
}

/** File-node metadata from a parse; import/export counts only when known. */
function fileDetailMetadata(view: FileView): Record<string, unknown> {
  const meta: Record<string, unknown> = { parseError: view.parseError };
  // Say so on the node, so an expand that adds nothing doesn't look broken.
  meta.emptyNote =
    !view.parseError &&
    view.symbols.length === 0 &&
    view.dependencyPaths.length === 0 &&
    view.dynamicImportPaths.length === 0
      ? 'no functions or imports'
      : undefined;
  if (view.exportNames) {
    meta.exportNames = view.exportNames;
  }
  if (view.importCount !== undefined) {
    meta.importCount = view.importCount;
  }
  return meta;
}

function formatSymbolLabel(sym: SymbolInfo): string {
  if (sym.kind === 'Function' || sym.kind === 'Component') {
    return `${sym.name}()`;
  }
  return sym.name;
}

function importPlanOf(view: FileView): ImportPlan {
  return {
    deps: view.dependencyPaths,
    dyn: view.dynamicImportPaths,
    imports: view.imports ?? [],
    exports: view.exports ?? [],
    bindingUses: view.bindingUses ?? [],
    importNames: view.importNames ?? new Map(),
  };
}
