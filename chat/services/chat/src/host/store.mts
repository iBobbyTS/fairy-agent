import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { SessionId } from '../../../../packages/runtime/session.mjs';
import { HttpError } from './http.mjs';
import type { Filing } from './classification.mjs';

export interface Collection {
  id: string;
  kind: 'project' | 'group';
  name: string;
  description: string;
}

interface Membership {
  collectionId: string | null;
  source: 'manual' | 'auto' | 'fork' | 'pending';
}

export interface Branch {
  id: string;
  sessionId: SessionId;
  title: string;
  parentId?: string;
  mode?: 'edit' | 'regenerate';
  fromMessageId?: number;
  throughVersion?: number;
}

export interface Thread {
  id: string;
  title: string | null;
  archived?: boolean;
  pinned?: boolean;
  branches: Branch[];
  membership: Membership;
  // null awaits the first send; a string awaits naming. Filing is tracked separately by membership.
  firstMessage?: string | null;
  // The branches the user opened, most recent first. Automation never writes it.
  visitedBranches?: string[];
}

const threadFields = new Set(['id', 'title', 'archived', 'pinned', 'branches', 'membership', 'firstMessage', 'visitedBranches', 'forkReceipt']);

export function chatScope(thread: Thread) {
  return thread.membership.collectionId ?? 'unfiled';
}

export interface PublicThread {
  id: string;
  searchRevision: number;
  title: string;
  lastCompletedAt: number | null;
  collectionId: string | null;
  archived: boolean;
  pinned?: boolean;
  branches: Omit<Branch, 'sessionId'>[];
  visitedBranches: string[];
}

const titleCharacters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function titleFromFirstMessage(message: string) {
  let remaining = 30;
  for (const { index } of titleCharacters.segment(message)) {
    if (remaining-- === 0) return message.slice(0, index);
  }
  return message;
}

export function threadTitle({ title, firstMessage }: Pick<Thread, 'title' | 'firstMessage'>) {
  return title ?? (firstMessage ? titleFromFirstMessage(firstMessage) : 'New chat');
}

export class ThreadStore {
  threads: Thread[] = [];
  collections: Collection[] = [];
  searchRevision = 0;
  // Runs after every saved change, for what depends on where a chat is filed.
  onChange?: () => void;
  onFilingChange?: (id: string, thread?: Thread) => void;

  constructor(private readonly path: string) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (!saved || Object.keys(saved).length !== 3 || !Array.isArray(saved.threads) || !Array.isArray(saved.collections) ||
          !Number.isSafeInteger(saved.searchRevision) || saved.searchRevision < 0 ||
          saved.threads.some((thread: Thread) => !thread || typeof thread.id !== 'string' || !Array.isArray(thread.branches) ||
            Object.keys(thread).some(key => !threadFields.has(key)) || !thread.membership ||
            !['manual', 'auto', 'fork', 'pending'].includes(thread.membership.source) ||
            (thread.membership.collectionId !== null && (typeof thread.membership.collectionId !== 'string' || !thread.membership.collectionId))) ||
          saved.collections.some((item: Collection) => !item || Object.keys(item).length !== 4 || typeof item.id !== 'string' ||
            (item.kind !== 'project' && item.kind !== 'group') || typeof item.name !== 'string' || typeof item.description !== 'string')) {
        throw new Error('Invalid Chat thread index.');
      }
      this.threads = saved.threads;
      this.collections = saved.collections;
      this.searchRevision = saved.searchRevision;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      this.threads = [];
    }
  }

  get(id: string) {
    return this.threads.find(thread => thread.id === id);
  }

  // Where a delivery that names no branch lands: the branch the user opened last, else the original one.
  defaultBranch(thread: Thread) {
    return thread.branches.find(branch => branch.id === thread.visitedBranches?.[0]) ?? thread.branches[0];
  }

  save(thread: Thread) {
    const exists = this.get(thread.id);
    const threads = exists
      ? this.threads.map(item => item.id === thread.id ? thread : item)
      : [thread, ...this.threads];
    this.commit(threads, this.collections, this.searchRevision + Number(!exists));
  }

  updateThread(id: string, input: Record<string, unknown>) {
    const existing = this.get(id);
    if (!existing) throw new HttpError(404, 'Thread not found.');
    const thread = { ...existing };
    if (Object.hasOwn(input, 'title')) {
      if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 120) {
        throw new HttpError(400, 'Enter a chat name of up to 120 characters.');
      }
      thread.title = input.title.trim();
    }
    if (Object.hasOwn(input, 'archived')) {
      if (typeof input.archived !== 'boolean') throw new HttpError(400, 'Choose a valid archive state.');
      thread.archived = input.archived;
    }
    if (Object.hasOwn(input, 'pinned')) {
      if (typeof input.pinned !== 'boolean') throw new HttpError(400, 'Choose a valid pin state.');
      thread.pinned = input.pinned;
    }
    if (Object.hasOwn(input, 'branchId')) {
      if (typeof input.branchId !== 'string' || !thread.branches.some(branch => branch.id === input.branchId)) {
        throw new HttpError(400, 'Choose a branch of this chat.');
      }
      thread.visitedBranches = [input.branchId, ...(thread.visitedBranches ?? []).filter(id => id !== input.branchId)];
    }
    this.save(thread);
    return thread;
  }

  deleteThread(id: string) {
    this.commit(this.threads.filter(item => item.id !== id), this.collections);
  }

  collection(id: unknown) {
    const collection = this.collections.find(item => item.id === id);
    if (!collection) throw new HttpError(404, 'Collection not found.');
    return collection;
  }

  createCollection(kind: unknown, name: unknown, description: unknown) {
    const collection = this.newCollection(kind, name, description);
    this.commit(this.threads, [...this.collections, collection]);
    return collection;
  }

  renameCollection(id: string, name: unknown, description: unknown) {
    const current = this.collection(id);
    const collection = { ...current, ...this.details(name, description, id) };
    this.commit(this.threads, this.collections.map(item => item.id === id ? collection : item));
    return collection;
  }

  moveCollection(id: string, targetId: unknown, position: unknown) {
    const collection = this.collection(id);
    const target = this.collection(targetId);
    if (position !== 'before' && position !== 'after') throw new HttpError(400, 'Choose a valid position.');
    if (id === target.id) return this.collections;
    const collections = this.collections.filter(item => item.id !== id);
    const index = collections.indexOf(target) + (position === 'after' ? 1 : 0);
    collections.splice(index, 0, collection);
    this.commit(this.threads, collections);
    return collections;
  }

  assign(id: string, target: unknown) {
    const thread = this.get(id);
    if (!thread) throw new HttpError(404, 'Thread not found.');
    const updated: Thread = { ...thread, membership: {
      collectionId: target === null ? null : this.collection(target).id, source: 'manual',
    } };
    this.save(updated);
    return updated;
  }

  removeCollection(id: string) {
    this.collection(id);
    this.replaceCollection(id, null);
  }

  deleteCollection(id: string, name: unknown, checkThread: (thread: Thread) => void) {
    const collection = this.collection(id);
    if (name !== collection.name) {
      throw new HttpError(409, `Enter the current ${collection.kind} name to confirm deletion.`);
    }
    const members = this.threads.filter(thread => thread.membership.collectionId === id);
    members.forEach(checkThread);
    this.commit(this.threads.filter(thread => thread.membership.collectionId !== id),
      this.collections.filter(item => item.id !== id));
    return members;
  }

  mergeGroup(id: string, target: unknown) {
    const source = this.collection(id);
    const destination = this.collection(target);
    if (source.kind !== 'group' || destination.kind !== 'group' || source.id === destination.id) {
      throw new HttpError(400, 'Choose two different groups to merge.');
    }
    this.replaceCollection(id, destination.id);
  }

  splitGroup(id: string, ids: unknown, name: unknown, description: unknown) {
    const source = this.collection(id);
    const members = this.threads.filter(thread => thread.membership.collectionId === id);
    if (source.kind !== 'group' || !Array.isArray(ids) || !ids.length || ids.length >= members.length ||
        new Set(ids).size !== ids.length || !ids.every(id => members.some(thread => thread.id === id))) {
      throw new HttpError(400, 'Select some chats from this group to split off.');
    }
    const collection = this.newCollection('group', name, description);
    this.commit(this.threads.map(thread => ids.includes(thread.id) ?
      { ...thread, membership: { collectionId: collection.id, source: 'manual' } } : thread),
    [...this.collections, collection]);
    return collection;
  }

  finishNaming(id: string, title?: string) {
    const thread = this.get(id);
    if (typeof thread?.firstMessage !== 'string') return;
    this.save({ ...thread, title: thread.title ?? title ?? titleFromFirstMessage(thread.firstMessage), firstMessage: undefined });
  }

  file(id: string, group?: Filing) {
    const thread = this.get(id);
    if (thread?.membership.source !== 'pending') return;
    let collections = this.collections;
    let collectionId: string | null = null;
    if (group && 'id' in group) {
      collectionId = collections.find(item => item.id === group.id)?.id ?? null;
    } else if (group) {
      const existing = collections.find(item => key(item.name) === key(group.name));
      const collection = existing ?? this.newCollection('group', group.name, group.description);
      if (!existing) collections = [...collections, collection];
      collectionId = collection.id;
    }
    const updated: Thread = { ...thread, membership: { collectionId, source: 'auto' } };
    this.commit(this.threads.map(item => item.id === id ? updated : item), collections);
    return updated;
  }

  private replaceCollection(id: string, collectionId: string | null) {
    this.commit(this.threads.map(thread => thread.membership.collectionId === id ?
      { ...thread, membership: { collectionId, source: 'manual' } } : thread),
    this.collections.filter(item => item.id !== id));
  }

  private newCollection(kind: unknown, name: unknown, description: unknown): Collection {
    if (kind !== 'project' && kind !== 'group') throw new HttpError(400, 'Choose Project or Group.');
    return { id: randomUUID(), kind, ...this.details(name, description) };
  }

  private details(name: unknown, description: unknown, except?: string) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      throw new HttpError(400, 'Enter a collection name of up to 80 characters.');
    }
    if (typeof description !== 'string' || description.trim().length > 500) {
      throw new HttpError(400, 'Enter a description of up to 500 characters.');
    }
    if (this.collections.some(item => item.id !== except && key(item.name) === key(name))) {
      throw new HttpError(409, 'A collection with this name already exists.');
    }
    return { name: name.trim(), description: description.trim() };
  }

  private commit(threads: Thread[], collections: Collection[], searchRevision = this.searchRevision) {
    const temp = this.path + '.new';
    writeFileSync(temp, JSON.stringify({ threads, collections, searchRevision }), { mode: 0o600 });
    renameSync(temp, this.path);
    const previous = this.threads;
    this.threads = threads;
    this.collections = collections;
    this.searchRevision = searchRevision;
    if (this.onFilingChange && previous !== threads) {
      const live = new Map(threads.map(item => [item.id, item]));
      for (const before of previous) {
        const after = live.get(before.id);
        if (!after || (before.membership.source !== 'pending' && chatScope(before) !== chatScope(after))) {
          this.onFilingChange(before.id, after);
        }
      }
    }
    this.onChange?.();
  }
}

function key(name: string) {
  return name.trim().normalize('NFKC').toLowerCase();
}
