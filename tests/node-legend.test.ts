import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NodeKindSchema } from '../shared/graph.ts';
import {
  NODE_LEGEND,
  NODE_ICONS,
  colorFamilyOfHex,
} from '../src/webview/nodeLegend.ts';

const css = readFileSync(
  fileURLToPath(new URL('../src/webview/styles.css', import.meta.url)),
  'utf8',
);

/** Resolve the hex background a node class gets, via its --cm-* variable. */
function backgroundHexOf(className: string): string {
  const rule = new RegExp(`\\.${className}\\s*\\{[^}]*background:\\s*var\\((--cm-[a-z-]+)\\)`).exec(css);
  assert.ok(rule, `no background rule for .${className}`);
  const decl = new RegExp(`${rule[1]}:\\s*(#[0-9a-fA-F]{6})`).exec(css);
  assert.ok(decl, `no value for ${rule[1]}`);
  return decl[1]!;
}

describe('colorFamilyOfHex', () => {
  it('classifies hues', () => {
    assert.equal(colorFamilyOfHex('#2d4a3e'), 'green');
    assert.equal(colorFamilyOfHex('#3d5a80'), 'blue');
    assert.equal(colorFamilyOfHex('#5c4a7a'), 'purple');
    assert.equal(colorFamilyOfHex('#4a5568'), 'gray');
  });
});

describe('NODE_LEGEND', () => {
  it('covers every architecture node kind exactly once (Route lives in Route Trace)', () => {
    const expected = NodeKindSchema.options.filter((k) => k !== 'Route').sort();
    const actual = NODE_LEGEND.map((e) => e.kind).sort();
    assert.deepEqual(actual, expected);
  });

  it('uses the same CSS class the graph node uses', () => {
    for (const entry of NODE_LEGEND) {
      assert.equal(entry.className, `cm-${entry.kind.toLowerCase()}`);
    }
  });

  it('states a colour that matches the real CSS colour', () => {
    for (const entry of NODE_LEGEND) {
      const hex = backgroundHexOf(entry.className);
      assert.equal(
        entry.color,
        colorFamilyOfHex(hex),
        `${entry.kind}: legend says ${entry.color}, CSS ${hex} is ${colorFamilyOfHex(hex)}`,
      );
    }
  });

  it('answers the user question: green = files, blue = folders and functions', () => {
    const byColor = (c: string) => NODE_LEGEND.filter((e) => e.color === c).map((e) => e.kind);
    assert.ok(byColor('green').includes('File'));
    assert.ok(byColor('blue').includes('Folder'));
    assert.ok(byColor('blue').includes('Function'));
  });

  it('shows the same icon letter the node shows, so same-colour kinds stay distinguishable', () => {
    for (const entry of NODE_LEGEND) {
      assert.equal(entry.icon, NODE_ICONS[entry.kind]);
    }
    const blues = NODE_LEGEND.filter((e) => e.color === 'blue');
    assert.equal(new Set(blues.map((e) => e.icon)).size, blues.length);
  });

  it('every entry has a description', () => {
    for (const entry of NODE_LEGEND) {
      assert.ok(entry.description.length > 10, entry.kind);
    }
  });
});

describe('Toolbar legend rendering (integration: App → NodeLegend → CSS classes)', () => {
  let App: typeof import('../src/webview/App.tsx').App;

  before(async () => {
    // The webview module reads window.acquireVsCodeApi at import time.
    (globalThis as { window?: unknown }).window ??= {};
    // Webview modules import .css (bundled by esbuild); Node can't load it, so stub it.
    createRequire(import.meta.url).extensions['.css'] = (mod) => {
      mod.exports = {};
    };
    // tsx compiles test-imported .tsx with the classic JSX runtime.
    (globalThis as { React?: unknown }).React ??= React;
    ({ App } = await import('../src/webview/App.tsx'));
  });

  it('renders a labelled legend inside the toolbar in architecture mode', () => {
    const html = renderToStaticMarkup(createElement(App));
    const toolbar = /<header class="cm-toolbar"[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';
    assert.match(toolbar, /aria-label="Node colour legend"/);
    for (const entry of NODE_LEGEND) {
      assert.ok(toolbar.includes(`cm-node-swatch ${entry.className}`), `swatch for ${entry.kind}`);
      assert.ok(toolbar.includes(`>${entry.label}<`), `label for ${entry.kind}`);
    }
  });

  it('puts the colour + meaning in each chip tooltip', () => {
    const html = renderToStaticMarkup(createElement(App));
    const file = NODE_LEGEND.find((e) => e.kind === 'File')!;
    assert.ok(html.includes(`title="Green: ${file.description}"`));
  });
});

describe('File node empty note (host metadata → Nodes)', () => {
  it('shows the host note as a muted badge, and nothing when absent', async () => {
    (globalThis as { React?: unknown }).React ??= React;
    const { NodeEmptyNote } = await import('../src/webview/components/Nodes.tsx');
    const render = (data: { expanded?: boolean; emptyNote?: string }) =>
      renderToStaticMarkup(createElement(NodeEmptyNote, { data }));
    const withNote = render({ expanded: true, emptyNote: 'no functions or imports' });
    assert.match(withNote, /class="cm-node-badge cm-node-badge-muted cm-node-empty"[^>]*>no functions or imports</);
    assert.equal(render({ expanded: true }), '');
    assert.equal(render({ expanded: false, emptyNote: 'no functions or imports' }), '', 'collapsed: no note');
  });
});

describe('Parsing badge (host metadata.parsing → Nodes)', () => {
  it('shows "parsing…" while a file or function is parsing, and hides the empty note meanwhile', async () => {
    (globalThis as { React?: unknown }).React ??= React;
    const { NodeParsingBadge, NodeEmptyNote } = await import('../src/webview/components/Nodes.tsx');
    const html = renderToStaticMarkup(createElement(NodeParsingBadge, { data: { parsing: true } }));
    assert.match(html, /class="cm-node-badge cm-node-badge-muted cm-node-parsing"[^>]*>parsing…</);
    assert.equal(renderToStaticMarkup(createElement(NodeParsingBadge, { data: { parsing: false } })), '');
    assert.equal(
      renderToStaticMarkup(createElement(NodeEmptyNote, { data: { expanded: true, parsing: true, emptyNote: 'no functions or imports' } })),
      '',
      'no "no functions" note until the parse is done',
    );
  });
});
