import type { Declaration } from './extractDeclarations';
import type { BindingUse } from './bindingUses';

export interface ImportSpec {
  /** Resolved absolute path of the imported module (if resolvable) */
  resolvedPath?: string;
  /** Raw module specifier from source */
  specifier: string;
  kind: 'static' | 'dynamic';
  isTypeOnly: boolean;
  names: string[];
  /** Local name → name in the imported module (`import { a as b }` → b → a; default → 'default'; namespace → '*'). */
  bindings?: Array<{ local: string; imported: string; typeOnly?: boolean }>;
}

export interface ExportSpec {
  name: string;
  isReExport: boolean;
  /** For re-exports: resolved absolute path of the source module */
  fromPath?: string;
  fromSpecifier?: string;
  isTypeOnly: boolean;
  /** Local exports: the declaration's name in this file (`export { a as b }` → `a`). */
  localName?: string;
  /** Re-exports: the name in `fromPath` (`export { x as y } from` → `x`). */
  sourceName?: string;
  /** `export * as ns from '…'`. */
  namespace?: boolean;
  /** This is the module's default export. */
  isDefault?: boolean;
}

export type SymbolKind =
  | 'Function'
  | 'Class'
  | 'Interface'
  | 'Enum'
  | 'Component';

export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  line: number;
  exported: boolean;
  /** Start/end offsets for call extraction scoping */
  start: number;
  end: number;
}

export interface CalleeRef {
  /** Identifier or property name of the callee */
  name: string;
  /** Absolute path if resolved via import binding */
  targetFile?: string;
  /** Name as exported by `targetFile` ('default' for default imports). */
  importedName?: string;
  /** True when callee is a top-level symbol in the same file */
  local: boolean;
  /** Call expression uses await / returns Promise-ish (heuristic) */
  async?: boolean;
  line?: number;
  /** How it is used when not a plain call: rendered as `<Name />`, or `new Name()`. */
  via?: 'jsx' | 'new';
  /** Module specifier the name was imported from (`'react'`, `'./Banner'`). */
  module?: string;
}

export interface FileParseResult {
  filePath: string;
  imports: ImportSpec[];
  exports: ExportSpec[];
  symbols: SymbolInfo[];
  /** After barrel resolution: module paths this file effectively depends on */
  dependencyPaths: string[];
  /** Dynamic import resolved paths */
  dynamicImportPaths: string[];
  /** Everything declared in the file, for the symbol index. */
  declarations?: Declaration[];
  /** Which symbols use each imported binding (function-first import edges). */
  bindingUses?: BindingUse[];
  error?: string;
}

export interface ResolveCallsResult {
  filePath: string;
  functionName: string;
  callees: CalleeRef[];
  error?: string;
}

export interface ParseRequest {
  type: 'parseFiles';
  id: string;
  workspaceRoot: string;
  files: Array<{
    absolutePath: string;
    content?: string;
  }>;
  tsconfigs: Array<{
    configPath: string;
    baseDir: string;
  }>;
}

export interface ParseFileRequest {
  type: 'parseFile';
  id: string;
  workspaceRoot: string;
  file: {
    absolutePath: string;
    content?: string;
  };
  tsconfigs: Array<{
    configPath: string;
    baseDir: string;
  }>;
}

export interface ResolveCallsRequest {
  type: 'resolveCalls';
  id: string;
  workspaceRoot: string;
  filePath: string;
  functionName: string;
  content?: string;
  tsconfigs: Array<{
    configPath: string;
    baseDir: string;
  }>;
}

export interface ParseSymbolsRequest {
  type: 'parseSymbols';
  id: string;
  file: {
    absolutePath: string;
    content?: string;
  };
}

export interface ParseSymbolsResult {
  filePath: string;
  symbols: SymbolInfo[];
  declarations?: Declaration[];
  error?: string;
}

export interface ParseSymbolsResponse {
  type: 'parseSymbolsResult';
  id: string;
  result: ParseSymbolsResult;
}

export interface ParseResponse {
  type: 'parseResult';
  id: string;
  results: FileParseResult[];
}

export interface ResolveCallsResponse {
  type: 'resolveCallsResult';
  id: string;
  result: ResolveCallsResult;
}

export interface ParseErrorResponse {
  type: 'error';
  id: string;
  message: string;
}

export type WorkerInbound =
  | ParseRequest
  | ParseFileRequest
  | ParseSymbolsRequest
  | ResolveCallsRequest;
/** Posted once by a worker after its modules (TypeScript) are loaded. */
export interface WorkerReadyMessage {
  type: 'ready';
}

export type WorkerOutbound =
  | WorkerReadyMessage
  | ParseResponse
  | ParseSymbolsResponse
  | ResolveCallsResponse
  | ParseErrorResponse;
