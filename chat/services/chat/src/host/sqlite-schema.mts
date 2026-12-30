import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

function schema(db: DatabaseSync) {
  return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_stat*' ORDER BY type, name`).all();
}

// Only a new database may acquire a schema. Compare SQLite’s stored DDL, including
// indexes and constraints, before changing journal mode or invalidating any cache.
export function initializeSchema(db: DatabaseSync, ddl: string, userVersion = 0) {
  if (db.prepare('PRAGMA page_count').get()?.page_count === 0) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(ddl);
      if (userVersion) db.exec(`PRAGMA user_version = ${userVersion}`);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } else {
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(ddl);
      if (db.prepare('PRAGMA user_version').get()?.user_version !== userVersion ||
          !isDeepStrictEqual(schema(db), schema(reference))) {
        throw new Error('Invalid Chat database schema.');
      }
    } finally {
      reference.close();
    }
  }
  db.exec('PRAGMA journal_mode = WAL');
}
