import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { FileChanges, FileSummary, SummarySymbol } from './types';
import { detectSummaryKind, summarizeText } from './summarize';
import { listDependencyNames } from './packageJson';
import { clip, emptySummary, isPlainObject } from './util';

/** Files above this are not summarized (keeps the extension host responsive). */
export const MAX_SUMMARY_BYTES = 2 * 1024 * 1024;
/** Most dependency descriptions looked up for one package.json. */
const MAX_LOOKUPS = 500;
/** An installed package.json bigger than this is skipped. */
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_WALK_LEVELS = 12;
const LOOKUP_CONCURRENCY = 16;

/**
 * Reads files. The extension passes one backed by vscode.workspace.fs; tests
 * and tools use nodeFileReader. Methods resolve `undefined` instead of throwing.
 */
export interface FileReader {
  readFile(path: string): Promise<Uint8Array | undefined>;
  /** Size of a regular file; undefined when missing or not a file. */
  size(path: string): Promise<number | undefined>;
  /** Optional: lets the lookup skip folders without node_modules. */
  isDirectory?(path: string): Promise<boolean>;
}

export const nodeFileReader: FileReader = {
  async readFile(path) {
    try {
      return await readFile(path);
    } catch {
      return undefined;
    }
  },
  async size(path) {
    try {
      const st = await stat(path);
      return st.isFile() ? st.size : undefined;
    } catch {
      return undefined;
    }
  },
  async isDirectory(path) {
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  },
};

export interface SummarizeFileOptions {
  /** Current editor text (may hold unsaved edits); read from disk when absent. */
  text?: string;
  /** Package lookups never leave this folder. Without it they stay in the file's folder. */
  workspaceRoot?: string;
  /** Git change of the file (GitStatusService.fileChanges): adds "What changed". */
  changes?: FileChanges;
  /** Code files: summarize only this declaration. */
  symbol?: SummarySymbol;
}

/** True when `path` is `root` or lies under it (no `..` escape). */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      await fn(items[next++]);
    }
  });
  await Promise.all(workers);
}

export class FileSummaryService {
  constructor(private readonly reader: FileReader) {}

  async summarize(filePath: string, options: SummarizeFileOptions = {}): Promise<FileSummary> {
    const tooLarge = (bytes: number) =>
      emptySummary(filePath, 'unsupported', 'This file is too large to summarize.', [
        `File is too large (${(bytes / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_SUMMARY_BYTES / 1024 / 1024} MB).`,
      ]);
    const unreadable = () => emptySummary(filePath, 'unsupported', 'This file could not be read.', ['Could not read the file.']);

    let text = options.text;
    if (text !== undefined) {
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > MAX_SUMMARY_BYTES) {
        return tooLarge(bytes);
      }
    } else {
      const size = await this.reader.size(filePath);
      if (size === undefined) {
        return unreadable();
      }
      if (size > MAX_SUMMARY_BYTES) {
        return tooLarge(size);
      }
      const bytes = await this.reader.readFile(filePath);
      if (!bytes) {
        return unreadable();
      }
      if (bytes.length > MAX_SUMMARY_BYTES) {
        return tooLarge(bytes.length);
      }
      if (looksBinary(bytes)) {
        return emptySummary(filePath, 'unsupported', 'This looks like a binary file, so there is no text to summarize.', [
          'Binary file (it contains NUL bytes).',
        ]);
      }
      text = new TextDecoder('utf-8').decode(bytes);
    }

    if (detectSummaryKind(filePath) === 'package-json') {
      const descriptions = await this.installedDescriptions(filePath, text, options.workspaceRoot);
      return summarizeText(filePath, text, { descriptions, changes: options.changes });
    }
    return summarizeText(filePath, text, { changes: options.changes, symbol: options.symbol });
  }

  /**
   * `description` of each dependency, from the nearest node_modules/<name>/package.json
   * between the manifest's folder and the workspace root (as Node resolves them).
   */
  private async installedDescriptions(filePath: string, text: string, workspaceRoot?: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const names = listDependencyNames(text).slice(0, MAX_LOOKUPS);
    if (!names.length) {
      return out;
    }
    const start = resolve(dirname(filePath));
    const root = workspaceRoot && isInside(resolve(workspaceRoot), start) ? resolve(workspaceRoot) : start;

    const candidates: string[] = [];
    for (let dir = start, level = 0; level < MAX_WALK_LEVELS; level++) {
      candidates.push(join(dir, 'node_modules'));
      const parent = dirname(dir);
      if (dir === root || parent === dir || !isInside(root, parent)) {
        break;
      }
      dir = parent;
    }
    const moduleDirs: string[] = [];
    for (const dir of candidates) {
      if (!this.reader.isDirectory || (await this.reader.isDirectory(dir))) {
        moduleDirs.push(dir);
      }
    }
    if (!moduleDirs.length) {
      return out;
    }

    await mapLimit(names, LOOKUP_CONCURRENCY, async (name) => {
      for (const nm of moduleDirs) {
        const manifest = join(nm, name, 'package.json');
        if (!isInside(nm, manifest)) {
          return;
        }
        const size = await this.reader.size(manifest);
        if (size === undefined) {
          continue;
        }
        if (size > MAX_MANIFEST_BYTES) {
          return;
        }
        const bytes = await this.reader.readFile(manifest);
        if (!bytes) {
          return;
        }
        try {
          const pkg: unknown = JSON.parse(new TextDecoder('utf-8').decode(bytes));
          const d = isPlainObject(pkg) ? pkg.description : undefined;
          if (typeof d === 'string' && d.trim()) {
            out.set(name, clip(d, 300));
          }
        } catch {
          // A broken installed manifest just has no description.
        }
        return; // nearest copy wins, as in Node's resolution
      }
    });
    return out;
  }
}

