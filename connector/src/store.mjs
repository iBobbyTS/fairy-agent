import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openStore(path, encryptionKey) {
  const key = Buffer.from(encryptionKey, 'base64');
  if (key.length !== 32) throw new Error('CONNECTOR_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      graph_id TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      email TEXT NOT NULL,
      credential TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      connected_at INTEGER NOT NULL,
      allow_reply INTEGER NOT NULL DEFAULT 0,
      poll_minutes INTEGER NOT NULL DEFAULT 1,
      calendar_poll_minutes INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'connected'
    );
    CREATE TABLE IF NOT EXISTS google_oauth_attempts (
      state TEXT PRIMARY KEY,
      verifier TEXT NOT NULL,
      provider TEXT NOT NULL,
      account_id TEXT,
      generation INTEGER,
      write_access INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_sync (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      checkpoint TEXT,
      next_poll INTEGER NOT NULL,
      last_sync INTEGER,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS google_chat_spaces (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      type TEXT NOT NULL,
      synced_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, name)
    );
    CREATE TABLE IF NOT EXISTS oauth_attempts (
      state TEXT PRIMARY KEY,
      verifier TEXT NOT NULL,
      account_id TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS source_sync (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('mail', 'calendar')),
      link TEXT,
      initializing INTEGER NOT NULL,
      range_start INTEGER,
      range_end INTEGER,
      snapshot INTEGER NOT NULL DEFAULT 0,
      next_poll INTEGER NOT NULL,
      last_sync INTEGER,
      error TEXT,
      PRIMARY KEY (account_id, kind)
    );
    CREATE TABLE IF NOT EXISTS calendar_items (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      revision TEXT NOT NULL,
      data TEXT NOT NULL,
      snapshot INTEGER NOT NULL,
      PRIMARY KEY (account_id, id)
    );
    CREATE TABLE IF NOT EXISTS events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_lookup ON events(account_id, kind, resource_id);
    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,
      result TEXT
    );
  `);

  for (const [table, column, defaultValue] of [
    ['accounts', 'allow_mail_read', 1],
    ['accounts', 'allow_gmail_draft', 0],
    ['accounts', 'allow_outlook_draft', 1],
    ['accounts', 'allow_calendar_read', 1],
    ['accounts', 'allow_calendar_write', 0],
    ['oauth_attempts', 'calendar_write', 0],
  ]) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(entry => entry.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${defaultValue}`);
    }
  }

  if (!db.prepare('PRAGMA table_info(google_oauth_attempts)').all().some(entry => entry.name === 'anchor_id')) {
    db.exec('ALTER TABLE google_oauth_attempts ADD COLUMN anchor_id TEXT');
  }

  if (!db.prepare('PRAGMA table_info(accounts)').all().some(entry => entry.name === 'chat_permissions')) {
    db.exec("ALTER TABLE accounts ADD COLUMN chat_permissions TEXT NOT NULL DEFAULT '{}'");
  }
  for (const table of ['oauth_attempts', 'google_oauth_attempts']) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(entry => entry.name === 'consumer')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN consumer TEXT NOT NULL DEFAULT 'ambient'`);
    }
  }

  if (!db.prepare('PRAGMA table_info(accounts)').all().some(entry => entry.name === 'provider')) {
    db.exec("ALTER TABLE accounts ADD COLUMN provider TEXT NOT NULL DEFAULT 'outlook'");
  }

  // Legacy Outlook used one interval for both sources. Preserve even an explicit five.
  if (!db.prepare('PRAGMA table_info(accounts)').all().some(entry => entry.name === 'calendar_poll_minutes')) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE accounts ADD COLUMN calendar_poll_minutes INTEGER NOT NULL DEFAULT 5;
      UPDATE accounts SET calendar_poll_minutes = poll_minutes WHERE provider = 'outlook';
      COMMIT;`);
  }

  return {
    db,
    atomic(operation) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = operation();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    encrypt(value, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(context));
      const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(value, context) {
      const data = Buffer.from(value, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(context));
      cipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
    },
  };
}
