import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChatsUsing } from './artifact-uses.mjs';
import { previewKind, structuredDocument, type createDocuments, type DocumentLocation } from './documents.mjs';
import { fileIdPattern, type ChatFile, type createFiles } from './files.mjs';
import { HttpError, type RequestBody } from './http.mjs';
import type { createProjectSources } from './project-sources.mjs';
import type { createResourceCatalog } from './resource-catalog.mjs';
import type { createResourceIndex } from './resource-index.mjs';

type Scope = 'chat' | 'project' | 'personal';
type Entry = { file: ChatFile; projectId?: string; at?: number; threadId?: string; branchId?: string; messageId?: number };
// Carry parser position and the number of characters consumed within that batch in one opaque offset.
const documentBatchSpan = 2 ** 24;

export function createResourceLibrary(options: {
  catalog: ReturnType<typeof createResourceCatalog>;
  files: ReturnType<typeof createFiles>;
  projects: ReturnType<typeof createProjectSources>;
  index: ReturnType<typeof createResourceIndex>;
  documents?: ReturnType<typeof createDocuments>;
  rescan: () => void;
  chatsUsing: ChatsUsing;
  entries(scope: Scope, params: URLSearchParams, signal: AbortSignal): Promise<Entry[]>;
}) {
  const { catalog, files, projects, index, entries, documents, rescan, chatsUsing } = options;
  const rejected = () => new HttpError(404, 'File not found.');

  function active(revisionId: string) {
    return projects.activeProjects(revisionId);
  }
  function backing(id: string) {
    if (files.available(id)) return files;
    if (projects.retained.available(id)) return projects.retained;
    throw rejected();
  }
  function requireResource(id: string) {
    if (!fileIdPattern.test(id) || catalog.management(id)?.removed) throw rejected();
    const revisions = catalog.revisions(id).filter(revision =>
      files.available(revision.revisionId) || active(revision.revisionId).length > 0);
    if (!revisions.length) throw rejected();
    return revisions;
  }
  function revisionAccessible(id: string, resourceId: string) {
    if (catalog.removed(id)) return false;
    if (files.available(id) || active(id).length > 0) return true;
    const revisions = catalog.revisions(resourceId);
    const parents = new Map(revisions.map(entry => [entry.revisionId, entry.parentRevisionId]));
    return revisions.some(entry => {
      if (!active(entry.revisionId).length) return false;
      for (let parent = entry.parentRevisionId; parent; parent = parents.get(parent) ?? null) {
        if (parent === id) return true;
      }
      return false;
    });
  }
  function authorizeRevision(revisionId: string) {
    const revision = catalog.lookup(revisionId);
    if (!revision || !revisionAccessible(revisionId, revision.resourceId)) throw rejected();
    return revision;
  }
  function shape(entry: Entry, location?: string, excerpt?: string) {
    const { file, projectId, at, threadId, branchId, messageId } = entry;
    const path = '/resource-revisions/' + file.id + '/content';
    const page = /^Page (\d+)/.exec(location ?? '')?.[1];
    return {
      ...file,
      filename: file.name,
      previewKind: previewKind(file),
      name: (file.resourceId && catalog.management(file.resourceId)?.name) || file.name,
      ...index.status(file.id),
      projectId, projectIds: active(file.id), at, threadId, branchId, messageId, location, excerpt,
      downloadUrl: path, previewUrl: path + '?preview' + (page ? '#page=' + page : ''),
    };
  }

  return {
    queueShared(file: ChatFile, semantic: boolean, content = true) {
      const ordinary = files.available(file.id);
      if (!ordinary && (!active(file.id).length || !projects.retained.available(file.id))) return;
      const original = (ordinary ? files : projects.retained).info(file.id);
      const title = original.resourceId ? catalog.management(original.resourceId)?.name : undefined;
      index.queue(original, { title: title ?? original.name, content, semantic: semantic || !ordinary });
    },
    async sharedFiles(signal: AbortSignal, threadId?: string) {
      const list = await entries('personal', new URLSearchParams(threadId ? { threadId } : undefined), signal);
      const byId = new Map(list.flatMap(entry => catalog.removed(entry.file.id) ? [] : [[entry.file.id, entry] as const]));
      // A delivered file remains available even if it has no remaining chat message.
      for (const revision of threadId ? [] : catalog.allRevisions()) {
        signal.throwIfAborted();
        const id = revision.revisionId;
        if (byId.has(id) || catalog.removed(id) || (!files.available(id) && !projects.retained.available(id))) continue;
        if (!revisionAccessible(id, revision.resourceId)) continue;
        byId.set(id, { file: backing(id).info(id), projectId: active(id)[0] });
      }
      // A file that a later version replaced is listed once, as that version: the versions before it are its history.
      // It stands where it was listed and keeps where it came from, as a message that carries an earlier version
      // still delivers the file.
      const newest = new Map(catalog.allRevisions().map((revision, at) => [revision.revisionId, at]));
      const placed = new Map<string, number>();
      const listed: Entry[] = [];
      for (const entry of byId.values()) {
        const resourceId = entry.file.resourceId;
        const at = resourceId ? placed.get(resourceId) : undefined;
        if (at === undefined) {
          if (resourceId) placed.set(resourceId, listed.length);
          listed.push(entry);
          continue;
        }
        const shown = listed[at];
        const pair: [Entry, Entry] = (newest.get(entry.file.id) ?? Infinity) < (newest.get(shown.file.id) ?? Infinity)
          ? [entry, shown] : [shown, entry];
        const [later, earlier] = pair;
        listed[at] = { ...earlier, ...Object.fromEntries(Object.entries(later).filter(([, value]) => value !== undefined)) };
      }
      return listed.map(entry => shape({ ...entry,
        projectId: entry.projectId ?? catalog.origin(entry.file.id)?.projectId ?? undefined,
      }));
    },
    // The version that names a file: a revision ID, or with no revision the newest accessible version of the resource.
    resolveVersion(id: string, revisionId?: string) {
      if (revisionId === undefined) {
        const revision = catalog.lookup(id);
        if (revision && revisionAccessible(id, revision.resourceId)) return id;
        const versions = catalog.revisions(id).filter(entry => revisionAccessible(entry.revisionId, id));
        if (!versions.length) throw rejected();
        return versions.at(-1)!.revisionId;
      }
      const resource = catalog.lookup(id)?.resourceId ?? id;
      const pinned = catalog.lookup(revisionId);
      if (!pinned || pinned.resourceId !== resource || !revisionAccessible(revisionId, resource)) throw rejected();
      return revisionId;
    },
    async attachmentPreview(id: string) {
      authorizeRevision(id);
      const preview = await backing(id).previewText(id);
      authorizeRevision(id);
      return preview;
    },
    async readShared(id: string, offset: number, signal: AbortSignal, location: DocumentLocation = {}, imageModel = true,
      inlineImage = false) {
      authorizeRevision(id);
      const source = backing(id);
      const file = source.info(id);
      const kind = previewKind(file);
      if (kind === 'image' || kind === 'audio' || kind === 'video') {
        if (!documents) return { nextOffset: null, unavailable: 'Media reader unavailable. Use run_container with ffmpeg.' };
        const sample = await documents.media({ file, read: () => source.read(id), stream: () => source.stream(id) },
          kind, location, signal, imageModel, inlineImage);
        authorizeRevision(id);
        return sample;
      }
      if (structuredDocument(file.name)) {
        if (!documents) return { nextOffset: null, unavailable: 'Document text preview is unavailable. Use the original file.' };
        if (Object.values(location).some(value => value !== undefined)) {
          // The offset continues the text of the page that was asked for.
          const page = await documents.read({ file, read: () => source.read(id), stream: () => source.stream(id) },
            { ...location, offset }, signal, imageModel, inlineImage);
          authorizeRevision(id);
          return page;
        }
        const cursor = Math.floor(offset / documentBatchSpan);
        const position = offset % documentBatchSpan;
        const batch = await documents.index(file, () => source.read(id), signal, { cursor }, () => source.stream(id)).catch(error => {
          signal.throwIfAborted();
          throw new HttpError(422, error instanceof Error && error.message.startsWith('Document processing accepts')
            ? error.message : 'Document text preview is unavailable. Use the original file.');
        });
        authorizeRevision(id);
        const page = position + 24_000;
        let total = 0;
        const items = (batch.items ?? []).flatMap(item => {
          const start = total;
          total += item.text.length;
          return total > position && start < page
            ? [{ location: item.location, text: item.text.slice(Math.max(0, position - start), page - start) }] : [];
        });
        if (position > total) throw new HttpError(400, 'Invalid document offset.');
        const nextOffset = page < total ? offset + 24_000 : batch.next == null ? null : batch.next * documentBatchSpan;
        return { items, nextOffset, ...(batch.partial && { partial: true }) };
      }
      if (offset > file.bytes) throw new HttpError(400, 'The offset is past the end of the file.');
      const page = await source.readText(id, offset);
      authorizeRevision(id);
      return page ?? { nextOffset: null, unavailable: 'This file is not readable as text. Use the original file.' };
    },
    executionInput(id: string) {
      let revision;
      try { revision = authorizeRevision(id); } catch (error) {
        if (error instanceof HttpError && error.status === 404) return;
        throw error;
      }
      const source = backing(revision.revisionId);
      return { file: source.info(id), open: () => source.secureStream(id) };
    },
    async list(params: URLSearchParams, signal: AbortSignal) {
      const scope = params.get('scope') ?? 'personal';
      const query = (params.get('query') ?? '').trim();
      const offset = Number(params.get('offset') ?? 0);
      if (!['chat', 'project', 'personal'].includes(scope) || query.length > 180 ||
          !Number.isSafeInteger(offset) || offset < 0 || offset > 5000) throw new HttpError(400, 'Invalid file filter.');
      const list = await entries(scope as Scope, params, signal);
      const byId = new Map(list.map(entry => [entry.file.id, entry]));
      const items = query
        ? (await index.search([...byId.values()].map(({ file }) => ({
            ...file, name: (file.resourceId && catalog.management(file.resourceId)?.name) || file.name,
          })), query, offset + 31, signal, 'exact_text', { distinctFiles: true, keywords: true })).flatMap(hit => {
            const entry = byId.get(hit.id);
            return entry && !catalog.removed(hit.id) && (!entry.projectId || active(hit.id).includes(entry.projectId))
              ? [shape(entry, hit.location, hit.excerpt)] : [];
          })
        : [...byId.values()].map(entry => shape(entry));
      const unique = [...new Map(items.map(file => [file.revisionId ?? file.id, file] as const).reverse()).values()].reverse();
      return { files: unique.slice(offset, offset + 30), nextOffset: unique.length > offset + 30 ? offset + 30 : null };
    },
    revisions(id: string) {
      requireResource(id);
      return { files: catalog.revisions(id).slice().reverse().flatMap(revision => {
        if (!revisionAccessible(revision.revisionId, id) ||
            (!files.available(revision.revisionId) && !projects.retained.available(revision.revisionId))) return [];
        return [{
          ...shape({ file: backing(revision.revisionId).info(revision.revisionId), projectId: active(revision.revisionId)[0] }),
          // Who made this version of the file, and when, so the versions read as one timeline across the
          // user, Chat and Ambient. A version recorded before this was kept states neither.
          ...(revision.createdBy && { createdBy: revision.createdBy }),
          ...(revision.producer && { producer: revision.producer }),
          ...(revision.createdAt && { versionAt: revision.createdAt }),
        }];
      }) };
    },
    // The chats that carry a version of the file, each at the message that carries it last.
    async uses(id: string, signal: AbortSignal) {
      requireResource(id);
      return { uses: await chatsUsing({ kind: 'file', id }, signal) };
    },
    rename(id: string, input: RequestBody) {
      requireResource(id);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 240 || /[\u0000-\u001f/\\]/.test(name)) throw new HttpError(400, 'Enter a valid display name.');
      catalog.rename(id, name);
      for (const revision of catalog.revisions(id)) index.rename(revision.revisionId, name);
      return { name };
    },
    async link(id: string, input: RequestBody) {
      requireResource(id);
      const { projectId, revisionId } = input;
      if (typeof projectId !== 'string' || typeof revisionId !== 'string' || !fileIdPattern.test(projectId) ||
          !fileIdPattern.test(revisionId) || catalog.lookup(revisionId)?.resourceId !== id ||
          !revisionAccessible(revisionId, id)) throw rejected();
      const saved = await projects.link(projectId, revisionId, backing(revisionId).original(revisionId));
      return shape({ file: saved, projectId });
    },
    unlink(id: string, projectId: string) {
      requireResource(id);
      const revisions = projects.list(projectId).filter(file => file.resourceId === id);
      if (!revisions.length) throw rejected();
      for (const file of revisions) projects.remove(projectId, file.id);
    },
    remove(id: string) {
      requireResource(id);
      catalog.remove(id);
      for (const revision of catalog.revisions(id)) index.remove(revision.revisionId);
      rescan();
    },
    // The version of a file that a new version replaces from the library: one the Chat file store holds, as a
    // project source is replaced in its project, and one that no later version replaced. A version that was replaced
    // twice would leave two current versions of one file.
    replaceable(revisionId: string) {
      authorizeRevision(revisionId);
      if (!files.available(revisionId)) throw rejected();
      const revision = catalog.lookup(revisionId)!;
      if (catalog.revisions(revision.resourceId).some(entry => entry.parentRevisionId === revisionId)) {
        throw new HttpError(409, 'The file was replaced by a newer version.');
      }
    },
    meta(revisionId: string) {
      authorizeRevision(revisionId);
      return shape({ file: backing(revisionId).info(revisionId) });
    },
    attach(revisionId: string) {
      authorizeRevision(revisionId);
      const file = files.linkHandle(revisionId, backing(revisionId).original(revisionId));
      index.recheckPolicy(revisionId);
      return file;
    },
    retryIndex(revisionId: string) {
      authorizeRevision(revisionId);
      const projectId = active(revisionId)[0];
      if (!files.available(revisionId) && !projectId) throw rejected();
      const file = backing(revisionId).info(revisionId);
      const title = file.resourceId && catalog.management(file.resourceId)?.name;
      if (index.status(revisionId).indexError) index.queue(file, { retry: true, ...(title && { title }) });
      return shape({ file, projectId });
    },
    async serve(req: IncomingMessage, res: ServerResponse, revisionId: string, preview: boolean) {
      const revision = authorizeRevision(revisionId);
      const source = backing(revisionId);
      const file = source.info(revisionId);
      const authorize = () => { if (!revisionAccessible(revisionId, revision.resourceId)) throw rejected(); };
      if (preview && documents && previewKind(file) === 'office') {
        return documents.preview(req, res, file, () => source.read(revisionId), authorize, () => source.stream(revisionId));
      }
      return source.serve(req, res, revisionId, preview, authorize);
    },
  };
}
