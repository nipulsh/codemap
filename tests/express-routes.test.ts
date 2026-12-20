import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractExpressRoutes, extractRoutes } from '../src/parser/extractRoutes.ts';
import { parseFile } from '../src/parser/extractImports.ts';
import { RouteAnalyzer, mayContainRoutes } from '../src/routes/RouteAnalyzer.ts';
import { RouteDefinitionSchema } from '../shared/routeTrace.ts';
import { RouteGraphBuilder } from '../src/routes/RouteGraphBuilder.ts';
import { analyzeFixture, analyzeWithCallChains, fixtureRoot, routesFromFixture } from './helpers.ts';

function extractFromFixtureFile(fileName: string) {
  const root = fixtureRoot('express-routes');
  const absolutePath = join(root, fileName);
  const content = readFileSync(absolutePath, 'utf8');
  const parsed = parseFile(
    root,
    { absolutePath },
    [{ configPath: join(root, 'tsconfig.json'), baseDir: root }],
  );
  return extractExpressRoutes({
    filePath: absolutePath,
    content,
    symbols: parsed.symbols,
    imports: parsed.imports,
  });
}

function findRoute(
  routes: ReturnType<typeof extractExpressRoutes>,
  method: string,
  path: string,
) {
  return routes.find((r) => r.method === method && r.path === path);
}

describe('extractExpressRoutes', () => {
  it('extracts basic app.get and app.post routes', () => {
    const routes = extractFromFixtureFile('basic.ts');
    assert.equal(routes.length, 2);
    const getUsers = findRoute(routes, 'GET', '/users');
    const createUser = findRoute(routes, 'POST', '/users');
    assert.ok(getUsers);
    assert.ok(createUser);
    assert.equal(getUsers.handlerSymbol, 'getUsers');
    assert.equal(getUsers.handlerResolved, true);
    assert.equal(getUsers.confidence, 'high');
  });

  it('extracts router.get with path params', () => {
    const routes = extractFromFixtureFile('router.ts');
    assert.equal(routes.length, 1);
    const route = findRoute(routes, 'GET', '/users/:id');
    assert.ok(route);
    assert.equal(route.routerVariable, 'router');
    assert.equal(route.handlerSymbol, 'getUser');
  });

  it('resolves static mount prefix app.use("/api", router)', () => {
    const routes = extractFromFixtureFile('mounted.ts');
    assert.equal(routes.length, 1);
    const route = findRoute(routes, 'GET', '/api/users');
    assert.ok(route, `expected GET /api/users, got ${routes.map((r) => r.path).join(', ')}`);
    assert.equal(route.mountPrefix, '/api');
    assert.equal(route.confidence, 'high');
  });

  it('handles inline arrow function handlers', () => {
    const routes = extractFromFixtureFile('inline.ts');
    assert.equal(routes.length, 1);
    const route = routes[0];
    assert.equal(route.method, 'GET');
    assert.equal(route.path, '/health');
    assert.ok(route.handlerSymbol?.includes('inline-handler'));
    assert.equal(route.handlerResolved, true);
  });

  it('resolves controller member handlers', () => {
    const routes = extractFromFixtureFile('controller.ts');
    assert.equal(routes.length, 1);
    const route = routes[0];
    assert.equal(route.handlerSymbol, 'userController.list');
    assert.equal(route.path, '/users');
  });

  it('resolves nested static mount prefixes', () => {
    const routes = extractFromFixtureFile('nested.ts');
    assert.equal(routes.length, 1);
    const route = findRoute(routes, 'GET', '/api/users/:id');
    assert.ok(route, `expected GET /api/users/:id, got ${routes[0]?.path}`);
    assert.equal(route.mountPrefix, '/api/users');
  });

  it('does not treat map.get or collection.get as HTTP routes', () => {
    const routes = extractFromFixtureFile('false-positives.ts');
    assert.equal(routes.length, 0);
  });

  it('marks unresolved dynamic mount prefix as low confidence', () => {
    const routes = extractFromFixtureFile('unresolved-prefix.ts');
    assert.equal(routes.length, 1);
    const route = routes[0];
    assert.equal(route.path, '/users');
    assert.equal(route.confidence, 'low');
    assert.equal(route.unresolvedMount, true);
  });

  it('tracks source line numbers', () => {
    const routes = extractFromFixtureFile('basic.ts');
    for (const route of routes) {
      assert.ok(route.line > 0);
      assert.ok(route.sourceFile.endsWith('basic.ts'));
    }
  });

  it('generates deterministic route IDs', () => {
    const a = extractFromFixtureFile('basic.ts');
    const b = extractFromFixtureFile('basic.ts');
    assert.deepEqual(
      a.map((r) => r.id),
      b.map((r) => r.id),
    );
  });
});

describe('RouteAnalyzer workspace integration', () => {
  it('extracts routes from express-routes fixture via WorkspaceAnalysisService', () => {
    const routes = routesFromFixture('express-routes');
    assert.ok(routes.length >= 8);
    assert.ok(findRoute(routes, 'GET', '/api/users'));
    assert.ok(findRoute(routes, 'GET', '/api/users/:id'));
  });

  it('continues analysis when one file has no routes', () => {
    const result = analyzeFixture('express-routes');
    assert.ok(result.files.length >= 8);
    assert.equal(result.routeExtraction.errors.length, 0);
  });
});

describe('RouteGraphBuilder', () => {
  it('creates Route nodes and handles edges', () => {
    const result = analyzeFixture('express-routes');
    const builder = new RouteGraphBuilder();
    const patch = builder.build(result.routes, result.files);

    assert.ok(patch.upsertNodes.some((n) => n.kind === 'Route'));
    assert.ok(patch.upsertEdges.some((e) => e.kind === 'handles'));
    assert.ok(patch.upsertEdges.some((e) => e.kind === 'servedBy'));
  });

  it('merges route nodes into workspace graph snapshot', () => {
    const result = analyzeFixture('express-routes');
    const routeNodes = result.graph.nodes.filter((n) => n.kind === 'Route');
    assert.ok(routeNodes.length >= 8);
  });
});

describe('RouteAnalyzer isolation', () => {
  it('does not require webview or ExplorerService', () => {
    const analyzer = new RouteAnalyzer();
    const result = analyzeFixture('basic-imports');
    const extraction = analyzer.analyze(result.files);
    assert.equal(extraction.routes.length, 0);
    assert.equal(extraction.errors.length, 0);
  });
});

// ---------------------------------------------------------------------------
// JS/TS beyond plain Express: Fastify, Koa, Hono, NestJS, Next.js, params
// ---------------------------------------------------------------------------

function extractAll(fixture: string, relativePath: string) {
  const root = fixtureRoot(fixture);
  const absolutePath = join(root, relativePath);
  const content = readFileSync(absolutePath, 'utf8');
  const parsed = parseFile(
    root,
    { absolutePath },
    [{ configPath: join(root, 'tsconfig.json'), baseDir: root }],
  );
  return extractRoutes({
    filePath: absolutePath,
    relativePath,
    content,
    symbols: parsed.symbols,
    imports: parsed.imports,
  });
}

const sig = (routes: ReturnType<typeof extractRoutes>) =>
  routes.map((r) => `${r.method} ${r.path}`).sort();

describe('extractRoutes: Fastify', () => {
  const routes = extractAll('js-frameworks', 'src/fastify.ts');

  it('finds shorthand, object-form and plugin-prefixed routes', () => {
    assert.deepEqual(sig(routes), [
      'DELETE /users/:id',
      'GET /people',
      'GET /users',
      'GET /v1/health',
      'POST /users',
    ]);
    assert.ok(routes.every((r) => r.framework === 'fastify'));
  });

  it('resolves handlers (named, options-object form, inline)', () => {
    const list = findRoute(routes, 'GET', '/users')!;
    assert.equal(list.handlerSymbol, 'listUsers');
    assert.equal(list.handlerResolved, true);
    assert.equal(findRoute(routes, 'DELETE', '/users/:id')!.handlerSymbol, 'removeUser');
    assert.match(findRoute(routes, 'POST', '/users')!.handlerSymbol ?? '', /inline-handler/);
  });

  it('keeps plugin prefixes apart even when plugins reuse a parameter name', () => {
    assert.equal(findRoute(routes, 'GET', '/v1/health')!.mountPrefix, '/v1');
    assert.equal(findRoute(routes, 'GET', '/people')!.mountPrefix, '/people');
  });
});

describe('extractRoutes: Koa', () => {
  const routes = extractAll('js-frameworks', 'src/koa.ts');

  it('applies new Router({ prefix }) and router.prefix()', () => {
    assert.deepEqual(sig(routes), ['DELETE /admin/items/:id', 'GET /api/items/:id', 'POST /api/items']);
    assert.ok(routes.every((r) => r.framework === 'koa'));
    assert.equal(findRoute(routes, 'GET', '/api/items/:id')!.handlerSymbol, 'getItem');
  });
});

describe('extractRoutes: Hono', () => {
  const routes = extractAll('js-frameworks', 'src/hono.ts');

  it('follows app.route(prefix, sub) mounts', () => {
    assert.deepEqual(sig(routes), ['GET /', 'GET /api/ping', 'POST /api/users/:id']);
    assert.ok(routes.every((r) => r.framework === 'hono'));
  });
});

describe('extractRoutes: NestJS', () => {
  const routes = extractAll('js-frameworks', 'src/users.controller.ts');

  it('joins @Controller path and method decorator paths', () => {
    assert.deepEqual(sig(routes), [
      'ALL /users/ping',
      'DELETE /users/:id/posts',
      'GET /health',
      'GET /users',
      'GET /users/:id',
      'POST /users',
    ]);
    assert.ok(routes.every((r) => r.framework === 'nestjs'));
  });

  it('names the handler Class.method and ignores undecorated methods', () => {
    assert.equal(findRoute(routes, 'GET', '/users')!.handlerSymbol, 'UsersController.list');
    assert.equal(findRoute(routes, 'GET', '/health')!.handlerSymbol, 'RootController.health');
    assert.ok(!routes.some((r) => r.handlerSymbol?.includes('notARoute')));
  });
});

describe('extractRoutes: Next.js', () => {
  it('app router: route.ts exports are methods; [id] -> :id; (groups) are dropped', () => {
    const users = extractAll('js-frameworks', 'app/api/users/route.ts');
    assert.deepEqual(sig(users), ['GET /api/users', 'POST /api/users']);
    assert.equal(findRoute(users, 'GET', '/api/users')!.handlerSymbol, 'GET');
    assert.ok(users.every((r) => r.framework === 'nextjs'));
    assert.deepEqual(sig(extractAll('js-frameworks', 'app/api/users/[id]/route.ts')), ['DELETE /api/users/:id']);
    assert.deepEqual(sig(extractAll('js-frameworks', 'app/(shop)/cart/route.ts')), ['GET /cart']);
  });

  it('pages router: default export under pages/api is an ALL route', () => {
    const hello = extractAll('js-frameworks', 'pages/api/hello.ts');
    assert.deepEqual(sig(hello), ['ALL /api/hello']);
    assert.equal(hello[0].handlerSymbol, 'handler');
    assert.deepEqual(extractAll('js-frameworks', 'pages/api/status.ts'), []);
  });

  it('only treats files in the right place as routes', () => {
    const code = 'export async function GET() { return new Response("x"); }';
    const at = (relativePath: string) =>
      extractRoutes({ filePath: `/ws/${relativePath}`, relativePath, content: code });
    assert.equal(at('src/app/api/x/route.ts').length, 1);
    assert.equal(at('apps/web/src/app/x/route.js').length, 1);
    assert.equal(at('src/lib/route.ts').length, 0, 'no app/ folder');
    assert.equal(at('app/api/x/helper.ts').length, 0, 'not route.ts');
    assert.equal(at('app/page.tsx').length, 0);
  });

  it('catch-all segments', () => {
    const code = 'export const GET = () => new Response("x");';
    const r = extractRoutes({ filePath: '/ws/app/docs/[...slug]/route.ts', relativePath: 'app/docs/[...slug]/route.ts', content: code });
    assert.equal(r[0].path, '/docs/:slug*');
    const root = extractRoutes({ filePath: '/ws/app/route.ts', relativePath: 'app/route.ts', content: code });
    assert.equal(root[0].path, '/');
  });
});

describe('extractRoutes: app / router passed into a function', () => {
  const routes = extractAll('js-frameworks', 'src/express-param.ts');

  it('finds routes on a typed parameter and on conventionally named ones', () => {
    assert.deepEqual(sig(routes), ['ALL /orders/audit', 'GET /orders', 'POST /loose']);
    assert.ok(routes.every((r) => r.framework === 'express'));
  });

  it('is less sure about a route found only by a parameter name', () => {
    assert.equal(findRoute(routes, 'GET', '/orders')!.confidence, 'high');
    assert.equal(findRoute(routes, 'POST', '/loose')!.confidence, 'medium');
  });

  it('no file-level "express" word is needed', () => {
    const code = 'export function reg(app) { app.get("/d", (req, res) => res.send(1)); }';
    assert.equal(extractRoutes({ filePath: '/ws/r.ts', content: code }).length, 1);
  });

  it('finds routes in a factory function (app created inside createApp)', () => {
    const code = `import express from 'express';
export function createApp() { const app = express(); app.get('/f', (req, res) => res.send(1)); return app; }`;
    assert.deepEqual(sig(extractRoutes({ filePath: '/ws/app.ts', content: code })), ['GET /f']);
  });
});

describe('extractRoutes: false positives', () => {
  it('does not report Map.get, config.get, look-alike objects or non-path first arguments', () => {
    assert.deepEqual(extractAll('js-frameworks', 'src/not-routes.ts'), []);
  });

  describe('HTTP clients and look-alikes are not routes', () => {
    const found = (content: string) => sig(extractRoutes({ filePath: '/ws/f.ts', content }));

    it('an imported HTTP client named api (axios style)', () => {
      assert.deepEqual(found(`import { api } from './client'; export const a = () => api.get('/users', { params: { a: 1 } });`), []);
      assert.deepEqual(found(`import { api } from './client'; export const b = (data: unknown) => api.post('/login', data);`), []);
      assert.deepEqual(found(`import { api } from './client'; api.get('/users', () => 1);`), [], 'api is not a conventional imported server name');
    });

    it('a parameter typed as some other library type', () => {
      assert.deepEqual(found(`import type { AxiosInstance } from 'axios'; export function f(api: AxiosInstance) { api.get('/x', () => 1); }`), []);
      assert.deepEqual(found(`import { Application } from 'pixi.js'; export function f(app: Application) { app.get('/x', () => 1); }`), []);
      assert.deepEqual(found(`export function f(client: any, app: HttpClient) { app.get('/x', () => 1); }`), []);
    });

    it('a name-only receiver whose handler is a local value, not a function', () => {
      assert.deepEqual(found(`export function f(server: any, cb: () => void) { server.get('/status', cb); }`), [], 'callback parameter');
      assert.deepEqual(found(`export function f(router: any) { router.get('/x', { a: 1 }); }`), [], 'options object');
      assert.deepEqual(found(`export function f(app: any, opts: object) { app.get('/x', opts); }`), [], 'parameter');
    });

    it('still finds real routes found by name or by relative type', () => {
      assert.deepEqual(found(`export function f(app) { app.get('/a', (req, res) => res.send(1)); }`), ['GET /a']);
      assert.deepEqual(found(`function h(req, res) {}\nexport function f(app) { app.get('/b', h); }`), ['GET /b']);
      assert.deepEqual(found(`import { list } from './users';\nexport function f(router) { router.get('/c', auth, list); }`), ['GET /c']);
      assert.deepEqual(found(`import { users } from './users';\nexport function f(router) { router.get('/d', users.list); }`), ['GET /d']);
      assert.deepEqual(found(`import { app } from './app'; app.get('/e', (req, res) => res.send(1));`), ['GET /e']);
      assert.deepEqual(found(`import { wrap } from './wrap'; export function f(app) { app.get('/g', wrap(async (req, res) => res.send(1))); }`), ['GET /g']);
      assert.deepEqual(found(`import type { Application } from './types'; export function f(app: Application) { app.get('/h', (req, res) => res.send(1)); }`), ['GET /h']);
      assert.deepEqual(found(`import type { Application } from 'express-serve-static-core'; export function f(app: Application) { app.get('/i', (req, res) => res.send(1)); }`), ['GET /i']);
      assert.deepEqual(found(`export function f(app: Express.Application) { app.get('/j', (req, res) => res.send(1)); }`), ['GET /j']);
    });
  });

  it('needs a path-looking first argument for name-only receivers', () => {
    const code = 'export function f(app) { app.get("settings"); app.get(key, () => 1); app.get("/ok", () => 1); }';
    assert.deepEqual(sig(extractRoutes({ filePath: '/ws/f.ts', content: code })), ['GET /ok']);
  });

  it('keeps existing Express results identical', () => {
    for (const f of ['basic.ts', 'router.ts', 'mounted.ts', 'nested.ts', 'inline.ts', 'controller.ts', 'unresolved-prefix.ts', 'false-positives.ts']) {
      const before = extractFromFixtureFile(f).map((r) => [r.method, r.path, r.line, r.handlerSymbol, r.confidence]);
      const root = fixtureRoot('express-routes');
      const abs = join(root, f);
      const parsed = parseFile(root, { absolutePath: abs }, [{ configPath: join(root, 'tsconfig.json'), baseDir: root }]);
      const after = extractRoutes({ filePath: abs, content: readFileSync(abs, 'utf8'), symbols: parsed.symbols, imports: parsed.imports }).map((r) => [r.method, r.path, r.line, r.handlerSymbol, r.confidence]);
      assert.deepEqual(after, before, f);
    }
  });

  it('does not throw on empty, garbage or huge-literal input', () => {
    for (const content of ['', '}{)(', '@@@ @Controller(', 'app.get(', 'x'.repeat(200_000)]) {
      assert.doesNotThrow(() => extractRoutes({ filePath: '/ws/x.ts', content, relativePath: 'app/x/route.ts' }));
    }
  });
});

describe('mayContainRoutes (pre-filter)', () => {
  it('lets through anything that could be a route', () => {
    assert.equal(mayContainRoutes('export function reg(app) { app.get("/d", h); }'), true);
    assert.equal(mayContainRoutes('@Controller("x") class A { @Get() a() {} }'), true);
    assert.equal(mayContainRoutes('export const GET = () => 1;', 'app/x/route.ts'), true);
    assert.equal(mayContainRoutes('export default function h() {}', 'pages/api/h.ts'), true);
  });

  it('still skips files that cannot hold a route', () => {
    assert.equal(mayContainRoutes('export function f() { return 1; }'), false);
    assert.equal(mayContainRoutes("import type { Request } from 'express'; export type H = (r: Request) => void;"), false);
    assert.equal(mayContainRoutes('export const GET = () => 1;', 'src/lib/util.ts'), false);
  });
});

describe('JS/TS frameworks through the whole analysis', () => {
  const analysis = analyzeWithCallChains('js-frameworks');

  it('finds every route in the workspace', () => {
    const frameworks = new Map<string, number>();
    for (const r of analysis.routes) {
      frameworks.set(r.framework, (frameworks.get(r.framework) ?? 0) + 1);
    }
    assert.deepEqual(Object.fromEntries([...frameworks].sort()), {
      express: 3,
      fastify: 5,
      hono: 3,
      koa: 3,
      nestjs: 6,
      nextjs: 5,
    });
    assert.deepEqual(analysis.routeExtraction.errors, []);
  });

  it('every route has a static trace, and named handlers reach the service they call', () => {
    assert.equal(analysis.routeTraces?.length, analysis.routes.length);
    const reaches = (routeFilter: (r: (typeof analysis.routes)[number]) => boolean) => {
      const route = analysis.routes.find(routeFilter)!;
      const trace = analysis.routeTraces!.find((t) => t.routeId === route.id)!;
      return trace.nodes.some((n) => n.functionName === 'findUser' && n.resolution === 'resolved');
    };
    assert.ok(reaches((r) => r.framework === 'fastify' && r.path === '/users' && r.method === 'GET'), 'fastify');
    assert.ok(reaches((r) => r.framework === 'nestjs' && r.handlerSymbol === 'UsersController.list'), 'nestjs');
    assert.ok(reaches((r) => r.framework === 'nextjs' && r.path === '/api/users' && r.method === 'GET'), 'next app router');
    assert.ok(reaches((r) => r.framework === 'nextjs' && r.path === '/api/hello'), 'next pages router');
    assert.ok(reaches((r) => r.framework === 'koa' && r.path === '/api/items/:id'), 'koa');
  });

  it('route ids are unique and the shared wire schema accepts every route', () => {
    assert.equal(new Set(analysis.routes.map((r) => r.id)).size, analysis.routes.length);
    for (const r of analysis.routes) {
      assert.doesNotThrow(() => RouteDefinitionSchema.parse(r), r.id);
    }
  });

  it('the graph gets a Route node and a handles edge for each framework', () => {
    const builder = new RouteGraphBuilder();
    const patch = builder.build(analysis.routes, analysis.files);
    assert.equal(patch.upsertNodes.filter((n) => n.kind === 'Route').length, analysis.routes.length);
    assert.ok(patch.upsertEdges.filter((e) => e.kind === 'handles').length >= 10);
  });
});

// ---------------------------------------------------------------------------
// Review findings 1-6 (regression tests, written before the fixes)
// ---------------------------------------------------------------------------

describe('extractRoutes: scoping, repeated plugins, Next.js anchoring, dedup', () => {
  const found = (content: string, relativePath?: string) =>
    sig(extractRoutes({ filePath: `/ws/${relativePath ?? 'f.ts'}`, relativePath, content }));
  const nextGet = 'export async function GET() { return new Response("x"); }';

  it('1: same-named routers in different functions keep their own prefix', () => {
    const code = `import Router from '@koa/router';
export function a() { const router = new Router({ prefix: '/a' }); router.get('/x', async (c) => {}); return router; }
export function b() { const router = new Router({ prefix: '/b' }); router.get('/y', async (c) => {}); return router; }`;
    assert.deepEqual(found(code), ['GET /a/x', 'GET /b/y']);
  });

  it('1: same-named Hono apps in different functions are not mixed up', () => {
    const code = `import { Hono } from 'hono';
export function a() { const app = new Hono().basePath('/a'); app.get('/x', (c) => c.text('1')); return app; }
export function b() { const app = new Hono(); app.get('/y', (c) => c.text('2')); return app; }`;
    assert.deepEqual(found(code), ['GET /a/x', 'GET /y']);
  });

  it('2: a plugin registered under two prefixes yields a route for each', () => {
    const code = `import Fastify from 'fastify';
const app = Fastify();
async function routes(f) { f.get('/x', async () => 1); }
app.register(routes, { prefix: '/v1' });
app.register(routes, { prefix: '/v2' });`;
    assert.deepEqual(found(code), ['GET /v1/x', 'GET /v2/x']);
  });

  it('3: Next.js app/pages anchoring uses the router root, not a later folder of the same name', () => {
    assert.deepEqual(found(nextGet, 'app/api/app/route.ts'), ['GET /api/app']);
    assert.deepEqual(found('export default function h() {}', 'pages/api/pages/list.ts'), ['ALL /api/pages/list']);
  });

  it('4: a route.ts under a nested app/ folder of ordinary code is not a Next.js route', () => {
    assert.deepEqual(found(nextGet, 'src/lib/app/helpers/route.ts'), []);
    assert.deepEqual(found(nextGet, 'src/app/helpers/route.ts'), ['GET /helpers']);
    assert.deepEqual(found(nextGet, 'apps/web/app/x/route.ts'), ['GET /x']);
  });

  it('5: an untyped fastify / instance plugin parameter is not labelled express', () => {
    const routes = extractRoutes({
      filePath: '/ws/p.ts',
      content: `export default async function (fastify, opts) { fastify.get('/ping', async () => 1); }`,
    });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].framework, 'fastify');
    assert.equal(routes[0].confidence, 'medium');
  });

  it('6: two routes with the same method on one line are both kept', () => {
    const code = `import express from 'express'; const app = express(); app.get('/a', (q, r) => r.send(1)); app.get('/b', (q, r) => r.send(1));`;
    assert.deepEqual(found(code), ['GET /a', 'GET /b']);
    const param = `export function f(app) { app.get('/a', (q, r) => r.send(1)); app.get('/b', (q, r) => r.send(1)); }`;
    assert.deepEqual(found(param), ['GET /a', 'GET /b']);
  });

  it('6: a route seen by both passes is still reported once', () => {
    const code = `import express from 'express'; const app = express(); function f(app) { app.get('/a', (q, r) => r.send(1)); }`;
    assert.equal(found(code).filter((s) => s === 'GET /a').length, 1);
  });
});
