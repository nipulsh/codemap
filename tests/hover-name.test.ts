import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { hoverName } from '../src/webview/hoverName.ts';
import type { GraphNode } from '../shared/graph.ts';

const WS = 'd:/ws';
const n = (o: Partial<GraphNode>): GraphNode => ({ id: 'x', kind: 'File', label: 'x', metadata: {}, ...o });

describe('hoverName', () => {
  it('file: full workspace-relative path (from metadata, else from filePath)', () => {
    assert.equal(hoverName(n({ kind: 'File', label: 'index.ts', metadata: { relativePath: 'backend/src/routes/index.ts' } }), WS), 'backend/src/routes/index.ts');
    assert.equal(hoverName(n({ kind: 'File', label: 'a.ts', filePath: 'd:/ws/src/a.ts' }), WS), 'src/a.ts');
  });

  it('folder ends with "/", workspace shows its name', () => {
    assert.equal(hoverName(n({ kind: 'Folder', label: 'routes', metadata: { relativePath: 'backend/src/routes' } }), WS), 'backend/src/routes/');
    assert.equal(hoverName(n({ kind: 'Workspace', label: 'ClickStorm Leaderboard' }), WS), 'ClickStorm Leaderboard');
  });

  it('function / class: file path › full name, with line', () => {
    assert.equal(
      hoverName(n({ kind: 'Function', label: 'getLeaderboardHandler()', filePath: 'd:/ws/backend/src/c.ts', line: 12 }), WS),
      'backend/src/c.ts › getLeaderboardHandler() :12',
    );
    assert.equal(hoverName(n({ kind: 'Class', label: 'UserService', filePath: 'd:/ws/s.ts' }), WS), 's.ts › UserService');
  });

  it('paths outside the workspace stay absolute; no path at all falls back to the label', () => {
    assert.equal(hoverName(n({ kind: 'File', label: 'x.ts', filePath: 'd:/other/x.ts' }), WS), 'd:/other/x.ts');
    assert.equal(hoverName(n({ kind: 'Route', label: 'GET /users/:id' }), WS), 'GET /users/:id');
  });
});

describe('Hover name slot in the toolbar (integration: App)', () => {
  let App: typeof import('../src/webview/App.tsx').App;
  before(async () => {
    (globalThis as { window?: unknown }).window ??= {};
    createRequire(import.meta.url).extensions['.css'] = (mod) => {
      mod.exports = {};
    };
    (globalThis as { React?: unknown }).React ??= React;
    ({ App } = await import('../src/webview/App.tsx'));
  });

  it('reserves an (initially empty) hover-name slot in the toolbar so it does not jump', () => {
    const html = renderToStaticMarkup(createElement(App));
    const toolbar = /<header class="cm-toolbar"[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';
    assert.match(toolbar, /<span class="cm-hover-name"[^>]*><\/span>/);
  });
});
