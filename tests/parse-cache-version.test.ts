/**
 * Parse-cache entries are stamped with the parser version. An entry written
 * by an older parser (other version, or none at all: written before stamping
 * existed) is a miss even when the file content is unchanged, so parser fixes
 * reach files that were parsed before the fix.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FileCache, type CachedFileParse } from '../src/cache/fileCache.ts';
import type { DiskCache } from '../src/cache/diskCache.ts';
import { PARSER_VERSION } from '../src/parser/version.ts';
import { ExplorerService } from '../src/explorer/ExplorerService.ts';
import { IndexService } from '../src/index/IndexService.ts';
import { parseFile, parseFiles, resolveCalls } from '../src/parser/extractImports.ts';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import type { WorkerPool } from '../src/parser/workerPool.ts';
import { fileNodeId, symbolNodeId } from '../src/graph/incremental.ts';
import { hashContent } from '../src/utils/hash.ts';
import { normalizePath } from '../src/utils/path.ts';

class MapDisk implements DiskCache {
  readonly data = new Map<string, unknown>();
  readonly invalidated: string[] = [];
  async load(): Promise<void> {}
  async save(): Promise<void> {}
  async get<T>(p: string): Promise<T | undefined> {
    return this.data.get(p) as T | undefined;
  }
  async set<T>(p: string, v: T): Promise<void> {
    this.data.set(p, v);
  }
  async invalidate(p: string): Promise<void> {
    this.invalidated.push(p);
    this.data.delete(p);
  }
  async clear(): Promise<void> {
    this.data.clear();
  }
}

const PATH = 'C:/ws/src/a.ts';
const entry = (extra: Partial<CachedFileParse> & Record<string, unknown> = {}): CachedFileParse =>
  ({
    absolutePath: PATH,
    relativePath: 'src/a.ts',
    contentHash: 'h1',
    mtimeMs: 1,
    imports: [],
    exports: [],
    symbols: [],
    dependencyPaths: [],
    dynamicImportPaths: [],
    ...extra,
  }) as CachedFileParse;

describe('parse cache: parser version stamp (unit)', () => {
  it('PARSER_VERSION is a non-empty string', () => {
    assert.equal(typeof PARSER_VERSION, 'string');
    assert.ok(PARSER_VERSION.length > 0);
  });

  it('setAsync stamps the current parser version on the stored entry', async () => {
    const disk = new MapDisk();
    await new FileCache(disk).setAsync(entry());
    assert.equal((disk.data.get(PATH) as { parserVersion?: string }).parserVersion, PARSER_VERSION);
  });

  it('a disk entry from the current parser version with the same hash is fresh', async () => {
    const disk = new MapDisk();
    disk.data.set(PATH, entry({ parserVersion: PARSER_VERSION }));
    const hit = await new FileCache(disk).getIfFreshAsync(PATH, 'h1');
    assert.ok(hit);
  });

  it('a disk entry from another parser version is a miss and is dropped', async () => {
    const disk = new MapDisk();
    disk.data.set(PATH, entry({ parserVersion: 'some-older-parser' }));
    assert.equal(await new FileCache(disk).getIfFreshAsync(PATH, 'h1'), undefined);
    assert.deepEqual(disk.invalidated, [PATH]);
  });

  it('a disk entry written before stamping existed (no version) is a miss', async () => {
    const disk = new MapDisk();
    disk.data.set(PATH, entry());
    assert.equal(await new FileCache(disk).getIfFreshAsync(PATH, 'h1'), undefined);
  });

  it('the sync set() also stamps the version', async () => {
    const disk = new MapDisk();
    new FileCache(disk).set(entry());
    await new Promise((r) => setImmediate(r));
    assert.equal((disk.data.get(PATH) as { parserVersion?: string }).parserVersion, PARSER_VERSION);
  });
});

function pool(calls: { parseFile: number }): WorkerPool {
  return {
    parseFile: async (i: { workspaceRoot: string; file: { absolutePath: string; content?: string }; tsconfigs: [] }) => {
      calls.parseFile++;
      return parseFile(i.workspaceRoot, i.file, i.tsconfigs);
    },
    parseFiles: async (i: { workspaceRoot: string; files: { absolutePath: string }[]; tsconfigs: [] }) =>
      parseFiles(i.workspaceRoot, i.files, i.tsconfigs),
    parseSymbols: async (i: { file: { absolutePath: string; content?: string } }) => parseSymbolsOnly(i.file),
    resolveCalls: async (i: { workspaceRoot: string; filePath: string; functionName: string; tsconfigs: [] }) =>
      resolveCalls(i.workspaceRoot, i.filePath, i.functionName, i.tsconfigs),
    stats: () => ({ workers: 1, inFlight: 0, queuedHigh: 0, queuedLow: 0, workersReplaced: 0, disposed: false }),
  } as unknown as WorkerPool;
}

describe('parse cache: stale SQLite entry from an older parser (integration)', () => {
  let root: string;
  let index: IndexService;
  const p = (...parts: string[]) => normalizePath(join(root, ...parts));
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };

  beforeEach(() => {
    root = normalizePath(mkdtempSync(join(tmpdir(), 'codemap-pver-')));
    write('tsconfig.json', '{"compilerOptions":{"strict":true}}');
    write('src/auth.ts', 'export function login() { return 1; }\nexport const logout = () => 2;\n');
    index = IndexService.open(undefined);
  });

  afterEach(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('expanding the file re-parses it: functions reach the graph and the symbol table', async () => {
    // What an older build left in SQLite for the same, unchanged file content:
    // no functions found, no declarations, no version stamp.
    const file = p('src', 'auth.ts');
    const store = index.parseStore()!;
    await store.set(file, entry({
      absolutePath: file,
      relativePath: 'src/auth.ts',
      contentHash: hashContent(readFileSync(file)),
      symbols: [],
    }));

    const calls = { parseFile: 0 };
    const ex = new ExplorerService(pool(calls), () => undefined, { fileCache: new FileCache(store), index });
    try {
      await ex.bootstrap(root);
      await ex.expandFolder(p('src'));
      await ex.expandFile(file);

      const nodes = ex.snapshot().nodes.map((n) => n.id);
      assert.ok(nodes.includes(symbolNodeId(file, 'login', 'Function')), 'login() on the graph');
      assert.ok(nodes.includes(symbolNodeId(file, 'logout', 'Function')), 'logout() on the graph');
      assert.ok(ex.snapshot().edges.some((e) => e.kind === 'contains' && e.source === fileNodeId(file)));
      assert.equal(calls.parseFile, 1, 'stale entry was not reused');
      assert.ok(index.findInFile(file, 'login'), 'login recorded in the symbol table');
      assert.equal(index.getFile(file)?.symbolsHash, hashContent(readFileSync(file)));
      const stored = (await store.get(file)) as { parserVersion?: string };
      assert.equal(stored.parserVersion, PARSER_VERSION, 'cache rewritten with the current version');
    } finally {
      await ex.dispose();
    }
  });
});
