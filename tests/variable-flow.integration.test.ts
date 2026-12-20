import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { analyzeFixture } from './helpers.ts';
import { VariableFlowService } from '../src/routes/VariableFlowService.ts';
import {
  buildVariableFlow,
  MAX_VARIABLE_TRACE_DEPTH,
  type VariableFlowTraceWire,
} from '../shared/variableFlow.ts';
import {
  safeParseExtensionToWebview,
  safeParseWebviewToExtension,
} from '../shared/messages.ts';

let cached: VariableFlowService | undefined;
function service(): VariableFlowService {
  if (!cached) {
    const a = analyzeFixture('variable-flow');
    cached = new VariableFlowService({
      workspaceRoot: a.workspaceRoot,
      files: a.files,
      routes: a.routes,
    });
  }
  return cached;
}

function entry(name: string, fileEnds?: string) {
  const e = service()
    .catalog()
    .find((x) => x.name === name && (!fileEnds || x.relativePath.endsWith(fileEnds)));
  assert.ok(e, `catalog has ${name}`);
  return e!;
}

function trace(name: string, fileEnds?: string): VariableFlowTraceWire {
  const t = service().trace({ key: entry(name, fileEnds).key });
  assert.equal(t.error, undefined, t.error);
  return t;
}

function node(t: VariableFlowTraceWire, name: string, file?: string) {
  return t.nodes.find((n) => n.name === name && (!file || n.relativePath?.endsWith(file)));
}

function kinds(t: VariableFlowTraceWire, name: string, file?: string): string[] {
  return (node(t, name, file)?.accesses ?? []).map((a) => a.kind).sort();
}

describe('variable flow: analysis → service → layout', () => {
  it('lists variables across the workspace with relative paths, sorted and unique', () => {
    const catalog = service().catalog();
    const pairs = catalog.map((e) => `${e.name}:${e.kind}:${e.relativePath}`);
    for (const expected of [
      'cart:module:src/client/cart.ts',
      'LABELS:module:src/client/cart.ts',
      'products:react-state:src/client/components/ProductList.tsx',
      'productsSlice:redux-slice:src/client/store/productsSlice.ts',
      'useCartStore:zustand-store:src/client/store/cartStore.ts',
      'ThemeContext:context:src/client/ThemeContext.tsx',
      'CartService.items:class-field:src/client/services/CartService.ts',
      "['products']:query-key:src/client/queries.ts",
    ]) {
      assert.ok(pairs.includes(expected), `${expected} listed`);
    }
    assert.ok(!catalog.some((e) => e.name === 'MAX_ITEMS'), 'primitive constant skipped');
    assert.equal(new Set(catalog.map((e) => e.key)).size, catalog.length);
    const sorted = [...catalog].sort((a, b) =>
      `${a.name}\0${a.relativePath}`.localeCompare(`${b.name}\0${b.relativePath}`),
    );
    assert.deepEqual(catalog.map((e) => e.key), sorted.map((e) => e.key));
  });

  it('traces a module array from creation through importers to the backend', () => {
    const t = trace('cart', 'cart.ts');
    assert.equal(t.nodes[0].role, 'declaration');
    assert.deepEqual(kinds(t, 'addToCart'), ['update']);
    assert.deepEqual(kinds(t, 'removeFromCart').filter((k) => k !== 'read'), ['delete']);
    assert.ok(kinds(t, 'clearCart').includes('delete'));
    assert.ok(kinds(t, 'bumpAll').includes('update'));
    assert.ok(kinds(t, 'aliasAndCopy').includes('update'));
    assert.equal(node(t, 'shadow'), undefined, 'a parameter named cart is another variable');

    const checkout = node(t, 'checkout', 'checkout.ts');
    assert.ok(checkout, 'importer reads it');
    assert.ok(t.edges.some((e) => e.target === checkout!.id && e.kind === 'import'));
    const submit = node(t, 'submitOrder', 'checkout.ts');
    assert.ok(submit, 'followed into submitOrder(items)');
    assert.equal(submit!.alias, 'items');

    const route = t.nodes.find((n) => n.role === 'route' && n.name.startsWith('POST /api/orders'));
    assert.ok(route, 'request body reaches the POST /api/orders route');
    assert.ok(t.edges.some((e) => e.source === submit!.id && e.target === route!.id && e.kind === 'request'));
    const handler = node(t, 'createOrder', 'handlers.ts');
    assert.ok(handler, 'followed into the handler via req.body');
    assert.ok(t.nodes.some((n) => n.role === 'source' && n.name.includes('prisma.order.create')));
  });

  it('classifies loop, chained, destructuring and length writes in a file that imports the array', () => {
    const t = trace('cart', 'cart.ts');
    const at = (fn: string) =>
      (node(t, fn, 'cartEdits.ts')?.accesses ?? []).map((a) => [a.kind, a.path ?? '']).sort();
    assert.deepEqual(at('zeroQuantities'), [['read', ''], ['update', '[].qty']]);
    assert.deepEqual(at('setQty'), [['update', '[].qty']]);
    assert.deepEqual(at('swapFirstTwo'), [['update', '[]']]);
    assert.deepEqual(at('emptyCart'), [['delete', '']]);
    for (const fn of ['zeroQuantities', 'setQty', 'swapFirstTwo', 'emptyCart']) {
      const n = node(t, fn, 'cartEdits.ts')!;
      assert.ok(
        t.edges.some((e) => e.target === n.id && e.kind === 'import'),
        `${fn} is reached through the import`,
      );
    }
    // Hiding reads keeps every node that changes the array.
    const layout = buildVariableFlow(t, { hiddenKinds: new Set(['read']) });
    for (const fn of ['zeroQuantities', 'setQty', 'swapFirstTwo', 'emptyCart']) {
      assert.ok(layout.nodes.some((n) => n.name === fn), `${fn} visible without reads`);
    }
  });

  it('traces React state from the fetch that fills it to the child that mutates it', () => {
    const t = trace('products', 'ProductList.tsx');
    const src = t.nodes.find((n) => n.role === 'source' && n.name === 'GET /api/products');
    assert.ok(src, 'fetch source');
    const route = t.nodes.find((n) => n.role === 'route' && n.name.startsWith('GET /api/products'));
    assert.ok(route, 'matched backend route');
    assert.equal(route!.relativePath, 'src/server/handlers.ts');
    assert.ok(t.nodes.some((n) => n.role === 'source' && n.name.includes('prisma.product.findMany')));

    const table = node(t, 'ProductTable', 'ProductTable.tsx');
    assert.ok(table, 'followed through props');
    assert.ok(kinds(t, 'ProductTable').includes('update'), 'items.sort()');
    assert.ok(kinds(t, 'ProductTable').includes('delete'), 'onChange([])');
    assert.equal(node(t, 'OtherList'), undefined, 'a local with the same name is ignored');
  });

  it('traces a Redux slice: reducers, async thunk source, dispatches and selectors', () => {
    const t = trace('productsSlice');
    assert.deepEqual(kinds(t, 'setProducts'), ['update']);
    assert.ok(kinds(t, 'removeProduct').includes('delete'));
    const fulfilled = node(t, 'fetchProducts.fulfilled');
    assert.ok(fulfilled, 'extraReducers case');
    assert.ok(t.edges.some((e) => e.target === fulfilled!.id && e.kind === 'source'));

    const header = node(t, 'Header', 'Header.tsx');
    assert.ok(header, 'dispatch and selector sites');
    const hk = kinds(t, 'Header', 'Header.tsx');
    assert.ok(hk.includes('read'), 'useSelector(state.products.items)');
    assert.ok(hk.includes('update') || hk.includes('delete'), 'dispatch(...)');
    assert.ok(t.edges.some((e) => e.kind === 'dispatch'));
  });

  it('traces a Zustand store: set() in actions, reads through the hook', () => {
    const t = trace('useCartStore');
    assert.deepEqual(kinds(t, 'add'), ['update']);
    assert.deepEqual(kinds(t, 'clear'), ['delete']);
    assert.ok(kinds(t, 'Header', 'Header.tsx').includes('read'));
  });

  it('traces a context, a class field and a query key', () => {
    const ctx = trace('ThemeContext');
    assert.ok(kinds(ctx, 'ThemeProvider').includes('update'), 'Provider value');
    assert.ok(kinds(ctx, 'useTheme').includes('read'));

    const field = trace('CartService.items');
    assert.deepEqual(kinds(field, 'CartService.add'), ['update']);
    assert.deepEqual(kinds(field, 'CartService.clear'), ['delete']);
    assert.equal(node(field, 'OtherService.add'), undefined);

    const q = trace("['products']");
    assert.ok(kinds(q, 'useProducts').includes('read'));
    assert.ok(q.nodes.some((n) => n.role === 'source' && n.name === 'GET /api/products'));
    const refresh = q.nodes.filter((n) => n.relativePath?.endsWith('queries.ts')).flatMap((n) => n.accesses);
    assert.ok(refresh.some((a) => a.kind === 'update' && a.text.includes('invalidateQueries')));
    assert.ok(refresh.some((a) => a.kind === 'update' && a.text.includes('setQueryData')));
    assert.ok(refresh.some((a) => a.kind === 'delete' && a.text.includes('removeQueries')));
  });

  it('produces a trace that validates as a host message and lays out', () => {
    const t = trace('cart', 'cart.ts');
    const msg = safeParseExtensionToWebview({ type: 'variableFlow:data', payload: { requestId: 3, trace: t } });
    assert.ok(msg.success, msg.success ? '' : JSON.stringify(msg.error.issues));
    const layout = buildVariableFlow(t);
    assert.equal(layout.nodes.length, t.nodes.length);
    assert.ok(layout.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)));
    const cat = safeParseExtensionToWebview({
      type: 'variableCatalog:data',
      payload: { variables: service().catalog(), scanned: 12 },
    });
    assert.ok(cat.success);
  });

  it('validates webview requests and rejects bad ones', () => {
    const key = entry('cart', 'cart.ts').key;
    assert.ok(safeParseWebviewToExtension({ type: 'variableCatalog:request' }).success);
    assert.ok(safeParseWebviewToExtension({ type: 'variableFlow:request', payload: { requestId: 1, key } }).success);
    assert.ok(!safeParseWebviewToExtension({ type: 'variableFlow:request', payload: { requestId: 1, key: '' } }).success);
    assert.ok(!safeParseWebviewToExtension({ type: 'variableFlow:request', payload: { requestId: 1, key: 'x'.repeat(10_000) } }).success);
    assert.ok(
      !safeParseWebviewToExtension({
        type: 'variableFlow:request',
        payload: { requestId: 1, key, maxDepth: MAX_VARIABLE_TRACE_DEPTH + 1 },
      }).success,
    );
  });

  it('rejects a key that is not in the catalog (no arbitrary file reads)', () => {
    const t = service().trace({ key: 'C:/Windows/win.ini#1:1:x' });
    assert.ok(t.error);
    assert.deepEqual(t.nodes, []);
  });

  it('builds the same catalog asynchronously, and stops when aborted', async () => {
    const a = analyzeFixture('variable-flow');
    const fresh = () => new VariableFlowService({ workspaceRoot: a.workspaceRoot, files: a.files, routes: a.routes });
    const asyncList = await fresh().catalogAsync({ filesPerSlice: 2 });
    assert.deepEqual(asyncList?.map((e) => e.key), service().catalog().map((e) => e.key));
    const controller = new AbortController();
    controller.abort();
    assert.equal(await fresh().catalogAsync({ signal: controller.signal, filesPerSlice: 1 }), undefined);
  });

  it('reuses parsed files across traces', () => {
    const svc = service();
    svc.trace({ key: entry('cart', 'cart.ts').key });
    const before = svc.filesParsed;
    svc.trace({ key: entry('cart', 'cart.ts').key });
    assert.equal(svc.filesParsed, before);
  });
});

describe('Variables tab UI (RouteTraceView → VariableTracer → styles)', () => {
  let RouteTraceView: typeof import('../src/webview/components/RouteTraceView.tsx').RouteTraceView;
  let VariableTracer: typeof import('../src/webview/components/VariableTracer.tsx').VariableTracer;
  let render: (el: unknown) => string;
  let createElement: typeof import('react').createElement;

  before(async () => {
    (globalThis as { window?: unknown }).window ??= {};
    createRequire(import.meta.url).extensions['.css'] = (mod) => {
      mod.exports = {};
    };
    const React = await import('react');
    (globalThis as { React?: unknown }).React ??= React;
    createElement = React.createElement;
    const server = await import('react-dom/server');
    render = (el) => server.renderToStaticMarkup(el as never);
    ({ RouteTraceView } = await import('../src/webview/components/RouteTraceView.tsx'));
    ({ VariableTracer } = await import('../src/webview/components/VariableTracer.tsx'));
  });

  it('shows a Variables tab next to Routes and Functions', () => {
    const html = render(
      createElement(RouteTraceView, {
        data: { routes: [], traces: [] },
        runtimeTraces: [],
        runtimeOverlay: null,
        runtimeOverlayError: null,
        onBackToArchitecture: () => undefined,
        onRefreshRuntimeTraces: () => undefined,
        onSelectRuntimeTrace: () => undefined,
        onClearRuntimeOverlay: () => undefined,
      }),
    );
    const tabs = /<div class="cm-traceby-tabs"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
    const labels = [...tabs.matchAll(/role="tab"[^>]*>([^<]+)/g)].map((m) => m[1].trim());
    assert.deepEqual(labels.slice(0, 3), ['Routes', 'Functions', 'Variables']);
  });

  it('renders search, kind chips and the empty state before anything is picked', () => {
    const html = render(createElement(VariableTracer, { header: null }));
    assert.match(html, /aria-label="Search variables"/);
    for (const g of ['State', 'Module', 'Class fields', 'Query keys']) {
      assert.ok(html.includes(`>${g}</button>`), g);
    }
    assert.match(html, /Pick a variable on the left/);
    assert.match(html, /data-state="loading"/);
  });

  it('styles every access kind, node role and edge kind the graph emits', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/webview/styles.css', import.meta.url)), 'utf8');
    for (const k of ['create', 'read', 'update', 'delete', 'none']) {
      assert.ok(css.includes(`.cm-var-kind-${k}`), k);
    }
    for (const r of ['declaration', 'source', 'route']) {
      assert.ok(css.includes(`.cm-var-role-${r}`), r);
    }
    for (const e of ['dispatch', 'source', 'request', 'response', 'import', 'argument', 'prop', 'return', 'maybe']) {
      assert.ok(css.includes(`.cm-var-edge-${e}`), e);
    }
  });
});
