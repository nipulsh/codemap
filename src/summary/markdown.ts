import type { FileSummary, SummaryFact, SummaryItem } from './types';
import { topSentences, splitSentences } from './extractive';
import { redactSecrets } from './secrets';
import { baseName, clip, emptySummary, fact, factsSection, listSection, plural, stripBom, textSection, wordCount } from './util';

interface Heading {
  text: string;
  level: number;
  line: number;
}

interface CodeBlock {
  lang: string;
  lines: string[];
}

/** HTML tags stripped from prose; other `<words>` are kept (often placeholders like `<name>`). */
const HTML_TAGS =
  'a|abbr|b|br|center|code|details|div|em|font|h[1-6]|hr|i|img|kbd|li|ol|p|picture|pre|small|source|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul|video';
const HTML_TAG_RE = new RegExp(`</?(?:${HTML_TAGS})(?:\\s[^>]*)?/?>`, 'gi');

const MAX_LINE = 5_000;

const SHELL_LANGS = new Set(['', 'sh', 'bash', 'shell', 'zsh', 'console', 'terminal', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat']);
const CLI_RE =
  /^(npm|npx|yarn|pnpm|bun|bunx|node|deno|pip3?|python3?|uv|poetry|git|gh|docker|docker-compose|podman|kubectl|helm|make|cargo|go|brew|apt|apt-get|curl|wget|code|dotnet|composer|gem|bundle|vsce)\b/;

const TOPIC_WORDS =
  'install|installation|setup|set up|getting started|quick ?start|usage|how to|configur\\w*|options|api|commands?|features?|examples?|contribut\\w*|licen[cs]e|changelog|faq|tests?|testing|deploy\\w*|requirements|prerequisites|architecture|development|troubleshooting';
/** A heading is a topic section if it starts with a topic word, or is short and contains one. */
const TOPIC_START_RE = new RegExp(`^(?:${TOPIC_WORDS})\\b`, 'i');
const TOPIC_ANY_RE = new RegExp(`\\b(?:${TOPIC_WORDS})\\b`, 'i');
function isTopicHeading(text: string): boolean {
  const t = text.replace(/^[\d.)\s]+/, '').trim();
  return TOPIC_START_RE.test(t) || (t.split(/\s+/).length <= 3 && TOPIC_ANY_RE.test(t));
}

/** Inline markdown → plain text. */
function cleanInline(line: string): string {
  return line
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
    .replace(/!\[[^\]\n]*\]\[[^\]\n]*\]/g, '')
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1')
    .replace(/<(?:https?:|mailto:)[^>\s]*>/gi, '')
    .replace(HTML_TAG_RE, '')
    .replace(/<!--.*?-->/g, '')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/(\*\*|__)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/(^|[\s(])\*(\S(?:[^*\n]*\S)?)\*(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function frontMatter(lines: string[]): { end: number; fields: Map<string, string> } {
  const fields = new Map<string, string>();
  if (lines[0]?.trim() !== '---') {
    return { end: 0, fields };
  }
  for (let i = 1; i < Math.min(lines.length, 300); i++) {
    const l = lines[i];
    if (l.trim() === '---' || l.trim() === '...') {
      return { end: i + 1, fields };
    }
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(l);
    if (!m) {
      continue;
    }
    let value = m[2].trim();
    if (/^[>|][+-]?\d*$/.test(value)) {
      // Folded / literal block: the indented lines below are the value.
      const parts: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        parts.push(lines[++i].trim());
      }
      value = parts.join(' ');
    }
    value = value.replace(/^(["'])(.*)\1$/, '$2').trim();
    if (value) {
      fields.set(m[1].toLowerCase(), redactSecrets(value));
    }
  }
  return { end: 0, fields };
}

export function summarizeMarkdown(text: string, filePath: string): FileSummary {
  const src = stripBom(text);
  if (src.trim() === '') {
    return emptySummary(filePath, 'markdown', 'Empty file.');
  }
  const lines = src.split(/\r\n|\r|\n/);
  const fm = frontMatter(lines);

  const headings: Heading[] = [];
  const code: CodeBlock[] = [];
  /** Paragraphs and list items, as cleaned text; `para` marks real paragraphs. */
  const blocks: Array<{ kind: 'para' | 'list'; text: string }> = [];
  let para: string[] = [];
  let paraStartLine = 0;
  let fence: { ch: string; len: number; block: CodeBlock } | undefined;
  let links = 0;
  let images = 0;
  /** Last block kind before blank lines: indented text after a list item continues the item. */
  let prevKind: 'list' | 'other' = 'other';

  const flush = (): void => {
    if (para.length) {
      const t = redactSecrets(cleanInline(para.join(' ').slice(0, MAX_LINE)));
      if (t) {
        blocks.push({ kind: 'para', text: t });
      }
    }
    para = [];
  };

  for (let i = fm.end; i < lines.length; i++) {
    // Long lines are cut: the regexes below stay linear-ish and a summary never needs more.
    const raw = lines[i].length > MAX_LINE ? lines[i].slice(0, MAX_LINE) : lines[i];
    const lineNo = i + 1;
    if (fence) {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(raw);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
        fence = undefined;
      } else {
        fence.block.lines.push(raw);
      }
      continue;
    }
    const open = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(raw);
    if (open) {
      flush();
      const block: CodeBlock = { lang: open[2].toLowerCase().replace(/^\{?\.?/, '').replace(/\}$/, ''), lines: [] };
      code.push(block);
      fence = { ch: open[1][0], len: open[1].length, block };
      prevKind = 'other';
      continue;
    }
    if (raw.trim() === '') {
      flush();
      continue;
    }
    if (para.length === 0 && prevKind !== 'list' && /^( {4}|\t)/.test(raw)) {
      // Indented code block: runs until a non-blank line that is not indented.
      const block: CodeBlock = { lang: '', lines: [] };
      code.push(block);
      let j = i;
      while (j < lines.length && (/^( {4}|\t)/.test(lines[j]) || (lines[j].trim() === '' && j + 1 < lines.length && /^( {4}|\t)/.test(lines[j + 1])))) {
        block.lines.push(lines[j].replace(/^( {4}|\t)/, ''));
        j++;
      }
      i = j - 1;
      continue;
    }
    images += (raw.match(/!\[[^\]\n]*\]/g) ?? []).length + (raw.match(/<img\b/gi) ?? []).length;
    links += (raw.match(/(?<!!)\[[^\]\n]*\]\([^)\n]*\)/g) ?? []).length;

    const atx = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/.exec(raw);
    if (atx) {
      flush();
      prevKind = 'other';
      const t = cleanInline(atx[2] ?? '');
      if (t) {
        headings.push({ text: t, level: atx[1].length, line: lineNo });
      }
      continue;
    }
    const setext = /^\s{0,3}(=+|-+)\s*$/.exec(raw);
    if (setext && para.length >= 1) {
      // Setext heading: the whole paragraph above the underline is its text.
      const t = cleanInline(para.join(' ').slice(0, MAX_LINE));
      para = [];
      if (t) {
        headings.push({ text: t, level: setext[1][0] === '=' ? 1 : 2, line: paraStartLine });
      }
      continue;
    }
    const trimmed = raw.trim();
    if (/^<[a-zA-Z!/]/.test(trimmed) || /^\|/.test(trimmed) || /^([-*_])(\s*\1){2,}$/.test(trimmed)) {
      // HTML block, table row or thematic break: not prose.
      flush();
      prevKind = 'other';
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(raw);
    if (item) {
      flush();
      const t = redactSecrets(cleanInline(item[1]));
      if (t) {
        blocks.push({ kind: 'list', text: t });
      }
      prevKind = 'list';
      continue;
    }
    if (para.length === 0) {
      paraStartLine = lineNo;
      if (!(prevKind === 'list' && /^\s/.test(raw))) {
        prevKind = 'other';
      }
    }
    para.push(trimmed.replace(/^>\s?/, ''));
  }
  flush();

  const fileName = baseName(filePath);
  const h1 = headings.find((h) => h.level === 1);
  const title = fm.fields.get('title') || h1?.text || fileName;

  // Overview: the first real paragraphs (badge rows and one-word lines don't count).
  const overview: string[] = [];
  const fmDescription = fm.fields.get('description');
  if (fmDescription) {
    overview.push(clip(fmDescription, 600));
  }
  // The first real paragraph (badge rows and short lines don't count); a
  // second one only when the first is a short tagline.
  for (const b of blocks) {
    const sofar = overview.join(' ').length;
    if (sofar >= 80 || overview.length >= 2) {
      break;
    }
    if (b.kind === 'para' && b.text.split(' ').length >= 5) {
      overview.push(clip(b.text, 1200 - sofar));
    }
  }

  const prose = blocks.map((b) => (/[.!?]$/.test(b.text) ? b.text : `${b.text}.`)).join('\n\n');
  const exclude = new Set(overview.flatMap((o) => splitSentences(o)));
  const keyPoints = topSentences(prose, 5, exclude).map((s) => ({ label: clip(s, 300) }));

  const words = wordCount(blocks.map((b) => b.text).join(' ')) + wordCount(headings.map((h) => h.text).join(' '));
  const langs = [...new Set(code.map((c) => c.lang).filter(Boolean))];
  const commands = [
    ...new Set(
      code
        .filter((c) => SHELL_LANGS.has(c.lang))
        .flatMap((c) => c.lines)
        .map((l) => l.trim().replace(/^(\$|>|PS>)\s+/, ''))
        .filter((l) => CLI_RE.test(l))
        .map(redactSecrets),
    ),
  ].slice(0, 15);

  const glance: SummaryFact[] = [
    { label: 'Words', value: String(words) },
    { label: 'Reading time', value: `${Math.max(1, Math.round(words / 200))} min` },
    ...fact('Headings', headings.length ? String(headings.length) : undefined),
    ...fact('Code blocks', code.length ? `${code.length}${langs.length ? ` (${langs.join(', ')})` : ''}` : undefined),
    ...fact('Links', links ? String(links) : undefined),
    ...fact('Images', images ? String(images) : undefined),
  ];

  const topics = headings.filter((h) => h.level > 1 && isTopicHeading(h.text)).map((h) => h.text);
  const covered = (topics.length ? topics : headings.filter((h) => h.level === 2).map((h) => h.text)).slice(0, 6);
  const isChangelog = /^(changelog|changes|history)\b/i.test(fileName);
  const headline = isChangelog
    ? `Change log with ${plural(headings.filter((h) => h.level === 2).length, 'entry', 'entries')}${headings.find((h) => h.level === 2) ? `; latest: ${headings.find((h) => h.level === 2)!.text}` : ''}.`
    : `Markdown document, ${plural(headings.length, 'heading')}, about ${Math.max(1, Math.round(words / 200))} min to read.${covered.length ? ` Covers: ${covered.map((c) => clip(c, 40)).join(', ')}.` : ''}`;

  const outline: SummaryItem[] = headings.map((h) => ({ label: clip(h.text, 120), line: h.line, level: h.level }));
  const summary: FileSummary = { fileName, kind: 'markdown', title: clip(title, 200), headline, sections: [], notes: [] };
  if (fence) {
    summary.notes.push('A code block is never closed; the rest of the file was read as code.');
  }
  if (overview.length) {
    summary.sections.push(textSection('Overview', overview));
  }
  if (keyPoints.length) {
    summary.sections.push(listSection('Key points', keyPoints));
  }
  if (outline.length) {
    summary.sections.push(listSection('Outline', outline));
  }
  if (commands.length) {
    summary.sections.push(listSection('Commands', commands.map((c) => ({ label: clip(c, 200) }))));
  }
  summary.sections.push(factsSection('At a glance', glance));
  return summary;
}
