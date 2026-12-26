import type { FileSummary, SummaryBlock, SummaryItem, SummaryKind } from './types';

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const KIND_LABEL: Record<SummaryKind, string> = {
  'package-json': 'package.json',
  markdown: 'Markdown',
  code: 'Code',
  tsconfig: 'TypeScript config',
  json: 'JSON',
  env: 'Environment file',
  dockerfile: 'Dockerfile',
  yaml: 'YAML',
  text: 'Text',
  unsupported: 'Not summarized',
};

function item(i: SummaryItem): string {
  const line = Number.isInteger(i.line) && i.line! > 0 ? i.line! : undefined;
  const level = Number.isInteger(i.level) ? Math.min(6, Math.max(1, i.level!)) : 1;
  const attrs = line ? ` class="item jump lvl-${level}" data-line="${line}" tabindex="0" role="button" title="Go to line ${line}"` : ` class="item lvl-${level}"`;
  return `<li${attrs}><div class="row"><span class="label">${escapeHtml(i.label)}</span>${
    i.badge ? `<span class="badge">${escapeHtml(i.badge)}</span>` : ''
  }${line ? `<span class="line">:${line}</span>` : ''}</div>${i.detail ? `<div class="detail">${escapeHtml(i.detail)}</div>` : ''}${
    i.does ? `<div class="does"><span class="does-label">What it does:</span> ${escapeHtml(i.does)}</div>` : ''
  }</li>`;
}

function block(b: SummaryBlock): string {
  switch (b.type) {
    case 'text':
      return `<p class="text">${escapeHtml(b.text)}</p>`;
    case 'facts':
      return `<dl class="facts">${b.facts.map((f) => `<dt>${escapeHtml(f.label)}</dt><dd>${escapeHtml(f.value)}</dd>`).join('')}</dl>`;
    case 'list':
      return `<ul class="items">${b.items.map(item).join('')}${
        b.truncated ? `<li class="more">…and ${b.truncated} more</li>` : ''
      }</ul>`;
  }
}

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 16px 24px; line-height: 1.45; }
header { border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); padding: 12px 0 10px; margin-bottom: 8px; }
.kind { text-transform: uppercase; letter-spacing: .06em; font-size: 11px; opacity: .7; }
h1 { font-size: 1.35em; margin: 4px 0 2px; word-break: break-word; }
.file { margin: 0; opacity: .7; font-size: .9em; word-break: break-all; }
.headline { margin: 8px 0 0; font-size: 1.05em; }
.notes { margin: 10px 0; padding: 6px 10px; border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700); background: var(--vscode-textBlockQuote-background, rgba(128,128,128,.1)); }
.notes p { margin: 2px 0; }
h2 { font-size: 1em; margin: 18px 0 6px; opacity: .9; }
.text { margin: 4px 0 8px; }
.facts { display: grid; grid-template-columns: max-content 1fr; gap: 2px 14px; margin: 0; }
.facts dt { opacity: .7; }
.facts dd { margin: 0; word-break: break-word; }
.items { list-style: none; margin: 0; padding: 0; }
.item { padding: 3px 6px; border-radius: 3px; }
.item.jump { cursor: pointer; }
.item.jump:hover, .item.jump:focus { background: var(--vscode-list-hoverBackground); outline: none; }
.item.jump:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.row { display: flex; gap: 8px; align-items: baseline; }
.label { font-family: var(--vscode-editor-font-family); word-break: break-word; }
.badge { font-size: .8em; padding: 0 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); white-space: nowrap; }
.line { margin-left: auto; opacity: .5; font-size: .85em; }
.detail { opacity: .8; font-size: .92em; margin-top: 1px; word-break: break-word; }
.does { font-size: .92em; margin-top: 2px; word-break: break-word; }
.does-label { opacity: .7; }
.more { opacity: .6; padding: 3px 6px; font-style: italic; }
.lvl-2 { margin-left: 14px; } .lvl-3 { margin-left: 28px; } .lvl-4 { margin-left: 42px; } .lvl-5 { margin-left: 56px; } .lvl-6 { margin-left: 70px; }
`;

const SCRIPT = `
(function () {
  const vscode = acquireVsCodeApi();
  const reveal = (el) => {
    const line = Number(el.getAttribute('data-line'));
    if (Number.isInteger(line) && line > 0) { vscode.postMessage({ type: 'reveal', line }); }
  };
  document.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-line]') : null;
    if (el) { reveal(el); }
  });
  document.addEventListener('keydown', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-line]') : null;
    if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); reveal(el); }
  });
})();
`;

export interface RenderOptions {
  /** webview.cspSource; kept for future local resources (none today). */
  cspSource: string;
  /** Random per render; the only script and style that may run carry it. */
  nonce: string;
}

/** The summary panel's full HTML. Every string from the file is escaped. */
export function renderSummaryHtml(summary: FileSummary, options: RenderOptions): string {
  const nonce = escapeHtml(options.nonce);
  const notes = summary.notes.length
    ? `<div class="notes">${summary.notes.map((n) => `<p>${escapeHtml(n)}</p>`).join('')}</div>`
    : '';
  const sections = summary.sections
    .map((s) => `<section><h2>${escapeHtml(s.title)}</h2>${s.blocks.map(block).join('')}</section>`)
    .join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${escapeHtml(options.cspSource)}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Summary: ${escapeHtml(summary.fileName)}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header>
<div class="kind">${escapeHtml(KIND_LABEL[summary.kind] ?? summary.kind)}</div>
<h1>${escapeHtml(summary.title)}</h1>
${summary.title !== summary.fileName ? `<p class="file">${escapeHtml(summary.fileName)}</p>` : ''}
<p class="headline">${escapeHtml(summary.headline)}</p>
</header>
${notes}
${sections}
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}
