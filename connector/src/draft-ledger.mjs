import { ConnectorError, ProviderError } from './graph.mjs';

export function createDraftLedger(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS draft_sends (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    draft_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    version TEXT,
    state TEXT NOT NULL,
    marker TEXT,
    message_id TEXT,
    thread_id TEXT,
    PRIMARY KEY (account_id, draft_id),
    UNIQUE (account_id, request_id)
  )`);
  const find = db.prepare('SELECT * FROM draft_sends WHERE account_id = ? AND draft_id = ?');
  const findRequest = db.prepare('SELECT * FROM draft_sends WHERE account_id = ? AND request_id = ?');
  const claim = db.prepare(`INSERT INTO draft_sends (account_id, draft_id, request_id, version, state, marker, thread_id)
    VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(account_id, draft_id) DO UPDATE SET request_id = excluded.request_id,
    version = excluded.version, state = 'pending', marker = excluded.marker, message_id = NULL, thread_id = excluded.thread_id
    WHERE state = 'failed'`);
  const save = db.prepare(`UPDATE draft_sends SET state = ?, message_id = ?, thread_id = coalesce(?, thread_id)
    WHERE account_id = ? AND draft_id = ? AND request_id = ? AND state <> 'sent'`);
  const queues = new Map();

  const receipt = row => ({ status: row.state, id: row.message_id ?? undefined, threadId: row.thread_id ?? undefined });

  async function locked(account, id, task) {
    const key = JSON.stringify([account, id]);
    const prior = queues.get(key) ?? Promise.resolve();
    const pending = prior.catch(() => {}).then(task);
    queues.set(key, pending);
    try { return await pending; }
    finally { if (queues.get(key) === pending) queues.delete(key); }
  }

  function editable(account, id) {
    const row = find.get(account, id);
    if (row && row.state !== 'failed') throw new ConnectorError(409, 'This draft is already sent or its sending status is being confirmed');
  }

  async function status(account, id, confirm) {
    const row = find.get(account, id);
    if (!row || row.state === 'failed') return;
    if (row.state !== 'sent' && row.marker) {
      let sent;
      try { sent = await confirm(row.marker); }
      catch { return receipt(row); }
      if (sent?.id) {
        save.run('sent', sent.id, sent.threadId ?? null, account, id, row.request_id);
        return receipt(find.get(account, id));
      }
    }
    return receipt(row);
  }

  async function send(account, id, requestId, version, prepare) {
    if (typeof requestId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(requestId)) throw new ConnectorError(400, 'Invalid send request ID');
    return locked(account, id, async () => {
      const repeated = findRequest.get(account, requestId);
      if (repeated && (repeated.draft_id !== id || repeated.version !== (version ?? null))) {
        throw new ConnectorError(409, 'This send request ID was already used');
      }
      if (repeated?.state === 'failed') throw new ConnectorError(409, 'The provider rejected the recorded request');
      const previous = find.get(account, id);
      if (previous && previous.state !== 'failed') return receipt(previous);
      const { marker, threadId, invoke } = await prepare();
      const collision = findRequest.get(account, requestId);
      if (collision && collision.draft_id !== id) {
        throw new ConnectorError(409, 'This send request ID was already used');
      }
      if (!claim.run(account, id, requestId, version ?? null, marker ?? null, threadId ?? null).changes) {
        return receipt(find.get(account, id));
      }
      try {
        const result = await invoke();
        save.run(result.status, result.id ?? null, result.threadId ?? null, account, id, requestId);
      } catch (error) {
        const rejected = error instanceof ConnectorError && error.status < 500 ||
          error instanceof ProviderError && error.status < 500 && error.status !== 408;
        if (rejected) {
          save.run('failed', null, null, account, id, requestId);
          throw error;
        }
      }
      return receipt(find.get(account, id));
    });
  }

  return { locked, editable, status, send };
}
