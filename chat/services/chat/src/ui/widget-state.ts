import type { ForkResult } from './api';

// Return false for an issue already explained in the widget. Transport errors still throw.
type Save = () => Promise<void | boolean | string>;
const savers = new Map<string, { save: Save; draftKey?: string }>();

export type Values = Record<string, unknown>;

// Only JSON null means the server has no saved state. A missing or malformed reply
// must go through the read/write failure path, never the cache or conflict resolver.
export function parseWidgetState(value: unknown): Values | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid widget state.');
  return value as Values;
}

// Match the Chat API limit on serialized UTF-8, including JSON escapes and property names.
export function encodeWidgetState(values: Values) {
  try {
    const json = JSON.stringify(values);
    if (new TextEncoder().encode(json).length > 16_000) return { error: 'size', values: JSON.parse(json) as Values } as const;
    return { json, values: JSON.parse(json) as Values };
  } catch {
    return { error: 'encoding' } as const;
  }
}

// null is a confirmed absence. An unread state must never give permission to write.
export function widgetWrite(expected: Values | null, values: Values) {
  return expected === null ? { values, createOnly: true } : { values, expected };
}

// What follows from reading the saved state of an interactive answer. The copy of this browser is moved to the
// server only when the server has none, and nothing at all is written while the saved state could not be read:
// that is not the same as no saved state, and an older copy must not replace what another device saved.
export type Reconcile =
  | { kind: 'show'; values: Values | undefined }
  | { kind: 'create'; values: Values }
  | { kind: 'conflict'; saved: Values }
  | { kind: 'unread' };

export function reconcileRead(read: 'unread' | Values | null, held?: Values, local?: Values): Reconcile {
  if (read === 'unread') return { kind: 'unread' };
  if (read !== null) {
    // Something is stored. A change that was made without knowing it is the user's to keep or to drop.
    return held && JSON.stringify(held) !== JSON.stringify(read) ? { kind: 'conflict', saved: read } : { kind: 'show', values: read };
  }
  const copy = held ?? local;
  return copy ? { kind: 'create', values: copy } : { kind: 'show', values: undefined };
}

// A read started before a newer acknowledgement cannot arbitrate a conflict for it.
export function reconcilePreflight(checked: Values | null, latest: Values | null, current: Values | null) {
  if (checked !== latest) return 'stale';
  if (JSON.stringify(checked) === JSON.stringify(current)) return 'match';
  return checked && current ? 'conflict' : 'review';
}

// Keep unconfirmed snapshots in this document, never in the shared confirmed cache.
// A new mount claims its own token even when its values equal a pending write.
type Draft = { values: Values; oversized?: { base: Values | null | undefined } };
const drafts = new Map<string, Draft>();

function warnPending(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

// The guard belongs to the document, not to the mounted saver or a particular request.
function updateDocumentDraft(key: string, draft?: Draft) {
  const previousSize = drafts.size;
  if (draft) drafts.set(key, draft);
  else drafts.delete(key);
  if (typeof window === 'undefined') return;
  if (!previousSize && drafts.size) window.addEventListener('beforeunload', warnPending);
  else if (previousSize && !drafts.size) window.removeEventListener('beforeunload', warnPending);
}

export function claimWidgetDraft(key: string, stored?: Values) {
  const prior = drafts.get(key);
  if (!prior && !stored) return;
  const draft = prior ? { ...prior } : { values: stored! };
  updateDocumentDraft(key, draft);
  return draft;
}

export function storeWidgetDraft(key: string, draft?: Draft) {
  updateDocumentDraft(key, draft);
  try {
    if (draft && !draft.oversized) sessionStorage.setItem(key, JSON.stringify(draft.values));
    else sessionStorage.removeItem(key);
  } catch { /* quota or storage policy: retain the document copy */ }
  return draft;
}

export function acknowledgeDetached(key: string, sent: Draft) {
  if (drafts.get(key) === sent) storeWidgetDraft(key);
}

// A paged-out answer may have no mounted saver, even after a same-tab reload.
function pendingKeys(branch: string) {
  const prefix = 'chat-openui:' + branch + '/';
  const keys = new Set(drafts.keys());
  try {
    for (const key of Object.keys(sessionStorage)) if (key.endsWith(':draft')) keys.add(key);
  } catch { /* document drafts still participate */ }
  return [...keys].filter(key => key.startsWith(prefix));
}

export function registerWidget(path: string, save: Save, draftKey?: string) {
  const entry = { save, draftKey };
  savers.set(path, entry);
  return () => {
    if (savers.get(path) === entry) savers.delete(path);
  };
}

export async function saveBranchWidgets(branch: string) {
  const prefix = branch + '/widgets/';
  const registered = () => [...savers].filter(([path]) => path.startsWith(prefix));
  const start = registered();
  const versions: Record<string, string> = {};
  const results = await Promise.all(start.map(async ([path, { save }]) => {
    const result = await save();
    if (typeof result === 'string') versions[path.slice(prefix.length).replace('/', ':')] = result;
    return result;
  }));
  if (results.includes(false)) return false;
  // A fast widget may be edited or replaced while another is still checking its version.
  if (registered().length !== start.length || start.some(([path, entry]) => savers.get(path) !== entry)) return 'changed';
  const pending = pendingKeys(branch);
  const mounted = new Set(start.map(([, entry]) => entry.draftKey));
  if (pending.some(key => !mounted.has(key))) return 'hidden';
  return pending.length ? 'changed' : versions;
}

// Do not consume the pending operation until the reply identifies a navigable child.
export function hasForkDestination(value: unknown): boolean {
  const { thread, branchId } = (value ?? {}) as Partial<ForkResult>;
  return typeof thread?.id === 'string' && thread.id.length > 0 &&
    typeof branchId === 'string' && branchId.length > 0 && Array.isArray(thread.branches) &&
    thread.branches.some(branch => branch?.id === branchId);
}

// An explicit retry reuses the exact message and model selection from dispatch. The
// text of an unconfirmed edit belongs only to this tab, never the shared widget cache.
export type PendingFork = { operationId: string; snapshot: string };
export type TurnRequest = { messageId: number; model?: string; reasoningEffort?: string } & (
  { mode: 'edit'; text: string } | { mode: 'regenerate' }
);
export type PendingTurn = PendingFork & { body: TurnRequest };

function validTurn({ body }: PendingTurn, id: number) {
  return body?.messageId === id && (body.mode === 'regenerate' || (body.mode === 'edit' && typeof body.text === 'string')) &&
    (body.model === undefined || typeof body.model === 'string') &&
    (body.reasoningEffort === undefined || typeof body.reasoningEffort === 'string') &&
    Object.keys(body).every(key => ['mode', 'messageId', 'model', 'reasoningEffort'].includes(key) || (body.mode === 'edit' && key === 'text'));
}

// Keep standalone forks and turns separate: both can target the same assistant row.
function recovery<T extends PendingFork>(prefix: string, valid: (item: T, id: number) => boolean) {
  type Entries = Record<number, T>;
  const memory = new Map<string, Entries>();
  function pending(path: string): Entries {
    const current = memory.get(path);
    if (current) return current;
    const entries: Entries = {};
    try {
      const saved = JSON.parse(sessionStorage.getItem(prefix + path) ?? '{}');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [key, item] of Object.entries<T>(saved)) {
          if (/^[0-9]+$/.test(key) && typeof item?.operationId === 'string' && /^[a-f0-9]{32}$/.test(item.operationId) &&
              typeof item.snapshot === 'string' && valid(item, Number(key))) entries[Number(key)] = item;
        }
      }
    } catch { /* storage may be unavailable */ }
    return entries;
  }

  function remember(path: string, id: number, attempt?: T): Entries {
    const next = { ...pending(path) };
    if (attempt) next[id] = attempt;
    else delete next[id];
    const any = Object.keys(next).length > 0;
    if (any) memory.set(path, next);
    else memory.delete(path);
    try {
      if (any) sessionStorage.setItem(prefix + path, JSON.stringify(next));
      else sessionStorage.removeItem(prefix + path);
    } catch { /* retain the document copy across navigation */ }
    return next;
  }
  return { pending, remember };
}

export const { pending: pendingForks, remember: rememberFork } = recovery<PendingFork>('chat-forks:', () => true);
export const { pending: pendingTurns, remember: rememberTurn } = recovery<PendingTurn>('chat-turns:', validTurn);

// A valid branch in some other conversation, or the parent itself, is not a turn acknowledgement.
export function hasTurnDestination(value: unknown, path: string, parent: string, body: TurnRequest) {
  if (!hasForkDestination(value)) return false;
  const { thread, branchId } = value as ForkResult;
  return path.endsWith(`/threads/${thread.id}/branches/${parent}`) && branchId !== parent &&
    thread.branches.some(branch => branch.id === branchId && branch.parentId === parent && branch.mode === body.mode &&
      'fromMessageId' in branch && branch.fromMessageId === body.messageId);
}

export function forkAttempt(versions: Record<string, string>, retry?: PendingFork): PendingFork | undefined {
  const snapshot = JSON.stringify(Object.entries(versions).sort());
  if (retry) return retry.snapshot === snapshot ? retry : undefined;
  const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
  return { operationId, snapshot };
}
