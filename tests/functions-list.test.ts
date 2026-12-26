import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeFunctionCatalog } from '../shared/functionFlow.ts';
import type { FunctionCatalogEntryWire } from '../shared/routeTrace.ts';

function entry(name: string): FunctionCatalogEntryWire {
  return {
    key: `/ws/a.ts#${name}`,
    name,
    filePath: '/ws/a.ts',
    relativePath: 'a.ts',
    line: 1,
    kind: 'Function',
  };
}

describe('functions list status (describeFunctionCatalog)', () => {
  it('reports an outdated host when the host sent no function list at all', () => {
    const s = describeFunctionCatalog(undefined, { matchCount: 0, limit: 200 });
    assert.equal(s.state, 'host-outdated');
    assert.match(s.message, /reload/i);
    assert.doesNotMatch(s.message, /No functions found/);
  });

  it('reports an empty catalog with the analysed folder and what is listed', () => {
    const s = describeFunctionCatalog([], {
      matchCount: 0,
      limit: 200,
      workspaceRoot: 'd:/projects/My App',
    });
    assert.equal(s.state, 'empty');
    assert.match(s.message, /My App/);
    assert.match(s.message, /top-level/i);
  });

  it('works for an empty catalog without a workspace root (Windows path too)', () => {
    assert.equal(describeFunctionCatalog([], { matchCount: 0, limit: 200 }).state, 'empty');
    const s = describeFunctionCatalog([], {
      matchCount: 0,
      limit: 200,
      workspaceRoot: 'C:\\work\\api\\',
    });
    assert.match(s.message, /\bapi\b/);
  });

  it('counts matches against the total', () => {
    const fns = [entry('a'), entry('b'), entry('c')];
    const s = describeFunctionCatalog(fns, { matchCount: 2, limit: 200 });
    assert.equal(s.state, 'ok');
    assert.equal(s.message, '2 of 3 functions');
  });

  it('says "no match" when the search filters everything out', () => {
    const s = describeFunctionCatalog([entry('a')], { matchCount: 0, limit: 200 });
    assert.equal(s.state, 'no-match');
    assert.equal(s.message, '0 of 1 functions');
  });

  it('asks to refine the search when the list is capped', () => {
    const fns = Array.from({ length: 5 }, (_, i) => entry(`f${i}`));
    const s = describeFunctionCatalog(fns, { matchCount: 3, limit: 3 });
    assert.equal(s.state, 'limited');
    assert.match(s.message, /first 3/);
  });
});
