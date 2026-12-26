import type { GitFileStatus } from '../../shared/liveChanges';

/**
 * File summaries: what the "Summarize" command shows for one file. Built
 * without any model, by reading the file's structure (see docs/05 § summary).
 */

export type SummaryKind =
  | 'package-json'
  | 'markdown'
  | 'code'
  | 'tsconfig'
  | 'json'
  | 'env'
  | 'dockerfile'
  | 'yaml'
  | 'text'
  | 'unsupported';

export interface SummaryFact {
  label: string;
  value: string;
}

export interface SummaryItem {
  label: string;
  /** One line of explanation under the label. */
  detail?: string;
  /** Short tag shown beside the label (a version, "exported", "package"). */
  badge?: string;
  /** 1-based line in the file; the panel jumps there on click. */
  line?: number;
  /** Nesting depth for outlines (1 = top). */
  level?: number;
  /** What a function does, read from its body (calls, state, network, …); no model. */
  does?: string;
}

/** One declaration to summarize: qualified name (`UserService.load`) and, to pick between duplicates, its line. */
export interface SummarySymbol {
  name: string;
  line?: number;
}

/** Git change of the summarized file (from GitStatusService.fileChanges). */
export interface FileChanges {
  status: GitFileStatus;
  /** Changed line ranges in the current text, 1-based inclusive (modified files). */
  changedLines?: Array<[number, number]>;
  /** The file at HEAD (modified / renamed files), to tell new functions from changed ones. */
  oldText?: string;
}

export type SummaryBlock =
  | { type: 'text'; text: string }
  | { type: 'facts'; facts: SummaryFact[] }
  | { type: 'list'; items: SummaryItem[]; truncated?: number };

export interface SummarySection {
  title: string;
  blocks: SummaryBlock[];
}

export interface FileSummary {
  /** Base name of the file. */
  fileName: string;
  kind: SummaryKind;
  title: string;
  /** One or two sentences: what this file is. */
  headline: string;
  sections: SummarySection[];
  /** Problems met while summarizing (invalid JSON, file too large...). */
  notes: string[];
}
