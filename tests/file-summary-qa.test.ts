/**
 * Regression tests for the QA findings on the file summaries (docs/14 § Known
 * gaps, "Summarize: …"): speed, secrets, directive comments, Markdown edge
 * cases, header detection and component detection.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as ts from 'typescript';
import type { FileSummary, SummaryItem } from '../src/summary/types.ts';
import { extractDeclarations } from '../src/parser/extractDeclarations.ts';
import { summarizeText, detectSummaryKind } from '../src/summary/summarize.ts';
import { summarizeCode } from '../src/summary/code.ts';
import { summarizeMarkdown } from '../src/summary/markdown.ts';
import { summarizeDockerfile } from '../src/summary/configFiles.ts';
import { redactSecrets, isSensitiveFileName } from '../src/summary/secrets.ts';

const titles = (s: FileSummary) => s.sections.map((x) => x.title);
function items(s: FileSummary, prefix: string): SummaryItem[] {
  const sec = s.sections.find((x) => x.title.startsWith(prefix));
  assert.ok(sec, `missing section ${prefix} in [${titles(s).join(', ')}]`);
  return sec.blocks.flatMap((b) => (b.type === 'list' ? b.items : []));
}
function facts(s: FileSummary, title: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of s.sections.find((x) => x.title === title)?.blocks ?? []) {
    if (b.type === 'facts') {
      for (const f of b.facts) {
        out[f.label] = f.value;
      }
    }
  }
  return out;
}
const json = (s: FileSummary) => JSON.stringify(s);

// ---------------------------------------------------------------------------

describe('QA 1–2: large inputs stay fast', () => {
  it('a TS file with 20 000 functions costs little more than parsing it (was O(n²), ~8 s)', () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `export function f${i}(a, b) { return a + b; }`).join('\n');
    // Calibrate on this machine's current load: parse + extract alone.
    const p0 = Date.now();
    extractDeclarations(ts.createSourceFile('/w/big.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
    const parseMs = Date.now() - p0;
    const t0 = Date.now();
    const s = summarizeCode(text, '/w/big.ts');
    const ms = Date.now() - t0;
    assert.match(s.headline, /20000 functions/);
    // The quadratic version spent ~8× the parse time on top of it.
    assert.ok(ms < parseMs * 3 + 500, `summary ${ms} ms vs parse ${parseMs} ms`);
  });

  it('many components and classes do not go quadratic either', () => {
    const text = Array.from({ length: 5_000 }, (_, i) => `export class C${i} { a() {} b() {} }\nexport function P${i}() { return <div/>; }`).join('\n');
    const t0 = Date.now();
    summarizeCode(text, '/w/big.tsx');
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  });

  it('a Dockerfile with 150 000 continuation lines finishes quickly', () => {
    const text = 'FROM node:20\nRUN echo \\\n' + '  a \\\n'.repeat(150_000) + '  done\n';
    const t0 = Date.now();
    const s = summarizeDockerfile(text, 'Dockerfile');
    const ms = Date.now() - t0;
    assert.ok(ms < 2000, `took ${ms} ms`);
    assert.equal(facts(s, 'Overview')['RUN steps'], '1');
  });

  it('continuations still join correctly, skipping comment lines inside', () => {
    const s = summarizeDockerfile('FROM a\nRUN x \\\n  # note\n  && y\nEXPOSE \\\n  8080\nCMD ["n"]\n', 'Dockerfile');
    const f = facts(s, 'Overview');
    assert.equal(f['RUN steps'], '1');
    assert.equal(f.Ports, '8080');
    assert.equal(f.Command, 'n');
  });
});

// ---------------------------------------------------------------------------

describe('QA 3: secrets outside .env files', () => {
  it('redactSecrets hides values, keeps ordinary text', () => {
    const cases: Array<[string, string]> = [
      ['password=hunter2', 'hunter2'],
      ['export API_KEY="sk_live_1234567890abcdefghij"', 'sk_live_1234567890abcdefghij'],
      ['DB_PASSWORD: hunter2', 'hunter2'],
      ['node app.js --password hunter2', 'hunter2'],
      ['node app.js --token=abc123secret', 'abc123secret'],
      ['postgres://admin:s3cr3tpass@db:5432/app', 's3cr3tpass'],
      ['use ghp_abcdefghijklmnopqrstuvwxyz0123456789 here', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['key AKIAIOSFODNN7EXAMPLE now', 'AKIAIOSFODNN7EXAMPLE'],
      ['//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789', 'npm_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123_-xyz', 'eyJzdWIiOiIxMjM0In0'],
      ['blob wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY end', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    ];
    for (const [input, secret] of cases) {
      const out = redactSecrets(input);
      assert.equal(out.includes(secret), false, `${input} → ${out}`);
    }
    for (const plain of [
      'Run npm install to set up the project.',
      'Commit 3f786850e387550fdab836ed7e6dc881de23001b fixed it.',
      'The password field is required on the login form.',
      'Set the token in your settings before you start.',
      'See https://example.com/docs/getting-started for more.',
    ]) {
      assert.equal(redactSecrets(plain), plain);
    }
  });

  it('.envrc, .npmrc, .yarnrc, .pypirc list keys only', () => {
    for (const name of ['.envrc', '.npmrc', '.yarnrc', '.pypirc', '.flaskenv']) {
      assert.equal(detectSummaryKind(`/w/${name}`), 'env', name);
    }
    const envrc = summarizeText('/w/.envrc', 'export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY\nexport DB_PASSWORD="hunter2 is it"\n');
    assert.deepEqual(items(envrc, 'Variables').map((i) => i.label), ['AWS_SECRET_ACCESS_KEY', 'DB_PASSWORD']);
    assert.doesNotMatch(json(envrc), /hunter2|wJalr/);
    const npmrc = summarizeText('/w/.npmrc', '//registry.npmjs.org/:_authToken=npm_SECRET1234567890abcdef\nregistry=https://registry.npmjs.org/\n; comment=x\n');
    assert.deepEqual(items(npmrc, 'Variables').map((i) => i.label), ['//registry.npmjs.org/:_authToken', 'registry']);
    assert.doesNotMatch(json(npmrc), /npm_SECRET|registry\.npmjs\.org\/"/);
  });

  it('files named like secrets, and private keys, show no content', () => {
    assert.equal(isSensitiveFileName('secrets.txt'), true);
    assert.equal(isSensitiveFileName('id_rsa'), true);
    assert.equal(isSensitiveFileName('server.pem'), true);
    assert.equal(isSensitiveFileName('.netrc'), true);
    assert.equal(isSensitiveFileName('notes.txt'), false);
    for (const [name, text] of [
      ['secrets.txt', 'The production password is CorrectHorseBatteryStaple and it rotates monthly.'],
      ['id_rsa', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n'],
      ['notes.txt', 'My key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n'],
      ['.netrc', 'machine api.example.com login me password hunter2\n'],
    ]) {
      const s = summarizeText(`/w/${name}`, text);
      assert.doesNotMatch(json(s), /CorrectHorse|b3BlbnNz|MIIEpA|hunter2/, name);
      assert.ok(s.notes.some((n) => /hidden/i.test(n)), name);
    }
  });

  it('plain text key points are redacted', () => {
    const s = summarizeText('/w/notes.txt', 'The database password=hunter2 is used for production work. Our token is ghp_abcdefghijklmnopqrstuvwxyz0123456789 for the deploy bot today. Everything else is normal prose here.');
    assert.doesNotMatch(json(s), /hunter2|ghp_abcdef/);
    assert.match(json(s), /Everything else is normal prose here/);
  });

  it('Dockerfile command, package.json scripts and Markdown commands are redacted', () => {
    const d = summarizeText('/w/Dockerfile', 'FROM node\nCMD ["node", "app.js", "--password", "hunter2"]\n');
    assert.match(facts(d, 'Overview').Command, /node app\.js --password/);
    assert.doesNotMatch(json(d), /hunter2/);

    const p = summarizeText('/w/package.json', JSON.stringify({ scripts: { deploy: 'deploy --token=abc123secret', db: 'psql postgres://u:pw1234@h/db' } }));
    assert.doesNotMatch(json(p), /abc123secret|pw1234/);

    const m = summarizeText('/w/README.md', '# App\n\nConnect with postgres://admin:s3cr3tpass@db:5432/app to get started today.\n\n```sh\nexport API_KEY=sk_live_1234567890abcdefghij\nnpm start\n```\n');
    assert.doesNotMatch(json(m), /s3cr3tpass|sk_live_1234/);
    assert.ok(items(m, 'Commands').some((i) => i.label === 'npm start'));
  });

  it('code files whose names mention tokens are still summarized', () => {
    const s = summarizeText('/w/src/tokenService.ts', 'export function issueToken() {}');
    assert.deepEqual(items(s, 'Functions').map((i) => i.label), ['issueToken()']);
  });
});

// ---------------------------------------------------------------------------

describe('QA 4: tool directives are not documentation', () => {
  it('eslint / istanbul / ts directives give no description', () => {
    const s = summarizeCode(
      [
        '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
        'export function a(x: any) {}',
        '',
        '/* istanbul ignore next */',
        'export function b() {}',
        '',
        '// prettier-ignore',
        'export function c() {}',
        '',
        '/* c8 ignore next 3 */',
        'export function d() {}',
      ].join('\n'),
      '/w/x.ts',
    );
    for (const f of items(s, 'Functions')) {
      assert.equal(f.detail, undefined, f.label);
    }
  });

  it('a directive at the top of the file is not the file description', () => {
    const s = summarizeCode("/* eslint-disable */\n\n/** Real header. */\n\nimport x from 'x';\nexport function a() {}\n", '/w/x.ts');
    assert.deepEqual(s.sections.find((x) => x.title === 'About this file')?.blocks, [{ type: 'text', text: 'Real header.' }]);
    const only = summarizeCode('/* eslint-disable */\n\nexport function a() {}\n', '/w/y.ts');
    assert.equal(titles(only).includes('About this file'), false);
  });

  it('JSDoc above a directive is still found', () => {
    const s = summarizeCode('/** Parses a row. */\n// eslint-disable-next-line complexity\nexport function parse() {}', '/w/x.ts');
    assert.equal(items(s, 'Functions')[0].detail, 'Parses a row.');
  });
});

// ---------------------------------------------------------------------------

describe('QA 5: Markdown edge cases', () => {
  it('multi-line setext headings', () => {
    const s = summarizeMarkdown('Line one\nline two\n---\n\nText under it goes here today.\n\nTitle\nspans\n===\n', 'x.md');
    const o = items(s, 'Outline');
    assert.deepEqual(o.map((i) => [i.label, i.level, i.line]), [['Line one line two', 2, 1], ['Title spans', 1, 7]]);
  });

  it('indented code blocks are code, not prose', () => {
    const s = summarizeMarkdown('# T\n\nIntro text for this document is here.\n\n    const secretFunction = doSomething(withArgs);\n    anotherCall(aaa, bbb, ccc, ddd);\n\nMore prose about things that matter here.\n', 'i.md');
    assert.doesNotMatch(json(s), /secretFunction|anotherCall/);
    assert.equal(facts(s, 'At a glance')['Code blocks'], '1');
  });

  it('indented lines that continue a paragraph or list item stay prose', () => {
    const lazy = summarizeMarkdown('A paragraph line that has words\n    continued here with more words.\n', 'l.md');
    assert.equal(facts(lazy, 'At a glance')['Code blocks'], undefined);
    const list = summarizeMarkdown('- item one is here\n\n    continued item text is here too\n', 'l.md');
    assert.equal(facts(list, 'At a glance')['Code blocks'], undefined);
  });

  it('folded and literal front-matter titles', () => {
    assert.equal(summarizeMarkdown('---\ntitle: >\n  Folded\n  title\n---\n# Real\n', 'f.md').title, 'Folded title');
    assert.equal(summarizeMarkdown('---\ntitle: |-\n  Literal\n---\nbody\n', 'f.md').title, 'Literal');
    assert.equal(summarizeMarkdown('---\ntitle: >\n---\n# Real\n', 'f.md').title, 'Real');
  });

  it('"Covers" lists topic sections, not headings that merely mention a topic word', () => {
    const s = summarizeMarkdown('# Doc\n\n## 3. TypeScript compiler API as the parser\n\n## Where to add features (decision-aligned)\n\n## Installation\n\n## Usage\n', 'd.md');
    assert.match(s.headline, /Covers: Installation, Usage\./);
  });
});

// ---------------------------------------------------------------------------

describe('QA 6: file header and component detection', () => {
  it("'use client' / 'use strict' before the header comment", () => {
    const s = summarizeCode("'use client';\n/** Page header. */\n\nimport React from 'react';\nexport function Header() { return <h1/>; }\n", '/w/x.tsx');
    assert.deepEqual(s.sections.find((x) => x.title === 'About this file')?.blocks, [{ type: 'text', text: 'Page header.' }]);
    const js = summarizeCode('"use strict";\n// Helpers for dates.\n\nfunction a() {}\n', '/w/x.js');
    assert.ok(titles(js).includes('About this file'));
  });

  it('only real React components are listed as components in .tsx', () => {
    const s = summarizeCode(
      [
        "import React from 'react';",
        'export class Store {}',
        'export class Old extends React.Component { render() { return <div/>; } }',
        'export class Pure extends PureComponent {}',
        'export function ParseRow(r: string) { return r; }',
        'export function Card() { return <div/>; }',
        'export const Memo = React.memo(() => <i/>);',
        'export const Typed: React.FC = () => null;',
        'export const Arrow = () => <></>;',
        'export const Upper = 5;',
      ].join('\n'),
      '/w/x.tsx',
    );
    assert.deepEqual(items(s, 'Components').map((i) => i.label.replace(/\(.*$/, '')).sort(), ['Arrow', 'Card', 'Memo', 'Old', 'Pure', 'Typed']);
    assert.deepEqual(items(s, 'Classes').map((i) => i.label), ['Store']);
    assert.deepEqual(items(s, 'Functions').map((i) => i.label), ['ParseRow(r)']);
  });

  it('an anonymous default-exported component takes the file name', () => {
    const s = summarizeCode('export default function () { return <main/>; }\n', '/w/app/Page.tsx');
    assert.deepEqual(items(s, 'Components').map((i) => i.label), ['Page()']);
  });
});
