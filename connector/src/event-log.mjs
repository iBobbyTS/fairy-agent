// Single Connector writer. The SQLite cursor is authoritative; notifications are only wake-ups.
export function createEventLog(store, eventsAfter) {
  const insert = store.db.prepare(`INSERT INTO events (id, account_id, kind, occurred_at, event_type, resource_id, data)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
  const waiting = new Set();
  let stopped = false;
  let insertedCursor;

  function append(id, accountId, kind, time, type, resourceId, data) {
    const result = insert.run(id, accountId, kind, time, type, resourceId, JSON.stringify(data));
    if (result.changes) insertedCursor = result.lastInsertRowid;
  }

  function commit(operation) {
    // The provider checkpoint and the events are committed synchronously together. A rollback or
    // duplicate event must not wake readers (even though SQLite may advance sqlite_sequence).
    insertedCursor = 0;
    const result = store.atomic(operation);
    for (const waiter of waiting) {
      if (insertedCursor > waiter.after) waiter.finish();
    }
    return result;
  }

  async function waitAfter(after, seconds, signal) {
    const page = eventsAfter(after);
    // A filtered page still advances the cursor. Do not block subsequent pages behind it.
    if (page.cursor > after || stopped || signal.aborted) return page;
    // No await between the read and registration: no synchronous commit can slip through.
    await new Promise(resolve => {
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        waiting.delete(waiter);
        resolve();
      }
      const waiter = { after, finish };
      const timer = setTimeout(finish, seconds * 1000);
      waiting.add(waiter);
      signal.addEventListener('abort', finish, { once: true });
    });
    if (!signal.aborted) return eventsAfter(after);
  }

  function stop() {
    stopped = true;
    for (const waiter of waiting) waiter.finish();
  }

  return { append, commit, waitAfter, stop };
}
