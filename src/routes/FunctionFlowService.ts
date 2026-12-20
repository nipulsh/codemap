import type { SourceFileInfo } from '../analysis/types';
import type { SourceTextReader } from '../analysis/SourceTextCache';
import type { TsConfigInfo } from '../scanner/types';
import { normalizePath } from '../utils/path';
import type { FunctionCatalogEntryWire } from '../../shared/routeTrace';
import { relativeToRoot } from '../../shared/functionFlow';
import {
  CallChainAnalyzer,
  createCallChainContext,
  type CallChainContext,
} from './CallChainAnalyzer';
import type { StaticFunctionTrace } from './types';

export interface FunctionFlowInputs {
  workspaceRoot: string;
  files: SourceFileInfo[];
  tsconfigs: TsConfigInfo[];
  textReader?: SourceTextReader;
}

export interface FunctionFlowRequest {
  filePath: string;
  functionName: string;
  maxDepth?: number;
}

const CATALOG_KINDS: ReadonlySet<string> = new Set(['Function', 'Component', 'Class']);

/**
 * Host side of the route tracer's "by function" mode: the function list for
 * the sidebar, and on-demand static traces from any listed function.
 *
 * Built from one workspace analysis. The call-chain context (and the ASTs it
 * caches) is created on the first trace and reused until this service is
 * dropped; build a new service when the analysis is refreshed.
 */
export class FunctionFlowService {
  private ctx: CallChainContext | undefined;
  private catalogCache: FunctionCatalogEntryWire[] | undefined;
  private definitionLines: Map<string, number> | undefined;
  private readonly analyzer = new CallChainAnalyzer();
  /** Diagnostics for tests: how many call-chain contexts were built. */
  contextsCreated = 0;

  constructor(private readonly inputs: FunctionFlowInputs) {}

  catalog(): FunctionCatalogEntryWire[] {
    if (this.catalogCache) {
      return this.catalogCache;
    }
    const entries: FunctionCatalogEntryWire[] = [];
    const seen = new Set<string>();
    for (const file of this.inputs.files) {
      const filePath = normalizePath(file.absolutePath);
      for (const sym of file.symbols) {
        if (!CATALOG_KINDS.has(sym.kind)) {
          continue;
        }
        const key = `${filePath}#${sym.name}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        entries.push({
          key,
          name: sym.name,
          filePath,
          relativePath: relativeToRoot(filePath, this.inputs.workspaceRoot),
          line: sym.line,
          kind: sym.kind,
        });
      }
      for (const m of file.methods ?? []) {
        const key = `${filePath}#${m.name}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        entries.push({
          key,
          name: m.name,
          filePath,
          relativePath: relativeToRoot(filePath, this.inputs.workspaceRoot),
          line: m.line,
          kind: 'Method',
        });
      }
    }
    entries.sort(
      (a, b) =>
        `${a.name}\0${a.relativePath}`.localeCompare(`${b.name}\0${b.relativePath}`),
    );
    this.catalogCache = entries;
    return entries;
  }

  trace(request: FunctionFlowRequest): StaticFunctionTrace {
    if (!this.ctx) {
      this.ctx = createCallChainContext(
        this.inputs.workspaceRoot,
        this.inputs.files,
        this.inputs.tsconfigs,
        this.inputs.textReader,
      );
      this.contextsCreated += 1;
    }
    const trace = this.analyzer.analyzeFunction(
      { filePath: request.filePath, functionName: request.functionName },
      this.ctx,
      { maxDepth: request.maxDepth },
    );
    return this.withDefinitionLines(trace);
  }

  /**
   * The analyzer stores the call-site line (a line in the caller) on resolved
   * nodes, next to the callee's file. The flow view shows "file:line" and
   * opens that location, so point resolved nodes at their definition instead.
   * Call-site lines stay available on the edges.
   */
  private withDefinitionLines(trace: StaticFunctionTrace): StaticFunctionTrace {
    if (!this.definitionLines) {
      this.definitionLines = new Map();
      for (const file of this.inputs.files) {
        const filePath = normalizePath(file.absolutePath);
        for (const sym of [...file.symbols, ...(file.methods ?? [])]) {
          const key = `${filePath}#${sym.name}`;
          if (!this.definitionLines.has(key)) {
            this.definitionLines.set(key, sym.line);
          }
        }
      }
    }
    const lines = this.definitionLines;
    const fix = <T extends StaticFunctionTrace['nodes'][number]>(n: T): T => {
      if (n.resolution !== 'resolved') {
        return n;
      }
      const line = lines.get(`${n.filePath}#${n.functionName}`);
      return line === undefined || line === n.line ? n : { ...n, line };
    };
    return {
      ...trace,
      entry: trace.entry ? fix(trace.entry) : undefined,
      nodes: trace.nodes.map(fix),
    };
  }
}
