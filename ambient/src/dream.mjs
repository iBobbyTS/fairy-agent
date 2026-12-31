import { memoryChange, memoryControl, memoryGuide, topicRequest } from '../../chat/packages/runtime/memory.mjs';
import { peerClient } from './interop.mjs';
import { deadline } from './deadlines.mjs';
import { dreamQueue } from './store.mjs';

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

export async function dreamContext(client, scope, signal, userText, interactive = false) {
  if (!client) return [];
  try {
    const query = Array.from(evidenceText(client, userText)).slice(0, 800).join('');
    const editable = interactive && topicRequest(userText) && !client.hasCredential?.(userText);
    const { dreams } = await client('context', { scope, ...(query && { query }), ...(editable && { editable }) }, signal);
    if (!Array.isArray(dreams)) return [];
    return spaces(scope).flatMap(id => {
      const item = dreams.find(value => value?.id === id);
      const grant = editable && item?.access;
      const access = grant && typeof grant.proof === 'string' && typeof grant.create === 'boolean' &&
        Array.isArray(grant.titles) && grant.titles.every(title => typeof title === 'string') ? grant : undefined;
      return Number.isSafeInteger(item?.version) && item.version > 0 && typeof item.text === 'string' && item.text.trim() && !client.hasCredential?.(item.text)
        ? [{ id, version: item.version, text: item.text, ...(access && { access }) }] : [];
    });
  } catch { return []; }
}

// The host keeps edit proofs off the model surface. A retry can use only a committed snapshot.
export function injectedDreams(session, dreams) {
  const snapshot = dreamSnapshot(dreams);
  if (!snapshot) return false;
  for (const seq of [...session.surface.nodes].reverse()) {
    const event = session.eventAt(seq);
    if (event.type !== 'user/message') continue;
    const { source } = event.data;
    if (source.kind === 'compact-checkpoint') return false;
    if (source.kind === 'runtime-context') return source.sections?.find(s => s.name === dreamSection)?.text === snapshot;
  }
  return false;
}

export function createMemoryUpdater(client, scope, dreams, question) {
  if (!question || !topicRequest(question) || client.hasCredential?.(question)) return;
  let submitted = false;
  return async (args, signal) => {
    if (submitted) return { error: 'Request already submitted. Ask before retrying.' };
    if (args.action === 'guide') return { text: memoryGuide(dreams, question) };
    const change = memoryChange(dreams, question, args);
    if (!change || client.hasCredential?.(change.title) || client.hasCredential?.(change.content ?? '') ||
        (change.content && evidenceText(client, change.content) !== change.content)) return { error: 'Invalid or unauthorized memory change.' };
    submitted = true;
    try {
      signal?.throwIfAborted();
      const query = Array.from(evidenceText(client, question)).slice(0, 800).join('');
      const result = await client('update-visible', { scope, ...(query && { query }), ...change }, signal);
      if (result?.ok === true) {
        return { text: change.action === 'forget' ? 'Topic deleted. Future collection rules are unchanged.' : 'Memory change confirmed.' };
      }
    } catch { signal?.throwIfAborted(); }
    finally { dreams.length = 0; } // Even a lost acknowledgement may have committed.
    return { error: 'Memory change not confirmed.' };
  };
}

// One capability per fresh interactive message. A model-supplied revision alone is never proof of a read.
export function createMemoryPreferences(client, accessed) {
  let revision;
  let busy = false;
  let submitted = false;
  const validRevision = value => Number.isSafeInteger(value) && value >= 0;
  const validText = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') &&
    Array.from(value).length <= 1200 && !secret.test(value) && !client.hasCredential?.(value);
  return async (args, decision, signal) => {
    const { action, content } = args ?? {};
    const save = action === 'save';
    if (!['read', 'save', 'clear'].includes(decision?.access) || (save && decision.access === 'read')) {
      return { error: 'The current user message does not authorize this operation.' };
    }
    const allowed = save ? ['action', 'content', 'revision'] : ['action'];
    if ((!save && action !== 'read') || Object.keys(args).some(key => !allowed.includes(key))) {
      return { error: 'Invalid preference arguments.' };
    }
    if (busy || submitted) return { error: 'Wait for the read to finish. Only one submission is allowed per request.' };
    if (save) {
      if (!validRevision(revision) || args.revision !== revision) return { error: 'Read the current preferences first and use that revision.' };
      if (!validText(content)) return { error: 'Supply complete plain text up to 1200 Unicode code points without credentials.' };
      if ((decision.access === 'clear') !== (content.trim() === '')) return { error: 'Clearing all rules requires a separate explicit request.' };
      submitted = true;
    }
    busy = true;
    revision = undefined;
    accessed(decision, content);
    try {
      const result = await client('preferences', save ? { content: content.trim(), revision: args.revision } : {}, signal);
      if (validText(result?.content) && validRevision(result.revision) && (!save || result.content === content.trim())) {
        accessed(decision, result.content);
        if (!save) revision = result.revision;
        return { content: result.content, revision: result.revision };
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.status === 409) return { conflict: true, error: 'Preferences changed. Nothing saved; ask the user before retrying.' };
    } finally { busy = false; }
    return { unavailable: true, error: 'Could not verify the preferences. Do not claim a change was saved.' };
  };
}

export const dreamSection = 'fairy-ambient-dreams';
const prefix = 'Ambient Dream evidence: ';

// A snapshot is self-contained: the same version can be selected for different queries.
export function dreamSnapshot(dreams) {
  return dreams?.length ? prefix + JSON.stringify(dreams.map(({ id, version, text }) => ({ id, version, text }))) : '';
}

// Retire only our contribution before the runtime can compact or replay an old snapshot.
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
const command = /^\s*(?:git|npm|pnpm|yarn|curl|python3?|node)\s|^\s*(?:select|insert|update|delete)\s+\S.*\s(?:from|into|set)\s/i;
const code = /^\s*(?:(?:export\s+)?(?:const|let|var|function|def|class|import|package|interface|struct|return)\s+|from\s+\S+\s+import|#(?:!|include)|diff --git|@@|[+\-]{3}|\$ |(?:if|while|for)\s*\(|[\w.]+\s*:?=\s*[^=])|^\s*(?:[\w$.]+\([^)]*\)\s*;?\s*$|(?:console\.log|print|printf)\()|=>|[{}]|(?:^|\s)(?:const|let|var|function|def|class|import|export)\s+[\w*{]+/;
function evidenceText(client, value, excluded = []) {
  if (typeof value !== 'string' || value.includes('\0') || client?.hasCredential?.(value)) return '';
  // Short fragments may be ordinary words. Remove exact lines, not substrings of unrelated results.
  const short = new Set();
  for (const fragment of excluded) {
    if (!fragment) continue;
    if (fragment.length < 8) short.add(fragment.trim());
    else value = value.replaceAll(fragment, ' ');
  }
  const plain = value.split(/\[Artifacts the user attached to this message\]|Chat attachment handles:|Ambient Dream evidence:/, 1)[0]
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '')
    .replace(/<(think|thinking|analysis|reasoning|tool(?:[-_](?:call|result))?|system-reminder|system|developer|assistant|dream|fairy[-_]dream)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '')
    .replace(/`[^`]*(?:`|$)/g, '').split(/\r?\n/)
    .filter(line => !short.has(line.trim()) && !secret.test(line) && !code.test(line) && !command.test(line) && !line.includes('code:unit:'))
    .join('\n').trim();
  if (client?.hasCredential?.(plain)) return '';
  return Array.from(plain).slice(0, 65_536).join('').toWellFormed();
}

export function createDreamOutbox({ client, store, now, logger }) {
  if (!client) return;
  const control = new AbortController();
  const { signal } = control;
  let sending;

  async function send() {
    for (const entry of store.dueDreams(now())) {
      if (signal.aborted) return;
      if (!store.get(dreamQueue, entry.id)) continue; // owner deleted during an earlier delivery
      const { body, attempts } = entry;
      const accepted = await client('ingest', body, signal).then(reply => reply?.ok === true, () => false);
      if (signal.aborted || !store.get(dreamQueue, entry.id)) continue;
      if (accepted) store.remove(dreamQueue, entry.id);
      else {
        const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9));
        store.put(dreamQueue, { ...entry, attempts: attempts + 1, status: new Date(now() + delay).toISOString() }, body.scope);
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
      if (typeof input === 'string' && memoryControl(input) && !run.source && run.kind === 'message') return;
      const user = evidenceText(client, input);
      const assistant = evidenceText(client, output, excluded);
      if (!user && !assistant) return;
      const body = { scope: run.assistantId, eventId, threadId: run.id, at: now(), user, assistant };
      store.put(dreamQueue, { id: eventId, body, status: new Date(body.at).toISOString(), attempts: 0 }, body.scope);
      queueMicrotask(flush); // after the surrounding transaction; delivery never holds the run open
    } catch { logger.warn('Could not queue Ambient Dream evidence.'); }
  }

  return { record, flush, stop() { control.abort(); arm(); return sending; } };
}
