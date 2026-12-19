const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const mailId = value => typeof value === 'string' && /^[\w+=/-]{1,1024}$/.test(value);
const limit = (value, min, max) => Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : max;
const clip = (text, size) => typeof text === 'string' ? text.slice(0, size).toWellFormed() : '';

function visibleText(text) {
  if (typeof text !== 'string') return '';
  return text.split(/\[Artifacts the user attached to this message\]|Chat attachment handles:|Ambient Dream evidence:/, 1)[0]
    .replace(/<(think|thinking|reasoning|tool_call|tool_result|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '').trim();
}

// Keep recent turns even if the event shares no vocabulary with them. Reserve separate slots for older
// messages mentioning the same sender, conversation or subject, including languages without word spaces.
function historyOf(messages, owner, event) {
  if (!messages.length) return [];
  const data = event.data ?? {};
  const names = [event.resourceId, data.threadId, data.conversationId, data.spaceName, data.sender, data.from, data.subject]
    .filter(value => typeof value === 'string' && value.length > 1).map(value => value.toLowerCase());
  const terms = new Set();
  for (const value of [data.subject, data.from, data.text, data.preview]) {
    for (const { segment, isWordLike } of segmenter.segment(clip(value, 1024).toLowerCase())) {
      if (isWordLike && segment.length >= 2) terms.add(segment);
    }
  }
  const words = [...terms];
  const recent = [], related = [];
  for (const message of messages.slice(0, 200)) {
    if (!['assistant', 'user'].includes(message?.role) || message.pending || message.error ||
        (message.assistantId && message.assistantId !== owner)) continue;
    const text = visibleText(message.text);
    if (!text) continue;
    const entry = { role: message.role, at: message.createdAt, text: clip(text, 1000) };
    if (recent.length < 8) { recent.push(entry); continue; }
    const lower = text.toLowerCase();
    const named = names.find(name => lower.includes(name));
    const hits = words.filter(term => lower.includes(term));
    if (!named && !hits.length) continue;
    const start = Math.max(0, lower.indexOf(named ?? hits[0]) - 300);
    entry.text = clip(text.slice(start), 1000);
    related.push({ entry, score: (named ? 100 : 0) + hits.length, index: related.length });
  }
  return recent.concat(related.sort((a, b) => b.score - a.score).slice(0, 4)
    .sort((a, b) => a.index - b.index).map(item => item.entry));
}

// Connector stores event times at millisecond precision. Google Chat and Graph also return sub-millisecond
// timestamps; keep those digits when testing the event boundary.
function instant(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  const fraction = value.match(/\.(\d+)/)?.[1] ?? '';
  return BigInt(milliseconds) * 1_000_000n + BigInt(fraction.slice(3, 9).padEnd(6, '0'));
}

function eventTime(event, timestamp) {
  const value = timestamp ?? event.occurredAt;
  if (instant(value) === null || Date.parse(value) !== Date.parse(event.occurredAt)) return null;
  return /T\d\d:\d\d:\d\d/.test(value) ? value : new Date(value).toISOString();
}

// Cursors are bound to the entire original query (including its page size). Both APIs page toward older
// records. Bound walks with missing/duplicate records as well as repeated cursors.
async function* pages(read, action, input, context) {
  const seen = new Set();
  let cursor;
  for (let i = 0; i < 8; i++) {
    const page = await read(action, cursor ? { ...input, cursor } : input);
    if (!page) return;
    if (input.thread_id && page.threadId !== input.thread_id) break;
    yield page.messages;
    cursor = page.next_cursor;
    if (cursor == null) return;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  context.incomplete = true;
}

async function chatHistory(context, event, count, read) {
  const data = event.data ?? {};
  const conversation = data.conversationId ?? data.space;
  const before = eventTime(event, data.createdAt);
  const cutoff = instant(before);
  if (typeof conversation !== 'string' || !/^spaces\/[\w-]+$/.test(conversation) ||
      (data.space && data.space !== conversation) || (data.messageId && data.messageId !== event.resourceId) ||
      !event.resourceId.startsWith(conversation + '/messages/') || cutoff === null) {
    context.incomplete = true;
    return;
  }
  const found = new Map();
  const input = { conversation_id: conversation, before, limit: Math.min(count, 25) };
  for await (const items of pages(read, 'list_chat_messages', input, context)) {
    for (const item of items) {
      const time = instant(item?.createdAt);
      if (typeof item?.id !== 'string' || !item.id.startsWith(conversation + '/messages/') ||
          (item.conversationId ?? item.space) !== conversation || (item.space && item.space !== conversation) ||
          (item.messageId && item.messageId !== item.id) || typeof item.text !== 'string' || item.error || time === null) {
        context.incomplete = true;
        continue;
      }
      if (time >= cutoff || item.id === event.resourceId || found.has(item.id)) continue;
      found.set(item.id, { id: item.id, createdAt: item.createdAt, sender: clip(item.sender, 320),
        senderName: clip(item.senderName, 256), text: clip(item.text, 600),
        ...((item.nextBodyOffset != null || item.text.length > 600) && { truncated: true }) });
    }
    if (found.size >= count) break;
  }
  context.chat = [...found.values()].sort((a, b) => Number(instant(b.createdAt) - instant(a.createdAt))).slice(0, count);
}

async function mailThread(context, event, count, remaining, read) {
  const data = event.data ?? {};
  const current = event.resourceId;
  const received = eventTime(event, data.receivedDateTime);
  const cutoff = instant(received);
  let threadId = data.threadId;
  if (!mailId(current) || (threadId != null && !mailId(threadId)) || cutoff === null) {
    context.incomplete = true;
    return;
  }
  const found = new Map();
  function valid(item) {
    if (!mailId(item?.id) || !mailId(item.threadId) || (threadId && threadId !== item.threadId) || item.error ||
        typeof item.body !== 'string' || instant(item.receivedDateTime) === null) {
      context.incomplete = true;
      return false;
    }
    return !item.draftId && instant(item.receivedDateTime) <= cutoff;
  }
  async function message(id, offset) {
    const page = await read('read_mails', { message_ids: [id], body_offset: offset });
    const item = page?.messages[0];
    if (item?.id === id && valid(item)) return item;
    context.incomplete = true;
  }

  // Outlook notifications have no thread ID. Gmail already supplies one, so its first thread page can
  // usually give us the trigger as well. A failed read still leaves the event preview within the same budget.
  const lookup = !threadId || count === 1;
  if (lookup) {
    const item = await message(current, 0);
    if (item) { threadId = item.threadId; found.set(current, item); }
  }
  if (threadId && count > 1 && (found.get(current)?.body.length ?? 0) < remaining) {
    for await (const items of pages(read, 'read_mail_thread', { thread_id: threadId }, context)) {
      for (const item of items) if (valid(item) && !found.has(item.id)) found.set(item.id, item);
      const available = [...found.values()].reduce((size, item) => size + item.body.length, 0);
      if (found.has(current) && (found.size >= count || available >= remaining)) break;
    }
  }
  if (!found.has(current)) {
    const item = !lookup && await message(current, 0);
    found.set(current, item || { id: current, receivedDateTime: received, subject: data.subject, from: data.from,
      body: clip(data.body ?? data.preview, remaining), bodyFormat: 'snippet' });
  }

  // Both thread providers return newest pages first but oldest messages first *within* each page.
  const ordered = [...found.values()].sort((a, b) => Number(b.id === current) - Number(a.id === current) ||
    Number(instant(b.receivedDateTime) - instant(a.receivedDateTime)));
  context.thread = [];
  for (const item of ordered.slice(0, count)) {
    if (!remaining) break;
    let { body, nextBodyOffset } = item;
    while (body.length < remaining && nextBodyOffset != null) {
      if (!body.length || nextBodyOffset !== body.length) { context.incomplete = true; break; }
      const part = await message(item.id, nextBodyOffset);
      if (!part?.body) { context.incomplete = true; break; }
      body += part.body;
      nextBodyOffset = part.nextBodyOffset;
    }
    const truncated = body.length > remaining || nextBodyOffset != null || item.bodyFormat === 'snippet';
    body = clip(body, remaining);
    remaining -= body.length;
    context.thread.push({ id: item.id, receivedDateTime: item.receivedDateTime, from: clip(item.from, 320),
      subject: clip(item.subject, 512), body, ...(truncated && { truncated: true }) });
  }
}

export async function classificationContext({ assistant, run, source, messages = [], connector, signal }) {
  signal?.throwIfAborted();
  const { event } = run;
  if (run.assistantId && run.assistantId !== assistant.id) return { history: [], incomplete: true };
  const context = { history: historyOf(messages, assistant.id, event) };
  if (!['chat.message.created', 'mail.received'].includes(event.eventType)) return context;
  const chat = event.eventType === 'chat.message.created';
  if (!source?.id || source.id !== event.sourceId || source.readEnabled === false ||
      (source.status && source.status !== 'connected') || !event.resourceId || typeof event.resourceId !== 'string' ||
      (event.data?.id && event.data.id !== event.resourceId) || (chat
        ? source.kind !== 'chat' || source.provider !== 'google-chat'
        : source.kind !== 'mail' || !['gmail', 'outlook'].includes(source.provider ?? 'outlook'))) {
    return { ...context, incomplete: true };
  }
  // At most 8 list pages, a trigger lookup and 16 additional 2400-character body pages for 40000 characters.
  // Also cap malformed peers that return many tiny but advancing fragments.
  let requests = 0;
  async function read(action, input) {
    signal?.throwIfAborted();
    try {
      if (++requests <= 32) {
        const response = await connector('/internal/v1/actions', { sourceId: source.id, eventId: event.id, action, input }, signal);
        signal?.throwIfAborted();
        if (Array.isArray(response?.result?.messages)) return response.result;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
    }
    context.incomplete = true;
  }
  if (chat) {
    const count = limit(assistant.chatHistoryCount, 0, 30);
    if (count) await chatHistory(context, event, count, read);
  } else {
    await mailThread(context, event, limit(assistant.emailThreadCount, 1, 10), limit(assistant.emailCharacterLimit, 1, 40000), read);
  }
  return context;
}
