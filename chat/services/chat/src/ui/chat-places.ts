import type { Collection } from './api.ts';

// Where a scheduled task runs is stored as an ID. Two tasks that differ only in their project, group or existing
// chat read the same until the name is looked up, so each card asks this cache and otherwise shows the ID.
type Lookup = { read: number; value: Promise<unknown> };
const collections = new Map<string, Lookup>();
const titles = new Map<string, Lookup>();
const fresh = 60_000;

class Unread extends Error {
  status: number;
  constructor(status: number) {
    super('The name could not be read (' + status + ').');
    this.status = status;
  }
}

async function read<T>(path: string): Promise<T> {
  const response = await fetch(path);
  if (!response.ok) throw new Unread(response.status);
  return response.json();
}

function lookup<V>(cache: Map<string, Lookup>, key: string, load: () => Promise<V>): Promise<V> {
  const saved = cache.get(key);
  if (saved && Date.now() - saved.read < fresh) return saved.value as Promise<V>;
  const entry: Lookup = { read: Date.now(), value: load() };
  cache.set(key, entry);
  // A lookup that failed is not an answer: the next card asks again.
  void entry.value.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
  return entry.value as Promise<V>;
}

/** The names of the projects and groups, by ID. */
export function collectionNames(base: string): Promise<Record<string, string>> {
  return lookup(collections, base, async () => Object.fromEntries(
    (await read<Collection[]>(base + '/collections')).map(item => [item.id, item.name])));
}

/** The title of an existing chat, or null when it no longer exists. */
export function chatTitle(base: string, threadId: string): Promise<string | null> {
  return lookup(titles, base + '/' + threadId, async () => {
    const thread = await read<{ title?: unknown }>(base + '/threads/' + threadId);
    return typeof thread.title === 'string' && thread.title.trim() ? thread.title : null;
  });
}

