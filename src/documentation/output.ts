import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const start = '<!-- codemap:begin -->';
const end = '<!-- codemap:end -->';

export function documentPath(root: string, name: string): string {
  const parts = name.split(/[\\/]/);
  if (!/\.md$/i.test(name) || parts.some(p =>
    !p || /[:\0]|[. ]$/.test(p) || /^\.git$/i.test(p))) {
    throw new Error('Choose a workspace-relative Markdown filename.');
  }
  return join(root, ...parts);
}

export async function saveArchitecture(root: string, name: string, markdown: string, update: boolean) {
  const path = documentPath(root, name);
  let dir = root;
  for (const part of name.split(/[\\/]/).slice(0, -1)) {
    dir = join(dir, part);
    if (!(await lstat(dir)).isDirectory()) {
      throw new Error('Output folders must be real workspace directories.');
    }
  }
  if (markdown.includes(start) || markdown.includes(end)) {
    throw new Error('Generated content contains reserved CodeMap markers.');
  }
  const block = [start, markdown, end].join('\n');
  if (!update) {
    await writeFile(path, block + '\n', { flag: 'wx' });
    return;
  }
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1) {
    throw new Error('Only regular, unlinked Markdown files can be updated.');
  }
  const original = await readFile(path, 'utf8');
  const from = original.indexOf(start);
  const to = original.indexOf(end);
  if (from < 0 || to < from || original.lastIndexOf(start) !== from || original.lastIndexOf(end) !== to) {
    throw new Error('Expected one CodeMap section. Add <!-- codemap:begin --> and <!-- codemap:end --> around generated text.');
  }
  const next = original.slice(0, from) + block + original.slice(to + end.length);
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, next, { flag: 'wx', mode: info.mode });
  try {
    if ((await readFile(path, 'utf8')) !== original) {
      throw new Error('Document changed during update. Retry after saving.');
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}
