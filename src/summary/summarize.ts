import type { FileChanges, FileSummary, SummaryKind, SummarySymbol } from './types';
import { summarizePackageJson, type PackageJsonOptions } from './packageJson';
import { summarizeMarkdown } from './markdown';
import { changeTexts, summarizeCode } from './code';
import { summarizeDockerfile, summarizeEnv, summarizeJson, summarizePlainText, summarizeTsconfig, summarizeYaml } from './configFiles';
import { baseName, clip, emptySummary } from './util';

export type SummarizeOptions = PackageJsonOptions & {
  /** Git change of the file: a "What changed" section first. */
  changes?: FileChanges;
  /** Code files: summarize this one function / component / class / method. */
  symbol?: SummarySymbol;
};

/** Validate a symbol argument (the summarize command also gets Explorer multi-select arrays here). */
export function parseSummarySymbol(raw: unknown): SummarySymbol | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const { name, line } = raw as { name?: unknown; line?: unknown };
  if (typeof name !== 'string' || name.length === 0 || name.length > 512) {
    return undefined;
  }
  if (line === undefined) {
    return { name };
  }
  return typeof line === 'number' && Number.isInteger(line) && line > 0 ? { name, line } : undefined;
}

/** Which summarizer handles a file, by its name alone. */
export function detectSummaryKind(filePath: string): Exclude<SummaryKind, 'unsupported'> {
  const name = baseName(filePath).toLowerCase();
  if (name === 'package.json') {
    return 'package-json';
  }
  if (/\.(md|markdown|mdx|mdown|mkd)$/.test(name)) {
    return 'markdown';
  }
  if (/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(name)) {
    return 'code';
  }
  if (/^[tj]sconfig(\..+)?\.json$/.test(name)) {
    return 'tsconfig';
  }
  // key=value files that usually hold credentials: names only.
  if (/^\.env(\..+)?$/.test(name) || name.endsWith('.env') || /^\.(envrc|npmrc|yarnrc|pypirc|flaskenv)$/.test(name)) {
    return 'env';
  }
  if (name === 'dockerfile' || name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) {
    return 'dockerfile';
  }
  if (/\.ya?ml$/.test(name)) {
    return 'yaml';
  }
  if (/\.jsonc?$/.test(name)) {
    return 'json';
  }
  return 'text';
}

/** Summarize file text. Never throws: a summarizer bug becomes a note. */
export function summarizeText(filePath: string, text: string, options: SummarizeOptions = {}): FileSummary {
  const summary = summarizeByKind(filePath, text, options);
  const { changes } = options;
  if (changes && summary.kind !== 'code' && summary.kind !== 'unsupported') {
    // Code files list changed functions; other files say what kind of change and where.
    summary.sections.unshift({ title: 'What changed', blocks: changeTexts(changes).map((t) => ({ type: 'text', text: t })) });
  }
  return summary;
}

function summarizeByKind(filePath: string, text: string, options: SummarizeOptions): FileSummary {
  const kind = detectSummaryKind(filePath);
  try {
    switch (kind) {
      case 'package-json':
        return summarizePackageJson(text, filePath, options);
      case 'markdown':
        return summarizeMarkdown(text, filePath);
      case 'code':
        return summarizeCode(text, filePath, { changes: options.changes, symbol: options.symbol });
      case 'tsconfig':
        return summarizeTsconfig(text, filePath);
      case 'env':
        return summarizeEnv(text, filePath);
      case 'dockerfile':
        return summarizeDockerfile(text, filePath);
      case 'yaml':
        return summarizeYaml(text, filePath);
      case 'json':
        return summarizeJson(text, filePath);
      default:
        return summarizePlainText(text, filePath);
    }
  } catch (err) {
    return emptySummary(filePath, kind, 'This file could not be summarized.', [
      `Summarizer error: ${err instanceof Error ? clip(err.message, 200) : 'unknown'}`,
    ]);
  }
}
