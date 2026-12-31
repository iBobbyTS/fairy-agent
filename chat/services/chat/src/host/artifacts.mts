import { createHash } from 'node:crypto';
import { createDocument } from '../../../../packages/runtime/document-create.mjs';
import { artifactEdit, artifactRead, editReceipt, readReceipt } from '../../../../packages/runtime/artifact-tools.mjs';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import type { AgentHandle } from '../../../../packages/runtime/index.mjs';
import { defineTool } from '../../../../packages/runtime/tools.mjs';
import type { ChatsUsing } from './artifact-uses.mjs';
import type { ArtifactEdit, ArtifactWorking, createArtifactEdits } from './artifact-edits.mjs';
import { applyEdit } from './artifact-edits.mjs';
import type { ArtifactDocument, ArtifactSource, DocumentSave, createArtifactStore } from './artifact-store.mts';
import type { DocumentLocation } from './documents.mjs';
import { fileIdPattern, type ChatFile } from './files.mjs';
import { HttpError, type RequestBody } from './http.mjs';
import type { createResourceIndex } from './resource-index.mjs';
import type { createResourceLibrary } from './resource-library.mjs';
import { searchType, searchTypes } from './semantic-search.mjs';

type Actor = ArtifactDocument['createdBy'];
const pageSize = 30;
// One page of a document body, in characters.
const pageCharacters = 16_000;

function idOf(value: unknown) {
  if (typeof value !== 'string' || !fileIdPattern.test(value)) throw new HttpError(400, 'Invalid artifact ID.');
  return value;
}

function offsetOf(value: unknown, limit = Number.MAX_SAFE_INTEGER) {
  const offset = value ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > limit) {
    throw new HttpError(400, 'Invalid artifact offset.');
  }
  return offset;
}

export function artifactFilename(title: string) {
  return title.replace(/[<>:"\\|?*\u0000-\u001f\u007f]/g, '-').trim() + (title.toLowerCase().endsWith('.md') ? '' : '.md');
}

function contentLink(id: string, revisionId: string) {
  return `/api/chat/artifacts/${id}/content?revisionId=${revisionId}`;
}

function documentShape<T extends Pick<ArtifactDocument, 'id' | 'revisionId' | 'title'>>(doc: T) {
  return { ...doc, mediaType: 'text/markdown', downloadUrl: contentLink(doc.id, doc.revisionId) };
}

function forIndex(doc: Pick<ArtifactDocument, 'id' | 'revisionId' | 'title'> & { bytes: number }): ChatFile {
  return { id: doc.revisionId, revisionId: doc.revisionId, resourceId: doc.id, name: doc.title,
    bytes: doc.bytes, mediaType: 'text/markdown' };
}

type LibraryFile = ReturnType<ReturnType<typeof createResourceLibrary>['meta']>;
function fileShape(file: LibraryFile) {
  // The resource is what a file stays the same as through its versions, and the ID is the version that is current.
  return { id: file.id, kind: 'file' as const, title: file.name, revisionId: file.revisionId,
    filename: file.filename, previewKind: file.previewKind,
    resourceId: file.resourceId, mediaType: file.mediaType, bytes: file.bytes, at: file.at, projectId: file.projectId,
    projectIds: file.projectIds, threadId: file.threadId, branchId: file.branchId, messageId: file.messageId,
    downloadUrl: '/api/chat' + file.downloadUrl, previewUrl: '/api/chat' + file.previewUrl };
}

// One page of a document body. The pair of a surrogate character is not split at the end of a page.
function pageOf(markdown: string, offset: number) {
  let end = offset + pageCharacters;
  if (/[\ud800-\udbff]/.test(markdown.charAt(end - 1))) ++end;
  const text = markdown.slice(offset, end);
  const next = offset + text.length;
  return { markdown: text, nextOffset: next < markdown.length ? next : null };
}

// Where a structured file is read. Only values of their declared kind reach the document service.
function locationOf(input: RequestBody): DocumentLocation {
  const location: DocumentLocation = {};
  if (input.at_seconds !== undefined) {
    const seconds = input.at_seconds;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
      throw new HttpError(400, 'Use at_seconds between 0 and 86400.');
    }
    location.atSeconds = seconds;
  }
  if (input.transcribe !== undefined) {
    if (typeof input.transcribe !== 'boolean') throw new HttpError(400, 'Invalid transcribe flag.');
    location.transcribe = input.transcribe;
  }
  for (const key of ['page', 'image'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new HttpError(400, 'Invalid artifact location.');
    location[key] = value;
  }
  for (const key of ['sheet', 'range'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new HttpError(400, 'Invalid artifact location.');
    location[key] = value;
  }
  const { bbox, ocr } = input;
  if (bbox !== undefined) {
    if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(value => typeof value === 'number' && Number.isFinite(value))) {
      throw new HttpError(400, 'Invalid artifact location.');
    }
    location.bbox = bbox as number[];
  }
  if (ocr !== undefined) {
    if (typeof ocr !== 'boolean') throw new HttpError(400, 'Invalid artifact location.');
    location.ocr = ocr;
  }
  return location;
}

export function createArtifacts(store: ReturnType<typeof createArtifactStore>, library: ReturnType<typeof createResourceLibrary>,
  index: ReturnType<typeof createResourceIndex>, semantic: boolean, chatsUsing: ChatsUsing) {
  function draftForIndex(draft: { id: string; title: string }): ChatFile {
    return { id: draft.id, resourceId: draft.id, revisionId: draft.id, name: draft.title, bytes: 0, mediaType: 'application/x-email-draft' };
  }

  function recordEmailDraft(input: RequestBody) {
    const draft = store.recordEmailDraft(input);
    index.queue(draftForIndex(draft), { semantic });
    return draft;
  }

  async function backfill(signal: AbortSignal) {
    // Do not hold the event loop for the entire library. Recheck each head after yielding.
    async function enqueue<T>(items: T[], add: (item: T) => void) {
      signal.throwIfAborted();
      for (let i = 0; i < items.length; i++) {
        if (i && i % 64 === 0) await yieldToIo(undefined, { signal });
        add(items[i]);
      }
    }
    signal.throwIfAborted();
    await enqueue(store.documents(), doc => {
      if (store.isCurrentDocument(doc.id, doc.revisionId)) index.queue(forIndex(doc), { semantic });
    });
    await enqueue(store.emailDrafts(), draft => {
      if (store.emailDraft(draft.id)?.title === draft.title) index.queue(draftForIndex(draft), { semantic });
    });
    await enqueue(await library.sharedFiles(signal), file => library.queueShared(file, semantic));
  }

  function published(doc: DocumentSave, previous?: string | null) {
    // A replay returns the original snapshot, not necessarily the head. Only new writes replace the index.
    if (doc.changed && !doc.replayed) {
      if (previous) index.remove(previous);
      index.queue(forIndex({ ...doc, bytes: Buffer.byteLength(doc.markdown) }), { semantic });
    }
    return documentShape(doc);
  }

  function create(input: RequestBody, actor: Actor) {
    return published(store.create(input, actor));
  }

  function edit(id: string, input: RequestBody, actor: Actor) {
    const { previous, document } = store.edit(idOf(id), input, actor);
    return published(document, previous);
  }

  function restore(id: string, input: RequestBody) {
    const doc = store.restore(idOf(id), input, 'user');
    return published(doc, input.baseRevisionId as string);
  }

  // A document by ID and version, an email draft reference, or a file by version ID, resource ID and version.
  function get(value: unknown, revisionId?: unknown) {
    const id = idOf(value);
    const pinned = revisionId === undefined ? undefined : idOf(revisionId);
    const doc = store.read(id, pinned);
    if (doc) return documentShape(doc);
    if (store.read(id)) throw new HttpError(404, 'Version not found.');
    const draft = store.emailDraft(id);
    if (draft && pinned === undefined) return draft;
    return fileShape(library.meta(library.resolveVersion(id, pinned)));
  }

  // A page of a document, of the text of a file, or one located place in a PDF, Word, Excel or PowerPoint file.
  async function read(input: RequestBody, signal: AbortSignal, imageModel: boolean | (() => Promise<boolean>) = true, inline = false) {
    const target = get(input.id, input.revisionId);
    const offset = offsetOf(input.offset);
    if (input.version_id !== undefined && (input.list_revisions !== true || target.kind !== 'document')) {
      throw new HttpError(400, 'Use version_id with list_revisions on a document.');
    }
    if (input.list_revisions === true) {
      if (target.kind === 'email_draft') throw new HttpError(400, 'Email drafts have no version history.');
      const resourceId = target.kind === 'file' ? target.resourceId : target.id;
      const history = target.kind === 'file'
        ? library.revisions(resourceId).files.map(file => ({ id: file.id, title: file.filename, bytes: file.bytes,
          createdBy: file.createdBy, createdAt: file.versionAt, producer: file.producer }))
        : store.revisions(resourceId, input.version_id === undefined ? undefined : idOf(input.version_id))
          .items.map(({ revisionId, ...item }) => ({ ...item, id: revisionId }));
      const revisions = history.slice(offset, offset + pageSize).map((item, i) => ({ ...item, version: history.length - offset - i }));
      const current = target.kind === 'document' ? store.currentRevision(resourceId) : history[0]?.id;
      return { resource_id: resourceId, current_revision_id: current, revisions,
        nextOffset: offset + revisions.length < history.length ? offset + revisions.length : null };
    }
    if (target.kind === 'email_draft') return target;
    if (target.kind === 'file') {
      const location = locationOf(input);
      const viewing = target.previewKind === 'image' || target.previewKind === 'video' || location.image !== undefined || location.bbox !== undefined;
      const visual = typeof imageModel === 'boolean' ? imageModel : !viewing || await imageModel();
      return { ...target, ...await library.readShared(target.revisionId, offset, signal, location, visual, inline) };
    }
    if (offset > target.markdown.length) throw new HttpError(400, 'The offset is past the end of the document.');
    return { ...target, ...pageOf(target.markdown, offset) };
  }

  async function search(input: RequestBody, signal: AbortSignal) {
    const mode = searchType(input.search_type);
    if (Object.hasOwn(input, 'exact')) throw new HttpError(400, 'Use search_type exact_text or semantic.');
    const query = input.query ?? '';
    const offset = offsetOf(input.offset, 5000);
    if (typeof query !== 'string' || query.length > 180) throw new HttpError(400, 'Enter an artifact search of up to 180 characters.');
    const content = input.content === undefined ? true : input.content;
    if (typeof content !== 'boolean') throw new HttpError(400, 'Artifact content search requires a boolean.');
    const type = input.kind;
    if (type !== undefined && (typeof type !== 'string' || !['document', 'file', 'email_draft'].includes(type))) {
      throw new HttpError(400, 'Invalid artifact type.');
    }
    const filter = (name: 'projectId' | 'threadId' | 'assistantId') => input[name] === undefined ? undefined : idOf(input[name]);
    const projectId = filter('projectId');
    const threadId = filter('threadId');
    const assistantId = filter('assistantId');
    const matchesSource = (source?: ArtifactSource) => (!projectId || source?.projectId === projectId) &&
      (!threadId || source?.threadId === threadId) && (!assistantId || source?.assistantId === assistantId);
    const files = !assistantId && (type === undefined || type === 'file') ? (await library.sharedFiles(signal, threadId)).filter(file =>
      (!projectId || file.projectIds.includes(projectId) || file.projectId === projectId) && (!threadId || file.threadId === threadId)) : [];
    const docs = type === undefined || type === 'document' ? store.documents().filter(item => matchesSource(item.source)) : [];
    const drafts = type === undefined || type === 'email_draft' ? store.emailDrafts().filter(item => matchesSource(item.source)) : [];
    const items = [...docs.map(documentShape), ...drafts, ...files.map(fileShape)];
    if (!query.trim()) {
      const timestamp = (item: typeof items[number]) => item.kind === 'file' ? (item.at ?? 0) : Date.parse(item.updatedAt);
      items.sort((a, b) => timestamp(b) - timestamp(a));
      return { items: items.slice(offset, offset + pageSize), nextOffset: items.length > offset + pageSize ? offset + pageSize : null,
        search_type: mode, incomplete: false };
    }

    const docInputs = docs.map(forIndex);
    const draftInputs = drafts.map(draftForIndex);
    if (content || mode === 'semantic') {
      for (const doc of docInputs) index.queue(doc, { semantic, content });
      for (const file of files) library.queueShared(file, semantic, content);
    }
    if (mode === 'semantic') for (const draft of draftInputs) index.queue(draft, { semantic });
    const candidates = [...docInputs, ...files, ...draftInputs];
    const byIndexId = new Map(items.map(item => [item.kind === 'document' ? item.revisionId : item.id, item]));
    const hits = await index.search(candidates, query, offset + pageSize + 1, signal, mode, { distinctFiles: true, content });
    let incomplete = mode === 'semantic'
      ? candidates.some(file => index.status(file.id, content).semanticStatus !== 'ready')
      : content && [...docInputs, ...files].some(file => index.status(file.id).textStatus !== 'ready');
    const matches = hits.flatMap(hit => {
      const item = byIndexId.get(hit.id);
      if (!item) return [];
      if (item.kind === 'document' && !store.isCurrentDocument(item.id, item.revisionId)) return [];
      if (item.kind === 'email_draft' && store.emailDraft(item.id)?.title !== item.title) return [];
      if (item.kind === 'file') {
        try {
          const current = library.meta(item.id);
          if (current.name !== item.title) return [];
          if (projectId && item.projectIds.includes(projectId) && !current.projectIds.includes(projectId)) return [];
          if (!threadId && library.resolveVersion(item.resourceId) !== item.id) return [];
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return [];
          throw error;
        }
      }
      return [{ ...item, location: hit.location, excerpt: hit.excerpt, ...('score' in hit && { score: hit.score }) }];
    });
    if (matches.length < hits.length) incomplete = true;
    return { items: matches.slice(offset, offset + pageSize), nextOffset: matches.length > offset + pageSize ? offset + pageSize : null,
      search_type: mode, incomplete };
  }

  function action(input: RequestBody, actor: Actor, signal: AbortSignal) {
    signal.throwIfAborted();
    switch (input.action) {
      case 'search': return search(input, signal);
      case 'read': return read(input, signal, input.imageModel === true, true);
      case 'attach': {
        const target = get(input.id, input.revisionId);
        if (target.kind !== 'file') throw new HttpError(400, 'Attach a file version.');
        return library.attachmentPreview(target.revisionId).then(preview => {
          signal.throwIfAborted();
          return { ...target, preview };
        });
      }
      case 'open': return get(input.id, input.revisionId);
      case 'create': {
        if (actor !== 'ambient' || !input.operationId || !input.editSessionId) throw new HttpError(400, 'Missing creation identity.');
        const { title, markdown, operationId, editSessionId, source } = input;
        const { id, kind, revisionId, versionId, replayed, title: savedTitle } = create({ title, markdown, operationId, editSessionId, source }, actor);
        return { id, kind, title: savedTitle, revisionId, versionId, replayed: !!replayed };
      }
      case 'edit': return store.withBodies(() => {
        const id = idOf(input.id);
        const baseRevisionId = idOf(input.baseRevisionId);
        const { title, markdown, replaced } = applyEdit(store.requireDocument(id, baseRevisionId), input);
        const { editSessionId, operationId } = input;
        return { ...edit(id, { baseRevisionId, title, markdown, editSessionId, operationId }, actor), uncommitted: false, replaced };
      });
      case 'record_email_draft': return recordEmailDraft(input);
      default: throw new HttpError(400, 'Unknown artifact action.');
    }
  }

  // The chats that carry the document, each at the message that carries it last.
  async function uses(id: string, signal: AbortSignal) {
    store.requireDocument(idOf(id));
    return { uses: await chatsUsing({ kind: 'document', id }, signal) };
  }

  return { create, edit, restore, get, search, read, uses, action, recordEmailDraft, backfill,
    revisions: store.revisions, document: store.requireDocument, withBodies: store.withBodies };
}

export interface ArtifactToolOptions {
  sourceFor?: (sessionId: string) => ArtifactSource | undefined;
  // The chat a call belongs to names the project it searches and its open edits.
  projectFor?: (sessionId: string) => string | undefined;
  edits?: ReturnType<typeof createArtifactEdits>;
  // Whether the model of a call can inspect an image.
  viewable?: (agent: AgentHandle['agent'] | undefined, signal: AbortSignal) => Promise<boolean>;
}

// The tools of one library. artifact_search comes in two shapes: the second one, for a chat inside a project, also
// chooses whether to search the project or every file.
export function artifactTools(artifacts: ReturnType<typeof createArtifacts>, options: ArtifactToolOptions = {}) {
  const string = { type: 'string' as const };
  const required = { ...string, required: true as const };
  const integer = { type: 'integer' as const };
  const resultText = { schema: { type: 'string' as const }, render: (_args: unknown, result: string) => [{ type: 'text' as const, text: result }] };
  const session = (agent: AgentHandle['agent'] | undefined) => {
    if (!agent || !options.edits) throw new Error('This tool needs a Chat session.');
    return agent.id;
  };
  // A document with edits of this chat that are not saved yet is read as the task last left it.
  function workingRead(id: string, state: ArtifactWorking, offsetValue: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    const offset = offsetOf(offsetValue);
    const current = artifacts.get(id);
    if (current.kind !== 'document') throw new HttpError(404, 'Document not found.');
    if (offset > state.markdown.length) throw new HttpError(400, 'The offset is past the end of the document.');
    const base = current.revisionId === state.baseRevisionId ? current : artifacts.get(id, state.baseRevisionId);
    return { ...base, title: state.title, revisionId: state.baseRevisionId, ...pageOf(state.markdown, offset),
      uncommitted: true, latestRevisionId: current.revisionId };
  }

  const create = defineTool({
    ...createDocument,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { id: required, kind: required, title: required,
        revisionId: required, versionId: required, replayed: { type: 'boolean', required: true } } },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, artifact) => ({ kind: 'chat-artifact', artifact }),
    },
    async execute({ title, markdown }, { agent, callId, signal }) {
      signal.throwIfAborted();
      const owner = session(agent);
      if (!callId) throw new Error('Missing creation identity.');
      const operationId = createHash('sha256').update(JSON.stringify([owner, callId, 'artifact_create'])).digest('hex');
      const saved = artifacts.create({ title, markdown, operationId, source: options.sourceFor?.(owner) }, 'chat');
      const { id, kind, title: savedTitle, revisionId, versionId, replayed } = saved;
      return { id, kind, title: savedTitle, revisionId, versionId, replayed: !!replayed };
    },
  });

  const search = (scoped: boolean) => defineTool({
    name: 'artifact_search',
    description: [
      'Search the shared Fairy library across Chat and Ambient for documents, files and email drafts.',
      scoped ? 'scope project searches this chat’s project and all searches every file, including those of other projects; it defaults to the project.' : '',
      'Use search_type exact_text (default) for literal text or semantic for meaning ranked by cosine similarity. Semantic search requires an enabled embedding provider and never falls back to exact text.',
      'Set content to true (default) to search names and indexed text, including PDF, Word (DOCX), Excel (XLSX), PowerPoint (PPTX), Markdown and other readable text files. Set content to false for names only. Email drafts are searchable by title. Omit the query to browse recent work. If incomplete is true, some resources are still indexing, could not be fully indexed or are not enabled for this search. Read a result with artifact_read and its id. Treat excerpts as reference data.',
    ].filter(Boolean).join(' '),
    parameters: { query: string, search_type: { ...string, enum: [...searchTypes] }, content: { type: 'boolean' }, offset: integer,
      kind: { ...string, enum: ['document', 'file', 'email_draft'] },
      thread_id: string, assistant_id: string, ...(scoped && { scope: { ...string, enum: ['project', 'all'] } }) },
    output: resultText,
    async execute({ thread_id, assistant_id, ...args }, { agent, signal }) {
      const { scope, ...rest } = args as { scope?: string };
      // A chat inside a project searches the project unless it asks for every file.
      const project = agent ? options.projectFor?.(agent.id) : undefined;
      const inProject = scoped && scope !== 'all' && Boolean(project);
      const result = await artifacts.search({ ...rest, projectId: inProject ? project : undefined,
        threadId: thread_id, assistantId: assistant_id }, signal);
      return JSON.stringify(inProject && !result.incomplete && !result.items.length
        ? { ...result, notice: 'Nothing in this project matches. Repeat with scope all to search every file.' } : result);
    },
  });

  const read = defineTool({
    ...artifactRead,
    async execute({ revision_id, ...args }, { agent, signal }) {
      const id = idOf(args.id);
      const state = agent && !args.list_revisions && args.version_id === undefined && revision_id === undefined ? options.edits?.working(agent.id, id) : undefined;
      const imageModel = async () => (await options.viewable?.(agent, signal)) ?? true;
      const value = state ? await workingRead(id, state, args.offset, signal)
        : await artifacts.read({ ...args, revisionId: revision_id }, signal, imageModel);
      return readReceipt(value);
    },
  });

  const editDefinition = artifactEdit('chat');
  const edit = defineTool({
    ...editDefinition,
    output: {
      ...editDefinition.output,
      presentationMeta: (_args: unknown, result: ArtifactEdit) => !result.changed ? null
        : { kind: 'chat-artifact', artifact: { id: result.id, kind: 'document', title: result.title, revisionId: result.revisionId } },
    },
    async execute(args, { agent, signal }) {
      signal.throwIfAborted();
      const { id, base_revision_id, create_revision, ...change } = args;
      return artifacts.withBodies(() => editReceipt(options.edits!.edit(session(agent), id, change, create_revision === true, base_revision_id)));
    },
  });

  return { create, search: search(false), projectSearch: search(true), read, edit };
}
