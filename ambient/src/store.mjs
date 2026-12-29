import { DatabaseSync } from 'node:sqlite';

// Do not replay pending pre-notebook 'dream' records into the new store.
export const dreamQueue = 'dream-notebook';

export function createStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS records (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      owner TEXT NOT NULL,
      status TEXT NOT NULL,
      data TEXT NOT NULL,
      UNIQUE(kind, id)
    );
    CREATE INDEX IF NOT EXISTS record_owner ON records(kind, owner, sequence);
    CREATE INDEX IF NOT EXISTS record_status ON records(kind, status, sequence);
  `);
  const read = db.prepare('SELECT data FROM records WHERE kind = ? AND id = ?');
  const list = db.prepare('SELECT data FROM records WHERE kind = ? AND owner = ? ORDER BY sequence DESC LIMIT ?');
  const all = db.prepare('SELECT data FROM records WHERE kind = ? ORDER BY sequence');
  const status = db.prepare('SELECT data FROM records WHERE kind = ? AND status = ? ORDER BY sequence');
  // Dream retries use the indexed status column for their next due time (UTC ISO), oldest first.
  const dueDreams = db.prepare("SELECT data FROM records WHERE kind = ? AND status <= ? ORDER BY status, sequence LIMIT 16");
  const nextDream = db.prepare("SELECT min(status) AS due FROM records WHERE kind = ?");
  const write = db.prepare(`
    INSERT INTO records (kind, id, owner, status, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (kind, id) DO UPDATE SET owner = excluded.owner, status = excluded.status, data = excluded.data
  `);
  const remove = db.prepare('DELETE FROM records WHERE kind = ? AND id = ?');
  const removeOwned = db.prepare('DELETE FROM records WHERE kind = ? AND owner = ?');
  const values = entries => entries.map(({data}) => JSON.parse(data));
  return {
    get: (kind, id) => JSON.parse(read.get(kind, id)?.data ?? 'null'),
    put(kind, record, owner = '') {
      write.run(kind, record.id, owner, record.status ?? '', JSON.stringify(record));
      return record;
    },
    list: (kind, owner, limit = 250) => values(list.all(kind, owner, limit)),
    all: kind => values(all.all(kind)),
    byStatus: (kind, state) => values(status.all(kind, state)),
    dueDreams: now => values(dueDreams.all(dreamQueue, new Date(now).toISOString())),
    nextDream: () => Date.parse(nextDream.get(dreamQueue).due),
    remove: (kind, id) => remove.run(kind, id),
    removeOwned: (kind, owner) => removeOwned.run(kind, owner),
    atomic(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
