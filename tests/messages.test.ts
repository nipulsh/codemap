import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ExtensionToWebviewSchema,
  WebviewToExtensionSchema,
} from '../shared/messages.ts';

describe('message protocol', () => {
  it('validates graph:full messages', () => {
    const msg = {
      type: 'graph:full' as const,
      payload: {
        nodes: [
          {
            id: 'file:a',
            kind: 'File' as const,
            label: 'a.ts',
            metadata: {},
          },
        ],
        edges: [],
        generatedAt: Date.now(),
      },
    };
    const parsed = ExtensionToWebviewSchema.parse(msg);
    assert.equal(parsed.type, 'graph:full');
  });

  it('validates graph:refresh from webview', () => {
    const parsed = WebviewToExtensionSchema.parse({ type: 'graph:refresh' });
    assert.equal(parsed.type, 'graph:refresh');
  });

  it('validates folder:expand from webview', () => {
    const parsed = WebviewToExtensionSchema.parse({
      type: 'folder:expand',
      payload: { path: '/proj/src' },
    });
    assert.equal(parsed.type, 'folder:expand');
  });

  it('validates graph:patch with hierarchy edges', () => {
    const msg = {
      type: 'graph:patch' as const,
      payload: {
        upsertNodes: [
          {
            id: 'folder:x',
            kind: 'Folder' as const,
            label: 'src',
            metadata: {},
          },
        ],
        removeNodeIds: [],
        upsertEdges: [
          {
            id: 'hierarchy:a->b',
            kind: 'hierarchy' as const,
            source: 'a',
            target: 'b',
          },
        ],
        removeEdgeIds: [],
      },
    };
    const parsed = ExtensionToWebviewSchema.parse(msg);
    assert.equal(parsed.type, 'graph:patch');
  });

  it('validates file:summarize from webview (right-click → Summarize)', () => {
    const parsed = WebviewToExtensionSchema.parse({
      type: 'file:summarize',
      payload: { filePath: '/proj/README.md' },
    });
    assert.equal(parsed.type, 'file:summarize');
    assert.throws(() => WebviewToExtensionSchema.parse({ type: 'file:summarize', payload: { filePath: '' } }));
    assert.throws(() =>
      WebviewToExtensionSchema.parse({ type: 'file:summarize', payload: { filePath: 'a'.repeat(4097) } }),
    );
    assert.throws(() => WebviewToExtensionSchema.parse({ type: 'file:summarize', payload: {} }));
  });

  it('validates file:summarize with an optional symbol', () => {
    const ok = (payload: unknown) => WebviewToExtensionSchema.safeParse({ type: 'file:summarize', payload }).success;
    assert.ok(ok({ filePath: '/ws/a.ts' }));
    assert.ok(ok({ filePath: '/ws/a.ts', symbol: { name: 'UserService.load', line: 3 } }));
    assert.ok(ok({ filePath: '/ws/a.ts', symbol: { name: 'f' } }));
    assert.equal(ok({ filePath: '/ws/a.ts', symbol: { name: '' } }), false);
    assert.equal(ok({ filePath: '/ws/a.ts', symbol: { name: 'x'.repeat(513) } }), false);
    assert.equal(ok({ filePath: '/ws/a.ts', symbol: { name: 'f', line: 0 } }), false);
  });

  it('validates files:reveal (at most 20 paths)', () => {
    assert.ok(WebviewToExtensionSchema.safeParse({ type: 'files:reveal', payload: { paths: ['/ws/a.ts'] } }).success);
    assert.equal(
      WebviewToExtensionSchema.safeParse({ type: 'files:reveal', payload: { paths: Array.from({ length: 21 }, () => '/a') } }).success,
      false,
    );
    assert.equal(WebviewToExtensionSchema.safeParse({ type: 'files:reveal', payload: { paths: [''] } }).success, false);
  });

  it('validates git:status to the webview', () => {
    assert.ok(
      ExtensionToWebviewSchema.safeParse({ type: 'git:status', payload: { available: true, files: [{ path: '/ws/a.ts', status: 'modified' }] } })
        .success,
    );
  });

  it('rejects unknown message types', () => {
    assert.throws(() =>
      ExtensionToWebviewSchema.parse({ type: 'nope', payload: {} }),
    );
  });
});
