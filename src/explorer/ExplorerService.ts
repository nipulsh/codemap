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
import type { WorkerPool } from '../parser/workerPool';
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
import type { SymbolInfo } from '../parser/types';

export type ExplorerEmit = {
  full?: GraphSnapshot;
  patch?: GraphPatch;
  progress?: { message: string; percent?: number };
  error?: { message: string; scope: string };
  /** Live-update marks for one processed FS batch (emitted after its patch). */
  changes?: LiveChanges;
};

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
}

/** What a file expand / live sync needs from a parse, in either detail mode. */
interface FileView {
  symbols: SymbolInfo[];
  dependencyPaths: string[];
  dynamicImportPaths: string[];
  parseError?: string;
  /** Only in `full` mode. */
  exportNames?: string[];
  importCount?: number;
}

const FUNCTION_KINDS: ReadonlySet<string> = new Set(['Function', 'Component']);

/**
 * Orchestrates lazy folder/file/function expansion with multi-layer caches.
 */
export class ExplorerService {
  private readonly folderCache = new FolderCache();
  private readonly fileCache: FileCache;
  private readonly fileDetail: FileDetail;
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
  }

  async bootstrap(workspaceRoot: string): Promise<void> {
    await this.clearState();
    this.workspaceRoot = normalizePath(workspaceRoot);
    this.prefetch = new BackgroundPrefetch(
      this.pool,
      this.fileCache,
      () => this.tsconfigs,
      this.workspaceRoot,
    );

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
      await this.expandFile(file);
    }
    for (const fnId of expandedFunctions) {
      await this.expandFunction(fnId);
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
    const removeNodeIds: string[] = [];
    const removeEdgeIds: string[] = [];

    this.collectDescendants(parentId, removeNodeIds, removeEdgeIds, false);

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
  }

  async expandFile(path: string): Promise<void> {
    const filePath = normalizePath(path);
    if (!isSourceFile(basename(filePath))) {
      // Non-source: nothing to expand
      return;
    }

    const fid = fileNodeId(filePath);
    this.emit({
      progress: { message: `Parsing ${basename(filePath)}…` },
    });

    const { parsed, text } = await this.loadFileView(filePath);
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

    // Import edges to file nodes (stubs if not present)
    for (const dep of parsed.dependencyPaths) {
      const tid = fileNodeId(dep);
      if (!this.nodeMap.has(tid) && !upsertNodes.some((n) => n.id === tid)) {
        upsertNodes.push(
          makeNode(tid, 'File', basename(dep), {
            filePath: dep,
            metadata: {
              expanded: false,
              lazy: true,
              relativePath: toPosix(relative(this.workspaceRoot, dep)),
            },
          }),
        );
      }
      upsertEdges.push(makeEdge('imports', fid, tid));
    }

    for (const dep of parsed.dynamicImportPaths) {
      const tid = fileNodeId(dep);
      if (!this.nodeMap.has(tid) && !upsertNodes.some((n) => n.id === tid)) {
        upsertNodes.push(
          makeNode(tid, 'File', basename(dep), {
            filePath: dep,
            metadata: {
              expanded: false,
              lazy: true,
              relativePath: toPosix(relative(this.workspaceRoot, dep)),
            },
          }),
        );
      }
      upsertEdges.push(makeEdge('dynamicImport', fid, tid));
    }

    // Rewire call edges that targeted this file stub to concrete symbols
    const rewire = this.rewireCallsToFile(filePath, parsed.symbols);
    removeEdgeIds.push(...rewire.removeEdgeIds);
    upsertEdges.push(...rewire.upsertEdges);
    upsertNodes.push(...rewire.upsertNodes);

    this.expandedFiles.add(filePath);
    this.patch({ upsertNodes, upsertEdges, removeEdgeIds });
    this.emit({ progress: { message: '', percent: 100 } });
  }

  async collapseFile(path: string): Promise<void> {
    const filePath = normalizePath(path);
    const fid = fileNodeId(filePath);
    const removeNodeIds: string[] = [];
    const removeEdgeIds: string[] = [];

    this.collectDescendants(fid, removeNodeIds, removeEdgeIds, false);

    this.expandedFiles.delete(filePath);
    for (const id of removeNodeIds) {
      this.expandedFunctions.delete(id);
    }

    // Also remove import edges from this file (keep stub targets)
    for (const [eid, e] of this.edgeMap) {
      if (
        e.source === fid &&
        (e.kind === 'imports' || e.kind === 'dynamicImport' || e.kind === 'contains')
      ) {
        removeEdgeIds.push(eid);
      }
    }

    const fileNode = this.nodeMap.get(fid);
    const upsertNodes: GraphNode[] = fileNode
      ? [
          {
            ...fileNode,
            metadata: { ...fileNode.metadata, expanded: false },
          },
        ]
      : [];

    this.patch({ removeNodeIds, removeEdgeIds, upsertNodes });
  }

  async expandFunction(nodeId: string): Promise<void> {
    const node = this.nodeMap.get(nodeId);
    if (!node || !node.filePath) {
      return;
    }

    const filePath = normalizePath(node.filePath);
    const functionName =
      (node.metadata?.symbolName as string | undefined) ?? node.label.replace(/\(\)$/, '');

    this.emit({
      progress: { message: `Resolving calls in ${functionName}…` },
    });

    let cached = this.functionCache.get(nodeId);
    if (!cached) {
      await this.ensureTsconfigFor(filePath);
      const result = await this.pool.resolveCalls({
        workspaceRoot: this.workspaceRoot,
        filePath,
        functionName,
        tsconfigs: this.tsconfigs,
      });
      cached = {
        nodeId,
        filePath,
        functionName,
        callees: result.callees,
      };
      this.functionCache.set(cached);
    }

    const upsertNodes: GraphNode[] = [
      {
        ...node,
        metadata: { ...node.metadata, expanded: true },
      },
    ];
    const upsertEdges: GraphEdge[] = [];

    for (const callee of cached.callees) {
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

      if (callee.targetFile) {
        const targetPath = normalizePath(callee.targetFile);
        const targetExpanded = this.expandedFiles.has(targetPath);
        const targetSymId = this.findSymbolInFile(targetPath, callee.name);

        if (targetExpanded && targetSymId) {
          upsertEdges.push(
            makeEdge('calls', nodeId, targetSymId, {
              calleeName: callee.name,
              async: callee.async,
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
    this.emit({ progress: { message: '' } });
  }

  async collapseFunction(nodeId: string): Promise<void> {
    const removeEdgeIds: string[] = [];
    for (const [eid, e] of this.edgeMap) {
      if (e.kind === 'calls' && e.source === nodeId) {
        removeEdgeIds.push(eid);
      }
    }
    this.expandedFunctions.delete(nodeId);
    const node = this.nodeMap.get(nodeId);
    const upsertNodes: GraphNode[] = node
      ? [{ ...node, metadata: { ...node.metadata, expanded: false } }]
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
      await this.expandFile(path);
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

    // ── import edges
    const desiredImports = new Map<string, GraphEdge>();
    const stubFor = (dep: string) => {
      const tid = fileNodeId(dep);
      if (!this.nodeMap.has(tid) && !upsertNodes.some((n) => n.id === tid)) {
        upsertNodes.push(
          makeNode(tid, 'File', basename(dep), {
            filePath: dep,
            metadata: {
              expanded: false,
              lazy: true,
              relativePath: toPosix(relative(this.workspaceRoot, dep)),
            },
          }),
        );
      }
      return tid;
    };
    for (const dep of parsed.dependencyPaths) {
      const e = makeEdge('imports', fid, stubFor(dep));
      desiredImports.set(e.id, e);
    }
    for (const dep of parsed.dynamicImportPaths) {
      const e = makeEdge('dynamicImport', fid, stubFor(dep));
      desiredImports.set(e.id, e);
    }
    for (const [eid, e] of this.edgeMap) {
      if (
        e.source === fid &&
        (e.kind === 'imports' || e.kind === 'dynamicImport') &&
        !desiredImports.has(eid)
      ) {
        removeEdgeIds.push(eid);
        changed = true;
      }
    }
    for (const [eid, e] of desiredImports) {
      if (!this.edgeMap.has(eid)) {
        upsertEdges.push(e);
        changed = true;
      }
    }

    const rewire = this.rewireCallsToFile(filePath, parsed.symbols);
    removeEdgeIds.push(...rewire.removeEdgeIds);
    upsertEdges.push(...rewire.upsertEdges);
    upsertNodes.push(...rewire.upsertNodes);

    this.patch({ upsertNodes, upsertEdges, removeEdgeIds });

    for (const sid of refreshCalls) {
      await this.collapseFunction(sid);
      await this.expandFunction(sid);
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

  // ─── internals ─────────────────────────────────────────────

  private async clearState(): Promise<void> {
    this.nodeMap.clear();
    this.edgeMap.clear();
    this.expandedFolders.clear();
    this.expandedFiles.clear();
    this.expandedFunctions.clear();
    this.childrenOf.clear();
    this.fileHashes.clear();
    this.symbolHashes.clear();
    this.folderCache.clear();
    await this.fileCache.clearAsync();
    this.functionCache.clear();
    this.tsconfigs = [];
    this.prefetch?.cancel();
    this.prefetch = undefined;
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

  private collectDescendants(
    parentId: string,
    removeNodeIds: string[],
    removeEdgeIds: string[],
    includeParent: boolean,
  ): void {
    const kids = this.childrenOf.get(parentId);
    if (!kids) {
      if (includeParent) {
        removeNodeIds.push(parentId);
      }
      return;
    }

    for (const childId of [...kids]) {
      this.collectDescendants(childId, removeNodeIds, removeEdgeIds, true);
      removeNodeIds.push(childId);
    }
    this.childrenOf.delete(parentId);

    for (const [eid, e] of this.edgeMap) {
      if (e.source === parentId || removeNodeIds.includes(e.target) || removeNodeIds.includes(e.source)) {
        if (e.source === parentId || removeNodeIds.includes(e.source) || removeNodeIds.includes(e.target)) {
          removeEdgeIds.push(eid);
        }
      }
    }

    if (includeParent) {
      removeNodeIds.push(parentId);
    }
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
    if (this.fileDetail === 'full') {
      const { parsed, text } = await this.ensureParsed(filePath);
      return {
        text,
        parsed: {
          symbols: parsed.symbols,
          dependencyPaths: parsed.dependencyPaths,
          dynamicImportPaths: parsed.dynamicImportPaths,
          parseError: parsed.parseError,
          exportNames: parsed.exports.map((e) => e.name),
          importCount: parsed.imports.length,
        },
      };
    }

    const path = normalizePath(filePath);
    const buf = readFileSync(path);
    const hash = hashContent(buf);
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    this.fileHashes.set(path, hash);

    const fresh = await this.fileCache.getIfFreshAsync(path, hash);
    const result = fresh
      ? { symbols: fresh.symbols, error: fresh.parseError }
      : await this.pool.parseSymbols({ file: { absolutePath: path, content: text } });

    return {
      text,
      parsed: {
        symbols: result.symbols.filter((s) => FUNCTION_KINDS.has(s.kind)),
        dependencyPaths: [],
        dynamicImportPaths: [],
        parseError: result.error,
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
      return { parsed: fresh, text };
    }

    await this.ensureTsconfigFor(path);
    const result = await this.pool.parseFile({
      workspaceRoot: this.workspaceRoot,
      file: { absolutePath: path, content: text },
      tsconfigs: this.tsconfigs,
    });

    const cached: CachedParse = {
      absolutePath: path,
      relativePath: toPosix(relative(this.workspaceRoot, path)),
      contentHash: hash,
      mtimeMs: mtime,
      imports: result.imports,
      exports: result.exports,
      symbols: result.symbols ?? [],
      dependencyPaths: result.dependencyPaths,
      dynamicImportPaths: result.dynamicImportPaths,
      parseError: result.error,
    };
    await this.fileCache.setAsync(cached);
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
