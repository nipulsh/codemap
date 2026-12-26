import * as ts from 'typescript';
import type { FileSummary, SummaryFact, SummaryItem } from './types';
import { topSentences } from './extractive';
import { containsPrivateKey, isSensitiveFileName, redactSecrets } from './secrets';
import { baseName, clip, emptySummary, entriesOf, fact, factsSection, isPlainObject, lineCount, listSection, plural, shapeOf, stripBom, wordCount } from './util';

function base(filePath: string, kind: FileSummary['kind']): FileSummary {
  const fileName = baseName(filePath);
  return { fileName, kind, title: fileName, headline: '', sections: [], notes: [] };
}

/** JSON, or JSON with comments / trailing commas (tsconfig, VS Code settings). */
function parseJsonc(text: string, filePath: string): { value: unknown; jsonc: boolean } | { error: string } {
  const src = stripBom(text);
  try {
    return { value: JSON.parse(src), jsonc: false };
  } catch (err) {
    const res = ts.parseConfigFileTextToJson(filePath, src);
    if (!res.error && res.config !== undefined) {
      return { value: res.config, jsonc: true };
    }
    return { error: err instanceof Error ? clip(err.message, 160) : 'parse error' };
  }
}

// ---------------------------------------------------------------------------

const TS_OPTIONS = ['target', 'module', 'moduleResolution', 'lib', 'jsx', 'strict', 'outDir', 'rootDir', 'baseUrl', 'paths', 'types',
  'declaration', 'sourceMap', 'noEmit', 'allowJs', 'checkJs', 'esModuleInterop', 'skipLibCheck', 'composite', 'incremental'];

function valueText(v: unknown): string {
  if (Array.isArray(v)) {
    return v.map((x) => String(x)).join(', ');
  }
  if (isPlainObject(v)) {
    return shapeOf(v);
  }
  return String(v);
}

export function summarizeTsconfig(text: string, filePath: string): FileSummary {
  const s = base(filePath, 'tsconfig');
  if (stripBom(text).trim() === '') {
    return emptySummary(filePath, 'tsconfig', 'Empty file.');
  }
  const parsed = parseJsonc(text, filePath);
  if ('error' in parsed || !isPlainObject(parsed.value)) {
    s.headline = 'This config file could not be read.';
    s.notes.push('error' in parsed ? `File is not valid JSON: ${parsed.error}` : 'The top level is not an object.');
    return s;
  }
  const root = parsed.value;
  const opts = isPlainObject(root.compilerOptions) ? root.compilerOptions : {};
  const ext = typeof root.extends === 'string' ? root.extends : Array.isArray(root.extends) ? root.extends.join(', ') : undefined;
  const refs = Array.isArray(root.references) ? root.references.length : 0;
  const files = Array.isArray(root.files) ? root.files.length : 0;

  s.sections.push(
    factsSection('Overview', [
      ...fact('Extends', ext),
      ...fact('Include', Array.isArray(root.include) ? clip(valueText(root.include), 200) : undefined),
      ...fact('Exclude', Array.isArray(root.exclude) ? clip(valueText(root.exclude), 200) : undefined),
      ...fact('Files', files ? String(files) : undefined),
      ...fact('Project references', refs ? String(refs) : undefined),
    ]),
  );
  const facts: SummaryFact[] = [];
  for (const key of TS_OPTIONS) {
    if (key in opts) {
      const v = opts[key];
      facts.push({ label: key, value: key === 'paths' ? plural(entriesOf(v).length, 'alias', 'aliases') : clip(valueText(v), 200) });
    }
  }
  const others = Object.keys(opts).filter((k) => !TS_OPTIONS.includes(k)).length;
  if (others) {
    facts.push({ label: 'other options', value: String(others) });
  }
  if (facts.length) {
    s.sections.push(factsSection('Compiler options', facts));
  }
  const bits = [
    ext && `extends ${clip(ext, 80)}`,
    typeof opts.target === 'string' && `targets ${opts.target}`,
    opts.strict === true && 'strict mode on',
    refs && `${plural(refs, 'project reference')}`,
  ].filter(Boolean);
  s.headline = `TypeScript project config${bits.length ? `: ${bits.join(', ')}` : ''}.`;
  return s;
}

// ---------------------------------------------------------------------------

export function summarizeJson(text: string, filePath: string): FileSummary {
  const s = base(filePath, 'json');
  if (stripBom(text).trim() === '') {
    return emptySummary(filePath, 'json', 'Empty file.');
  }
  const parsed = parseJsonc(text, filePath);
  if ('error' in parsed) {
    s.headline = 'This JSON file could not be read.';
    s.notes.push(`File is not valid JSON: ${parsed.error}`);
    return s;
  }
  if (parsed.jsonc) {
    s.notes.push('Contains comments or trailing commas (JSONC).');
  }
  const v = parsed.value;
  if (Array.isArray(v)) {
    s.headline = `JSON array of ${plural(v.length, 'item')}.`;
    const kinds = [...new Set(v.slice(0, 1000).map((x) => (x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x)))];
    s.sections.push(factsSection('At a glance', [{ label: 'Items', value: String(v.length) }, { label: 'Item types', value: kinds.join(', ') || 'none' }]));
    if (v.length && isPlainObject(v[0])) {
      s.sections.push(listSection(`Keys of the first item (${Object.keys(v[0]).length})`, Object.entries(v[0]).map(([k, x]) => ({ label: k, detail: shapeOf(x) }))));
    }
    return s;
  }
  if (!isPlainObject(v)) {
    s.headline = `JSON file holding a single ${v === null ? 'null' : typeof v}.`;
    return s;
  }
  const entries = Object.entries(v);
  s.headline = `JSON object with ${plural(entries.length, 'top-level key')}.`;
  s.sections.push(listSection(`Top-level keys (${entries.length})`, entries.map(([k, x]) => ({ label: clip(k, 120), detail: shapeOf(x) }))));
  return s;
}

// ---------------------------------------------------------------------------

/** Key names only: values in env files are secrets and are never read into the summary. */
export function summarizeEnv(text: string, filePath: string): FileSummary {
  const s = base(filePath, 'env');
  const items: SummaryItem[] = [];
  const seen = new Set<string>();
  stripBom(text)
    .split(/\r\n|\r|\n/)
    .forEach((line, i) => {
      // KEY=value, export KEY=value, ini `key = value`, .npmrc `//host/:_authToken=…`
      const m = /^\s*(?:export\s+)?([^\s=#;[\]'"][^=]*?)\s*=/.exec(line);
      const key = m ? clip(redactSecrets(m[1].trim()), 120) : undefined;
      if (key && !seen.has(key)) {
        seen.add(key);
        items.push({ label: key, line: i + 1 });
      }
    });
  s.headline = items.length
    ? `Environment file with ${plural(items.length, 'variable')}. Values are not shown.`
    : 'Environment file with no variables.';
  if (items.length) {
    s.sections.push(listSection(`Variables (${items.length})`, items));
  }
  return s;
}

// ---------------------------------------------------------------------------

function dockerInstructions(text: string): Array<{ op: string; args: string; line: number }> {
  const out: Array<{ op: string; args: string; line: number }> = [];
  const lines = stripBom(text).split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const startLine = i + 1;
    if (/^\s*(#|$)/.test(lines[i])) {
      continue;
    }
    // Continuation lines: test each line on its own and join once (the old
    // concatenate-and-retest loop was O(n²)). Comment and blank lines inside a
    // continuation are skipped, as Docker does.
    const parts: string[] = [];
    let cur = lines[i];
    while (/\\\s*$/.test(cur) && i + 1 < lines.length) {
      parts.push(cur.replace(/\\\s*$/, ''));
      i++;
      cur = lines[i];
      while (/^\s*(#|$)/.test(cur) && i + 1 < lines.length) {
        i++;
        cur = lines[i];
      }
    }
    parts.push(cur);
    const l = parts.join(' ');
    const m = /^\s*([A-Za-z]+)\s+([\s\S]*)$/.exec(l);
    if (m) {
      out.push({ op: m[1].toUpperCase(), args: m[2].trim(), line: startLine });
    }
  }
  return out;
}

function execForm(args: string): string {
  try {
    const v: unknown = JSON.parse(args);
    if (Array.isArray(v)) {
      return v.map(String).join(' ');
    }
  } catch {
    // shell form
  }
  return args;
}

/** ENV / ARG names; values may be secrets and are dropped. */
function varNames(args: string): string[] {
  if (!args.includes('=')) {
    // Legacy form: `ENV KEY value`.
    const first = args.split(/\s+/)[0];
    return /^[A-Za-z_][\w.-]*$/.test(first) ? [first] : [];
  }
  return [...args.matchAll(/(?:^|\s)([A-Za-z_][\w.-]*)=/g)].map((m) => m[1]);
}

export function summarizeDockerfile(text: string, filePath: string): FileSummary {
  const s = base(filePath, 'dockerfile');
  const ins = dockerInstructions(text);
  if (!ins.length) {
    return emptySummary(filePath, 'dockerfile', 'Dockerfile with no instructions.');
  }
  const stages = ins.filter((x) => x.op === 'FROM').map((x) => ({ label: clip(redactSecrets(x.args.replace(/--platform=\S+\s*/, '')), 160), line: x.line }));
  const ports = [...new Set(ins.filter((x) => x.op === 'EXPOSE').flatMap((x) => x.args.split(/\s+/)))].filter(Boolean);
  const workdir = ins.filter((x) => x.op === 'WORKDIR').pop()?.args.slice(0, 300);
  const cmd = ins.filter((x) => x.op === 'CMD').pop();
  const entry = ins.filter((x) => x.op === 'ENTRYPOINT').pop();
  const env = [...new Set(ins.filter((x) => x.op === 'ENV').flatMap((x) => varNames(x.args)))];
  const args = [...new Set(ins.filter((x) => x.op === 'ARG').map((x) => x.args.split(/[=\s]/)[0]))];
  const runs = ins.filter((x) => x.op === 'RUN').length;

  s.sections.push(
    factsSection('Overview', [
      ...fact('Final image', stages.length ? stages[stages.length - 1].label : undefined),
      ...fact('Ports', ports.length ? ports.join(', ') : undefined),
      ...fact('Work dir', workdir),
      ...fact('Entrypoint', entry ? clip(redactSecrets(execForm(entry.args)), 200) : undefined),
      ...fact('Command', cmd ? clip(redactSecrets(execForm(cmd.args)), 200) : undefined),
      ...fact('Env vars', env.length ? clip(env.join(', '), 300) : undefined),
      ...fact('Build args', args.length ? clip(args.join(', '), 300) : undefined),
      ...fact('RUN steps', runs ? String(runs) : undefined),
    ]),
  );
  if (stages.length) {
    s.sections.push(listSection(`Stages (${stages.length})`, stages));
  }
  s.headline = `Dockerfile with ${plural(stages.length, 'build stage')}${stages.length ? `, final image ${stages[stages.length - 1].label.split(/\s+/)[0]}` : ''}${ports.length ? `, exposes ${ports.join(', ')}` : ''}.`;
  return s;
}

// ---------------------------------------------------------------------------

interface YamlKey {
  key: string;
  value: string;
  line: number;
}

function unquote(k: string): string {
  return k.trim().replace(/^(["'])(.*)\1$/, '$2');
}

/** Top-level keys, and for each the keys one level under it (by indentation). */
function yamlOutline(text: string): Array<YamlKey & { children: YamlKey[] }> {
  const lines = stripBom(text).split(/\r\n|\r|\n/);
  const out: Array<YamlKey & { children: YamlKey[] }> = [];
  let childIndent = -1;
  let inBlockScalar = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(#|$)/.test(l) || l.startsWith('---') || l.startsWith('...')) {
      continue;
    }
    const indent = l.length - l.trimStart().length;
    if (inBlockScalar >= 0 && indent > inBlockScalar) {
      continue;
    }
    inBlockScalar = -1;
    const m = /^(\s*)(?:-\s+)?("[^"]*"|'[^']*'|[^\s#:"'-][^:#]*?)\s*:(?:\s+(.*))?$/.exec(l);
    if (!m) {
      continue;
    }
    const value = (m[3] ?? '').trim();
    const entry = { key: unquote(m[2]), value, line: i + 1 };
    if (/^[|>][+-]?\d*$/.test(value)) {
      inBlockScalar = indent;
    }
    if (indent === 0 && !l.startsWith('-')) {
      out.push({ ...entry, children: [] });
      childIndent = -1;
    } else if (out.length) {
      if (childIndent < 0) {
        childIndent = indent;
      }
      if (indent === childIndent && !/^\s*-/.test(l)) {
        out[out.length - 1].children.push(entry);
      }
    }
  }
  return out;
}

function inlineList(value: string): string[] {
  const v = value.replace(/#.*$/, '').trim();
  if (v.startsWith('[')) {
    return v.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
  }
  return v ? [unquote(v)] : [];
}

export function summarizeYaml(text: string, filePath: string): FileSummary {
  const s = base(filePath, 'yaml');
  const outline = yamlOutline(text);
  if (!outline.length) {
    return emptySummary(filePath, 'yaml', stripBom(text).trim() ? 'YAML file with no top-level keys.' : 'Empty file.');
  }
  const top = new Map(outline.map((k) => [k.key, k]));
  const isWorkflow = /[\\/]\.github[\\/]workflows[\\/]/.test(filePath) || (top.has('jobs') && (top.has('on') || top.has('true')));
  if (isWorkflow) {
    const name = top.get('name')?.value;
    if (name) {
      s.title = clip(unquote(name), 120);
    }
    const on = top.get('on') ?? top.get('true');
    const triggers = on ? (on.value ? inlineList(on.value) : on.children.map((c) => c.key)) : [];
    const jobs = top.get('jobs')?.children ?? [];
    s.sections.push(factsSection('Overview', [...fact('Name', name ? unquote(name) : undefined), ...fact('Triggers', triggers.join(', '))]));
    s.sections.push(listSection(`Jobs (${jobs.length})`, jobs.map((j) => ({ label: j.key, line: j.line }))));
    s.headline = `GitHub Actions workflow${name ? ` "${clip(unquote(name), 80)}"` : ''}${triggers.length ? ` that runs on ${triggers.join(', ')}` : ''}, with ${plural(jobs.length, 'job')}.`;
    return s;
  }
  const services = top.get('services')?.children ?? [];
  if (services.length && /compose/i.test(baseName(filePath))) {
    s.sections.push(listSection(`Services (${services.length})`, services.map((x) => ({ label: x.key, line: x.line }))));
    s.headline = `Docker Compose file with ${plural(services.length, 'service')}: ${clip(services.map((x) => x.key).join(', '), 200)}.`;
  } else {
    s.headline = `YAML file with ${plural(outline.length, 'top-level key')}.`;
  }
  s.sections.push(
    listSection(
      `Top-level keys (${outline.length})`,
      outline.map((k) => ({ label: clip(k.key, 120), line: k.line, ...(k.children.length ? { detail: plural(k.children.length, 'nested key') } : {}) })),
    ),
  );
  return s;
}

// ---------------------------------------------------------------------------

const LICENSES: Array<[RegExp, string]> = [
  [/\bMIT License\b|Permission is hereby granted, free of charge/i, 'MIT License'],
  [/Apache License,?\s+Version 2\.0/i, 'Apache License 2.0'],
  [/GNU AFFERO GENERAL PUBLIC LICENSE/i, 'GNU AGPL'],
  [/GNU LESSER GENERAL PUBLIC LICENSE/i, 'GNU LGPL'],
  [/GNU GENERAL PUBLIC LICENSE/i, 'GNU GPL'],
  [/Mozilla Public License/i, 'Mozilla Public License'],
  [/\bISC License\b/i, 'ISC License'],
  [/Redistribution and use in source and binary forms/i, 'BSD License'],
  [/This is free and unencumbered software released into the public domain/i, 'The Unlicense'],
];

export function summarizePlainText(text: string, filePath: string): FileSummary {
  const s = base(filePath, 'text');
  const src = stripBom(text);
  if (src.trim() === '') {
    return emptySummary(filePath, 'text', 'Empty file.');
  }
  const head = src.slice(0, 20_000);
  const lines = lineCount(src);
  const words = wordCount(src.slice(0, 2_000_000));
  if (isSensitiveFileName(s.fileName) || containsPrivateKey(src)) {
    s.headline = `File with ${plural(lines, 'line')}; its contents look like secrets and are hidden.`;
    s.notes.push('Contents hidden: the file name or a private-key block suggests it holds credentials.');
    s.sections.push(factsSection('At a glance', [{ label: 'Lines', value: String(lines) }]));
    return s;
  }
  const license = LICENSES.find(([re]) => re.test(head))?.[1];
  s.headline = license ? `${license} text.` : `Text file, ${plural(lines, 'line')}, ${plural(words, 'word')}.`;
  const points = topSentences(src, 5).map((x) => ({ label: clip(redactSecrets(x), 300) }));
  if (points.length && !license) {
    s.sections.push(listSection('Key points', points));
  }
  s.sections.push(
    factsSection('At a glance', [
      { label: 'Lines', value: String(lines) },
      { label: 'Words', value: String(words) },
      ...fact('License', license),
    ]),
  );
  return s;
}
