import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

function parserSourceHash(root) {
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
  return { files, hash: h.digest('hex').slice(0, 16) };
}

export function parserVersionPlugin(root) {
  return {
    name: 'parser-version',
    setup(build) {
      build.onLoad({ filter: /[\\/]version\.ts$/ }, ({ path }) => {
        if (path !== join(root, 'version.ts')) { return; }
        const { files, hash } = parserSourceHash(root);
        return {
          contents: 'const __CODEMAP_PARSER_HASH__ = ' + JSON.stringify(hash) + ';\n' + readFileSync(path, 'utf8'),
          loader: 'ts',
          watchFiles: files,
          watchDirs: [root, ...new Set(files.map(f => join(f, '..')))],
        };
      });
    },
  };
}
