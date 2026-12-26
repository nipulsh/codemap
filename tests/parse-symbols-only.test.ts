import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSymbolsOnly } from '../src/parser/parseSymbolsOnly.ts';
import { normalizePath } from '../src/utils/path.ts';

describe('parseSymbolsOnly', () => {
  it('returns declared symbols with 1-based lines, without resolving imports', () => {
    const content = [
      "import { missing } from './does-not-exist';",
      "import React from 'react';",
      '',
      'export function login() {',
      '  return missing();',
      '}',
      'const helper = () => 1;',
      'export class Store {}',
      'export function App() { return <div />; }',
    ].join('\n');
    const result = parseSymbolsOnly({ absolutePath: '/ws/src/auth.tsx', content });

    assert.equal(result.filePath, normalizePath('/ws/src/auth.tsx'));
    assert.equal(result.error, undefined);
    const byName = new Map(result.symbols.map((s) => [s.name, s]));
    assert.equal(byName.get('login')?.kind, 'Function');
    assert.equal(byName.get('login')?.line, 4);
    assert.equal(byName.get('helper')?.line, 7);
    assert.ok(byName.has('Store'), 'class declarations are listed');
    assert.ok(byName.has('App'));
  });

  it('reads the file from disk when no content is given (BOM stripped)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codemap-sym-'));
    try {
      const file = join(dir, 'a.ts');
      writeFileSync(file, '﻿export function a() {}\n');
      const result = parseSymbolsOnly({ absolutePath: file });
      assert.deepEqual(result.symbols.map((s) => [s.name, s.line]), [['a', 1]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a syntax error but still returns what it could parse', () => {
    const result = parseSymbolsOnly({
      absolutePath: '/ws/bad.ts',
      content: 'export function ok() {}\nexport function broken( {\n',
    });
    assert.ok(result.error, 'syntax error reported');
    assert.ok(result.symbols.some((s) => s.name === 'ok'));
  });

  it('a missing file yields an error, not a throw', () => {
    const result = parseSymbolsOnly({ absolutePath: '/definitely/not/here.ts' });
    assert.deepEqual(result.symbols, []);
    assert.ok(result.error);
  });
});
