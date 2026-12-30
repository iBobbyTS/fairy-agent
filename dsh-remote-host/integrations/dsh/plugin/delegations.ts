import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import type { NotificationContext } from './host-types.js';

export const pluginPath = '/api/fairy-internal/delegation';
const idPattern = /^[A-Za-z0-9_-]{1,160}$/;
type DelegationState = 'accepted' | 'running' | 'waiting_input' | 'completed' | 'failed';
type Entry = { requestId: string; fingerprint: string; messageId: string; sessionId: string; state: DelegationState; detail?: string };
type Agent = { status: string; whenIdle?(): Promise<void>; followup(message: {
  id: string; role: 'user'; content: { type: 'text'; text: string }[];
  source: { kind: 'agent-message'; form: 'relay'; senderSessionId: string };
}): void };
interface Workspace { id: string; title: string; sessionIds: readonly string[] }
export interface DelegationContext extends NotificationContext {
  get?(name: 'workspaceRegistry'): { get(id: string): Workspace | undefined; list(): readonly Workspace[]; archivedSessionIds: readonly string[] } | undefined;
  get?(name: 'sessionController'): { create(input: { workspaceId: string; sessionId: string }): Promise<{ sessionId: string }>;
    resolveAgent(id: string): Promise<Agent | { agent: Agent } | { error: unknown }> } | undefined;
  get?(name: 'sessionTitle'): { get?(session: { id: string }): { title?: string } | undefined } | undefined;
}

function matches(given: string | undefined, expected: string) {
  if (!given) return false;
  const actual = Buffer.from(given), secret = Buffer.from(expected);
  return actual.length === secret.length && timingSafeEqual(actual, secret);
}

function reply(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function read(request: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 32_768) { request.resume(); throw new Error('too_large'); }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, any>;
}

export function installDelegations(ctx: DelegationContext, path: string, key: string) {
  const sessions = ctx.get?.('sessionController');
  const workspaces = ctx.get?.('workspaceRegistry');
  if (!ctx.webServer?.register || !sessions || !workspaces) return false;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let entries: Record<string, Entry> = {};
  try { entries = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const active = new Map<string, { id: string; seen: boolean }>();
  const pending = new Set<string>();
  function save(entry: Entry) {
    const next = { ...entries, [entry.requestId]: entry };
    writeFileSync(path + '.new', JSON.stringify(next), { mode: 0o600, flush: true });
    renameSync(path + '.new', path);
    entries = next;
  }
  for (const entry of Object.values(entries)) {
    if (['accepted', 'running', 'waiting_input'].includes(entry.state)) {
      save({ ...entry, state: 'failed', detail: 'DSH stopped during execution. Inspect the original session before retrying.' });
    }
  }
  ctx.on('session/event', (session, event) => {
    const tracking = active.get(session.id);
    if (!tracking) return;
    const entry = entries[tracking.id];
    if (event.type === 'user/message' && event.data?.id === entry.messageId) {
      tracking.seen = true;
      save({ ...entry, state: 'running' });
    }
    if (event.type === 'turn/end' && tracking.seen) {
      const completed = event.data?.reason?.kind === 'completed';
      save({ ...entry, state: completed ? 'completed' : 'failed',
        ...(!completed && { detail: 'Open the DSH session for the turn outcome.' }) });
      active.delete(session.id);
    }
  });
  for (const name of ['approval/request', 'user-questions/request'] as const) ctx.on(name, async (request, next) => {
    const id = request.agent?.session?.id;
    const tracking = id && active.get(id);
    if (!tracking || !tracking.seen) return next();
    const entry = entries[tracking.id];
    save({ ...entry, state: 'waiting_input' });
    try { return await next(); }
    finally { if (entries[tracking.id].state === 'waiting_input') save({ ...entries[tracking.id], state: 'running' }); }
  }, { prepend: true });

  const register = ctx.webServer.register.bind(ctx.webServer);
  ctx.effect(() => register({ kind: 'exact', path: pluginPath, async handler(request, response) {
    const secret = request.headers['x-fairy-local-dispatch'];
    if (!matches(typeof secret === 'string' ? secret : undefined, key)) return reply(response, 403, { error: 'forbidden' });
    const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
    if (request.method === 'GET') {
      const requestId = query.get('requestId');
      if (!requestId) return reply(response, 200, { workspaces: workspaces.list().map(({ id, title }) => ({ id, label: title })) });
      if (!idPattern.test(requestId) || !Object.hasOwn(entries, requestId)) return reply(response, 404, { error: 'not_found' });
      const { state, sessionId, detail } = entries[requestId];
      return reply(response, 200, { requestId, state, sessionId, detail });
    }
    if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return reply(response, 405, { error: 'method_not_allowed' });
    }
    let body;
    try { body = await read(request); } catch { return reply(response, 400, { error: 'bad_request' }); }
    const { requestId, source, target, instruction } = body ?? {};
    const workspaceId = target?.workspaceId;
    const originId = source?.module === 'chat' ? source.threadId : source?.module === 'ambient' ? source.assistantId : undefined;
    if (typeof requestId !== 'string' || !idPattern.test(requestId) || typeof originId !== 'string' || !idPattern.test(originId) ||
        target?.module !== 'code' || Object.hasOwn(target, 'workspace') || typeof workspaceId !== 'string' || !idPattern.test(workspaceId) ||
        (target.sessionId !== undefined && (typeof target.sessionId !== 'string' || !idPattern.test(target.sessionId))) ||
        typeof instruction !== 'string' || !instruction.trim() || instruction.length > 12000) return reply(response, 400, { error: 'bad_request' });
    const fingerprint = createHash('sha256').update(JSON.stringify([source.module, originId, source.branchId, source.runId,
      workspaceId, target.sessionId, instruction])).digest('hex');
    if (Object.hasOwn(entries, requestId)) {
      const { fingerprint: previous, state, sessionId, detail } = entries[requestId];
      return previous === fingerprint ? reply(response, 200, { requestId, state, sessionId, detail }) : reply(response, 409, { error: 'request_id_conflict' });
    }
    if (pending.has(requestId)) return reply(response, 503, { error: 'dispatch_pending' });
    const workspace = workspaces.get(workspaceId);
    if (!workspace || (target.sessionId && (!workspace.sessionIds.includes(target.sessionId) || workspaces.archivedSessionIds.includes(target.sessionId)))) {
      return reply(response, 404, { error: 'target_not_found' });
    }
    pending.add(requestId);
    try {
      const hash = createHash('sha256').update('fairy-code:' + requestId).digest('hex');
      const requestedSession = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
      const sessionId: string = target.sessionId ?? (await sessions.create({ workspaceId, sessionId: requestedSession })).sessionId;
      const result = await sessions.resolveAgent(sessionId);
      const agent = 'error' in result ? undefined : 'agent' in result ? result.agent : result;
      if (!agent || agent.status === 'running' || active.has(sessionId)) return reply(response, 503, { error: 'session_unavailable' });
      if (workspaces.archivedSessionIds.includes(sessionId)) return reply(response, 404, { error: 'target_not_found' });
      const messageId = randomUUID();
      const entry: Entry = { requestId, fingerprint, messageId, sessionId, state: 'accepted' };
      save(entry);
      active.set(sessionId, { id: requestId, seen: false });
      try {
        agent.followup({ id: messageId, role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: originId },
          content: [{ type: 'text', text: `Fairy ${source.module} delegated this task (${requestId}).\n\n${instruction}` }] });
      } catch {
        active.delete(sessionId);
        save({ ...entry, state: 'failed', detail: 'DSH could not start the task.' });
      }
      const finishWithoutEvent = () => {
        if (active.get(sessionId)?.id !== requestId) return;
        save({ ...entries[requestId], state: 'failed', detail: 'DSH became idle before confirming the task outcome.' });
        active.delete(sessionId);
      };
      void agent.whenIdle?.().then(finishWithoutEvent, finishWithoutEvent).catch(() => {});
      return reply(response, 202, { requestId, state: entries[requestId].state, sessionId });
    } catch {
      return reply(response, 503, { error: 'session_unavailable' });
    } finally { pending.delete(requestId); }
  } }), 'fairy: private delegation route');
  return true;
}
