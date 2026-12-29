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
  const client = (operation, body, signal) => post('/v1/dream/' + operation, body, signal, operation === 'context' ? 8000 : 3000);
  // Check the original text before truncating a query or writing an outbox entry.
  client.hasCredential = value => value.includes(token);
  return client;
}

const spaces = scope => ['chat:global', 'code:global', 'ambient:unit:' + scope, 'ambient:other:' + scope];

export async function dreamContext(client, scope, signal, userText) {
  if (!client) return [];
  try {
    const query = Array.from(evidenceText(client, userText)).slice(0, 800).join('');
    const { dreams } = await client('context', query ? { scope, query } : { scope }, signal);
    if (!Array.isArray(dreams)) return [];
    return spaces(scope).flatMap(id => {
      const item = dreams.find(value => value?.id === id);
      return Number.isSafeInteger(item?.version) && item.version > 0 && typeof item.text === 'string' && item.text.trim()
        ? [{ id, version: item.version, text: item.text }] : [];
    });
  } catch { return []; }
}

export async function searchDreams(client, scope, args, signal) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (!query || query.length > 300) return { items: [], error: 'Use a query of 1 to 300 characters.' };
  if (secret.test(query) || client?.hasCredential?.(query)) return { items: [], error: 'Do not include credentials in a search.' };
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

// A snapshot is self-contained: the same version can be selected for different queries.
export function dreamSnapshot(dreams) {
  return dreams?.length ? prefix + JSON.stringify(dreams) : '';
}

// Retire only our contribution before DSH can compact or replay an old snapshot.
// Keep the original event and the other providers’ attributed, escaped text.
export function retireDreams(session, current) {
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq);
    if (event.type !== 'user/message') continue;
    const { source } = event.data;
    const replace = data => session.append('user/message', data,
      { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    if (source.kind === 'compact-checkpoint') {
      // Remove only verbatim tagged snapshot lines, never free-form history.
      const copied = /^Ambient Dream evidence: (?:\[\{"id":.*\}\]|\{"checkpoint":.*\})$/gm;
      const content = event.data.content.map(block => block.type !== 'text' ? block
        : { ...block, text: block.text.replace(copied, '[Dream withdrawn]') });
      if (content.some((b, i) => b.text !== event.data.content[i].text)) replace({ ...event.data, content });
      continue;
    }
    if (source.kind !== 'runtime-context') continue;
    const prior = source.sections?.find(section => section.name === dreamSection);
    if (!prior || prior.text === current) continue;
    const sections = source.sections.filter(section => section.name !== dreamSection);
    const body = sections.map(section => section.text).join('\n\n').replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
    const text = body ? `<system-reminder>\n${body}\n</system-reminder>` : '<system-reminder>Earlier Ambient Dream evidence withdrawn.</system-reminder>';
    replace({ ...event.data, source: { ...source, sections }, content: [{ type: 'text', text }] });
  }
}

// Only the task and its settled answer are candidates. Drop pasted secrets, code and internal blocks
// before persisting a retry, not just before transmission. A malformed/unclosed block loses its tail.
const secret = /(?:bearer\s+|(?:authorization|cookie|password|passwd|passphrase|credential|secret|token|(?:api|access|private)[-_ ]?key|密码|口令|令牌|密钥|私钥|验证码|凭证)[\s"']*(?:[:=：]|\bis\b|是|为)|https?:\/\/[^\s/]+@|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[\w.-]{8,})/i;
const code = /^\s*(?:(?:export\s+)?(?:const|let|var|function|def|class|import|package|interface|struct|return)\s+|from\s+\S+\s+import|#(?:!|include)|diff --git|@@|\$ |(?:if|while|for)\s*\(|[{}]|[\w.]+\s*:?=\s*[^=])|\w\(|=>/;
function evidenceText(client, value, excluded = []) {
  if (typeof value !== 'string' || client.hasCredential?.(value)) return '';
  for (const fragment of excluded) {
    if (fragment && fragment.length >= 8) value = value.replaceAll(fragment, '');
  }
  return value.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '')
    .replace(/<(think|thinking|reasoning|tool_call|tool_result|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '')
    .replace(/`[^`]*(?:`|$)/g, '').split(/\r?\n/)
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
      const user = evidenceText(client, input);
      const assistant = evidenceText(client, output, excluded);
      if (!user && !assistant) return;
      const body = { scope: run.assistantId, eventId, threadId: run.id, at: now(), user, assistant };
      store.put('dream', { id: eventId, body, status: new Date(body.at).toISOString(), attempts: 0 }, body.scope);
      queueMicrotask(flush); // after the surrounding transaction; delivery never holds the run open
    } catch { logger.warn('Could not queue Ambient Dream evidence.'); }
  }

  return { record, flush, stop() { control.abort(); arm(); return sending; } };
}
