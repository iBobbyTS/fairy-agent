import {requestJson, routeId} from './ambient-api.ts';

// Where an Ambient task runs in Chat is stored as an ID. Two tasks that differ only in their project, group or
// existing chat read the same until the name is looked up, so each card asks this cache and otherwise shows the ID.
type Lookup = {read: number; value: Promise<unknown>};
const collections = new Map<string, Lookup>();
const titles = new Map<string, Lookup>();
const assistants = new Map<string, Lookup>();
const fresh = 60_000;

function lookup<V>(cache: Map<string, Lookup>, key: string, load: () => Promise<V>): Promise<V> {
  const saved = cache.get(key);
  if (saved && Date.now() - saved.read < fresh) return saved.value as Promise<V>;
  const entry: Lookup = {read: Date.now(), value: load()};
  cache.set(key, entry);
  // A lookup that failed is not an answer: the next card asks again.
  void entry.value.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
  return entry.value as Promise<V>;
}

export type ChatCollection = {id: string; kind: 'project' | 'group'; name: string};

/** The projects and groups of Chat, by the route the Portal already exposes. */
export function chatCollections(): Promise<ChatCollection[]> {
  return lookup(collections, 'collections', () => requestJson<ChatCollection[]>('/api/chat/collections'));
}

/** The title of an existing chat, or null for a chat that is gone. */
export function chatTitle(threadId: string): Promise<string | null> {
  return lookup(titles, threadId, async () => {
    const thread = await requestJson<{title?: unknown}>('/api/chat/threads/' + routeId(threadId));
    return typeof thread.title === 'string' && thread.title.trim() ? thread.title : null;
  });
}

/** The name of an Ambient assistant, or null for one that is gone. */
export function assistantName(assistantId: string): Promise<string | null> {
  return lookup(assistants, assistantId, async () => {
    const result = await requestJson<{assistants: {id: string; name?: unknown}[]}>('/api/ambient/assistants');
    const name = result.assistants.find(item => item.id === assistantId)?.name;
    return typeof name === 'string' && name.trim() ? name : null;
  });
}

/** What a destination says for a name: the name, else the ID it keeps, else the kind alone until it is read. */
export function placeName<Key>(read: (key: Key, values?: Record<string, string>) => string, kind: Key, named: Key,
  missing: Key, name: string | null | undefined, id: string, value: string): string {
  if (name) return read(named, {[value]: name});
  if (name === null) return read(missing, {id: id.length > 12 ? id.slice(0, 8) : id});
  return read(kind);
}
