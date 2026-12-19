import { peerClient } from './interop.mjs';
import { deadline } from './deadlines.mjs';

// Unlike the other peers, Dream must never inherit an interop credential.
export function createDreamClient(env = process.env) {
  const token = env.FAIRY_DREAM_TOKEN?.trim();
  if (!token || !URL.canParse(env.FAIRY_DREAM_URL)) return;
  const url = new URL(env.FAIRY_DREAM_URL);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) return;
  const post = peerClient(url.origin, token);
  // The other-Assistant projection may use up to five seconds of the context request.
  return (operation, body, signal) => post('/v1/dream/' + operation, body, signal, operation === 'context' ? 8000 : 3000);
}

const spaces = scope => ['chat:global', 'code:global', 'ambient:unit:' + scope, 'ambient:other:' + scope];

export async function dreamContext(client, scope, signal) {
  if (!client) return [];
  try {
    const { dreams } = await client('context', { scope }, signal);
    if (!Array.isArray(dreams)) return [];
    return spaces(scope).flatMap(id => {
      const item = dreams.find(value => value?.id === id);
      return Number.isFinite(item?.version) && typeof item.text === 'string' && item.text.trim()
        ? [{ id, version: item.version, text: item.text }] : [];
    });
  } catch { return []; }
}

export async function searchDreams(client, scope, args, signal) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (!query || query.length > 300) return { items: [], error: 'Use a query of 1 to 300 characters.' };
  if (secret.test(query)) return { items: [], error: 'Do not include credentials in a search.' };
  try {
    const { items } = await client('search', { scope, query }, signal);
    const allowed = spaces(scope);
    if (Array.isArray(items)) return { items: items.filter(item => allowed.includes(item?.space))
      .map(({ id, key, space, text, sources }) => ({ id, key, space, text, sources })) };
  } catch { signal?.throwIfAborted(); }
  return { items: [], unavailable: true };
}

export const dreamSection = 'fairy-ambient-dreams';
const prefix = 'Ambient Dream evidence: ';

// DSH calls this provider both at assembly and just before admission (including overflow retries).
// Compare with committed, still-visible sections, not with the last attempted assembly or a process cache.
export function dreamSnapshot(session, dreams) {
  if (!dreams?.length) return ''; // DSH clears a previously retained runtime snapshot.
  let checkpoint = -1;
  let previous;
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.type !== 'user/message') continue;
    const source = event.data.source;
    if (source.kind === 'compact-checkpoint') checkpoint = Math.max(checkpoint, seq);
    if (source.kind === 'runtime-context') previous = source.sections?.find(s => s.name === dreamSection)?.text;
  }
  let prior;
  if (previous?.startsWith(prefix)) {
    try { prior = JSON.parse(previous.slice(prefix.length)); } catch { /* replace obsolete snapshots */ }
  }
  const active = dreams.map(({ id, version }) => ({ id, version }));
  const retained = prior?.checkpoint === checkpoint && Array.isArray(prior.active) ? prior.active : [];
  // Returning the exact retained section lets the DSH projection suppress a duplicate append.
  if (JSON.stringify(retained) === JSON.stringify(active)) return previous;
  const updates = dreams.filter(item => !retained.some(old => old.id === item.id && old.version === item.version));
  return prefix + JSON.stringify({ checkpoint, active, updates });
}

// Only the task and its settled answer are candidates. Drop pasted secrets, code and internal blocks
// before persisting a retry, not just before transmission. A malformed/unclosed block loses its tail.
const secret = /(?:bearer\s+|(?:authorization|cookie|password|passwd|secret|token|api[-_ ]?key|密码|令牌|密钥)[\s"']*[:=：]|(?:password|token|api key|密码|令牌|密钥)\s*(?:is\s+|是)|https?:\/\/[^\s/]+@|\b(?:sk-|ghp_|github_pat_|AKIA|eyJ)[\w.-]{10,})/i;
const code = /^\s*(?:(?:export\s+)?(?:const|let|var|function|def|class|import|package|return)\s+|from\s+\S+\s+import|#(?:!|include)|(?:console\.log|print|require)\(|(?:if|while|for)\s*\(|[{}]|[\w.]+\s*=\s*[^=])/;
function evidenceText(value, excluded = []) {
  if (typeof value !== 'string') return '';
  for (const fragment of excluded) {
    if (fragment && fragment.length >= 8) value = value.replaceAll(fragment, '');
  }
  return value.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '')
    .replace(/<(think|thinking|reasoning|tool_call|tool_result|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '')
    .replace(/`[^`]*`/g, '').split(/\r?\n/)
    .filter(line => !secret.test(line) && !code.test(line) && !line.includes(prefix))
    .join('\n').trim().slice(0, 12_000).toWellFormed();
}

export function createDreamOutbox({ client, store, now, logger }) {
  if (!client) return;
  const control = new AbortController();
  const { signal } = control;
  let sending;

  async function send() {
    for (const entry of store.dueDreams(now())) {
      if (signal.aborted) return;
      if (!store.get('dream', entry.id)) continue; // owner deleted during an earlier delivery
      const { body, attempts } = entry;
      const accepted = await client('ingest', body, signal).then(reply => reply?.ok === true, () => false);
      if (signal.aborted || !store.get('dream', entry.id)) continue;
      if (accepted) store.remove('dream', entry.id);
      else {
        const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9));
        store.put('dream', { ...entry, attempts: attempts + 1, status: new Date(now() + delay).toISOString() }, body.scope);
      }
    }
  }

  const arm = deadline(now, flush, logger);
  function flush() {
    if (sending || signal.aborted) return;
    arm();
    let failed = false;
    sending = send().catch(() => {
      logger.warn('Could not flush Ambient Dream evidence.');
      failed = true;
    }).finally(() => {
      sending = undefined;
      if (!signal.aborted) arm(failed ? now() + 30_000 : store.nextDream());
    });
  }

  function record(run, input, output, { eventId = run.id, excluded } = {}) {
    try {
      const user = evidenceText(input);
      const assistant = evidenceText(output, excluded);
      if (!user && !assistant) return;
      const body = { scope: run.assistantId, eventId, threadId: run.id, at: now(), user, assistant };
      store.put('dream', { id: eventId, body, status: new Date(body.at).toISOString(), attempts: 0 }, body.scope);
      queueMicrotask(flush); // after the surrounding transaction; delivery never holds the run open
    } catch { logger.warn('Could not queue Ambient Dream evidence.'); }
  }

  return { record, flush, stop() { control.abort(); arm(); return sending; } };
}
