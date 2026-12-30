import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

function initialize(db) {
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('outlook', 'gmail', 'google-chat')),
      graph_id TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      email TEXT NOT NULL,
      credential TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      connected_at INTEGER NOT NULL,
      allow_mail_read INTEGER NOT NULL DEFAULT 1,
      allow_gmail_draft INTEGER NOT NULL DEFAULT 0,
      allow_outlook_draft INTEGER NOT NULL DEFAULT 1,
      allow_reply INTEGER NOT NULL DEFAULT 0,
      allow_calendar_read INTEGER NOT NULL DEFAULT 1,
      allow_calendar_write INTEGER NOT NULL DEFAULT 0,
      chat_permissions TEXT NOT NULL DEFAULT '{}',
      poll_minutes INTEGER NOT NULL DEFAULT 1,
      calendar_poll_minutes INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'connected'
    );
    CREATE TABLE google_oauth_attempts (
      state TEXT PRIMARY KEY,
      verifier TEXT NOT NULL,
      provider TEXT NOT NULL,
      account_id TEXT,
      anchor_id TEXT,
      generation INTEGER,
      write_access INTEGER NOT NULL,
      consumer TEXT NOT NULL CHECK (consumer IN ('ambient', 'chat')),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE google_sync (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      checkpoint TEXT,
      next_poll INTEGER NOT NULL,
      last_sync INTEGER,
      error TEXT
    );
    CREATE TABLE google_chat_spaces (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      type TEXT NOT NULL,
      synced_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, name)
    );
    CREATE TABLE oauth_attempts (
      state TEXT PRIMARY KEY,
      verifier TEXT NOT NULL,
      account_id TEXT,
      calendar_write INTEGER NOT NULL DEFAULT 0,
      consumer TEXT NOT NULL CHECK (consumer IN ('ambient', 'chat')),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE source_sync (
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
    CREATE TABLE calendar_items (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      revision TEXT NOT NULL,
      data TEXT NOT NULL,
      snapshot INTEGER NOT NULL,
      PRIMARY KEY (account_id, id)
    );
    CREATE TABLE events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX events_lookup ON events(account_id, kind, resource_id);
    CREATE TABLE actions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,
      result TEXT
    );
    CREATE TABLE draft_sends (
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
    );
    COMMIT;
  `);
}

// Compare SQLite’s stored DDL, including indexes and constraints, before opening an existing file for writes.
function schema(path) {
  const db = new DatabaseSync(path, { readOnly: path !== ':memory:' });
  try {
    if (path === ':memory:') initialize(db);
    return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
  } finally {
    db.close();
  }
}

export function openStore(path, encryptionKey) {
  const key = Buffer.from(encryptionKey, 'base64');
  if (key.length !== 32) throw new Error('CONNECTOR_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  const existing = path !== ':memory:' && statSync(path, { throwIfNoEntry: false })?.size;
  if (existing && !isDeepStrictEqual(schema(path), schema(':memory:'))) {
    throw new Error('CONNECTOR_DB_PATH must name a new or current Connector database');
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    if (!existing) initialize(db);
    db.exec('PRAGMA journal_mode = WAL');
  } catch (error) {
    db.close();
    throw error;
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
