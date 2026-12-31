import { documentTimeout, previewKind, type createDocuments } from './documents.mjs';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { appPrompt, sandboxOrigin } from './html-app.mjs';
import { personalizationPrompt, type Personalization } from './personalization.mjs';
import type { loadModelSettings } from './model-settings.mjs';
import type { createModelProviders } from './model-providers.mjs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { FairyRuntime } from '../../../../packages/runtime/index.mjs';
import type { LlmReasoningEffortInfo } from '../../../../packages/runtime/llm.mjs';
import type { project } from './projection.mjs';
import type { TranscriptCursor } from './transcript.mjs';
import { GET as wiki } from './openui-media/wiki.mjs';
import { GET as imageSearch } from './openui-media/image-search.mjs';
import { GET as streetRoute } from './openui-media/street-route.mjs';
import type { ChatFile, createFiles } from './files.mjs';
import type { createProjectSources } from './project-sources.mjs';
import type { SearchHit } from './search.mjs';
import type { AiSearchStep } from './ai-search.mjs';
import type { PublicThread, ThreadStore } from './store.mjs';
import type { DisplayTable } from './display-table.mjs';
import { ScheduledTaskError, type ScheduledTasksService } from './scheduled-tasks.mjs';
import { chatSchedules } from './scheduled-task-tools.mjs';
import { schedulePath } from '../../../../packages/runtime/schedule-tools.mjs';
import { createAccessIdentity } from './access-identity.mjs';
import { type createResourceUploads, uploadTarget } from './resource-upload-http.mjs';
import { UploadError } from './resumable-uploads.mjs';
import type { createResourceLibrary } from './resource-library.mjs';
import { artifactFilename, type createArtifacts } from './artifacts.mjs';
import type { ArtifactCard } from './attached-artifacts.mjs';
import type { createChatSearch } from './chat-search.mjs';

import { internalAuthorized, type createDelegations } from './delegations.mjs';
import { outputDeclarations, type Output } from './execution-files.mjs';

export type RequestBody = Record<string, unknown>;
type Projected = ReturnType<typeof project>;
export type SnapshotRow = Projected['rows'][number] extends infer Row
  ? Row extends { tableId: string } ? Omit<Row, 'tableId'>
    : Row extends { fileIds?: string[] } ? Omit<Row, 'fileIds'> & { files?: ChatFile[] } : Row
  : never;
type Pending = { id: string; text: string; files: ChatFile[]; artifacts?: ArtifactCard[] };
type Snapshot = Omit<Projected, 'rows'> & { rows: SnapshotRow[]; title: string; collectionId: string | null; model: string; reasoningEffort: string | null;
  before: number | null; reasoning: boolean; queued: Pending[]; steering: Pending[]; canSteer: boolean };

interface ChatBranch {
  snapshot(paged?: boolean): Promise<Snapshot>;
  history(cursor: TranscriptCursor): Promise<{ rows: SnapshotRow[]; before: number | null; after: number | null }>;
  tables(message: number): Promise<DisplayTable[]>;
  watch(callback: () => void): () => void;
  send(body: RequestBody): Promise<PublicThread>;
  editPending(id: string, body: RequestBody): Promise<void>;
  sendPending(id: string): Promise<void>;
  cancelPending(id: string): Promise<void>;
  continueAnswer(body: RequestBody): Promise<void>;
  stop(): void;
  widget(message: number, part: number, input?: RequestBody): Promise<Record<string, unknown> | null>;
  fork(body: RequestBody): Promise<{ thread: PublicThread; branchId: string }>;
  respond(id: string, body: RequestBody): void;
}

interface ChatRoutes {
  delegations?: ReturnType<typeof createDelegations>;
  chatSearch?: ReturnType<typeof createChatSearch>;
  // Native execution for a product without a file store of its own: it reads a library file as an input and
  // stores a delivered file in the shared library, both under the internal service token.
  execution?: {
    // A library file as a native workspace reads it. The stream is opened only once the reader asks for it.
    input(id: string): { file: ChatFile; open: () => Promise<AsyncIterable<Buffer>> } | undefined;
    deliverBatch(manifest: string, data: AsyncIterable<Buffer>, signal: AbortSignal): Promise<{ checks: string[]; saved: ChatFile[] }>;
    deliver(name: string, data: AsyncIterable<Buffer>, producer: 'imagegen' | 'run_container', signal: AbortSignal, output: Output): Promise<ChatFile>;
  };
  // The Python sandbox, for a product that reaches it through Chat instead of its socket. It is unset without one.
  python?: {
    run(code: unknown, inputs: { id: string; name: string }[], outputs: Output[],
      signal: AbortSignal): Promise<{ text: string; fileIds: string[] }>;
  };
  memoryAdmin: ReturnType<typeof import('./dream-client.mjs').memoryAdmin>;
  files: ReturnType<typeof createFiles>;
  projectSources: ReturnType<typeof createProjectSources>;
  resourceUploads?: ReturnType<typeof createResourceUploads>;
  resourceLibrary?: ReturnType<typeof createResourceLibrary>;
  artifacts?: ReturnType<typeof createArtifacts>;
  documentPreview?: ReturnType<typeof createDocuments>['preview'];
  personalization: { get(): Personalization; update(input: RequestBody): Personalization };
  modelSettings: ReturnType<typeof loadModelSettings>;
  providerCatalog: ReturnType<typeof createModelProviders>;
  scheduledTasks: ScheduledTasksService;
  organizer: Pick<ThreadStore, 'collection' | 'collections' | 'createCollection' | 'renameCollection' |
    'removeCollection' | 'moveCollection' | 'mergeGroup' | 'splitGroup' | 'assign'>;
  list(options: URLSearchParams, signal: AbortSignal): Promise<PublicThread[] | {
    items: (PublicThread & { hit?: SearchHit })[]; next: number | null; searchRevision: number;
  }>;
  aiSearch(query: string, timeZone: string, revision: number, step: number): Promise<AiSearchStep>;
  thread(id: string): Promise<PublicThread>;
  create(body: RequestBody): Promise<PublicThread>;
  updateThread(threadId: string, body: RequestBody): Promise<PublicThread>;
  deleteThread(threadId: string): void;
  deleteCollection(collectionId: string, name: unknown): string[];
  models(): Promise<{
    defaultModel: string;
    models: { id: string; name?: string; efforts: readonly LlmReasoningEffortInfo[]; defaultEffort: string | null }[];
  }>;
  open(threadId: string, branchId: string): Promise<ChatBranch>;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function widgetVersion(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('base64url');
}

// The originating run can disappear while Chat is staging bytes or rendering documents.
function executionSignal(res: ServerResponse, timeout: number) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

// A listing that reads every chat stops where its reader has gone, and reaches it only while it is still there.
async function listed(res: ServerResponse, read: (signal: AbortSignal) => Promise<unknown>) {
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  res.once('close', stop);
  try {
    const value = await read(cancel.signal);
    if (!res.destroyed) return json(res, 200, value);
  } finally {
    res.off('close', stop);
  }
}

async function receiveFile(req: IncomingMessage, res: ServerResponse, upload: (name: string, confirmed: boolean) => Promise<ChatFile>) {
  const params = new URL(req.url!, 'http://localhost').searchParams;
  req.setTimeout(120000, () => req.destroy());
  try {
    return json(res, 201, await upload(params.get('name') ?? '', params.get('confirmLarge') === '1'));
  } catch (error) {
    if (!req.complete) res.setHeader('Connection', 'close');
    throw error;
  }
}

async function body(req: IncomingMessage, limit = 32768): Promise<RequestBody> {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Use application/json.');
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HttpError(413, 'Request is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Invalid JSON uses the same response as a non-object body.
  }
  throw new HttpError(400, 'Use a JSON object.');
}

function stream(res: ServerResponse, view: ChatBranch, paged: boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let last: string | undefined;
  let published: SnapshotRow[] = [];
  let dirty = true;
  let writing = false;
  let blocked = false;
  function schedule() {
    dirty = true;
    if (timer || writing || blocked || res.destroyed) return;
    timer = setTimeout(publish, 35);
  }
  async function publish() {
    timer = undefined;
    if (res.destroyed) return;
    dirty = false;
    writing = true;
    try {
      const current = await view.snapshot(paged);
      let replaceFrom = 0;
      if (paged) {
        while (replaceFrom < published.length && replaceFrom < current.rows.length &&
          (published[replaceFrom] === current.rows[replaceFrom] ||
              JSON.stringify(published[replaceFrom]) === JSON.stringify(current.rows[replaceFrom]))) replaceFrom++;
        published = current.rows;
      }
      const payload = JSON.stringify(paged ? { ...current, replaceFrom, rows: current.rows.slice(replaceFrom) } : current);
      if (res.destroyed || payload === last) return;
      last = payload;
      blocked = !res.write(`id: ${++revision}\ndata: ${payload}\n\n`);
    } catch {
      res.destroy();
    } finally {
      writing = false;
      if (dirty) schedule();
    }
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const unwatch = view.watch(schedule);
  const heartbeat = setInterval(() => {
    if (!blocked) blocked = !res.write(': heartbeat\n\n');
  }, 12000);
  res.on('drain', () => {
    blocked = false;
    if (dirty) schedule();
  });
  res.once('close', () => {
    unwatch();
    clearTimeout(timer);
    clearInterval(heartbeat);
  });
  void publish();
}

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/standalone.js', ['standalone.js', 'text/javascript; charset=utf-8']],
  ['/chat.js', ['chat.js', 'text/javascript; charset=utf-8']],
  ['/chat-portal.js', ['chat-portal.js', 'text/javascript; charset=utf-8']],
  ['/chat.css', ['chat.css', 'text/css; charset=utf-8']],
  ['/api/chat/openui/renderer.css', ['openui/renderer.css', 'text/css; charset=utf-8']],
]);
const media = new Map([
  ['/api/chat/openui/wiki', wiki],
  ['/api/chat/openui/image-search', imageSearch],
  ['/api/chat/openui/street-route', streetRoute],
]);

const port = Number(process.env.CHAT_HTTP_PORT ?? 8781);
const authorities = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

function admit(req: IncomingMessage) {
  const authority = req.headers.host;
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (authority === undefined || !authorities.has(authority) || (origin !== undefined && origin !== 'http://' + authority) ||
      (site !== undefined && site !== 'same-origin' && site !== 'none')) {
    throw new HttpError(403, 'This service is available from its local origin.');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, 'Invalid request target.');
  return new URL(req.url, 'http://' + authority).pathname;
}

export function startHttp(ctx: FairyRuntime, chat: ChatRoutes) {
  const appOrigin = sandboxOrigin(process.env.CHAT_HTML_SANDBOX_ORIGIN);
  if (process.env.CHAT_HTML_SANDBOX_ORIGIN && !appOrigin) throw new Error('Invalid Chat HTML sandbox origin.');
  if (appOrigin) ctx.systemPrompt.section({ name: 'chat-html-app', order: 82, interpolate: false, text: appPrompt });
  const issuer = process.env.CHAT_ACCESS_ISSUER;
  const audience = process.env.CHAT_ACCESS_AUDIENCE;
  const owner = process.env.CHAT_ACCESS_OWNER_SUBJECT;
  if ((issuer || audience || owner) && (!issuer || !audience || !owner)) {
    throw new Error('Configure CHAT_ACCESS_ISSUER, CHAT_ACCESS_AUDIENCE and CHAT_ACCESS_OWNER_SUBJECT together.');
  }
  const access = issuer && audience ? createAccessIdentity({ issuer, audience }) : undefined;
  if (chat.resourceUploads && !access && process.env.CHAT_ALLOW_LOCAL_UPLOADS !== '1') {
    throw new Error('Resumable uploads require Chat Access credentials or explicit local testing mode.');
  }
  const schedules = chatSchedules(chat.scheduledTasks, async (path, request, signal) => {
    if (!chat.delegations?.ambient) throw new ScheduledTaskError(503, 'Ambient is not configured.');
    return chat.delegations.remote('ambient', path, request, signal);
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self'; img-src 'self' data: https:; connect-src 'self' https://tiles.openfreemap.org https://*.tile.openfreemap.org https://server.arcgisonline.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" +
      (appOrigin ? `; frame-src 'self' ${appOrigin}` : ''));
    try {
      const method = req.method;
      const artifacts = chat.artifacts;
      if (artifacts && req.url === '/internal/v1/artifacts') {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'POST') throw new HttpError(405, 'Use POST for artifact actions.');
        const input = await body(req, 1_640_000);
        const target = input.action === 'read' && input.list_revisions !== true ? artifacts.get(input.id, input.revisionId) : undefined;
        const needsParser = target?.kind === 'file' && ['office', 'pdf', 'image', 'audio', 'video'].includes(target.previewKind);
        const signal = needsParser ? executionSignal(res, documentTimeout + 2000) : AbortSignal.timeout(50_000);
        return json(res, 200, await artifacts.action(input, 'ambient', signal));
      }
      // Native execution of a product that keeps no files of its own. An input is a file of the shared library,
      // streamed under its revision ID; a delivered file is stored there, as a Chat deliverable is.
      const executionInput = chat.execution && /^\/internal\/v1\/execution\/input\/([a-f0-9-]+)$/.exec(req.url ?? '');
      if (chat.execution && executionInput) {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'GET') throw new HttpError(405, 'Use GET to read an execution input.');
        const access = await chat.execution.input(executionInput[1]);
        if (!access) throw new HttpError(404, 'File not found.');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': access.file.bytes,
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return await pipeline(await access.open(), res);
      }
      if (chat.execution && (req.url === '/internal/v1/execution/deliver' || req.url === '/internal/v1/execution/batch')) {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'POST') throw new HttpError(405, 'Use POST to deliver a file.');
        if (req.url === '/internal/v1/execution/batch') {
          const manifest = req.headers['x-fairy-outputs'];
          if (typeof manifest !== 'string' || req.headers['x-fairy-file-producer'] !== 'run_container') {
            throw new HttpError(400, 'Declare the native execution batch.');
          }
          const signal = executionSignal(res, 10 * 60_000);
          return json(res, 200, await chat.execution.deliverBatch(manifest, req, signal));
        }
        // The trusted producer identifies the tool separately from the file declaration.
        const name = req.headers['x-fairy-file-name'];
        const producer = req.headers['x-fairy-file-producer'];
        const encoded = req.headers['x-fairy-output'];
        if (producer !== 'run_container' && producer !== 'imagegen') throw new HttpError(400, 'Invalid file producer.');
        if (typeof name !== 'string' || typeof encoded !== 'string') throw new HttpError(400, 'Declare the delivered file.');
        let output: Output;
        try { output = JSON.parse(decodeURIComponent(encoded)); }
        catch { throw new HttpError(400, 'Invalid output declaration.'); }
        if (output?.name !== name) throw new HttpError(400, 'Output name mismatch.');
        const [declaration] = outputDeclarations([output]);
        const saved = await chat.execution.deliver(name, req, producer, executionSignal(res, 10 * 60_000), declaration);
        return json(res, 200, saved);
      }
      // The personalization of the user is one setting for Chat and Ambient. Ambient reads the prompt text Chat applies.
      if (chat.python && req.url === '/internal/v1/python') {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'POST') throw new HttpError(405, 'Use POST to run Python.');
        const input = await body(req, 256 * 1024);
        if (!Array.isArray(input.inputs) || input.inputs.length > 6 || !Array.isArray(input.outputs) || input.outputs.length > 6) {
          throw new HttpError(400, 'Select up to six input and six output files.');
        }
        return json(res, 200, await chat.python.run(input.code, input.inputs, input.outputs, executionSignal(res, 7 * 60_000)));
      }
      if (req.url === schedulePath) {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        return json(res, 200, schedules.perform(await body(req)));
      }
      if (chat.personalization && req.url === '/internal/v1/personalization') {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'GET') throw new HttpError(405, 'Use GET to read the personalization.');
        return json(res, 200, { prompt: personalizationPrompt(chat.personalization.get()) });
      }
      if (chat.chatSearch && (req.url === '/internal/v1/chats/list-project' || req.url === '/internal/v1/chats/search' || req.url === '/internal/v1/chats/excerpt')) {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        if (method !== 'POST') throw new HttpError(405, 'Use POST for Chat search actions.');
        const input = await body(req);
        if (req.url === '/internal/v1/chats/list-project') return json(res, 200, chat.chatSearch.listProject(input));
        if (req.url === '/internal/v1/chats/search') {
          const result = await chat.chatSearch.search(input as unknown as Parameters<typeof chat.chatSearch.search>[0], AbortSignal.timeout(10_000));
          return json(res, 200, { search_type: result.search_type, incomplete: result.incomplete, hits: result.hits });
        }
        const excerpt = await chat.chatSearch.readExcerpt(input as unknown as Parameters<typeof chat.chatSearch.readExcerpt>[0], AbortSignal.timeout(10_000));
        return json(res, 200, { hits: [excerpt.hit], next_cursor: excerpt.next_cursor });
      }
      const interop = /^\/internal\/v1\/delegations(?:\/([A-Za-z0-9_-]{1,160}))?$/.exec(req.url ?? '');
      if (interop && chat.delegations?.enabled) {
        if (req.headers.origin || !internalAuthorized(req.headers.authorization, process.env.FAIRY_INTEROP_TOKEN)) {
          throw new HttpError(403, 'Fairy service authorization is required.');
        }
        const id = interop[1];
        if (method === 'POST' && !id) return json(res, 202, chat.delegations.accept(await body(req)));
        if (method === 'GET' && id) {
          const receipt = chat.delegations.get(id);
          if (receipt) return json(res, 200, receipt);
        }
        throw new HttpError(404, 'Delegation not found.');
      }
      const path = admit(req);
      if (path === '/internal/health' && method === 'GET') return json(res, 200, { ok: true });
      let uploadOwner = 'local';
      if (access && path.startsWith('/api/chat/')) {
        const assertion = req.headers['cf-access-jwt-assertion'];
        const identity = await access.verify(typeof assertion === 'string' ? assertion : undefined);
        if (!identity || identity.subject !== owner) throw new HttpError(403, 'Chat access is required.');
        uploadOwner = JSON.stringify([identity.issuer, identity.subject]);
      }
      if (path === '/api/chat/html-sandbox' && method === 'GET') return json(res, 200, { origin: appOrigin });
      const uploads = chat.resourceUploads;
      const uploadBase = '/api/chat/resources/uploads';
      if (uploads && path === uploadBase + '/capabilities' && method === 'GET') return json(res, 200, uploads.capabilities);
      if (uploads && path === uploadBase && method === 'POST') {
        const key = req.headers['idempotency-key'];
        return json(res, 201, await uploads.create(uploadOwner, await body(req), typeof key === 'string' ? key : undefined));
      }
      const upload = uploads && /^\/api\/chat\/resources\/uploads\/([0-9a-f-]+)(?:\/(complete|parts\/(\d+)))?$/.exec(path);
      if (uploads && upload) {
        const [, id, action, offset] = upload;
        const target = uploadTarget(new URL(req.url!, 'http://localhost').searchParams);
        if (!action && method === 'GET') return json(res, 200, await uploads.status(uploadOwner, id, target));
        if (!action && method === 'DELETE') {
          await uploads.cancel(uploadOwner, id, target);
          return json(res, 200, {});
        }
        if (action === 'complete' && method === 'POST') {
          const { status, result } = await uploads.complete(uploadOwner, id, target);
          return json(res, status, result);
        }
        if (offset !== undefined && method === 'PUT') {
          try {
            return json(res, 200, await uploads.append(uploadOwner, id, target, Number(offset), req));
          } catch (error) {
            if (!req.complete) res.setHeader('Connection', 'close');
            throw error;
          }
        }
      }
      const library = chat.resourceLibrary;
      if (artifacts && path === '/api/chat/artifacts') {
        if (method === 'GET') {
          const params = new URL(req.url!, 'http://localhost').searchParams;
          if (params.has('exact')) throw new HttpError(400, 'Use search_type to select the search mode.');
          const content = params.get('content');
          if (content !== null && !['true', 'false', '1', '0'].includes(content)) {
            throw new HttpError(400, 'Artifact content search requires a boolean.');
          }
          const cancel = new AbortController();
          const stop = () => cancel.abort();
          res.once('close', stop);
          try {
            const result = await artifacts.search({ query: params.get('q') ?? '', offset: Number(params.get('offset') ?? 0),
              kind: params.get('kind') ?? undefined,
              search_type: params.get('search_type') ?? undefined,
              content: content === null ? undefined : content === '1' || content === 'true',
              projectId: params.get('projectId') ?? undefined, threadId: params.get('threadId') ?? undefined,
              assistantId: params.get('assistantId') ?? undefined }, cancel.signal);
            if (!res.destroyed) return json(res, 200, result);
            return;
          } finally {
            res.off('close', stop);
          }
        }
        if (method === 'POST') return json(res, 201, artifacts.create(await body(req, 1_640_000), 'user'));
      }
      // The chats that carry a document or a file, each at the message that carries it last.
      const artifact = artifacts && /^\/api\/chat\/artifacts\/([a-f0-9-]+)(?:\/(revisions|restore|content|uses))?$/.exec(path);
      if (artifacts && artifact) {
        const [, id, action] = artifact;
        if (method === 'GET' && action === 'uses') return await listed(res, signal => artifacts.uses(id, signal));
        if (method === 'GET' || method === 'HEAD') {
          if (method === 'GET' && action === 'revisions') {
            const versionId = new URL(req.url!, 'http://localhost').searchParams.get('versionId');
            return json(res, 200, artifacts.revisions(id, versionId ?? undefined));
          }
          const revisionId = new URL(req.url!, 'http://localhost').searchParams.get('revisionId') ?? undefined;
          if (method === 'GET' && !action) return json(res, 200, artifacts.get(id, revisionId));
          if (action === 'content') {
            const doc = artifacts.document(id, revisionId);
            const filename = encodeURIComponent(artifactFilename(doc.title)).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16));
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': Buffer.byteLength(doc.markdown),
              'Content-Disposition': `attachment; filename*=UTF-8''${filename}`, 'Content-Security-Policy': "default-src 'none'; sandbox" });
            return res.end(method === 'GET' ? doc.markdown : undefined);
          }
        }
        if (action === 'restore' && method === 'POST') return json(res, 200, artifacts.restore(id, await body(req)));
        if (!action && method === 'PATCH') return json(res, 200, artifacts.edit(id, await body(req, 1_640_000), 'user'));
      }
      if (library && path === '/api/chat/resources' && method === 'GET') {
        const lifetime = new AbortController();
        const cancel = () => lifetime.abort();
        res.on('close', cancel);
        try {
          const result = await library.list(new URL(req.url!, 'http://localhost').searchParams, lifetime.signal);
          if (!res.destroyed) return json(res, 200, result);
          return;
        } finally {
          res.off('close', cancel);
        }
      }
      const resource = library && /^\/api\/chat\/resources\/([a-f0-9-]+)(?:\/(revisions|links|uses)(?:\/([a-f0-9-]+))?)?$/.exec(path);
      if (library && resource) {
        const [, id, action, projectId] = resource;
        if (action === 'uses' && !projectId && method === 'GET') return await listed(res, signal => library.uses(id, signal));
        if (action === 'revisions' && !projectId && method === 'GET') return json(res, 200, library.revisions(id));
        if (!action && method === 'PATCH') return json(res, 200, library.rename(id, await body(req)));
        if (!action && method === 'DELETE') {
          library.remove(id);
          return json(res, 200, {});
        }
        if (action === 'links' && !projectId && method === 'POST') return json(res, 201, await library.link(id, await body(req)));
        if (action === 'links' && projectId && method === 'DELETE') {
          library.unlink(id, projectId);
          return json(res, 200, {});
        }
      }
      const revisionAction = library && /^\/api\/chat\/resource-revisions\/([a-f0-9-]+)\/(attach|retry-index)$/.exec(path);
      if (library && revisionAction && method === 'POST') {
        const [, id, action] = revisionAction;
        if (action === 'attach') return json(res, 200, library.attach(id));
        await body(req);
        return json(res, 200, library.retryIndex(id));
      }
      const revision = library && /^\/api\/chat\/resource-revisions\/([a-f0-9-]+)\/content$/.exec(path)?.[1];
      if (library && revision && (method === 'GET' || method === 'HEAD')) {
        const params = new URL(req.url!, 'http://localhost').searchParams;
        if (method === 'GET' && params.has('meta')) return json(res, 200, library.meta(revision));
        return await library.serve(req, res, revision, params.has('preview'));
      }
      const script = path.match(/^\/api\/chat\/openui\/([a-zA-Z0-9_-]+\.js)$/)?.[1];
      const asset = assets.get(path) ?? (script && ['openui/' + script, 'text/javascript; charset=utf-8']);
      if ((method === 'GET' || method === 'HEAD') && asset) {
        const data = await readFile(new URL('../' + asset[0], import.meta.url)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') throw new HttpError(404, 'Asset not found.');
          throw error;
        });
        res.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': data.length });
        return res.end(method === 'HEAD' ? undefined : data);
      }
      const lookup = media.get(path);
      if (method === 'GET' && lookup) {
        const result = await lookup(new Request('http://localhost' + req.url));
        return json(res, result.status, await result.json());
      }
      const managed = /^\/api\/chat\/tasks\/((?:all|preview|chat|ambient)(?:\/[\w-]+)?)$/.exec(path);
      if (managed) return json(res, 200, await schedules.http(method, managed[1], () => body(req)));
      if (path === '/api/chat/tasks') {
        if (method === 'GET') return json(res, 200, chat.scheduledTasks.list());
        if (method === 'POST') return json(res, 201, chat.scheduledTasks.create(await body(req)));
      }
      const taskId = path.match(/^\/api\/chat\/tasks\/([0-9a-f-]+)$/)?.[1];
      if (taskId) {
        if (method === 'GET') return json(res, 200, chat.scheduledTasks.get(taskId));
        if (method === 'PATCH') return json(res, 200, chat.scheduledTasks.update(taskId, await body(req)));
        if (method === 'DELETE') {
          chat.scheduledTasks.remove(taskId);
          return json(res, 200, {});
        }
      }
      // An upload that names the file it replaces is a new version of that file, as a project source is replaced.
      if (path === '/api/chat/files' && method === 'POST') {
        const replace = new URL(req.url!, 'http://localhost').searchParams.get('replace') ?? undefined;
        if (replace !== undefined && library) library.replaceable(replace);
        return await receiveFile(req, res, (name, confirmed) => chat.files.upload(req, name, confirmed, replace));
      }
      const file = path.match(/^\/api\/chat\/files\/([0-9a-f-]+)$/)?.[1];
      if (file && (method === 'GET' || method === 'HEAD')) {
        const params = new URL(req.url!, 'http://localhost').searchParams;
        if (method === 'GET' && params.has('meta')) return json(res, 200, chat.files.info(file));
        if (params.has('preview') && chat.documentPreview && previewKind(chat.files.info(file)) === 'office') {
          return await chat.documentPreview(req, res, chat.files.info(file), () => chat.files.stream(file), () => { chat.files.info(file); });
        }
        return await chat.files.serve(req, res, file, params.has('preview'), () => { chat.files.info(file); });
      }
      if (path === '/api/chat/threads') {
        if (method === 'GET') {
          const params = new URL(req.url!, 'http://localhost').searchParams;
          return await listed(res, signal => chat.list(params, signal));
        }
        if (method === 'POST') return json(res, 201, await chat.create(await body(req)));
      }
      if (path === '/api/chat/ai-search' && method === 'POST') {
        const { query: rawQuery, timeZone = 'UTC', revision, step } = await body(req);
        const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
        if (!query || query.length > 120 || typeof timeZone !== 'string' || timeZone.length > 80 ||
            typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
            typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step > 1) {
          throw new HttpError(400, 'Invalid AI search request.');
        }
        let canonicalTimeZone: string;
        try {
          canonicalTimeZone = new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
        } catch {
          throw new HttpError(400, 'Invalid search time zone.');
        }
        const state = await chat.aiSearch(query, canonicalTimeZone, revision, step);
        if (!res.destroyed) return json(res, 200, state);
        return;
      }
      const threadId = path.match(/^\/api\/chat\/threads\/([0-9a-f-]+)$/)?.[1];
      if (threadId) {
        if (method === 'GET') return json(res, 200, await chat.thread(threadId));
        if (method === 'PATCH') return json(res, 200, await chat.updateThread(threadId, await body(req)));
        if (method === 'DELETE') {
          chat.deleteThread(threadId);
          return json(res, 200, {});
        }
      }
      const organizer = chat.organizer;
      const sourcePath = path.match(/^\/api\/chat\/collections\/([0-9a-f-]+)\/sources(?:\/([0-9a-f-]+))?$/);
      if (sourcePath) {
        const [, projectId, sourceId] = sourcePath;
        const sources = chat.projectSources;
        if (!sourceId && method === 'GET') return json(res, 200, sources.list(projectId));
        if (!sourceId && method === 'POST') {
          const replace = new URL(req.url!, 'http://localhost').searchParams.get('replace') ?? undefined;
          return await receiveFile(req, res, (name, confirmed) => sources.upload(req, projectId, name, confirmed, replace));
        }
        if (sourceId && method === 'DELETE') {
          sources.remove(projectId, sourceId);
          return json(res, 200, {});
        }
        if (sourceId && (method === 'GET' || method === 'HEAD')) {
          const params = new URL(req.url!, 'http://localhost').searchParams;
          if (method === 'GET' && params.has('meta')) return json(res, 200, sources.info(projectId, sourceId));
          return await sources.serve(req, res, projectId, sourceId, params.has('preview'));
        }
      }
      if (path === '/api/chat/collections') {
        if (method === 'GET') return json(res, 200, organizer.collections);
        if (method === 'POST') {
          const input = await body(req);
          return json(res, 201, organizer.createCollection(input.kind, input.name, input.description ?? ''));
        }
      }
      const collectionPath = path.match(/^\/api\/chat\/collections\/([0-9a-f-]+)(?:\/(merge|split|delete|position))?$/);
      if (collectionPath) {
        const [, id, action] = collectionPath;
        if (method === 'PATCH' && (!action || action === 'position')) {
          const input = await body(req);
          if (action === 'position') return json(res, 200, organizer.moveCollection(id, input.targetId, input.position));
          return json(res, 200, organizer.renameCollection(id, input.name, input.description ?? ''));
        }
        if (method === 'DELETE' && !action) {
          const collection = organizer.collection(id);
          organizer.removeCollection(id);
          if (collection.kind === 'project') chat.projectSources.clear(id);
          return json(res, 200, {});
        }
        if (method === 'POST' && action && action !== 'position') {
          const input = await body(req);
          if (action === 'delete') {
            const collection = organizer.collection(id);
            const deletedThreadIds = chat.deleteCollection(id, input.name);
            if (collection.kind === 'project') chat.projectSources.clear(id);
            return json(res, 200, { deletedThreadIds });
          }
          if (action === 'split') return json(res, 201, organizer.splitGroup(id, input.threadIds, input.name, input.description ?? ''));
          organizer.mergeGroup(id, input.collectionId);
          return json(res, 200, {});
        }
      }
      const membershipId = path.match(/^\/api\/chat\/threads\/([0-9a-f-]+)\/collection$/)?.[1];
      if (membershipId && method === 'PUT') {
        organizer.assign(membershipId, (await body(req)).collectionId);
        return json(res, 200, {});
      }
      if (path === '/api/chat/personalization') {
        if (method === 'GET') return json(res, 200, chat.personalization.get());
        if (method === 'PATCH') return json(res, 200, chat.personalization.update(await body(req)));
      }
      if (path === '/api/chat/model-settings') {
        if (method === 'GET' || method === 'PATCH') {
          if (chat.modelSettings.central) {
            return json(res, 200, method === 'GET' ? await chat.modelSettings.get() : await chat.modelSettings.change(await body(req)));
          }
          const settings = method === 'GET' ? await chat.modelSettings.manage() : await chat.modelSettings.change(await body(req));
          return json(res, 200, { ...settings, providers: await chat.providerCatalog.list() });
        }
      }
      if (!chat.modelSettings.central && path === '/api/chat/model-settings/providers' && method === 'POST') {
        await chat.providerCatalog.setKey(await body(req));
        chat.modelSettings.changed();
        return json(res, 200, { ...await chat.modelSettings.manage(), providers: await chat.providerCatalog.list() });
      }
      if (path === '/api/chat/models' && method === 'GET') return json(res, 200, await chat.models());
      if (!chat.modelSettings.central && path === '/api/chat/models/ambient' && method === 'GET') {
        return json(res, 200, await chat.modelSettings.forSurface('ambient'));
      }
      if (path === '/api/chat/memory/preferences' && (method === 'GET' || method === 'PUT')) {
        if (new URL(req.url!, 'http://localhost').search) throw new HttpError(400, 'Preferences have no space or topic.');
        return json(res, 200, await chat.memoryAdmin.preferences(method === 'PUT' ? await body(req) : undefined));
      }
      if (path === '/api/chat/memory' && method === 'GET') {
        const params = new URL(req.url!, 'http://localhost').searchParams;
        if ([...params.keys()].some(key => key !== 'space' && key !== 'q')) {
          throw new HttpError(400, 'Invalid memory request.');
        }
        const { memoryAdmin } = chat;
        const space = params.get('space');
        if (space === null) return json(res, 200, { enabled: memoryAdmin.enabled, spaces: await memoryAdmin.spaces() });
        const query = (params.get('q') ?? '').trim();
        if (query.length > 300) throw new HttpError(400, 'Invalid memory request.');
        return json(res, 200, await memoryAdmin.manage(space, query));
      }
      if (path === '/api/chat/memory' && method === 'PATCH') {
        const input = await body(req);
        const { space, id, action, content } = input;
        const fields = action === 'save' ? ['space', 'id', 'action', 'content'] : ['space', 'id', 'action'];
        if (Object.keys(input).some(key => !fields.includes(key)) ||
            typeof space !== 'string' || !space || typeof id !== 'string' || !id.trim()) {
          throw new HttpError(400, 'Choose a memory to update.');
        }
        if (action === 'save' && typeof content === 'string' && content.trim()) {
          return json(res, 200, await chat.memoryAdmin.update({ space, id, action, content: content.trim() }));
        }
        if (action === 'forget') {
          return json(res, 200, await chat.memoryAdmin.update({ space, id, action }));
        }
        throw new HttpError(400, 'Invalid memory change.');
      }
      const branchPath = path.match(/^\/api\/chat\/threads\/([0-9a-f-]+)\/branches\/([0-9a-f-]+)(?:\/(.*))?$/);
      if (branchPath) {
        const [, threadId, branchId, action = ''] = branchPath;
        const view = await chat.open(threadId, branchId);
        const tableMessage = /^tables\/(\d+)$/.exec(action)?.[1];
        if (method === 'GET' && tableMessage !== undefined) {
          return json(res, 200, await view.tables(Number(tableMessage)));
        }
        const widget = action.match(/^widgets\/(\d+)\/(\d+)$/);
        if (widget && (method === 'GET' || method === 'PUT')) {
          const value = await view.widget(Number(widget[1]), Number(widget[2]),
            method === 'PUT' ? await body(req) : undefined);
          res.setHeader('X-Widget-Version', widgetVersion(value));
          return json(res, 200, value);
        }
        if (method === 'GET') {
          const query = new URL(req.url!, 'http://localhost').searchParams;
          const paged = query.get('tail') === '1';
          if (!action) return json(res, 200, await view.snapshot(paged));
          if (action === 'events') return stream(res, view, paged);
          if (action === 'history') {
            const cursors = (['before', 'after', 'message', 'boundary'] as const).filter(key => query.has(key));
            const key = cursors[0];
            const value = key === undefined ? '' : query.get(key)!;
            if (cursors.length !== 1 || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
              throw new HttpError(400, 'Invalid transcript cursor.');
            }
            return json(res, 200, await view.history({ [key]: Number(value) } as TranscriptCursor));
          }
        }
        const queueId = /^queue\/([a-z0-9-]+)$/i.exec(action)?.[1];
        if (queueId && method === 'PATCH') {
          await view.editPending(queueId, await body(req));
          return json(res, 200, {});
        }
        if (queueId && method === 'DELETE') {
          await view.cancelPending(queueId);
          return json(res, 200, {});
        }
        if (method === 'POST') {
          const input = await body(req);
          if (action === 'messages') return json(res, 202, await view.send(input));
          const pending = /^queue\/([a-z0-9-]+)\/send$/i.exec(action)?.[1];
          if (pending) {
            await view.sendPending(pending);
            return json(res, 202, {});
          }
          if (action === 'continue') {
            await view.continueAnswer(input);
            return json(res, 202, {});
          }
          if (action === 'fork') return json(res, 201, await view.fork(input));
          if (action === 'stop') {
            view.stop();
            return json(res, 202, {});
          }
          const id = action.match(/^interactions\/([0-9a-f-]+)$/)?.[1];
          if (id) {
            view.respond(id, input);
            return json(res, 202, {});
          }
        }
      }
      throw new HttpError(404, 'Route not found.');
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof UploadError) {
        return json(res, error.status, { error: error.message, code: error.code, offset: error.offset });
      }
      if (error instanceof HttpError || error instanceof ScheduledTaskError) {
        return json(res, error.status, { error: error.message });
      }
      console.error('[agent-chat] Dedicated route failed');
      return json(res, 500, { error: 'Chat could not complete the request.' });
    }
  }

  const server = createServer({ requestTimeout: 0 }, handle);
  ctx.effect(() => {
    server.listen(port, process.env.CHAT_BIND ?? '127.0.0.1');
    return () => {
      server.close();
      server.closeAllConnections();
    };
  });
}
