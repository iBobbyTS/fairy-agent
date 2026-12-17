import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function syncDirectory(directory: string) {
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function chatData<T>(directory: string, durable = false) {
  directory = resolve(directory);
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (durable && created) {
    const parent = dirname(created);
    for (let entry = dirname(directory); ; entry = dirname(entry)) {
      syncDirectory(entry);
      if (entry === parent) break;
    }
  }
  function path(id: string) {
    if (!/^[a-z0-9-]{1,100}$/i.test(id)) throw new Error('Invalid Chat data key.');
    return join(directory, id + '.json');
  }
  return {
    read(id: string): T | undefined {
      try {
        return JSON.parse(readFileSync(path(id), 'utf8')) as T;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
    write(id: string, value: T) {
      const target = path(id);
      writeFileSync(target + '.new', JSON.stringify(value), { mode: 0o600, flush: durable });
      renameSync(target + '.new', target);
      if (durable) syncDirectory(directory);
    },
    remove(id: string) {
      rmSync(path(id), { force: true });
      if (durable) syncDirectory(directory);
    },
  };
}
