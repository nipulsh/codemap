/**
 * File summary end to end: real files on disk → FileSummaryService (reads,
 * size/binary guards, node_modules description lookup) → summarizers →
 * the panel's HTML.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { FileSummaryService, isInside, nodeFileReader, MAX_SUMMARY_BYTES, type FileReader } from '../src/summary/FileSummaryService.ts';
import { renderSummaryHtml } from '../src/summary/render.ts';
import { execFileSync } from 'node:child_process';
import { GitStatusService } from '../src/explorer/gitStatus.ts';
import { normalizePath } from '../src/utils/path.ts';
import type { FileSummary, SummaryItem } from '../src/summary/types.ts';

function listItems(s: FileSummary, titlePrefix: string): SummaryItem[] {
  const sec = s.sections.find((x) => x.title.startsWith(titlePrefix));
  assert.ok(sec, `missing section ${titlePrefix}`);
  return sec.blocks.flatMap((b) => (b.type === 'list' ? b.items : []));
}

function write(path: string, content: string | Buffer): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

describe('FileSummaryService (integration)', () => {
  let outside: string;
  let ws: string;

  before(() => {
    outside = mkdtempSync(join(tmpdir(), 'codemap-summary-'));
    ws = join(outside, 'work space');
    // Outside the workspace: must never be read.
    write(join(outside, 'node_modules', 'leaky', 'package.json'), JSON.stringify({ description: 'OUTSIDE-WORKSPACE' }));
    write(join(outside, 'secret', 'package.json'), JSON.stringify({ description: 'SECRET-DESCRIPTION' }));

    write(join(ws, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }));
    write(join(ws, 'node_modules', 'react', 'package.json'), JSON.stringify({ description: 'React is a <b>JavaScript</b> library' }));
    write(join(ws, 'node_modules', '@scope', 'util', 'package.json'), JSON.stringify({ description: 'Scoped helper' }));
    write(join(ws, 'node_modules', 'broken', 'package.json'), '{ not json');
    write(join(ws, 'node_modules', 'weird', 'package.json'), JSON.stringify({ description: { nested: true } }));
    write(join(ws, 'node_modules', 'long', 'package.json'), JSON.stringify({ description: 'x'.repeat(5000) }));

    write(
      join(ws, 'packages', 'app', 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '0.1.0',
        dependencies: { react: '^18', '@scope/util': '1', local: '1', missing: '1', broken: '1', weird: '1', long: '1', leaky: '1', '../../../secret': '1' },
      }),
    );
    write(join(ws, 'packages', 'app', 'node_modules', 'local', 'package.json'), JSON.stringify({ description: 'Nearest copy wins' }));
    write(join(ws, 'node_modules', 'local', 'package.json'), JSON.stringify({ description: 'Hoisted copy' }));

    write(join(ws, 'README.md'), '# Demo\n\nDemo is a tiny <app> for tests.\n\n## Usage\n\n```sh\nnpm start\n```\n');
    write(join(ws, 'src', 'a.ts'), '/** Adds. */\nexport function add(a: number, b: number) { return a + b; }\nexport enum E { X, Y }\n');
    write(join(ws, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]));
    write(join(ws, 'huge.md'), Buffer.alloc(MAX_SUMMARY_BYTES + 1, 0x61));
  });

  after(() => rmSync(outside, { recursive: true, force: true }));

  const service = () => new FileSummaryService(nodeFileReader);

  it('package.json gets descriptions from installed packages, nearest node_modules first', async () => {
    const s = await service().summarize(join(ws, 'packages', 'app', 'package.json'), { workspaceRoot: ws });
    const deps = new Map(listItems(s, 'Dependencies').map((d) => [d.label, d.detail]));
    assert.match(deps.get('react')!, /JavaScript/);
    assert.equal(deps.get('@scope/util'), 'Scoped helper');
    assert.equal(deps.get('local'), 'Nearest copy wins');
    assert.equal(deps.get('missing'), undefined);
    assert.equal(deps.get('broken'), undefined);
    assert.equal(deps.get('weird'), undefined);
    assert.ok(deps.get('long')!.length <= 300, 'description is capped');
  });

  it('never reads outside the workspace root, even via a crafted dependency name', async () => {
    const s = await service().summarize(join(ws, 'packages', 'app', 'package.json'), { workspaceRoot: ws });
    const json = JSON.stringify(s);
    assert.equal(json.includes('OUTSIDE-WORKSPACE'), false);
    assert.equal(json.includes('SECRET-DESCRIPTION'), false);
  });

  it('reads only package.json files under node_modules', async () => {
    const seen: string[] = [];
    const spy: FileReader = {
      readFile: async (p) => {
        seen.push(p);
        return nodeFileReader.readFile(p);
      },
      size: (p) => nodeFileReader.size(p),
    };
    await new FileSummaryService(spy).summarize(join(ws, 'packages', 'app', 'package.json'), { workspaceRoot: ws });
    const lookups = seen.slice(1);
    assert.ok(lookups.length > 0);
    for (const p of lookups) {
      assert.match(p.replace(/\\/g, '/'), /\/node_modules\/(@[^/]+\/)?[^/]+\/package\.json$/);
      assert.ok(p.startsWith(ws), p);
    }
  });

  it('without a workspace root, lookups stay in the file\'s own folder', async () => {
    const s = await service().summarize(join(ws, 'packages', 'app', 'package.json'));
    const deps = new Map(listItems(s, 'Dependencies').map((d) => [d.label, d.detail]));
    assert.equal(deps.get('local'), 'Nearest copy wins');
    assert.doesNotMatch(deps.get('react') ?? '', /JavaScript/, 'root node_modules is not consulted');
  });

  it('uses the editor text when given (unsaved changes)', async () => {
    const s = await service().summarize(join(ws, 'README.md'), { text: '# Edited\n\nNot saved yet.' });
    assert.equal(s.title, 'Edited');
  });

  it('binary, oversized and missing files give a clear note', async () => {
    const bin = await service().summarize(join(ws, 'logo.png'));
    assert.equal(bin.kind, 'unsupported');
    assert.ok(bin.notes.some((n) => /binary/i.test(n)));

    const big = await service().summarize(join(ws, 'huge.md'));
    assert.equal(big.kind, 'unsupported');
    assert.ok(big.notes.some((n) => /too large/i.test(n)));

    const tooBigText = await service().summarize(join(ws, 'README.md'), { text: 'a'.repeat(MAX_SUMMARY_BYTES + 1) });
    assert.equal(tooBigText.kind, 'unsupported');

    const missing = await service().summarize(join(ws, 'nope.md'));
    assert.equal(missing.kind, 'unsupported');
    assert.ok(missing.notes.some((n) => /could not read/i.test(n)));
  });

  it('README and TypeScript files render to escaped HTML with jump-to-line items', async () => {
    const readme = await service().summarize(join(ws, 'README.md'), { workspaceRoot: ws });
    const html = renderSummaryHtml(readme, { cspSource: 'vscode-webview:', nonce: 'n0nce' });
    assert.match(html, /Demo is a tiny &lt;app&gt; for tests\./);
    assert.match(html, /npm start/);
    assert.match(html, /data-line="5"/, 'outline item for "Usage"');

    const code = await service().summarize(join(ws, 'src', 'a.ts'), { workspaceRoot: ws });
    const codeHtml = renderSummaryHtml(code, { cspSource: 'vscode-webview:', nonce: 'n0nce' });
    assert.match(codeHtml, /add\(a, b\)/);
    assert.match(codeHtml, /Adds\./);
    assert.match(codeHtml, /X, Y/);
    assert.match(codeHtml, /data-line="2"/);
  });

  it('package descriptions with HTML are escaped in the panel', async () => {
    const s = await service().summarize(join(ws, 'packages', 'app', 'package.json'), { workspaceRoot: ws });
    const html = renderSummaryHtml(s, { cspSource: 'x', nonce: 'n' });
    assert.equal(html.includes('<b>JavaScript</b>'), false);
    assert.ok(html.includes('&lt;b&gt;JavaScript&lt;/b&gt;'));
  });

  it('a package.json with hundreds of dependencies stays bounded', async () => {
    const deps: Record<string, string> = {};
    for (let i = 0; i < 2000; i++) {
      deps[`pkg-${i}`] = '1.0.0';
    }
    write(join(ws, 'many', 'package.json'), JSON.stringify({ name: 'many', dependencies: deps }));
    const seen: string[] = [];
    const spy: FileReader = {
      readFile: async (p) => {
        seen.push(p);
        return nodeFileReader.readFile(p);
      },
      size: (p) => nodeFileReader.size(p),
    };
    const s = await new FileSummaryService(spy).summarize(join(ws, 'many', 'package.json'), { workspaceRoot: ws });
    assert.match(s.headline, /2000 dependencies/);
    assert.ok(seen.length <= 1 + 500 * 2, `too many reads: ${seen.length}`);
  });
});

describe('isInside (graph right-click → Summarize stays in the workspace)', () => {
  const root = join(tmpdir(), 'ws-root');
  it('accepts the root and files under it', () => {
    assert.equal(isInside(root, root), true);
    assert.equal(isInside(root, join(root, 'README.md')), true);
    assert.equal(isInside(root, join(root, 'src', 'a.ts')), true);
  });
  it('refuses parents, siblings and `..` escapes', () => {
    assert.equal(isInside(root, join(root, '..', 'secret.txt')), false);
    assert.equal(isInside(root, `${root}-other${sep}a.ts`), false);
    assert.equal(isInside(root, tmpdir()), false);
  });
});

describe('what changed: real Git repo → GitStatusService.fileChanges → summary → HTML', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
  const put = (rel: string, text: string) => {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  const changedItems = (s: FileSummary) =>
    ((s.sections[0]!.blocks.find((b) => b.type === 'list') as { items: SummaryItem[] } | undefined)?.items ?? []).map(
      (i) => `${i.label.split('(')[0]}:${i.badge}`,
    );

  before(() => {
    repo = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-sumgit-')));
    git('init', '-q');
    put('src/svc.ts', 'export function load(id: string) {\n  return id;\n}\nexport function keep() {\n  return 1;\n}\n');
    put('README.md', '# App\n\nIntro paragraph for the app.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it('modified code file: changed + new functions, with what they do, escaped in HTML', async () => {
    put(
      'src/svc.ts',
      'export async function load(id: string) {\n  const r = await fetch(`/api/${id}`);\n  return r.json();\n}\nexport function keep() {\n  return 1;\n}\nexport function added(x: number) {\n  return x < 2 ? "<b>" : save(x);\n}\n',
    );
    const file = `${repo}/src/svc.ts`;
    const changes = await new GitStatusService(repo).fileChanges(file);
    assert.equal(changes?.status, 'modified');
    assert.ok(changes?.oldText?.includes('return id'), 'HEAD version read');
    const s = await new FileSummaryService(nodeFileReader).summarize(file, { workspaceRoot: repo, changes });
    assert.match(s.sections[0]!.title, /^What changed/);
    assert.deepEqual(changedItems(s), ['load:changed', 'added:new']);
    const html = renderSummaryHtml(s, { cspSource: 'x', nonce: 'n' });
    assert.match(html, /What it does:<\/span> Async; talks to the network \(fetch\)/);
    assert.match(html, /Calls save/);
  });

  it('new (untracked) code file: every function is new', async () => {
    put('src/fresh.ts', 'export function a() {}\nexport function b() { return 1; }\n');
    const file = `${repo}/src/fresh.ts`;
    const changes = await new GitStatusService(repo).fileChanges(file);
    assert.deepEqual(changes, { status: 'untracked' });
    const s = await new FileSummaryService(nodeFileReader).summarize(file, { changes });
    assert.deepEqual(changedItems(s), ['a:new', 'b:new']);
  });

  it('modified Markdown: "What changed" says where', async () => {
    put('README.md', '# App\n\nIntro paragraph for the app.\n\n## Setup\n\nRun it.\n');
    const file = `${repo}/README.md`;
    const changes = await new GitStatusService(repo).fileChanges(file);
    const s = await new FileSummaryService(nodeFileReader).summarize(file, { changes });
    assert.equal(s.sections[0]!.title, 'What changed');
    assert.match(JSON.stringify(s.sections[0]), /Modified since the last commit/);
    assert.match(JSON.stringify(s.sections[0]), /lines 4–7/);
  });

  it('brackets in a path are literal: a clean app/[id]/page.tsx is not confused with app/i/page.tsx', async () => {
    put('app/[id]/page.tsx', 'export function A() {\n  return 1;\n}\n');
    put('app/i/page.tsx', 'export function B() {\n  return 1;\n}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'routes');
    put('app/i/page.tsx', 'export function B() {\n  return 2;\n}\n');
    const svc = new GitStatusService(repo);
    assert.equal(await svc.fileChanges(`${repo}/app/[id]/page.tsx`), undefined, 'clean file stays clean');
    assert.equal((await svc.fileChanges(`${repo}/app/i/page.tsx`))?.status, 'modified');
    put('app/[id]/page.tsx', 'export function A() {\n  return 3;\n}\n');
    const changes = await svc.fileChanges(`${repo}/app/[id]/page.tsx`);
    assert.equal(changes?.status, 'modified');
    assert.match(changes?.oldText ?? '', /function A/, 'HEAD text of the bracket file itself');
    assert.deepEqual(changes?.changedLines, [[2, 2]]);
  });

  it('one function: FileSummaryService → real Git change → HTML says it changed and what it calls', async () => {
    put('src/svc.ts', 'export async function load(id: string) {\n  const r = await fetch(`/api/${id}`);\n  return keep() + r.status;\n}\nexport function keep() {\n  return 1;\n}\n');
    const file = `${repo}/src/svc.ts`;
    const changes = await new GitStatusService(repo).fileChanges(file);
    const s = await new FileSummaryService(nodeFileReader).summarize(file, { workspaceRoot: repo, changes, symbol: { name: 'load', line: 1 } });
    assert.equal(s.title, 'load(id)');
    const html = renderSummaryHtml(s, { cspSource: 'x', nonce: 'n' });
    assert.match(html, /Changed since the last commit/);
    assert.match(html, /keep\(\)<\/span><span class="badge">this file/);
    assert.match(html, /data-line="5"/, 'callee in this file is clickable');
    const keep = await new FileSummaryService(nodeFileReader).summarize(file, { changes, symbol: { name: 'keep' } });
    assert.deepEqual(
      (keep.sections.find((x) => /^Used in this file by/.test(x.title))?.blocks[0] as { items: SummaryItem[] }).items.map((i) => i.label),
      ['load(id)'],
    );
  });

  it('a symbol on a non-code file is ignored: the file summary', async () => {
    const s = await new FileSummaryService(nodeFileReader).summarize(`${repo}/README.md`, { symbol: { name: 'x' } });
    assert.equal(s.kind, 'markdown');
  });

  it('clean files and files outside the repo have no changes', async () => {
    assert.equal(await new GitStatusService(repo).fileChanges(`${repo}/src/fresh-nope.ts`), undefined);
    assert.equal(await new GitStatusService(repo).fileChanges(`${tmpdir()}/elsewhere.ts`), undefined);
  });
});

