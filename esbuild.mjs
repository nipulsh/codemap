import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes('--watch');

/**
 * Hash of every file under src/parser: stamped on cached parses
 * (src/parser/version.ts), so a parser change invalidates them. In --watch
 * mode it is computed once at start; restart the watcher after parser edits.
 */
function parserSourceHash() {
  const root = join(__dirname, 'src', 'parser');
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath ?? d.path, d.name))
    .sort();
  const h = createHash('sha256');
  for (const f of files) {
    h.update(relative(root, f).replace(/\\/g, '/'));
    h.update('\0');
    h.update(readFileSync(f, 'utf8').replace(/\r\n/g, '\n'));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}
const parserDefine = { __CODEMAP_PARSER_HASH__: JSON.stringify(parserSourceHash()) };

mkdirSync(join(__dirname, 'out'), { recursive: true });
mkdirSync(join(__dirname, 'out', 'webview'), { recursive: true });
mkdirSync(join(__dirname, 'out', 'parser', 'workers'), { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const extensionBuild = {
  entryPoints: [join(__dirname, 'src', 'extension', 'activate.ts')],
  bundle: true,
  outfile: join(__dirname, 'out', 'extension.js'),
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  logLevel: 'info',
  define: parserDefine,
};

/** @type {import('esbuild').BuildOptions} */
const workerBuild = {
  entryPoints: [join(__dirname, 'src', 'parser', 'workers', 'parseWorker.ts')],
  bundle: true,
  outfile: join(__dirname, 'out', 'parser', 'workers', 'parseWorker.js'),
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  logLevel: 'info',
  define: parserDefine,
};

/**
 * Runtime client for instrumented apps (Phase 11): out/runtime/index.js.
 * Express is only a type import, so nothing of it is bundled.
 * @type {import('esbuild').BuildOptions}
 */
const runtimeClientBuild = {
  entryPoints: [join(__dirname, 'src', 'runtime', 'client', 'index.ts')],
  bundle: true,
  outfile: join(__dirname, 'out', 'runtime', 'index.js'),
  external: ['express'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const webviewBuild = {
  entryPoints: [join(__dirname, 'src', 'webview', 'index.tsx')],
  bundle: true,
  outfile: join(__dirname, 'out', 'webview', 'main.js'),
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  sourcemap: true,
  logLevel: 'info',
  loader: {
    '.css': 'css',
  },
  define: {
    'process.env.NODE_ENV': '"production"',
  },
};

async function buildAll() {
  if (watch) {
    const contexts = await Promise.all([
      esbuild.context(extensionBuild),
      esbuild.context(workerBuild),
      esbuild.context(runtimeClientBuild),
      esbuild.context(webviewBuild),
    ]);
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('watching…');
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(workerBuild),
      esbuild.build(runtimeClientBuild),
      esbuild.build(webviewBuild),
    ]);
  }

  const cssSrc = join(__dirname, 'src', 'webview', 'styles.css');
  if (existsSync(cssSrc)) {
    copyFileSync(cssSrc, join(__dirname, 'out', 'webview', 'styles.css'));
  }
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
