import { randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { chatData } from './chat-data.mjs';
import { deadline } from './deadline.mjs';
import { HttpError, type RequestBody } from './http.mjs';

export const AMBIENT_REQUEST = 'fairy-ambient-request';
export const DELEGATION_NOTICE = 'fairy/delegation-notice';

declare module '../../../../packages/runtime/llm.mjs' {
  interface MessageSourceMap {
    [AMBIENT_REQUEST]: { kind: typeof AMBIENT_REQUEST; requestId: string };
  }
}

declare module '../../../../packages/runtime/session.mjs' {
  interface SessionEventMap {
    [DELEGATION_NOTICE]: { requestId: string; text: string };
  }
}

type ChatRef = { threadId: string; branchId: string };
type Source = { module: 'chat' | 'ambient'; threadId?: string; branchId?: string; assistantId?: string; runId?: string };
export type Target = { module: 'ambient'; assistantId: string } |
  { module: 'code'; deviceId: string; workspaceId: string; sessionId?: string };
type Request = { requestId: string; source: Source; target: Target | (ChatRef & { module: 'chat'; mode: 'notice' | 'request' }); instruction: string };
type State = 'queued' | 'accepted' | 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled';
type Receipt = { requestId: string; state: State; href?: string; detail?: string };
type Entry = { request: Request; receipt: Receipt; direction: 'in' | 'out'; nextAt: number; attempts: number; notified?: boolean; newThread?: boolean;
  options?: DeliveryOptions };
// What a scheduled task fixes for every chat it starts, and the task name a delivery can mention.
export type ThreadOpening = { title: string; organization: 'none' | 'group' | 'project'; collectionId?: string };
export type DeliveryOptions = { opening?: ThreadOpening; name?: string };
const terminal = new Set<State>(['completed', 'failed', 'cancelled']);
const states = new Set<State>(['queued', 'accepted', 'running', 'waiting_input', ...terminal]);

export function internalAuthorized(header: string | undefined, token: string | undefined) {
  if (!token || !header) return false;
  const expected = Buffer.from('Bearer ' + token);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) throw new HttpError(400, 'Invalid delegation identifier.');
  return value;
}

function object(value: unknown): RequestBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Expected a delegation object.');
  return value as RequestBody;
}

function instructionText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 12000) throw new HttpError(400, 'The instruction must be 1–12000 characters.');
  return value.trim();
}

function deliveryOptions(target: Record<string, unknown>): DeliveryOptions {
  const name = target.name === undefined ? undefined : instructionText(target.name).slice(0, 120);
  const chat = target.newChat;
  if (chat === undefined) return name === undefined ? {} : { name };
  if (!chat || typeof chat !== 'object' || Array.isArray(chat) || target.threadId !== undefined) {
    throw new HttpError(400, 'A new chat needs its title and its filing.');
  }
  const { title, organization, collectionId } = chat as Record<string, unknown>;
  if (organization !== 'none' && organization !== 'group' && organization !== 'project') {
    throw new HttpError(400, 'Choose where each new chat is filed.');
  }
  const opening: ThreadOpening = { title: instructionText(title).slice(0, 120), organization };
  const named = name === undefined ? {} : { name };
  if (organization === 'none') return { opening, ...named };
  if (typeof collectionId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(collectionId)) {
    throw new HttpError(400, 'Choose the group or project that holds each new chat.');
  }
  return { opening: { ...opening, collectionId }, ...named };
}

function remoteUrl(raw: string | undefined) {
  if (!raw) return;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Configure a valid Fairy service URL.');
  }
  return url;
}

function href(value: unknown) {
  if (typeof value !== 'string') return;
  const relative = value.startsWith('/#') ? value.slice(1) : value;
  return /^#(?:chat|ambient|code)\/[A-Za-z0-9_/?=&%-]{1,400}$/.test(relative) ? relative : undefined;
}

export function createDelegations(home: string, callbacks: {
  point(threadId: string, branchId?: string): ChatRef;
  deliver(input: Request & { target: ChatRef & { module: 'chat'; mode: 'notice' | 'request' } }, create: boolean, report: (state: 'running' | 'waiting_input') => void,
    options: DeliveryOptions | undefined, signal: AbortSignal): Promise<State>;
  notice(where: ChatRef, requestId: string, text: string): Promise<void>;
}, env = process.env, fetcher = fetch) {
  const token = env.FAIRY_INTEROP_TOKEN;
  const credentials = { ambient: token, code: env.FAIRY_CODE_TOKEN?.trim() };
  const upstreams = { ambient: remoteUrl(env.FAIRY_AMBIENT_URL), code: remoteUrl(env.FAIRY_CODE_URL) };
  const data = chatData<Record<string, Entry>>(join(home, 'fairy-delegations'), true);
  let entries = data.read('items') ?? {};
  let sending = false;
  let lifetime: AbortController | undefined;
  const arm = deadline(pump);
  const inFlight = new Set<string>();
  // Index only work still owed. Terminal receipts stay in the durable map for replay.
  const pending = new Map<string, Entry>();
  function index(entry: Entry) {
    // A follow-up (even a due-now notice) goes behind work already waiting to send.
    pending.delete(entry.request.requestId);
    if (entry.direction === 'in' ? entry.receipt.state === 'queued' : !entry.notified) {
      pending.set(entry.request.requestId, entry);
    }
  }
  const commit = (entry: Entry) => {
    const next = { ...entries, [entry.request.requestId]: entry };
    data.write('items', next);
    entries = next;
    index(entry);
  };
  for (const entry of Object.values(entries)) {
    index(entry);
    if (entry.direction === 'in' && (entry.receipt.state === 'running' || entry.receipt.state === 'waiting_input')) {
      commit({ ...entry, receipt: { ...entry.receipt, state: 'failed', detail: 'The Chat process stopped during this turn. Open the Chat to review the result before retrying.' } });
    }
  }

  async function remote(module: Target['module'], path: string, payload?: RequestBody, signal?: AbortSignal) {
    const base = upstreams[module];
    const auth = credentials[module];
    if (!base || !auth) throw new HttpError(503, 'The Fairy destination is not configured.');
    const headers = new Headers({ Authorization: 'Bearer ' + auth });
    if (module === 'code' && env.FAIRY_CODE_ACCESS_CLIENT_ID && env.FAIRY_CODE_ACCESS_CLIENT_SECRET) {
      headers.set('CF-Access-Client-Id', env.FAIRY_CODE_ACCESS_CLIENT_ID);
      headers.set('CF-Access-Client-Secret', env.FAIRY_CODE_ACCESS_CLIENT_SECRET);
    }
    if (payload) headers.set('Content-Type', 'application/json');
    const response = await fetcher(new URL(path, base), { method: payload ? 'POST' : 'GET', headers,
      body: payload && JSON.stringify(payload), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
    if (!response.ok) throw new HttpError(response.status, 'Fairy destination returned HTTP ' + response.status + '.');
    return object(await response.json());
  }

  function accept(input: RequestBody) {
    const requestId = identifier(input.requestId);
    const source = object(input.source);
    const target = object(input.target);
    if (source.module !== 'ambient' || target.module !== 'chat') throw new HttpError(400, 'Invalid inbound Chat route.');
    const sender = identifier(source.assistantId);
    const runId = source.runId === undefined ? undefined : identifier(source.runId);
    const mode = target.mode ?? 'notice';
    if (mode !== 'notice' && mode !== 'request') throw new HttpError(400, 'Choose a notice or request.');
    const instruction = instructionText(input.instruction);
    const options = deliveryOptions(target);
    const old = Object.hasOwn(entries, requestId) ? entries[requestId] : undefined;
    const existing = old?.request.target;
    if (old) {
      if (old.direction !== 'in' || old.request.source.assistantId !== sender || old.request.source.runId !== runId ||
          existing?.module !== 'chat' || existing.mode !== mode || old.request.instruction !== instruction ||
          (target.threadId === undefined) !== Boolean(old.newThread) ||
          (target.threadId !== undefined && existing.threadId !== target.threadId) ||
          (target.branchId !== undefined && existing.branchId !== target.branchId) ||
          JSON.stringify(old.options) !== JSON.stringify(options)) {
        throw new HttpError(409, 'This request ID is already in use.');
      }
      return old.receipt;
    }
    if (target.threadId === undefined && target.branchId !== undefined) throw new HttpError(400, 'A branch requires a Chat thread.');
    const point = target.threadId === undefined ? { threadId: randomUUID(), branchId: randomUUID() }
      : callbacks.point(identifier(target.threadId), target.branchId === undefined ? undefined : identifier(target.branchId));
    const request: Request = { requestId, source: { module: 'ambient', assistantId: sender, runId },
      target: { ...point, module: 'chat', mode }, instruction };
    const receipt: Receipt = { requestId, state: 'queued', href: '#chat/' + point.threadId + '/' + point.branchId };
    commit({ request, receipt, direction: 'in', nextAt: 0, attempts: 0, newThread: target.threadId === undefined, options });
    schedule();
    return receipt;
  }

  function enqueue(source: ChatRef, target: Target, text: unknown) {
    if (!upstreams[target.module] || !credentials[target.module]) throw new HttpError(503, 'The Fairy destination is not configured.');
    const instruction = instructionText(text);
    const renewed = Array.from(pending.values()).find(entry => entry.direction === 'out' && entry.request.source.threadId === source.threadId &&
      entry.request.source.branchId === source.branchId && !terminal.has(entry.receipt.state) && entry.request.instruction === instruction &&
      JSON.stringify(entry.request.target) === JSON.stringify(target));
    if (renewed) return renewed.receipt;
    const requestId = randomUUID();
    const receipt: Receipt = { requestId, state: 'queued' };
    commit({ request: { requestId, source: { module: 'chat', ...source }, target, instruction }, receipt,
      direction: 'out', nextAt: 0, attempts: 0 });
    schedule();
    return receipt;
  }

  async function deliverOutgoing(entry: Entry, signal: AbortSignal) {
    const { request } = entry;
    const target = request.target;
    if (target.module === 'chat') throw new Error('Invalid outbound target.');
    if (terminal.has(entry.receipt.state)) {
      try {
        const { threadId, branchId } = request.source;
        if (threadId && branchId) {
          const link = entry.receipt.href;
          await callbacks.notice({ threadId, branchId }, 'result-' + request.requestId,
            `Fairy ${target.module === 'code' ? 'Code' : 'Ambient'} task ${entry.receipt.state}.` + (link ? ` [Open task](${link})` : '') +
            (entry.receipt.detail ? '\n\n' + entry.receipt.detail : ''));
        }
        commit({ ...entry, notified: true });
      } catch (error) {
        commit({ ...entry, notified: error instanceof HttpError && error.status === 404, nextAt: Date.now() + 30_000 });
      }
      return;
    }
    const base = '/internal/v1/delegations';
    try {
      const value = entry.attempts === 0 || entry.receipt.state === 'queued' ? await remote(target.module, base, request, signal)
        : await remote(target.module, base + '/' + request.requestId + (target.module === 'code' ? '?deviceId=' + encodeURIComponent(target.deviceId) : ''), undefined, signal);
      const state = value.state as State;
      if (value.requestId !== request.requestId || !states.has(state)) throw new Error('Invalid Fairy receipt.');
      commit({ ...entry, receipt: { requestId: request.requestId, state, href: href(value.href) ?? entry.receipt.href,
        detail: typeof (value.detail ?? value.error) === 'string' ? String(value.detail ?? value.error).slice(0, 500) : undefined },
        attempts: entry.attempts + 1, nextAt: Date.now() + (terminal.has(state) ? 0 : 4000) });
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof HttpError ? error.status : 503;
      const permanent = [400, 401, 403, 404, 409, 422].includes(status);
      commit({ ...entry, receipt: { ...entry.receipt, ...(permanent && { state: 'failed' }),
        detail: permanent ? 'The destination rejected the delegation (HTTP ' + status + ').' : 'Waiting for the destination to become available.' },
      attempts: entry.attempts + 1, nextAt: Date.now() + (permanent ? 0 : Math.min(60_000, 2000 * 2 ** Math.min(entry.attempts, 5))) });
    }
  }

  function schedule() {
    if (!lifetime) return;
    let next = Infinity;
    for (const [id, entry] of pending) {
      if (inFlight.has(id) || (sending && entry.direction === 'out')) continue;
      next = Math.min(next, entry.nextAt);
    }
    arm(next);
  }

  async function deliverIncoming(entry: Entry, signal: AbortSignal) {
    const { request } = entry;
    const { requestId, target } = request;
    const update = (state: State, detail?: string, nextAt = 0) => commit({ ...entry, nextAt, receipt: { ...entry.receipt, state, detail } });
    let state: State;
    try {
      if (target.module !== 'chat') throw new Error('Invalid inbound target.');
      state = await callbacks.deliver({ ...request, target }, Boolean(entry.newThread),
        value => { if (entries[requestId].receipt.state !== value) update(value); }, entry.options, signal);
    } catch {
      if (!signal.aborted || entries[requestId].receipt.state !== 'queued') update('failed', 'Chat could not deliver the task.');
      return;
    }
    if (state === 'queued' && entries[requestId].receipt.state === 'queued') {
      // A busy branch did not accept the job. After restart it is safe to try immediately.
      pending.set(requestId, { ...entry, nextAt: Date.now() + 2000 });
    } else {
      update(state, undefined, state === 'queued' ? Date.now() + 2000 : 0);
    }
  }

  function pump() {
    if (!lifetime) return;
    const { signal } = lifetime;
    // Keep remote sends serial without blocking local delivery behind an offline peer.
    for (const [id, entry] of pending) {
      if (signal.aborted) break;
      const outgoing = entry.direction === 'out';
      if (inFlight.has(id) || (outgoing && sending) || entry.nextAt > Date.now()) continue;
      inFlight.add(id);
      if (outgoing) sending = true;
      const job = outgoing ? deliverOutgoing(entry, signal) : deliverIncoming(entry, signal);
      void job.catch(() => {
        console.error('[agent-chat] Could not checkpoint a delegation.');
        if (pending.has(id)) pending.set(id, { ...entry, nextAt: Date.now() + 2000 });
      }).finally(() => {
        inFlight.delete(id);
        if (outgoing) sending = false;
        schedule();
      });
    }
    schedule();
  }

  return {
    enabled: Boolean(token), ambient: Boolean(upstreams.ambient && credentials.ambient), code: Boolean(upstreams.code && credentials.code), accept, enqueue,
    get(id: string, source?: ChatRef) {
      if (!Object.hasOwn(entries, id)) return;
      const entry = entries[id];
      if (!source ? entry.direction === 'in' : entry.direction === 'out' &&
          source.threadId === entry.request.source.threadId && source.branchId === entry.request.source.branchId) return entry.receipt;
    },
    remote,
    start() {
      const controller = lifetime ??= new AbortController();
      schedule();
      return () => {
        if (controller !== lifetime) return;
        lifetime = undefined;
        arm();
        controller.abort();
      };
    },
  };
}
