import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function SessionId(id) {
  if (typeof id !== 'string' || !id.trim() || id.includes('\0')) throw new TypeError('Invalid session ID');
  return id;
}

export function SessionLogOffset(offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('Invalid session offset');
  return offset;
}

const messages = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result']);

// Snapshots share immutable records, never the mutable objects submitted by the caller.
function frozen(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

function record(seq, type, data, { surfaceOp, sourceEventSeqs } = {}) {
  const event = { seq, time: Date.now(), type, data };
  if (messages.has(type)) {
    if (surfaceOp && !['append', 'replace'].includes(surfaceOp.op)) throw new Error('Invalid surface operation');
    event.surfaceOp = surfaceOp?.op === 'replace' ? surfaceOp : 'append';
    if (sourceEventSeqs) event.sourceEventSeqs = sourceEventSeqs;
  } else if (surfaceOp) throw new Error('Only messages can change the surface');
  return event;
}

// A cut may fall between announcing calls and recording their results. Close the
// protocol, not the tools: even a call without a result may already have run.
function finishOpenWork(events, kind) {
  let turn, step, compactionId;
  const pending = new Map();
  for (const { type, data } of events) {
    if (type === 'compaction/start') compactionId = data.compactionId;
    if (type === 'compaction/end') compactionId = undefined;
    if (type === 'turn/start') {
      turn = data.turn;
      pending.clear();
    }
    if (type === 'step/start') step = data.step;
    if (type === 'step/end') step = undefined;
    if (type === 'assistant/message') {
      for (const block of data.message.content) if (block.type === 'tool-call') pending.set(block.id, block.name);
    }
    if (type === 'tool/call') pending.set(data.callId, data.name);
    if (type === 'tool/result') pending.delete(data.message.toolCallId ?? data.message.source.callId);
    if (type === 'turn/end') turn = step = undefined;
  }
  const tail = [];
  const add = (type, data) => tail.push(record(events.length + tail.length, type, data));
  if (compactionId) add('compaction/end', { compactionId, reason: { kind } });
  for (const [callId, name] of pending) {
    add('tool/result', { turn, step, message: { role: 'tool', source: { kind: 'tool', callId, name }, toolCallId: callId, name,
      content: [{ type: 'text', text: 'Tool result unavailable after interruption. The action may already have run.' }],
      isError: true } });
  }
  if (step) add('step/end', { turn, step });
  if (turn) add('turn/end', { turn, reason: { kind } });
  return tail;
}

export function buildForkSeed(events, boundary) {
  if (SessionLogOffset(boundary) >= events.length) throw new RangeError('Fork outside session');
  const seed = events.slice(0, boundary + 1);
  if (seed.some((event, index) => event.seq !== index)) throw new Error('Non-contiguous session prefix');
  seed.push(record(seed.length, 'session/fork', { boundary }));
  return seed.concat(finishOpenWork(seed, 'forked'));
}

export class Session {
  #events = [];
  #nodes = [];
  #commit;
  #onEvent;

  constructor(header, seed = [], commit, onEvent) {
    this.header = frozen(JSON.parse(JSON.stringify(header)));
    this.id = SessionId(this.header.id);
    this.#commit = commit;
    this.#onEvent = onEvent;
    for (const event of seed) this.#accept(event, false);
  }

  get seq() { return this.#events.length; }
  get surface() { return { nodes: this.#nodes.slice() }; }
  eventAt(seq) { return this.#events[seq]; }
  snapshotEvents() { return this.#events.slice(); }

  append(type, data, options) {
    return this.#accept(record(this.seq, type, data, options), true);
  }

  #accept(input, live) {
    const json = JSON.stringify(input);
    const event = frozen(JSON.parse(json));
    const { seq, type, data, surfaceOp, sourceEventSeqs } = event;
    if (seq !== this.seq || !type || !data || !Number.isFinite(event.time)) throw new Error('Invalid session event');
    let index = this.#nodes.length, count = 0;
    if (surfaceOp && surfaceOp !== 'append') {
      index = this.#nodes.indexOf(surfaceOp.startSeq);
      count = this.#nodes.indexOf(surfaceOp.endSeq) - index + 1;
      // After replacement, visible order need not match chronological sequence order.
      if (!messages.has(type) || surfaceOp.op !== 'replace' || index < 0 || count < 1 ||
          (sourceEventSeqs && (sourceEventSeqs.length !== count ||
            sourceEventSeqs.some((source, i) => source !== this.#nodes[index + i])))) {
        throw new Error('Invalid or stale surface replacement');
      }
    }
    if (live) this.#commit?.(this, seq, json);
    this.#events.push(event);
    if (messages.has(type)) this.#nodes.splice(index, count, seq);
    if (live) this.#onEvent?.(this, event);
    return event;
  }

  deriveMessages() {
    return this.#nodes.map(seq => {
      const { type, data } = this.#events[seq];
      return type === 'user/message' ? data : data.message;
    });
  }

  requestHeader() {
    return this.#events.findLast(event => event.type === 'step/start' && event.data.config)?.data;
  }

  toolHistory() {
    const names = new Map();
    for (const message of this.deriveMessages()) {
      if (message.role !== 'assistant') continue;
      for (const block of message.content) if (block.type === 'tool-call') names.set(block.id, block.name);
    }
    return names;
  }
}

export function createSessions(home, onEvent) {
  const directory = home && join(home, 'runtime');
  if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(directory ? join(directory, 'sessions.sqlite') : ':memory:', { timeout: 5000 });
  const active = new Map();
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, header TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL, event TEXT NOT NULL,
      PRIMARY KEY (id, seq)
    ) WITHOUT ROWID;
  `);
  const headerFor = db.prepare('SELECT header FROM sessions WHERE id = ?');
  const eventsFor = db.prepare('SELECT event FROM events WHERE id = ? ORDER BY seq');
  const insert = db.prepare('INSERT INTO events (id, seq, event) VALUES (?, ?, ?)');

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function load(id) {
    const row = headerFor.get(SessionId(id));
    if (!row) throw new Error('Session not found');
    return { header: JSON.parse(row.header), events: eventsFor.all(id).map(row => JSON.parse(row.event)) };
  }

  function requireActive(session) {
    if (active.get(session.id) !== session) throw new Error('Session is no longer active');
  }

  function commit(session, seq, json) {
    requireActive(session);
    if (!session.header.ephemeral) insert.run(session.id, seq, json);
  }

  function create({ sessionId = randomUUID(), meta = {}, seed = [], parentSource, inheritedEventCount = parentSource?.endSeq ?? 0 } = {}) {
    const id = SessionId(sessionId);
    if (active.has(id) || headerFor.get(id)) throw new Error('Session already exists');
    const parentSession = meta.parentSession ?? parentSource?.sessionId;
    if (SessionLogOffset(inheritedEventCount) > seed.length || parentSession === id || (parentSource &&
        (parentSource.endSeq !== inheritedEventCount || SessionId(parentSource.sessionId) !== parentSession))) {
      throw new Error('Invalid session inheritance');
    }
    const header = { ...meta, id, createdAt: Date.now(), inheritedEventCount, parentSession, parentSource };
    const session = new Session(header, seed, commit, onEvent);
    if (!header.ephemeral) transaction(() => {
      db.prepare('INSERT INTO sessions (id, header) VALUES (?, ?)').run(id, JSON.stringify(session.header));
      for (const event of session.snapshotEvents()) insert.run(id, event.seq, JSON.stringify(event));
    });
    active.set(id, session);
    return session;
  }

  function resume(id) {
    if (active.has(id)) return active.get(id);
    const session = transaction(() => {
      const { header, events } = load(id);
      const tail = finishOpenWork(events, 'interrupted');
      const restored = new Session(header, events.concat(tail), commit, onEvent);
      for (const event of tail) insert.run(id, event.seq, JSON.stringify(event));
      return restored;
    });
    active.set(id, session);
    return session;
  }

  async function observeSession(id, { signal } = {}) {
    signal?.throwIfAborted();
    const session = active.get(id);
    const { header, events } = session ? { header: session.header, events: session.snapshotEvents() } : load(id);
    return { header, events, cursor: events.length - 1, [Symbol.dispose]() { this.events = []; } };
  }

  async function listSessions(signal) {
    signal?.throwIfAborted();
    return db.prepare('SELECT header FROM sessions ORDER BY rowid').all().map(row => ({ header: JSON.parse(row.header) }));
  }

  return {
    create, resume, get: id => active.get(id), observeSession, listSessions,
    // Appends commit synchronously before publishing the event. No buffered writes survive this barrier.
    async flush(session) { requireActive(session); },
    release(session) { if (active.get(session.id) === session) active.delete(session.id); },
    close() {
      active.clear();
      if (db.isOpen) db.close();
    },
  };
}
