import { createHash } from 'node:crypto';
import { join } from 'node:path';

export function indexDirectory(storage: string | undefined, root: string, multi: boolean) {
  return storage && multi ? join(storage, createHash('sha256').update(root).digest('hex')) : storage;
}
