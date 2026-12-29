import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { PromptContext } from '../../../../packages/runtime/index.mjs';
import type { AttachmentStore } from '../../../../packages/runtime/attachments.mjs';
import { chatData } from './chat-data.mjs';
import { createFiles, fileIdPattern, type ChatFile } from './files.mjs';
import { HttpError } from './http.mjs';
import type { createResourceIndex } from './resource-index.mjs';
import { previewKind, type createDocuments } from './documents.mjs';
import type { ThreadStore } from './store.mjs';
import type { createResourceCatalog } from './resource-catalog.mjs';

export function createProjectSources(directory: string, attachments: AttachmentStore, store: ThreadStore,
  catalog?: ReturnType<typeof createResourceCatalog>) {
  const index = chatData<ChatFile[]>(join(directory, 'projects'), true);
  // A separate handle namespace keeps source uploads out of ordinary Chat file APIs.
  const files = createFiles(join(directory, 'files'), attachments, catalog);
  let indexer: ReturnType<typeof createResourceIndex> | undefined;
  let documents: ReturnType<typeof createDocuments> | undefined;

  function queueIndex(file: ChatFile) {
    const title = file.resourceId ? catalog?.management(file.resourceId)?.name : undefined;
    indexer?.queue(file, { semantic: true, title: title ?? file.name });
  }

  function release(id: string) {
    if (store.collections.some(project => project.kind === 'project' && index.read(project.id)?.some(file => file.id === id))) return;
    if (catalog) indexer?.recheckPolicy(id);
    else {
      indexer?.remove(id);
      files.discard(id);
    }
  }

  function requireProject(id: string) {
    const collection = store.collection(id);
    if (collection.kind !== 'project') throw new HttpError(404, 'Project not found.');
    return collection;
  }

  function list(id: string) {
    requireProject(id);
    const sources = index.read(id) ?? [];
    return catalog ? sources.filter(file => files.available(file.id)).map(file => files.info(file.id)) : sources;
  }

  function requireSource(projectId: string, fileId: string) {
    const source = list(projectId).find(file => file.id === fileId);
    if (!source) {
      throw new HttpError(404, 'Project source not found.');
    }
    return source;
  }

  function currentProject(sessionId: string) {
    const collectionId = store.threads.find(thread => thread.branches.some(branch => branch.sessionId === sessionId))
      ?.membership?.collectionId;
    return store.collections.find(item => item.id === collectionId && item.kind === 'project');
  }

  function workspaceFile(sessionId: string, id: string) {
    if (!fileIdPattern.test(id)) return;
    const project = currentProject(sessionId);
    const file = project && index.read(project.id)?.find(file => file.id === id);
    return file && catalog ? (files.available(id) ? files.info(id) : undefined) : file;
  }

  async function add(projectId: string, replace: string | undefined, save: () => Promise<ChatFile>, existingId?: string) {
    const before = list(projectId);
    const existingFile = existingId && before.find(file => file.id === existingId);
    if (existingFile) return { ...existingFile, ...indexer?.status(existingFile.id) };
    if (replace) requireSource(projectId, replace);
    const saved = await save();
    if (!files.available(saved.id)) throw new HttpError(404, 'File not found.');
    // Another upload can replace this source while these bytes are being stored.
    const current = list(projectId);
    if (current.some(file => file.id === saved.id)) return { ...saved, ...indexer?.status(saved.id) };
    if (replace && !current.some(file => file.id === replace)) throw new HttpError(409, 'The project source was replaced or removed.');
    index.write(projectId, replace ? current.map(file => file.id === replace ? saved : file) : [saved, ...current]);
    if (replace) release(replace);
    queueIndex(saved);
    return { ...saved, ...indexer?.status(saved.id) };
  }

  return {
    configure(search: ReturnType<typeof createResourceIndex>, parser?: ReturnType<typeof createDocuments>) {
      indexer = search;
      documents = parser;
      for (const project of store.collections.filter(item => item.kind === 'project')) {
        for (const file of list(project.id)) queueIndex(file);
      }
    },
    list(id: string) {
      return list(id).map(file => ({ ...file, ...indexer?.status(file.id) }));
    },
    workspaceFile,
    indexedRevision(id: string) {
      if (!store.collections.some(project => project.kind === 'project' && index.read(project.id)?.some(file => file.id === id))) return;
      return files.available(id) ? { file: files.info(id), read: () => files.read(id),
        readText: (offset: number) => files.readText(id, offset), stream: () => files.stream(id) } : undefined;
    },
    activeProjects(id: string) {
      return store.collections.filter(project => project.kind === 'project' &&
        index.read(project.id)?.some(file => file.id === id)).map(project => project.id);
    },
    retained: files,
    workspaceFiles(sessionId: string) {
      const project = currentProject(sessionId);
      return project ? list(project.id).map(file => ({ ...file, ...indexer?.status(file.id) })) : [];
    },
    prompt: {
      name: 'chat-project-sources', order: 88, interpolate: false, required: true,
      text: ({ agent }) => {
        const project = agent && currentProject(agent.id);
        if (!project) return '';
        const available = index.read(project.id)?.some(file => !catalog || files.available(file.id));
        return available ? 'This chat has shared project sources.' : '';
      },
    } satisfies PromptContext,
    upload(req: IncomingMessage, projectId: string, name: string, confirmed: boolean, replace?: string) {
      return add(projectId, replace, () => files.upload(req, name, confirmed, replace));
    },
    importUpload(id: string, projectId: string, name: string, data: AsyncIterable<Buffer>, replace?: string, signal?: AbortSignal) {
      return add(projectId, replace, () => files.importUpload(id, name, data, replace, signal), id);
    },
    link(projectId: string, id: string, ref: ReturnType<typeof files.original>) {
      return add(projectId, undefined, async () => files.linkHandle(id, ref), id);
    },
    info(projectId: string, id: string) {
      return requireSource(projectId, id);
    },
    serve(req: IncomingMessage, res: ServerResponse, projectId: string, id: string, preview: boolean) {
      const source = requireSource(projectId, id);
      return preview && documents && previewKind(source) === 'office'
        ? documents.preview(req, res, source, () => files.read(id), () => { requireSource(projectId, id); }, () => files.stream(id))
        : files.serve(req, res, id, preview, () => { requireSource(projectId, id); });
    },
    remove(projectId: string, id: string) {
      requireSource(projectId, id);
      index.write(projectId, (index.read(projectId) ?? []).filter(file => file.id !== id));
      release(id);
    },
    clear(projectId: string) {
      const sources = index.read(projectId) ?? [];
      index.remove(projectId);
      for (const { id } of sources) release(id);
    },
    readText(sessionId: string, id: string, offset: number) {
      if (!workspaceFile(sessionId, id)) throw new HttpError(404, 'Project source not found.');
      return files.readText(id, offset);
    },
    readBytes(sessionId: string, id: string) {
      if (!workspaceFile(sessionId, id)) throw new HttpError(404, 'Project source not found.');
      return files.read(id);
    },
    stream(sessionId: string, id: string) {
      if (!workspaceFile(sessionId, id)) throw new HttpError(404, 'Project source not found.');
      return files.stream(id);
    },
  };
}
