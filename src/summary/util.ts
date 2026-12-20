import type { FileSummary, SummaryFact, SummaryItem, SummaryKind, SummarySection } from './types';

/** Longest list shown in one section; the rest is counted as "N more". */
export const MAX_LIST_ITEMS = 200;

export function baseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] ?? filePath;
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

export function listSection(title: string, items: SummaryItem[], max = MAX_LIST_ITEMS): SummarySection {
  const shown = items.slice(0, max);
  const truncated = items.length - shown.length;
  return { title, blocks: [{ type: 'list', items: shown, ...(truncated > 0 ? { truncated } : {}) }] };
}

export function factsSection(title: string, facts: SummaryFact[]): SummarySection {
  return { title, blocks: [{ type: 'facts', facts }] };
}

export function textSection(title: string, paragraphs: string[]): SummarySection {
  return { title, blocks: paragraphs.map((text) => ({ type: 'text' as const, text })) };
}

/** Facts with an empty value are dropped. */
export function fact(label: string, value: string | undefined): SummaryFact[] {
  return value === undefined || value === '' ? [] : [{ label, value }];
}

export function emptySummary(filePath: string, kind: SummaryKind, headline: string, notes: string[] = []): FileSummary {
  const fileName = baseName(filePath);
  return { fileName, kind, title: fileName, headline, sections: [], notes };
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Own string-keyed entries; safe for "__proto__" keys from JSON.parse. */
export function entriesOf(v: unknown): Array<[string, unknown]> {
  return isPlainObject(v) ? Object.entries(v) : [];
}

export function lineCount(text: string): number {
  if (text === '') {
    return 0;
  }
  const n = text.split(/\r\n|\r|\n/).length;
  return /(\r\n|\r|\n)$/.test(text) ? n - 1 : n;
}

export function wordCount(text: string): number {
  const m = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu);
  return m ? m.length : 0;
}

export function shapeOf(v: unknown): string {
  if (v === null) {
    return 'null';
  }
  if (Array.isArray(v)) {
    return `array (${plural(v.length, 'item')})`;
  }
  if (typeof v === 'object') {
    return `object (${plural(Object.keys(v).length, 'key')})`;
  }
  return typeof v;
}
