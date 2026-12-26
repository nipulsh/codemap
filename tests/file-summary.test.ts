import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileSummary, SummaryItem, SummarySection } from '../src/summary/types.ts';
import { summarizePackageJson, listDependencyNames, isSafePackageName } from '../src/summary/packageJson.ts';
import { summarizeMarkdown } from '../src/summary/markdown.ts';
import { summarizeCode } from '../src/summary/code.ts';
import { parseSummarySymbol } from '../src/summary/summarize.ts';
import {
  summarizeTsconfig,
  summarizeJson,
  summarizeEnv,
  summarizeDockerfile,
  summarizeYaml,
  summarizePlainText,
} from '../src/summary/configFiles.ts';
import { detectSummaryKind, summarizeText } from '../src/summary/summarize.ts';
import { topSentences, splitSentences } from '../src/summary/extractive.ts';
import { renderSummaryHtml, escapeHtml } from '../src/summary/render.ts';
import { parseSummaryPanelMessage } from '../src/summary/panelMessages.ts';

function section(s: FileSummary, title: string): SummarySection {
  const found = s.sections.find((x) => x.title === title);
  assert.ok(found, `missing section "${title}" in [${s.sections.map((x) => x.title).join(', ')}]`);
  return found;
}

function items(s: FileSummary, title: string): SummaryItem[] {
  return section(s, title).blocks.flatMap((b) => (b.type === 'list' ? b.items : []));
}

function facts(s: FileSummary, title: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of section(s, title).blocks) {
    if (b.type === 'facts') {
      for (const f of b.facts) {
        out[f.label] = f.value;
      }
    }
  }
  return out;
}

function texts(s: FileSummary, title: string): string[] {
  return section(s, title).blocks.flatMap((b) => (b.type === 'text' ? [b.text] : []));
}

const hasSection = (s: FileSummary, title: string) => s.sections.some((x) => x.title === title);

// ---------------------------------------------------------------------------

describe('summarizePackageJson', () => {
  const pkg = JSON.stringify({
    name: 'my-app',
    version: '1.2.3',
    description: 'A demo app',
    license: 'MIT',
    main: 'dist/index.js',
    type: 'module',
    engines: { node: '>=18' },
    scripts: { build: 'tsc -p .', test: 'vitest run' },
    dependencies: { react: '^18.3.1', express: '^4.19.0', zod: '^3.0.0' },
    devDependencies: { '@types/node': '^22.0.0', eslint: '^9.0.0', vitest: '^2.0.0', esbuild: '^0.25.0' },
    peerDependencies: { 'react-dom': '>=18' },
  });

  it('title, headline and overview facts', () => {
    const s = summarizePackageJson(pkg, 'package.json');
    assert.equal(s.kind, 'package-json');
    assert.equal(s.title, 'my-app@1.2.3');
    assert.match(s.headline, /A demo app/);
    assert.match(s.headline, /3 dependencies/);
    assert.match(s.headline, /4 dev dependencies/);
    const f = facts(s, 'Overview');
    assert.equal(f.License, 'MIT');
    assert.equal(f.Entry, 'dist/index.js');
    assert.equal(f['Module type'], 'module');
    assert.equal(f['Engines'], 'node >=18');
  });

  it('lists every dependency group with versions and categories', () => {
    const s = summarizePackageJson(pkg, 'package.json');
    const deps = items(s, 'Dependencies (3)');
    assert.deepEqual(deps.map((d) => d.label), ['express', 'react', 'zod']);
    assert.equal(deps.find((d) => d.label === 'react')!.badge, '^18.3.1');
    const dev = items(s, 'Dev dependencies (4)');
    const byName = new Map(dev.map((d) => [d.label, d]));
    assert.match(byName.get('@types/node')!.detail!, /type definitions/i);
    assert.match(byName.get('eslint')!.detail!, /lint/i);
    assert.match(byName.get('vitest')!.detail!, /test/i);
    assert.match(byName.get('esbuild')!.detail!, /build/i);
    assert.deepEqual(items(s, 'Peer dependencies (1)').map((d) => d.label), ['react-dom']);
  });

  it('uses installed package descriptions when given', () => {
    const s = summarizePackageJson(pkg, 'package.json', {
      descriptions: new Map([['zod', 'TypeScript-first schema validation']]),
    });
    const zod = items(s, 'Dependencies (3)').find((d) => d.label === 'zod')!;
    assert.match(zod.detail!, /schema validation/);
  });

  it('lists scripts with their commands', () => {
    const s = summarizePackageJson(pkg, 'package.json');
    assert.deepEqual(
      items(s, 'Scripts (2)').map((i) => [i.label, i.detail]),
      [['build', 'tsc -p .'], ['test', 'vitest run']],
    );
  });

  it('invalid JSON yields a note, not a throw', () => {
    const s = summarizePackageJson('{ "name": ', 'package.json');
    assert.equal(s.kind, 'package-json');
    assert.ok(s.notes.some((n) => /not valid JSON/i.test(n)));
  });

  it('non-object roots and wrongly-typed fields are tolerated', () => {
    for (const text of ['[]', 'null', '42', '"x"']) {
      const s = summarizePackageJson(text, 'package.json');
      assert.ok(s.notes.length > 0, text);
    }
    const s = summarizePackageJson(
      JSON.stringify({ name: 5, dependencies: 'oops', devDependencies: ['a'], scripts: { a: 1 } }),
      'package.json',
    );
    assert.equal(hasSection(s, 'Dependencies (0)'), false);
    assert.deepEqual(items(s, 'Scripts (1)').map((i) => i.detail), ['1']);
  });

  it('no dependencies at all says so', () => {
    const s = summarizePackageJson('{"name":"x"}', 'package.json');
    assert.match(s.headline, /no dependencies/i);
  });

  it('VS Code extension and workspace manifests', () => {
    const s = summarizePackageJson(
      JSON.stringify({
        name: 'ext',
        engines: { vscode: '^1.90.0' },
        contributes: { commands: [{ command: 'a' }, { command: 'b' }] },
        workspaces: ['packages/*', 'apps/*'],
      }),
      'package.json',
    );
    const f = facts(s, 'Overview');
    assert.equal(f['VS Code commands'], '2');
    assert.equal(f.Workspaces, 'packages/*, apps/*');
  });

  it('a "__proto__" dependency name does not pollute or crash', () => {
    const s = summarizePackageJson('{"dependencies":{"__proto__":"1.0.0","a":"1"}}', 'package.json');
    assert.ok(items(s, 'Dependencies (2)').some((i) => i.label === '__proto__'));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

describe('listDependencyNames / isSafePackageName', () => {
  it('collects unique names across groups', () => {
    const names = listDependencyNames(
      JSON.stringify({ dependencies: { a: '1', '@s/b': '1' }, devDependencies: { a: '1', c: '1' }, optionalDependencies: { d: '1' } }),
    );
    assert.deepEqual(names.sort(), ['@s/b', 'a', 'c', 'd']);
  });

  it('rejects names that could escape node_modules', () => {
    for (const bad of ['../x', '..', '.', 'a/b', '@s/../x', '/abs', 'C:\\x', 'a\\b', '@s', '@s/', '', 'a\0b', '%2e%2e']) {
      assert.equal(isSafePackageName(bad), false, bad);
    }
    for (const good of ['react', '@types/node', 'lodash.get', 'a-b_c', '@scope/pkg-name']) {
      assert.equal(isSafePackageName(good), true, good);
    }
  });

  it('drops unsafe names and survives invalid JSON', () => {
    assert.deepEqual(listDependencyNames('{"dependencies":{"../../etc":"1","ok":"1"}}'), ['ok']);
    assert.deepEqual(listDependencyNames('nope'), []);
  });
});

// ---------------------------------------------------------------------------

describe('summarizeMarkdown', () => {
  const readme = [
    '# CodeMap',
    '',
    '[![build](https://x/badge.svg)](https://x) ![logo](logo.png)',
    '',
    '<p align="center">html junk</p>',
    '',
    '[CodeMap](https://example.com) is an interactive architecture visualizer for TypeScript projects. It draws your imports as a graph.',
    '',
    '## Installation',
    '',
    '```bash',
    'npm install codemap',
    '# not a heading',
    '```',
    '',
    'Usage',
    '-----',
    '',
    'Open the command palette and run the architecture command. The graph updates live as you edit files.',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '### License',
    '',
    'MIT licensed.',
  ].join('\n');

  it('title, overview and outline', () => {
    const s = summarizeMarkdown(readme, 'README.md');
    assert.equal(s.kind, 'markdown');
    assert.equal(s.title, 'CodeMap');
    const overview = texts(s, 'Overview').join(' ');
    assert.match(overview, /^CodeMap is an interactive architecture visualizer/);
    assert.doesNotMatch(overview, /badge|html junk|https/);
    const outline = items(s, 'Outline');
    assert.deepEqual(outline.map((o) => o.label), ['CodeMap', 'Installation', 'Usage', 'License']);
    assert.deepEqual(outline.map((o) => o.line), [1, 9, 16, 25]);
    assert.deepEqual(outline.map((o) => o.level), [1, 2, 2, 3]);
  });

  it('stats, code languages and commands', () => {
    const s = summarizeMarkdown(readme, 'README.md');
    const f = facts(s, 'At a glance');
    assert.equal(f['Code blocks'], '2 (bash, ts)');
    assert.ok(Number(f.Words) > 20);
    assert.match(f['Reading time'], /min/);
    assert.deepEqual(items(s, 'Commands').map((i) => i.label), ['npm install codemap']);
    assert.match(s.headline, /Installation/);
    assert.match(s.headline, /License/);
  });

  it('key points come from the prose, not code', () => {
    const s = summarizeMarkdown(readme, 'README.md');
    const points = items(s, 'Key points').map((i) => i.label);
    assert.ok(points.length >= 1 && points.length <= 5);
    for (const p of points) {
      assert.doesNotMatch(p, /const x|npm install/);
    }
  });

  it('front matter title and empty files', () => {
    const s = summarizeMarkdown('---\ntitle: "Hello"\ntags: [a]\n---\nBody text here.', 'post.md');
    assert.equal(s.title, 'Hello');
    assert.equal(summarizeMarkdown('', 'empty.md').headline, 'Empty file.');
    assert.equal(summarizeMarkdown('   \n\n', 'blank.md').headline, 'Empty file.');
  });

  it('falls back to the file name when there is no heading', () => {
    assert.equal(summarizeMarkdown('Just some text.', 'docs/notes.md').title, 'notes.md');
  });

  it('an unterminated code fence does not swallow headings before it', () => {
    const s = summarizeMarkdown('# A\n\n## B\n\n```\n# not heading\n', 'x.md');
    assert.deepEqual(items(s, 'Outline').map((o) => o.label), ['A', 'B']);
  });

  it('handles CRLF line endings', () => {
    const s = summarizeMarkdown('# Title\r\n\r\nSome text.\r\n\r\n## Next\r\n', 'x.md');
    assert.deepEqual(items(s, 'Outline').map((o) => o.label), ['Title', 'Next']);
  });

  it('a huge single paragraph stays bounded', () => {
    const big = 'word '.repeat(200_000);
    const t0 = Date.now();
    const s = summarizeMarkdown(big, 'big.md');
    assert.ok(Date.now() - t0 < 3000, 'too slow');
    assert.ok(texts(s, 'Overview').join('').length <= 1200);
  });
});

describe('extractive', () => {
  it('splits sentences without breaking on e.g. or version numbers', () => {
    assert.deepEqual(splitSentences('Use v1.2 now. It works, e.g. on Node. Done!'), [
      'Use v1.2 now.',
      'It works, e.g. on Node.',
      'Done!',
    ]);
  });

  it('picks the most central sentences, in document order', () => {
    const text = [
      'The graph shows imports between files.',
      'Cats are nice.',
      'Each import in the graph is an edge between files.',
      'The graph updates when files change.',
    ].join(' ');
    const top = topSentences(text, 2);
    assert.equal(top.length, 2);
    assert.ok(!top.includes('Cats are nice.'));
    assert.ok(text.indexOf(top[0]) < text.indexOf(top[1]));
  });

  it('empty input', () => {
    assert.deepEqual(topSentences('', 3), []);
  });
});

// ---------------------------------------------------------------------------

describe('summarizeCode', () => {
  const src = [
    '/**',
    ' * User helpers. Talks to the database.',
    ' */',
    '',
    "import React from 'react';",
    "import { z } from 'zod';",
    "import { db } from './db';",
    "import type { User } from '../types';",
    '',
    '/** Loads one user by id. Throws if missing. */',
    'export async function getUser(id: string): Promise<User> { return db.get(id); }',
    '',
    'function helper() {}',
    '',
    '/** Shows a user card. */',
    'export const UserCard = ({ user }: { user: User }) => <div>{user.name}</div>;',
    '',
    'export class UserService {',
    '  constructor(private d: typeof db) {}',
    '  save(u: User) {}',
    '}',
    '',
    'export interface Options { a: string; b?: number }',
    'export type Id = string;',
    '',
    '/** Roles a user can have. */',
    'export enum Role { Admin = "admin", User = "user", Guest }',
    'const enum Flag { A = 1 }',
    '',
    'export default getUser;',
  ].join('\n');

  it('lists functions, components, classes, types and enums with lines', () => {
    const s = summarizeCode(src, '/ws/src/users.tsx');
    assert.equal(s.kind, 'code');
    assert.match(s.headline, /TypeScript \(React\)/);
    const fns = items(s, 'Functions (2)');
    assert.deepEqual(fns.map((f) => f.label), ['getUser(id)', 'helper()']);
    assert.equal(fns[0].line, 11);
    assert.equal(fns[0].badge, 'exported');
    assert.equal(fns[1].badge, undefined);
    assert.deepEqual(items(s, 'Components (1)').map((c) => c.label), ['UserCard({ user })']);
    const cls = items(s, 'Classes (1)')[0];
    assert.equal(cls.label, 'UserService');
    assert.match(cls.detail!, /constructor, save/);
    assert.deepEqual(items(s, 'Interfaces & types (2)').map((t) => t.label), ['Options', 'Id']);
    const enums = items(s, 'Enums (2)');
    assert.equal(enums[0].label, 'Role');
    assert.match(enums[0].detail!, /Admin, User, Guest/);
    assert.match(enums[0].detail!, /Roles a user can have/);
  });

  it('attaches the first sentence of JSDoc', () => {
    const s = summarizeCode(src, '/ws/src/users.tsx');
    const g = items(s, 'Functions (2)')[0];
    assert.equal(g.detail, 'Loads one user by id.');
    assert.equal(items(s, 'Components (1)')[0].detail, 'Shows a user card.');
  });

  it('file description and imports', () => {
    const s = summarizeCode(src, '/ws/src/users.tsx');
    assert.deepEqual(texts(s, 'About this file'), ['User helpers. Talks to the database.']);
    const imp = items(s, 'Imports (4)');
    assert.deepEqual(imp.map((i) => i.label), ['react', 'zod', './db', '../types']);
    assert.equal(imp[0].badge, 'package');
    assert.equal(imp[2].badge, 'local');
  });

  it('plain JavaScript (CommonJS) works', () => {
    const s = summarizeCode('const fs = require("fs");\nfunction a(x) {}\nmodule.exports = { a };', '/ws/a.js');
    assert.match(s.headline, /JavaScript/);
    assert.deepEqual(items(s, 'Functions (1)').map((f) => f.label), ['a(x)']);
    assert.deepEqual(items(s, 'Imports (1)').map((i) => i.label), ['fs']);
  });

  it('syntax errors and empty files do not throw', () => {
    assert.doesNotThrow(() => summarizeCode('export function (((', '/ws/bad.ts'));
    assert.equal(summarizeCode('', '/ws/empty.ts').headline, 'Empty file.');
  });

  it('does not treat a licence header followed by code as a declaration doc', () => {
    const s = summarizeCode('/** Copyright ACME. */\n\nexport function a() {}', '/ws/a.ts');
    assert.equal(items(s, 'Functions (1)')[0].detail, undefined);
    assert.deepEqual(texts(s, 'About this file'), ['Copyright ACME.']);
  });

  it('says so when a file has no declarations', () => {
    const s = summarizeCode("import './side-effect';\nconsole.log(1);", '/ws/main.ts');
    assert.match(s.headline, /no functions, classes or components/i);
  });
});

// ---------------------------------------------------------------------------

describe('config and other files', () => {
  it('tsconfig with comments and trailing commas', () => {
    const s = summarizeTsconfig(
      '{\n // comment\n "extends": "./base.json",\n "compilerOptions": { "target": "ES2022", "strict": true, "paths": { "@/*": ["src/*"] }, },\n "include": ["src"],\n}',
      'tsconfig.json',
    );
    assert.equal(s.kind, 'tsconfig');
    const f = facts(s, 'Compiler options');
    assert.equal(f.target, 'ES2022');
    assert.equal(f.strict, 'true');
    assert.equal(f.paths, '1 alias');
    assert.equal(facts(s, 'Overview').Extends, './base.json');
    assert.equal(facts(s, 'Overview').Include, 'src');
  });

  it('.env shows key names but never values', () => {
    const secret = 'sk_live_SUPERSECRET123';
    const s = summarizeEnv(`# db\nDATABASE_URL=postgres://u:${secret}@h/db\nexport API_KEY="${secret}"\n\nEMPTY=\nnot a line\n`, '.env');
    assert.deepEqual(items(s, 'Variables (3)').map((i) => i.label), ['DATABASE_URL', 'API_KEY', 'EMPTY']);
    assert.equal(JSON.stringify(s).includes(secret), false);
    assert.equal(JSON.stringify(s).includes('postgres'), false);
  });

  it('Dockerfile stages, ports and command', () => {
    const s = summarizeDockerfile(
      'FROM node:20 AS build\nWORKDIR /app\nRUN npm ci\nFROM nginx:alpine\nEXPOSE 80 443\nENV SECRET=abc\nCMD ["nginx", "-g", "daemon off;"]\n',
      'Dockerfile',
    );
    assert.deepEqual(items(s, 'Stages (2)').map((i) => i.label), ['node:20 AS build', 'nginx:alpine']);
    const f = facts(s, 'Overview');
    assert.equal(f.Ports, '80, 443');
    assert.equal(f['Work dir'], '/app');
    assert.match(f.Command, /nginx/);
    assert.equal(f['Env vars'], 'SECRET');
    assert.equal(JSON.stringify(s).includes('abc'), false);
  });

  it('GitHub workflow YAML', () => {
    const s = summarizeYaml(
      'name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n  lint:\n    runs-on: ubuntu-latest\n',
      '.github/workflows/ci.yml',
    );
    assert.equal(s.title, 'CI');
    assert.equal(facts(s, 'Overview').Triggers, 'push, pull_request');
    assert.deepEqual(items(s, 'Jobs (2)').map((i) => i.label), ['test', 'lint']);
  });

  it('generic YAML lists top-level keys', () => {
    const s = summarizeYaml('a: 1\nb:\n  c: 2\n# d: 3\n', 'config.yaml');
    assert.deepEqual(items(s, 'Top-level keys (2)').map((i) => i.label), ['a', 'b']);
  });

  it('generic JSON lists top-level keys with shapes', () => {
    const s = summarizeJson('{"a":1,"b":[1,2],"c":{"x":1},"d":"s","e":null}', 'data.json');
    assert.deepEqual(
      items(s, 'Top-level keys (5)').map((i) => `${i.label}:${i.detail}`),
      ['a:number', 'b:array (2 items)', 'c:object (1 key)', 'd:string', 'e:null'],
    );
    assert.match(summarizeJson('[1,2,3]', 'list.json').headline, /array of 3/);
    assert.ok(summarizeJson('{bad', 'x.json').notes.some((n) => /not valid JSON/.test(n)));
  });

  it('plain text gives stats and key sentences', () => {
    const s = summarizePlainText('First line here. Second sentence here.\nThird.', 'notes.txt');
    assert.equal(s.kind, 'text');
    assert.equal(facts(s, 'At a glance').Lines, '2');
  });
});

describe('detectSummaryKind / summarizeText', () => {
  it('routes by file name', () => {
    const cases: Array<[string, string]> = [
      ['/w/package.json', 'package-json'],
      ['/w/README.md', 'markdown'],
      ['/w/page.mdx', 'markdown'],
      ['/w/CHANGELOG.markdown', 'markdown'],
      ['/w/a.ts', 'code'],
      ['/w/a.tsx', 'code'],
      ['/w/a.mjs', 'code'],
      ['/w/a.cts', 'code'],
      ['/w/a.d.ts', 'code'],
      ['/w/tsconfig.json', 'tsconfig'],
      ['/w/tsconfig.build.json', 'tsconfig'],
      ['/w/jsconfig.json', 'tsconfig'],
      ['/w/.env', 'env'],
      ['/w/.env.local', 'env'],
      ['/w/.env.example', 'env'],
      ['/w/Dockerfile', 'dockerfile'],
      ['/w/api.Dockerfile', 'dockerfile'],
      ['/w/Dockerfile.prod', 'dockerfile'],
      ['/w/ci.yml', 'yaml'],
      ['/w/c.yaml', 'yaml'],
      ['/w/data.json', 'json'],
      ['/w/.eslintrc.json', 'json'],
      ['/w/notes.txt', 'text'],
      ['/w/LICENSE', 'text'],
      ['C:\\w\\PACKAGE.JSON', 'package-json'],
    ];
    for (const [f, k] of cases) {
      assert.equal(detectSummaryKind(f), k, f);
    }
  });

  it('dispatches and stamps the file name', () => {
    const s = summarizeText('/w/README.md', '# Hi');
    assert.equal(s.kind, 'markdown');
    assert.equal(s.fileName, 'README.md');
  });

  it('never throws for any kind on hostile input', () => {
    const inputs = ['', '\0\0\0', '{'.repeat(10_000), '#'.repeat(10_000), '```'.repeat(1000), '\uFEFF{"name":"bom"}'];
    for (const f of ['/w/package.json', '/w/a.md', '/w/a.ts', '/w/tsconfig.json', '/w/.env', '/w/Dockerfile', '/w/a.yml', '/w/a.json', '/w/a.txt']) {
      for (const text of inputs) {
        assert.doesNotThrow(() => summarizeText(f, text), `${f} ${JSON.stringify(text.slice(0, 10))}`);
      }
    }
  });

  it('a BOM before package.json still parses', () => {
    assert.equal(summarizeText('/w/package.json', '\uFEFF{"name":"bom","version":"1.0.0"}').title, 'bom@1.0.0');
  });
});

// ---------------------------------------------------------------------------

describe('renderSummaryHtml', () => {
  const evil: FileSummary = {
    fileName: '<img src=x onerror=alert(1)>.md',
    kind: 'markdown',
    title: '<script>alert(1)</script>',
    headline: '"quoted" & <b>bold</b>',
    notes: ['<i>note</i>'],
    sections: [
      {
        title: '<h1>S</h1>',
        blocks: [
          { type: 'text', text: '</p><script>x()</script>' },
          { type: 'facts', facts: [{ label: '<a>', value: '"><svg onload=1>' }] },
          { type: 'list', items: [{ label: 'fn" onclick="x', detail: '<u>d</u>', badge: '<b>', line: 12, level: 3 }], truncated: 4 },
        ],
      },
    ],
  };

  it('escapes every string', () => {
    const html = renderSummaryHtml(evil, { cspSource: 'vscode-resource:', nonce: 'abc123' });
    for (const raw of ['<script>alert', '<img src=x', '<b>bold', '<i>note', '<h1>S', '<svg onload', '<u>d', 'onclick="x']) {
      assert.equal(html.includes(raw), false, raw);
    }
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('strict CSP: only the nonce script runs', () => {
    const html = renderSummaryHtml(evil, { cspSource: 'vscode-resource:', nonce: 'abc123' });
    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /default-src 'none'/);
    assert.match(html, /script-src 'nonce-abc123'/);
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    assert.equal(scripts.length, 1);
    assert.match(scripts[0], /nonce="abc123"/);
  });

  it('items with a line are clickable, truncation is shown', () => {
    const html = renderSummaryHtml(evil, { cspSource: 'x', nonce: 'n' });
    assert.match(html, /data-line="12"/);
    assert.match(html, /4 more/);
  });

  it('escapeHtml', () => {
    assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  });
});

describe('parseSummaryPanelMessage', () => {
  it('accepts a reveal of a positive integer line', () => {
    assert.deepEqual(parseSummaryPanelMessage({ type: 'reveal', line: 3 }), { type: 'reveal', line: 3 });
  });

  it('rejects anything else', () => {
    for (const bad of [null, undefined, 'reveal', 1, {}, { type: 'reveal' }, { type: 'reveal', line: 0 }, { type: 'reveal', line: -1 },
      { type: 'reveal', line: 1.5 }, { type: 'reveal', line: '3' }, { type: 'reveal', line: Number.NaN }, { type: 'reveal', line: 1e12 }, { type: 'exec', line: 1 }]) {
      assert.equal(parseSummaryPanelMessage(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe('extension manifest', () => {
  const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  it('contributes a "Summarize" command on files in the explorer and editor', () => {
    const cmd = manifest.contributes.commands.find((c: { command: string }) => c.command === 'codemap.summarizeFile');
    assert.ok(cmd);
    assert.equal(cmd.title, 'Summarize');
    assert.equal(cmd.category, 'CodeMap');
    const explorer = manifest.contributes.menus['explorer/context'].find((m: { command: string }) => m.command === 'codemap.summarizeFile');
    assert.ok(explorer);
    assert.match(explorer.when, /!explorerResourceIsFolder/);
    for (const menu of ['editor/context', 'editor/title/context']) {
      assert.ok(manifest.contributes.menus[menu].some((m: { command: string }) => m.command === 'codemap.summarizeFile'), menu);
    }
  });
});

describe('summarizeCode: what each function does (no model)', () => {
  const SRC = [
    "import { useEffect, useState } from 'react';",
    'export function UserList() {',
    '  const [users, setUsers] = useState([]);',
    "  useEffect(() => { fetch('/api/users').then((r) => r.json()).then(setUsers); }, []);",
    '  return <ul>{users.map((u) => <li>{u}</li>)}</ul>;',
    '}',
    'export async function saveUser(db, user) {',
    "  if (!user) throw new Error('no user');",
    '  await db.user.create({ data: user });',
    '  localStorage.setItem("last", user.id);',
    '  return true;',
    '}',
    'export function add(a, b) {',
    '  return a + b;',
    '}',
    'export const log = (m) => { console.log(m); };',
  ].join('\n');
  const items = (s: FileSummary, title: RegExp) =>
    (s.sections.find((x) => title.test(x.title))?.blocks.find((b) => b.type === 'list') as { items: SummaryItem[] } | undefined)?.items ?? [];

  it('describes calls, state, hooks, network, database, storage, JSX, async and throws', () => {
    const s = summarizeCode(SRC, '/ws/src/users.tsx');
    const comp = items(s, /^Components/).find((i) => i.label.startsWith('UserList'))!;
    assert.match(comp.does ?? '', /network \(fetch\)/);
    assert.match(comp.does ?? '', /updates state \(setUsers\)/);
    assert.match(comp.does ?? '', /useState, useEffect/);
    assert.match(comp.does ?? '', /returns JSX/i);
    const fns = items(s, /^Functions/);
    const save = fns.find((i) => i.label.startsWith('saveUser'))!;
    assert.match(save.does ?? '', /^Async/);
    assert.match(save.does ?? '', /database \(db\.user\.create\)/);
    assert.match(save.does ?? '', /browser storage/);
    assert.match(save.does ?? '', /can throw/i);
    const add = fns.find((i) => i.label.startsWith('add'))!;
    assert.match(add.does ?? '', /returns a value/i);
    assert.doesNotMatch(add.does ?? '', /calls/i);
    const log = fns.find((i) => i.label.startsWith('log'))!;
    assert.match(log.does ?? '', /logs/i);
  });

  it('a huge function still gets a short description', () => {
    const body = Array.from({ length: 400 }, (_, i) => `  helper${i}();`).join('\n');
    const s = summarizeCode(`export function big() {\n${body}\n}\n`, '/ws/big.ts');
    const big = items(s, /^Functions/)[0]!;
    assert.ok((big.does ?? '').length <= 240, big.does);
    assert.match(big.does ?? '', /helper0/);
  });
});

describe('summarizeCode: what changed (Git)', () => {
  const OLD = [
    'export function add(a, b) {',
    '  return a + b;',
    '}',
    'export function keep() {',
    '  return 1;',
    '}',
    'export function gone() {',
    '  return 0;',
    '}',
  ].join('\n');
  const NEW = [
    'export function add(a, b) {',
    '  return a + b + 1;',
    '}',
    'export function keep() {',
    '  return 1;',
    '}',
    'export async function fresh(id) {',
    '  return fetch(`/x/${id}`);',
    '}',
  ].join('\n');
  const changed = (s: FileSummary) => s.sections[0]!;
  const list = (s: FileSummary) => (changed(s).blocks.find((b) => b.type === 'list') as { items: SummaryItem[] }).items;

  it('a new file (untracked): every function is listed as new, first section', () => {
    const s = summarizeCode(NEW, '/ws/a.ts', { changes: { status: 'untracked' } });
    assert.match(changed(s).title, /^What changed/);
    assert.match(JSON.stringify(changed(s)), /New file, not in Git yet/);
    assert.deepEqual(list(s).map((i) => [i.label.split('(')[0], i.badge]), [
      ['add', 'new'],
      ['keep', 'new'],
      ['fresh', 'new'],
    ]);
    assert.match(list(s)[2]!.does ?? '', /network/);
  });

  it('a modified file: new, changed and removed functions; untouched ones are left out', () => {
    const s = summarizeCode(NEW, '/ws/a.ts', { changes: { status: 'modified', oldText: OLD, changedLines: [[2, 2], [7, 9]] } });
    assert.deepEqual(list(s).map((i) => [i.label.split('(')[0], i.badge]), [
      ['add', 'changed'],
      ['fresh', 'new'],
      ['gone', 'removed'],
    ]);
    assert.equal(list(s)[2]!.line, undefined, 'removed functions have no line to jump to');
    assert.match(s.headline, /1 new, 1 changed, 1 removed/);
  });

  it('an unnamed default export is matched with its HEAD copy, not shown as new + removed', () => {
    const old = 'export default function () {\n  return 1;\n}\n';
    const now = 'export default function () {\n  return 2;\n}\n';
    const s = summarizeCode(now, '/ws/src/page.tsx', { changes: { status: 'modified', oldText: old, changedLines: [[2, 2]] } });
    assert.deepEqual(list(s).map((i) => i.badge), ['changed']);
    assert.match(s.headline, /1 changed\./);
  });

  it('changes outside any function are said so, with the lines', () => {
    const s = summarizeCode(NEW, '/ws/a.ts', { changes: { status: 'modified', oldText: NEW, changedLines: [[10, 12]] } });
    assert.match(JSON.stringify(changed(s)), /outside functions/);
    assert.match(JSON.stringify(changed(s)), /lines 10–12/);
  });

  it('no changes option: no What changed section', () => {
    assert.equal(summarizeCode(NEW, '/ws/a.ts').sections.some((x) => /^What changed/.test(x.title)), false);
  });
});

describe('summarizeCode with a symbol: one function, class or method', () => {
  const SRC = [
    "import axios from 'axios';",
    "import { hash } from './crypto';",
    '',
    'function validate(user) {',
    '  return !!user;',
    '}',
    '',
    '/** Saves a user and notifies the API. */',
    'export async function saveUser(db, user) {',
    "  if (!validate(user)) throw new Error('bad');",
    '  await db.user.create({ data: { ...user, pw: hash(user.pw) } });',
    "  await axios.post('/notify', user);",
    '  return true;',
    '}',
    '',
    'export function handler(req) {',
    '  return saveUser(req.db, req.body);',
    '}',
    '',
    'export class UserService {',
    '  load(id) {',
    '    return this.fetchOne(id);',
    '  }',
    '  fetchOne(id) {',
    '    return fetch(`/u/${id}`);',
    '  }',
    '}',
  ].join('\n');
  const section = (s: FileSummary, title: RegExp) => s.sections.find((x) => title.test(x.title));
  const listItems = (s: FileSummary, title: RegExp) =>
    (section(s, title)?.blocks.find((b) => b.type === 'list') as { items: SummaryItem[] } | undefined)?.items ?? [];

  it('a function: what it does, what it calls (and from where), who uses it in this file', () => {
    const s = summarizeCode(SRC, '/ws/src/users.ts', { symbol: { name: 'saveUser', line: 9 } });
    assert.equal(s.title, 'saveUser(db, user)');
    assert.match(s.headline, /exported async function in users\.ts, lines 9–14/i);
    assert.match(JSON.stringify(section(s, /^What it does/)), /Saves a user and notifies the API/);
    assert.match(JSON.stringify(section(s, /^What it does/)), /uses the database \(db\.user\.create\)/);
    const calls = listItems(s, /^Calls/);
    assert.deepEqual(
      calls.map((i) => [i.label, i.badge, i.line]),
      [
        ['validate()', 'this file', 4],
        ['hash()', 'local', 2],
        ['axios.post()', 'package', 1],
      ],
    );
    assert.match(calls[1]!.detail ?? '', /from \.\/crypto/);
    assert.deepEqual(listItems(s, /^Used in this file by/).map((i) => [i.label, i.line]), [['handler(req)', 16]]);
    assert.ok(s.sections.some((x) => /^At a glance/.test(x.title)));
  });

  it('a method: this.x() calls resolve to the class method', () => {
    const s = summarizeCode(SRC, '/ws/src/users.ts', { symbol: { name: 'UserService.load' } });
    assert.equal(s.title, 'UserService.load(id)');
    assert.deepEqual(listItems(s, /^Calls/).map((i) => [i.label, i.badge, i.line]), [['this.fetchOne()', 'this file', 24]]);
  });

  it('a class: its methods and what each does', () => {
    const s = summarizeCode(SRC, '/ws/src/users.ts', { symbol: { name: 'UserService', line: 20 } });
    assert.equal(s.title, 'UserService');
    const methods = listItems(s, /^Methods/);
    assert.deepEqual(methods.map((i) => i.label), ['load(id)', 'fetchOne(id)']);
    assert.match(methods[1]!.does ?? '', /network \(fetch\)/);
  });

  it('a function that is not there (renamed / removed): whole-file summary with a note', () => {
    const s = summarizeCode(SRC, '/ws/src/users.ts', { symbol: { name: 'gone' } });
    assert.equal(s.title, 'users.ts');
    assert.ok(s.notes.some((n) => /gone.*not found/i.test(n)));
  });

  it('two declarations with the same name: the one nearest the given line', () => {
    const two = 'function f() { return a(); }\nfunction a() {}\nfunction f() { return b(); }\nfunction b() {}\n';
    const s = summarizeCode(two, '/ws/x.ts', { symbol: { name: 'f', line: 3 } });
    assert.deepEqual(listItems(s, /^Calls/).map((i) => i.label), ['b()']);
  });

  it('with Git changes: says whether this function is new, changed or untouched', () => {
    const old = SRC.replace("  await axios.post('/notify', user);\n", '');
    const at = (name: string, ranges: Array<[number, number]>) =>
      JSON.stringify(section(summarizeCode(SRC, '/ws/src/users.ts', { symbol: { name }, changes: { status: 'modified', oldText: old, changedLines: ranges } }), /^What changed/));
    assert.match(at('saveUser', [[12, 12]]), /Changed since the last commit/);
    assert.match(at('handler', [[12, 12]]), /Not changed since the last commit/);
    assert.match(
      JSON.stringify(section(summarizeCode(SRC, '/ws/src/users.ts', { symbol: { name: 'handler' }, changes: { status: 'untracked' } }), /^What changed/)),
      /New file/,
    );
  });
});

describe('parseSummarySymbol (command argument)', () => {
  it('accepts { name, line? }; rejects Explorer multi-select arrays and junk', () => {
    assert.deepEqual(parseSummarySymbol({ name: 'UserService.load', line: 4 }), { name: 'UserService.load', line: 4 });
    assert.deepEqual(parseSummarySymbol({ name: 'f' }), { name: 'f' });
    for (const bad of [undefined, null, [], [{ name: 'f' }], 'f', { name: '' }, { name: 'x'.repeat(600) }, { name: 'f', line: -1 }, { name: 'f', line: 1.5 }]) {
      assert.equal(parseSummarySymbol(bad), undefined, JSON.stringify(bad));
    }
  });
});
