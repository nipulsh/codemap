import type { FileSummary, SummaryFact, SummaryItem, SummarySection } from './types';
import { redactSecrets } from './secrets';
import { baseName, clip, entriesOf, fact, factsSection, isPlainObject, listSection, plural, stripBom } from './util';

export interface PackageJsonOptions {
  /** name → description, read from installed node_modules/<name>/package.json. */
  descriptions?: ReadonlyMap<string, string>;
}

const DEP_GROUPS: Array<[field: string, title: string, word: string]> = [
  ['dependencies', 'Dependencies', 'dependency'],
  ['devDependencies', 'Dev dependencies', 'dev dependency'],
  ['peerDependencies', 'Peer dependencies', 'peer dependency'],
  ['optionalDependencies', 'Optional dependencies', 'optional dependency'],
];

/**
 * npm package name, optionally scoped. Anything else (`..`, slashes beyond the
 * scope, backslashes, drive letters) is refused: the name becomes a path under
 * node_modules, and package.json is untrusted input.
 */
export function isSafePackageName(name: string): boolean {
  return name.length <= 214 && /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i.test(name);
}

function parse(text: string): unknown {
  return JSON.parse(stripBom(text));
}

/** Every dependency name in the manifest that is safe to look up on disk. */
export function listDependencyNames(text: string): string[] {
  let root: unknown;
  try {
    root = parse(text);
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const [field] of DEP_GROUPS) {
    for (const [name] of entriesOf(isPlainObject(root) ? root[field] : undefined)) {
      if (isSafePackageName(name)) {
        names.add(name);
      }
    }
  }
  return [...names];
}

/** Well-known packages by role: used when no installed description is found. */
const CATEGORY_RULES: Array<[RegExp, string]> = [
  [/^(jest|vitest|mocha|chai|ava|tap|jasmine|karma|sinon|nock|supertest|cypress|playwright|@playwright\/test|@testing-library\/.+|@vitest\/.+|@jest\/.+|ts-jest|c8|nyc|@vscode\/test-.+)$/, 'Testing'],
  [/^(eslint|eslint-.+|@eslint\/.+|typescript-eslint|@typescript-eslint\/.+|prettier|prettier-.+|stylelint.*|@biomejs\/biome|oxlint|husky|lint-staged)$/, 'Linting / formatting'],
  [/^(typescript|esbuild|webpack|webpack-.+|vite|@vitejs\/.+|rollup|@rollup\/.+|parcel|tsup|tsx|ts-node|@swc\/.+|swc|babel|@babel\/.+|turbo|nx|lerna|postcss|autoprefixer|sass|less|terser|nodemon|concurrently|cross-env|rimraf)$/, 'Build tool'],
  [/^(react|react-dom|next|vue|nuxt|svelte|@sveltejs\/.+|@angular\/.+|solid-js|preact|astro|remix|@remix-run\/.+|react-native|expo)$/, 'UI framework'],
  [/^(express|fastify|koa|hapi|@hapi\/.+|@nestjs\/.+|hono|restify|socket\.io|ws)$/, 'Server / HTTP'],
  [/^(prisma|@prisma\/client|mongoose|mongodb|pg|mysql2?|sqlite3|better-sqlite3|sequelize|typeorm|drizzle-orm|knex|redis|ioredis|@supabase\/.+)$/, 'Database'],
  [/^(redux|@reduxjs\/.+|zustand|mobx|jotai|recoil|@tanstack\/.+|swr|react-query|@apollo\/.+|graphql)$/, 'State / data fetching'],
  [/^(tailwindcss|styled-components|@emotion\/.+|@mui\/.+|antd|bootstrap|@chakra-ui\/.+|@radix-ui\/.+|clsx|classnames)$/, 'Styling / UI kit'],
  [/^(zod|yup|joi|ajv|class-validator|valibot)$/, 'Validation'],
  [/^(axios|node-fetch|got|ky|undici)$/, 'HTTP client'],
];

function category(name: string): string | undefined {
  if (name.startsWith('@types/')) {
    return `Type definitions for ${name.slice('@types/'.length).replace('__', '/')}`;
  }
  for (const [re, label] of CATEGORY_RULES) {
    if (re.test(name)) {
      return label;
    }
  }
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function enginesText(engines: unknown): string | undefined {
  const parts = entriesOf(engines)
    .filter(([k]) => k !== 'vscode')
    .map(([k, v]) => `${k} ${String(v)}`);
  return parts.length ? parts.join(', ') : undefined;
}

function repositoryText(repo: unknown): string | undefined {
  return str(repo) ?? (isPlainObject(repo) ? str(repo.url) : undefined);
}

function binText(bin: unknown, name: string | undefined): string | undefined {
  if (typeof bin === 'string') {
    return name ?? bin;
  }
  const keys = entriesOf(bin).map(([k]) => k);
  return keys.length ? keys.join(', ') : undefined;
}

function workspacesText(ws: unknown): string | undefined {
  const list = Array.isArray(ws) ? ws : isPlainObject(ws) && Array.isArray(ws.packages) ? ws.packages : undefined;
  const names = list?.filter((x): x is string => typeof x === 'string');
  return names?.length ? names.join(', ') : undefined;
}

export function summarizePackageJson(text: string, filePath: string, options: PackageJsonOptions = {}): FileSummary {
  const fileName = baseName(filePath);
  const base: FileSummary = { fileName, kind: 'package-json', title: fileName, headline: '', sections: [], notes: [] };
  let root: unknown;
  try {
    root = parse(text);
  } catch (err) {
    base.headline = 'This package.json could not be read.';
    base.notes.push(`File is not valid JSON: ${err instanceof Error ? clip(err.message, 160) : 'parse error'}`);
    return base;
  }
  if (!isPlainObject(root)) {
    base.headline = 'This package.json could not be read.';
    base.notes.push('The top level of package.json is not an object.');
    return base;
  }

  const name = str(root.name);
  const version = str(root.version);
  base.title = name ? (version ? `${name}@${version}` : name) : fileName;

  const descriptions = options.descriptions ?? new Map<string, string>();
  const counts: string[] = [];
  const depSections: SummarySection[] = [];
  for (const [field, title, word] of DEP_GROUPS) {
    const entries = entriesOf(root[field]).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      continue;
    }
    counts.push(plural(entries.length, word, word.replace(/y$/, 'ies')));
    const items: SummaryItem[] = entries.map(([dep, range]) => {
      const detail = descriptions.get(dep) ?? category(dep);
      return { label: dep, badge: clip(redactSecrets(String(range)), 60), ...(detail ? { detail } : {}) };
    });
    depSections.push(listSection(`${title} (${entries.length})`, items));
  }

  const description = str(root.description);
  const lead = description ? `${clip(redactSecrets(description), 300).replace(/\.$/, '')}. ` : '';
  base.headline = `${lead}${counts.length ? `${counts.join(', ')}.` : 'No dependencies.'}`;

  const contributes = isPlainObject(root.contributes) ? root.contributes : undefined;
  const vscodeCommands = Array.isArray(contributes?.commands) ? contributes.commands.length : undefined;
  const exportsKeys = isPlainObject(root.exports) ? Object.keys(root.exports).length : str(root.exports) ? 1 : 0;
  const overview: SummaryFact[] = [
    ...fact('Name', name),
    ...fact('Version', version),
    ...fact('License', str(root.license)),
    ...fact('Private', root.private === true ? 'yes' : undefined),
    ...fact('Entry', str(root.main) ?? str(root.module)),
    ...fact('Exports', exportsKeys ? plural(exportsKeys, 'entry point', 'entry points') : undefined),
    ...fact('Types', str(root.types) ?? str(root.typings)),
    ...fact('Module type', str(root.type)),
    ...fact('Binaries', binText(root.bin, name)),
    ...fact('Engines', enginesText(root.engines)),
    ...fact('VS Code engine', isPlainObject(root.engines) ? str(root.engines.vscode) : undefined),
    ...fact('VS Code commands', vscodeCommands !== undefined ? String(vscodeCommands) : undefined),
    ...fact('Workspaces', workspacesText(root.workspaces)),
    ...fact('Package manager', str(root.packageManager)),
    ...fact('Repository', repositoryText(root.repository)),
    ...fact('Homepage', str(root.homepage)),
  ].map((f) => ({ label: f.label, value: clip(redactSecrets(f.value), 200) }));
  if (overview.length) {
    base.sections.push(factsSection('Overview', overview));
  }

  const scripts = entriesOf(root.scripts);
  if (scripts.length) {
    base.sections.push(
      listSection(
        `Scripts (${scripts.length})`,
        scripts.map(([k, v]) => ({ label: k, detail: clip(redactSecrets(String(v)), 300) })),
      ),
    );
  }
  base.sections.push(...depSections);
  return base;
}
