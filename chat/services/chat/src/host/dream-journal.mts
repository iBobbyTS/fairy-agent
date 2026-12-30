import { createHash } from 'node:crypto';
import { localMinute } from './chat-references.mjs';
import { countTokens } from './dream-tokens.mjs';
import { DatabaseSync } from 'node:sqlite';
import { deadline } from './deadline.mjs';
import type { Delivery, DreamClient, DreamEvent } from './dream-client.mjs';
import { chatScope, type Thread, type ThreadStore } from './store.mjs';
import { hasCredential, isAnswerSummary, isSafeAnswer, isSummaryResult, memoryText, safeProse } from './memory-turn.mjs';

const fortnight = 14 * 86400_000;

type Excerpt = { title: string; messages: { text: string; at: string }[] };
const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

const recentGuide = 'Recent user messages from other chats in this group:\n';
const recentTarget = 4_000;
const recentLimit = 4_800;

// Price the complete serialized prefix. Token boundaries may span JSON punctuation.
function packRecent(chats: Map<string, Excerpt>) {
  const selected = new Map<string, Excerpt>();
  let result = '';
  for (const [id, { title, messages }] of chats) {
    const chat: Excerpt = { title, messages: [] };
    selected.set(id, chat);
    for (const message of messages) {
      const previous = chat.messages[0];
      const at = previous?.at ?? '';
      if (previous && at.slice(0, 10) === message.at.slice(0, 10)) previous.at = at.slice(11);
      chat.messages.unshift(message);
      const candidate = recentGuide + JSON.stringify(Object.fromEntries(selected));
      const used = countTokens(candidate);
      if (used > recentLimit) {
        chat.messages.shift();
        if (previous) previous.at = at;
        break;
      }
      result = candidate;
      if (used >= recentTarget) return result;
    }
    if (!chat.messages.length) selected.delete(id);
  }
  return result;
}

// Filter the already authorized, bounded snapshot, not the database. Match user
// text only and retain whole conversations so later qualifications stay attached.
function focusRecent(chats: Map<string, Excerpt>, question: string) {
  const query = normalize(question);
  // Open-ended recaps need the timeline itself, not just literal topic matches.
  if (/最近|近期|近几天|这几天|刚才|上一段对话|\b(recently|recent chats?|last conversation)\b/i.test(query)) return;
  const terms = new Set<string>();
  for (const { segment, isWordLike } of words.segment(query)) {
    if (isWordLike && segment.length >= 2 && !/^([0-9]+|什么|怎么|如何|哪些|之前|上次|当时|可以|一个|这个|那个|我的|the|and|what|how|that|this|you|my|for|was|did|can|with)$/.test(segment)) {
      terms.add(segment);
    }
  }
  const messages = [...chats].map(([id, chat]) => ({ id, text: chat.messages.map(m => normalize(m.text)).join('\n') }));
  const scores = new Map<string, number>();
  for (const term of terms) {
    const hits = [];
    for (const { id, text } of messages) {
      if (text.includes(term)) hits.push(id);
    }
    // Common words across many chats are weak evidence of a shared subject.
    for (const id of hits) scores.set(id, (scores.get(id) ?? 0) + 1 / hits.length);
  }
  const top = [...scores].filter(([, score]) => score >= .5).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const chosen = new Map(top);
  for (const id of chats.keys()) if (!chosen.has(id)) chats.delete(id);
}

// Only live events enter this database. Do not open old memory databases or scan session logs.
export function dreamJournal(path: string, store: ThreadStore, client?: Pick<DreamClient, 'deliver'>, now = Date.now) {
  const db = new DatabaseSync(path);
  // Keep the local 14-day window. The new notebook service must never drain the
  // old deliveries table or infer filing changes from pre-cutover origins.
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS recent (thread TEXT, branch TEXT, message INTEGER, at INTEGER, text TEXT, summary TEXT,
      PRIMARY KEY(thread, branch, message));
    CREATE INDEX IF NOT EXISTS recent_at ON recent(at);
    CREATE INDEX IF NOT EXISTS recent_branch ON recent(branch, message);
    CREATE TABLE IF NOT EXISTS topic_origins (thread TEXT PRIMARY KEY, scope TEXT);
    CREATE TABLE IF NOT EXISTS first_filings (thread TEXT PRIMARY KEY, after_seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS summary_deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT, body TEXT,
      attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0, waiting INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS summary_thread_order ON summary_deliveries(thread, seq);
  `);
  // Existing requests remain usable without reconstructing any earlier answers.
  if (!db.prepare('PRAGMA table_info(recent)').all().some(column => column.name === 'summary')) {
    db.exec('ALTER TABLE recent ADD COLUMN summary TEXT');
  }
  if (!db.prepare('PRAGMA table_info(recent)').all().some(column => column.name === 'answer_hash')) {
    db.exec('ALTER TABLE recent ADD COLUMN answer_hash TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS recent_answer ON recent(answer_hash) WHERE answer_hash IS NOT NULL');
  const byAnswer = db.prepare(`SELECT summary FROM recent WHERE answer_hash = ? AND at BETWEEN ? AND ?
    AND text != '' ORDER BY at DESC LIMIT 1`);
  const remember = db.prepare('INSERT OR REPLACE INTO topic_origins VALUES (?, ?)');
  const enqueue = db.prepare('INSERT INTO summary_deliveries(thread, body, waiting) VALUES (?, ?, ?)');
  const release = db.prepare(`UPDATE summary_deliveries SET waiting = 0,
    body = json_set(body, '$.data.assistant', ?) WHERE seq = ? AND waiting = 1`);
  // A later item with due = 0 is blocked by a deferred head and must not wake the worker.
  const head = `waiting = 0
    AND NOT EXISTS (SELECT 1 FROM first_filings WHERE thread = item.thread AND item.seq > after_seq)
    AND NOT EXISTS (SELECT 1 FROM summary_deliveries WHERE thread = item.thread AND seq < item.seq)`;
  const pending = db.prepare(`SELECT seq, body, attempts FROM summary_deliveries AS item WHERE due <= ? AND ${head} ORDER BY seq LIMIT 1`);
  const next = db.prepare(`SELECT min(due) AS due FROM summary_deliveries AS item WHERE ${head}`);
  const sent = db.prepare('DELETE FROM summary_deliveries WHERE seq = ?');
  const retry = db.prepare('UPDATE summary_deliveries SET attempts = attempts + 1, due = ? WHERE seq = ?');
  const expired = db.prepare('DELETE FROM recent WHERE at < ?');
  const record = db.prepare('INSERT OR IGNORE INTO recent(thread, branch, message, at, text) VALUES (?, ?, ?, ?, ?)');
  const unanswered = "WHERE thread = ? AND branch = ? AND message = ? AND at = ? AND text != '' AND summary IS NULL";
  const eligible = db.prepare(`SELECT 1 FROM recent ${unanswered}`);
  const attach = db.prepare(`UPDATE recent SET summary = ?, answer_hash = ? ${unanswered}`);
  // A text-free tombstone also blocks a pending turn/end from re-queuing its online update.
  const tombstone = db.prepare("INSERT OR REPLACE INTO recent(thread, branch, message, at, text) VALUES (?, ?, ?, ?, '')");
  const withdrawn = db.prepare("SELECT 1 FROM recent WHERE thread = ? AND branch = ? AND message = ? AND text = ''");
  const hideTitle = db.prepare("SELECT 1 FROM recent WHERE thread = ? AND text = '' LIMIT 1");
  const cancel = db.prepare(`DELETE FROM summary_deliveries WHERE thread = ? AND json_extract(body, '$.operation') = 'ingest'
    AND json_extract(body, '$.data.branchId') = ? AND json_extract(body, '$.data.messageId') = ?`);
  // Select conversations first, then a bounded suffix per conversation. Long chats cannot crowd out the rest.
  const recent = db.prepare(`WITH visible AS (
      SELECT thread, branch, message, at, text, summary, recent.rowid AS ordinal FROM json_each(?) AS active
        JOIN recent ON thread = json_extract(active.value, '$[0]') AND branch = json_extract(active.value, '$[1]')
          AND message < json_extract(active.value, '$[2]') WHERE at BETWEEN ? AND ? AND text != ''
    ), chats AS (SELECT thread, max(at) AS latest FROM visible GROUP BY thread ORDER BY latest DESC, thread LIMIT 40),
    ranked AS (SELECT visible.*, latest, row_number() OVER (PARTITION BY thread ORDER BY at DESC, ordinal DESC) AS rank
      FROM visible JOIN chats USING(thread))
    SELECT thread, branch, message, at, text, summary FROM ranked WHERE rank <= 6 OR (rank <= 10 AND at >= ?) ORDER BY latest DESC, thread, rank`);
  const controller = new AbortController();
  let job: Promise<void> | undefined;
  let started = false;
  const arm = deadline(() => void flush(), now);

  function transaction<T>(work: () => T) {
    // The first completed turn can enqueue several messages under one filing barrier.
    if (db.isTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function queue(delivery: Delivery, waiting = false) {
    return enqueue.run(delivery.data.threadId, JSON.stringify(delivery), Number(waiting)).lastInsertRowid;
  }
  // Preserve source order for each chat. A failed request must not starve other chats.
  async function drain() {
    while (client && !controller.signal.aborted) {
      const row = pending.get(now());
      if (!row) return;
      try {
        await client.deliver(JSON.parse(String(row.body)), controller.signal);
        sent.run(row.seq);
      } catch {
        if (controller.signal.aborted) return;
        retry.run(now() + Math.min(300_000, 1000 * 2 ** Number(row.attempts)), row.seq);
      }
    }
  }
  function flush(): Promise<void> {
    if (job) return job;
    arm();
    return job = Promise.resolve().then(drain).then(() => {
      job = undefined;
      if (!started) return;
      // Recheck after releasing the worker: a commit can land as drain returns.
      const due = next.get()?.due;
      if (typeof due === 'number') arm(due);
    }).catch(() => {
      job = undefined;
      console.warn('[agent-chat] Dream delivery deferred.');
      if (started) arm(now() + 2000);
    });
  }
  function changed(threadId: string, thread?: Thread) {
    transaction(() => {
      if (!thread) {
        db.prepare('DELETE FROM first_filings WHERE thread = ?').run(threadId);
        db.prepare('DELETE FROM recent WHERE thread = ?').run(threadId);
        db.prepare('DELETE FROM summary_deliveries WHERE thread = ?').run(threadId);
        if (db.prepare('DELETE FROM topic_origins WHERE thread = ?').run(threadId).changes || client) {
          queue({ operation: 'detach', data: { threadId } });
        }
      } else if (client || db.prepare('SELECT 1 FROM topic_origins WHERE thread = ?').get(threadId)) {
        const scope = chatScope(thread);
        remember.run(threadId, scope);
        db.prepare(`UPDATE summary_deliveries SET body = json_set(body, '$.data.scope', ?) WHERE thread = ? AND waiting = 1`)
          .run(scope, threadId);
        queue({ operation: 'move', data: { threadId, scope } });
      }
    });
    if (started) void flush();
  }

  // Session events are already durable when observed. Checkpoint the sanitized inputs, not
  // the model request. Keep delivery blocked independently of the optional answer summary.
  function captureFiling(threadId: string, capture: () => void) {
    return transaction(() => {
      const claim = db.prepare(`INSERT OR IGNORE INTO first_filings(thread, after_seq)
        SELECT ?, coalesce(max(seq), 0) FROM summary_deliveries`).run(threadId);
      capture();
      return claim.changes === 1;
    });
  }
  function finishFiling(threadId: string) {
    // A restart cannot safely repeat an in-flight model call. Keep a committed or manual
    // choice; only a still-pending thread falls back to a final unfiled placement.
    const thread = store.file(threadId) ?? store.get(threadId);
    if (!thread) return changed(threadId);
    transaction(() => {
      const scope = chatScope(thread);
      const routed = db.prepare(`UPDATE summary_deliveries SET body = json_set(body, '$.data.scope', ?)
        WHERE thread = ? AND seq > (SELECT after_seq FROM first_filings WHERE thread = ?)
          AND json_extract(body, '$.operation') = 'ingest'`).run(scope, threadId, threadId);
      if (routed.changes) remember.run(threadId, scope);
      db.prepare('DELETE FROM first_filings WHERE thread = ?').run(threadId);
    });
    if (started) void flush();
  }
  for (const row of db.prepare('SELECT thread FROM first_filings').all()) finishFiling(String(row.thread));
  // Repair the crash window between committing the thread index and scheduling move/detach.
  expired.run(now() - fortnight);
  for (const row of db.prepare('SELECT thread, scope FROM topic_origins UNION SELECT DISTINCT thread, NULL FROM recent WHERE thread NOT IN (SELECT thread FROM topic_origins)').all()) {
    const thread = store.get(String(row.thread));
    if (row.scope === null) {
      if (!thread) db.prepare('DELETE FROM recent WHERE thread = ?').run(row.thread);
    } else if (!thread || row.scope !== chatScope(thread)) changed(String(row.thread), thread);
  }
  // Restore routing first, then release questions whose optional summary was interrupted.
  db.exec('UPDATE summary_deliveries SET waiting = 0 WHERE waiting = 1');
  return {
    changed, flush, captureFiling, finishFiling,
    start() {
      if (client && !controller.signal.aborted) {
        started = true;
        void flush();
      }
    },
    async close() {
      started = false;
      arm();
      controller.abort();
      await job;
      db.close();
    },
    retract(sources: Pick<DreamEvent, 'threadId' | 'branchId' | 'messageId'>[]) {
      transaction(() => {
        for (const { threadId, branchId, messageId } of sources) {
          cancel.run(threadId, branchId, messageId);
          db.prepare(`UPDATE summary_deliveries SET body = json_remove(body, '$.data.conversationTitle')
            WHERE thread = ? AND json_extract(body, '$.data.conversationTitle') IS NOT NULL`).run(threadId);
          if (store.get(threadId)) tombstone.run(threadId, branchId, messageId, now());
        }
      });
      if (started) void flush();
    },
    ingest(event: DreamEvent, pendingAnswer?: string) {
      const waiting = pendingAnswer !== undefined;
      const thread = store.get(event.threadId);
      if (!client || !thread || !event.user || withdrawn.get(event.threadId, event.branchId, event.messageId)) return;
      const title = thread.title?.trim() ?? '';
      const conversationTitle = title && !hideTitle.get(thread.id) && !/[\u0000-\u001f\u007f]/.test(title) &&
        title.isWellFormed() && safeProse(title) === title ? Array.from(title).slice(0, 200).join('').trim() : undefined;
      const assistant = !waiting && isAnswerSummary(event.assistant) ? event.assistant : '';
      const scope = chatScope(thread);
      const seq = transaction(() => {
        remember.run(thread.id, scope);
        return queue({ operation: 'ingest', data: { ...event, conversationTitle, assistant, scope } }, waiting);
      });
      if (started) void flush();
      if (!waiting) return;
      // Never insert on completion: retract/delete may have removed this exact pending row.
      return (summary?: string) => {
        if (controller.signal.aborted) return;
        release.run(isSummaryResult(summary, pendingAnswer) ? memoryText(summary) : '', seq);
        if (started) void flush();
      };
    },
    user({ threadId, branchId, messageId, at, user }: DreamEvent) {
      if (!user) return;
      expired.run(now() - fortnight);
      const excerpt = user.length > 800 ? user.slice(0, 400) + '…' + user.slice(-399) : user;
      record.run(threadId, branchId, messageId, at, excerpt.toWellFormed());
    },
    canSummarize({ threadId, branchId, messageId, at }: DreamEvent, scheduled = false) {
      if (controller.signal.aborted || !store.get(threadId) || at < now() - fortnight) return false;
      return scheduled ? !!client && !withdrawn.get(threadId, branchId, messageId) : !!eligible.get(threadId, branchId, messageId, at);
    },
    summaryFor(answerHash: string) {
      const end = now();
      const text = byAnswer.get(answerHash, end - fortnight, end)?.summary;
      return isSafeAnswer(text) ? text : undefined;
    },
    summary({ threadId, branchId, messageId, at, assistant }: DreamEvent, text: string) {
      if (!isSummaryResult(text, assistant)) return;
      // Never insert: deletion, expiry or retraction while a request was in flight wins.
      const digest = createHash('sha256').update(assistant).digest('hex');
      attach.run(text, digest, threadId, branchId, messageId, at);
    },
    recent(current: Thread, query?: string, scope = chatScope(current)) {
      const active: [string, string, number][] = [];
      for (const thread of store.threads) {
        if (thread.id === current.id || thread.archived || thread.membership?.source === 'pending' || chatScope(thread) !== scope) continue;
        // An edit inherits only the prefix preceding its branch point, not the abandoned suffix.
        let branch = store.defaultBranch(thread);
        let through = Number.MAX_SAFE_INTEGER;
        const seen = new Set<string>();
        while (branch && !seen.has(branch.id)) {
          seen.add(branch.id);
          active.push([thread.id, branch.id, through]);
          through = Math.min(through, branch.throughVersion ?? 0);
          const parent = branch.parentId;
          if (!parent || !through) break;
          const ancestor = thread.branches.find(item => item.id === parent);
          if (!ancestor) break;
          branch = ancestor;
        }
      }
      const end = now();
      const rows = recent.all(JSON.stringify(active), end - fortnight, end, Math.floor(end / 86400_000) * 86400_000);
      if (!rows.length) return '';
      const chats = new Map<string, Excerpt>();
      for (const { thread, summary, ...message } of rows) {
        // Recheck older journal rows written before the current credential filters.
        if (hasCredential(String(message.text))) continue;
        if (isSafeAnswer(summary)) message.answerSummary = summary;
        const id = String(thread);
        let chat = chats.get(id);
        if (!chat) {
          const title = hideTitle.get(id) ? '' : memoryText(store.get(id)?.title ?? '').slice(0, 120);
          chat = { title, messages: [] };
          chats.set(id, chat);
        }
        chat.messages.push({ ...message, at: localMinute(Number(message.at)), text: String(message.text) });
      }
      if (query) focusRecent(chats, query);
      return packRecent(chats);
    },
  };
}
export type DreamJournal = ReturnType<typeof dreamJournal>;
