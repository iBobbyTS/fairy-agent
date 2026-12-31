import { createHash } from 'node:crypto';
import { HttpError, id } from './interop.mjs';

// Messages on each side of a hit, and how far a side reaches until it holds a message of the user.
export const HIT_RADIUS = 4;
export const USER_REACH = 12;
const hitCharacters = 600;
const contextCharacters = 300;
const localClock = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
function minute(instant) {
  const at = Date.parse(instant);
  return Number.isFinite(at) ? localClock.format(at) : undefined;
}

const defaultLimit = 8;
const maxLimit = 20;

// One record of an Assistant conversation as the user sees it. A reply that is still being written, and a record
// with neither text nor a card, is left out and counted where it stood.
function entryOf(message) {
  if (message.pending || message.hidden || !['user', 'assistant'].includes(message.role)) return undefined;
  const text = typeof message.text === 'string' ? message.text : '';
  const card = message.artifacts?.length
    ? { kind: 'artifact', count: message.artifacts.length,
      ...(typeof message.artifacts[0].title === 'string' ? { title: message.artifacts[0].title } : {}) }
    : message.schedule ? { kind: 'scheduled_task', action: message.schedule.action, title: message.schedule.name } : undefined;
  if (!text && !card) return undefined;
  // Only the source label shown on a scheduled message belongs to the conversation.
  const { module, kind, taskId, taskName } = message.source ?? {};
  const source = message.source && { module, kind, taskId, taskName };
  return { id: message.id, role: message.role, at: message.createdAt, ...(text ? { text } : {}), ...(card ? { card } : {}),
    ...(message.kind ? { kind: message.kind } : {}), ...(message.error ? { error: true } : {}),
    ...(message.replyTo ? { reply_to: message.replyTo } : {}), ...(source ? { source } : {}) };
}

const clip = (text, limit) => text.length > limit ? text.slice(0, limit) + '…' : text;

// The matched passage with some of the text before and after it.
function excerpt(text, at) {
  const from = Math.max(0, at - 200);
  const to = Math.min(text.length, at + hitCharacters);
  return (from > 0 ? '…' : '') + text.slice(from, to) + (to < text.length ? '…' : '');
}

function matcher(query, regex, caseSensitive) {
  if (regex) {
    let pattern;
    try { pattern = new RegExp(query, caseSensitive ? '' : 'i'); }
    catch { throw new HttpError(400, 'Invalid message search expression.'); }
    const at = text => pattern.exec(text)?.index;
    return { at, test: text => at(text) !== undefined };
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  const fold = text => caseSensitive ? text : text.toLowerCase();
  return { at: text => fold(text).indexOf(needle), test: text => fold(text).includes(needle) };
}

function date(value, label) {
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  if (typeof value !== 'string' || !Number.isFinite(time)) throw new HttpError(400, 'Invalid ' + label + ' date.');
  return time;
}

// The hit and up to HIT_RADIUS messages on each side. A side reaches further, up to USER_REACH, until it includes
// a message of the user; the start or the end of the conversation ends it.
function windowOf(list, index) {
  let start = Math.max(0, index - HIT_RADIUS);
  let end = Math.min(list.length - 1, index + HIT_RADIUS);
  const userIn = (from, to) => list.slice(from, to).some(item => item.role === 'user');
  while (start > 0 && !userIn(start, index) && index - start < USER_REACH) start--;
  while (end < list.length - 1 && !userIn(index + 1, end + 1) && end - index < USER_REACH) end++;
  return [start, end];
}

export function createAmbientSearch({ assistants, messages }) {
  const references = new Map();

  // The visible messages of one conversation, oldest first, each at its place among the stored records.
  function conversation(owner) {
    const list = [];
    messages(owner).forEach((message, rawIndex) => { const entry = entryOf(message); if (entry) list.push({ ...entry, rawIndex }); });
    return list;
  }

  function reference(owner, message) {
    // Keep short refs stable while never rebinding a collision to a different conversation.
    const hash = createHash('sha256').update(JSON.stringify([owner, message])).digest('hex');
    for (let length = 8; length <= hash.length; length += 8) {
      const ref = 'A-' + hash.slice(0, length);
      const known = references.get(ref);
      if (!known || (known.assistant_id === owner && known.message_id === message)) return ref;
    }
    throw new HttpError(409, 'Ambiguous message reference.');
  }

  function hit(list, index, at, assistant, titleMatch = false, compact = false) {
    const entry = list[index];
    const [start, end] = compact ? [index, index] : windowOf(list, index);
    const context = [];
    let previousDay;
    let omitted = 0;
    for (let i = start; i <= end; i++) {
      const item = list[i];
      // Records the user does not see stand between two visible messages; the next one says how many.
      if (i > start) omitted += item.rawIndex - list[i - 1].rawIndex - 1;
      const time = minute(item.at);
      const day = time?.slice(0, 10);
      context.push({ role: item.role, at: day && day === previousDay ? time.slice(11) : time,
        ...(item.text !== undefined ? { text: i === index ? excerpt(item.text, at) : clip(item.text, contextCharacters) } : {}),
        ...(item.card ? { card: item.card } : {}), ...(item.kind ? { kind: item.kind } : {}), ...(item.error ? { error: true } : {}),
        ...(item.source ? { source: item.source } : {}), ...(item.reply_to ? { reply_to: item.reply_to } : {}),
        ...(i === index ? { hit: true } : {}), ...(omitted ? { omitted_before: omitted } : {}) });
      previousDay = day;
      omitted = 0;
    }
    return { ref: reference(assistant.id, entry.id),
      assistant_id: assistant.id, assistant_name: assistant.name, message_id: entry.id, role: entry.role, at: minute(entry.at),
      text: excerpt(entry.text, at), ...(titleMatch ? { title_match: true } : {}), context,
      ...(start === 0 ? { starts_conversation: true } : { omitted_before: start }),
      ...(end === list.length - 1 ? { ends_conversation: true } : { omitted_after: list.length - 1 - end }) };
  }

  // A ref locates a previously returned anchor; it never grants access or caches the text.
  function readExcerpt(args = {}) {
    const { before = 2, after = 2, cursor = 0 } = args;
    if (![before, after].every(n => Number.isInteger(n) && n >= 0 && n <= 10) ||
        !Number.isSafeInteger(cursor) || cursor < 0) {
      throw new HttpError(400, 'Use 0–10 adjacent messages and a valid cursor.');
    }
    const ref = args.ref === undefined ? undefined : references.get(args.ref);
    if (args.ref !== undefined && (!ref || (args.assistant_id !== undefined && ref.assistant_id !== args.assistant_id) ||
        (args.message_id !== undefined && ref.message_id !== args.message_id))) {
      throw new HttpError(404, 'Reference unavailable. Search again or pass the original IDs.');
    }
    const owner = id(ref?.assistant_id ?? args.assistant_id, 'Assistant');
    const assistant = assistants().find(item => item.id === owner);
    if (!assistant) throw new HttpError(404, 'Assistant not found.');
    const list = conversation(owner);
    const message = ref?.message_id ?? (args.message_id === undefined ? undefined : id(args.message_id, 'message'));
    const index = message === undefined ? list.length - 1 : list.findIndex(item => item.id === message);
    if (index < 0) throw new HttpError(404, 'Visible message not found.');
    const anchor = list[index];
    const rows = list.slice(Math.max(0, index - before), index + after + 1);
    const raw = rows.map(row => {
      const label = `${row.role} [${row.id}]${row === anchor ? ' (anchor)' : ''}`;
      return `${label}: ${row.text ?? ''}${row.card ? ' ' + JSON.stringify(row.card) : ''}`;
    }).join('\n\n');
    if (cursor > raw.length) throw new HttpError(400, 'Cursor outside this excerpt.');
    let end = Math.min(raw.length, cursor + 2400);
    if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1])) end--;
    const hit = { assistant_id: owner, assistant_name: assistant.name, message_id: anchor.id,
      role: anchor.role, at: minute(anchor.at), excerpt: raw.slice(cursor, end) };
    return { hits: [hit], ...(end < raw.length ? { next_cursor: end } : {}) };
  }

  // Every conversation of the user with the Ambient assistants, oldest first. A name of an Assistant that matches
  // returns its latest message, as a chat title does in Chat.
  function search(args = {}) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query || query.length > 180) throw new HttpError(400, 'Enter a message search of up to 180 characters.');
    const { test, at } = matcher(query, args.regex === true, args.case_sensitive === true);
    const limit = args.limit === undefined ? defaultLimit : args.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) throw new HttpError(400, 'Choose a limit of 1 to ' + maxLimit + '.');
    const { cursor = 0 } = args;
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new HttpError(400, 'Invalid search cursor.');
    const after = date(args.after, 'after');
    const before = date(args.before, 'before');
    const inRange = at => (after === undefined || Date.parse(at) >= after) && (before === undefined || Date.parse(at) < before);
    const wanted = args.assistant_id === undefined ? undefined : id(args.assistant_id, 'Assistant');
    const list = assistants();
    if (wanted && !list.some(item => item.id === wanted)) throw new HttpError(404, 'Assistant not found.');
    const hits = [];
    let total = 0, size = 0, full = false;
    // Count matches, but materialize windows only on the requested page. Leave room for
    // the envelope below the tool result limit, even with long, escaped context.
    function collect(entries, index, found, assistant, title = false) {
      if (total++ < cursor || full || hits.length >= limit) return;
      let item = hit(entries, index, found, assistant, title);
      size += JSON.stringify(item).length;
      if (size > 100_000) {
        full = true;
        if (hits.length) return;
        item = hit(entries, index, found, assistant, title, true);
      }
      hits.push(item);
      references.delete(item.ref);
      references.set(item.ref, { assistant_id: assistant.id, message_id: item.message_id });
      if (references.size > 4096) references.delete(references.keys().next().value);
    }
    for (const assistant of list) {
      if (wanted && assistant.id !== wanted) continue;
      const entries = conversation(assistant.id);
      entries.forEach((entry, index) => {
        if (entry.text === undefined || !inRange(entry.at)) return;
        const found = at(entry.text);
        if (found === undefined || found < 0) return;
        collect(entries, index, found, assistant);
      });
      if (test(assistant.name ?? '')) {
        for (let index = entries.length - 1; index >= 0; index--) {
          if (entries[index].text !== undefined && inRange(entries[index].at)) { collect(entries, index, 0, assistant, true); break; }
        }
      }
    }
    const next = cursor + hits.length;
    return { hits, ...(next < total ? { truncated: true, total, next_cursor: next } : {}) };
  }

  return { search, readExcerpt };
}
