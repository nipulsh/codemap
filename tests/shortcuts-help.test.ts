import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SHORTCUT_SECTIONS } from '../src/webview/shortcutsHelp.ts';

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
) as { contributes: { commands: { command: string; title: string; category?: string }[] } };

const allItems = SHORTCUT_SECTIONS.flatMap((s) => s.items);
const find = (keys: string) => allItems.find((i) => i.keys === keys);

describe('SHORTCUT_SECTIONS', () => {
  it('lists every command palette entry from package.json, by its exact title', () => {
    const commands = SHORTCUT_SECTIONS.find((s) => s.id === 'commands');
    assert.ok(commands, 'commands section');
    const listed = commands.items.map((i) => i.keys).sort();
    // The palette shows "<category>: <title>" when a command has a category.
    const contributed = pkg.contributes.commands.map((c) => (c.category ? `${c.category}: ${c.title}` : c.title)).sort();
    assert.deepEqual(listed, contributed);
  });

  it('covers the graph gestures the canvas actually handles', () => {
    assert.match(find('Click a folder or file')?.action ?? '', /expand/i);
    assert.match(find('Double-click a function')?.action ?? '', /expand/i);
    assert.match(find('Ctrl/Cmd + click a file')?.action ?? '', /open/i);
    assert.match(find('Ctrl/Cmd + double-click a function')?.action ?? '', /open/i);
    assert.ok(find('Hover a node'), 'hover highlight');
    assert.ok(find('Click a node'), 'click clears live highlight');
    assert.match(find('Right-click a file → Summarize')?.action ?? '', /summary/i);
  });

  it('covers multi-select and moving a group of nodes', () => {
    assert.match(find('Shift + drag on empty canvas')?.action ?? '', /select/i);
    assert.match(find('Shift + click a node')?.action ?? '', /selection/i);
    assert.match(find('Drag a selected node')?.action ?? '', /move/i);
    assert.match(find('Ctrl/Cmd + A')?.action ?? '', /select/i);
    assert.match(find('Esc on the graph')?.action ?? '', /clear/i);
    assert.match(find('Drag on empty canvas')?.action ?? '', /move the canvas/i);
    assert.equal(find('Scroll · middle-drag · Space + drag'), undefined, 'old panning entry gone');
  });

  it('covers the search keys SymbolSearch handles', () => {
    for (const k of ['↑ / ↓', 'Enter', 'Esc']) {
      assert.ok(find(k), `search key ${k}`);
    }
  });

  it('has no empty sections, keys or actions, and unique ids', () => {
    const ids = SHORTCUT_SECTIONS.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const s of SHORTCUT_SECTIONS) {
      assert.ok(s.title && s.items.length > 0, s.id);
      for (const i of s.items) {
        assert.ok(i.keys.trim() && i.action.trim(), `${s.id}: ${i.keys}`);
      }
    }
  });
});

describe('Shortcuts help in the toolbar (integration: App → ShortcutsHelp)', () => {
  let App: typeof import('../src/webview/App.tsx').App;

  before(async () => {
    (globalThis as { window?: unknown }).window ??= {};
    createRequire(import.meta.url).extensions['.css'] = (mod) => {
      mod.exports = {};
    };
    (globalThis as { React?: unknown }).React ??= React;
    ({ App } = await import('../src/webview/App.tsx'));
  });

  it('removes the old explanatory banner', () => {
    const html = renderToStaticMarkup(createElement(App));
    assert.doesNotMatch(html, /Progressive explorer/);
    assert.doesNotMatch(html, /class="cm-banner"/);
  });

  it('renders an accessible help icon whose popover holds every shortcut', () => {
    const html = renderToStaticMarkup(createElement(App));
    const toolbar = /<header class="cm-toolbar"[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';
    assert.match(toolbar, /<button[^>]*class="cm-help-trigger"[^>]*aria-label="Shortcuts and commands"/);
    assert.match(toolbar, /aria-describedby="cm-help-popover"/);
    assert.match(toolbar, /id="cm-help-popover"[^>]*role="tooltip"/);
    for (const i of allItems) {
      assert.ok(toolbar.includes(i.action.replace(/&/g, '&amp;')), `action: ${i.action}`);
    }
  });
});
