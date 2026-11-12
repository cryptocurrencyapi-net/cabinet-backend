import Knex from 'knex';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { config, type DbConfig } from '../config.js';

export { migrate, pendingMigrations, SCHEMA_VERSION } from './migrate.js';

let db: Knex.Knex | null = null;

export function getDb(): Knex.Knex {
  if (!db) {
    db = createConnection(config.db);
  }
  return db;
}

export function createConnection(dbConfig: DbConfig): Knex.Knex {
  if (dbConfig.type === 'mysql') {
    return Knex.default({
      client: 'mysql2',
      connection: {
        host: dbConfig.host,
        port: dbConfig.port,
        database: dbConfig.name,
        user: dbConfig.user,
        password: dbConfig.pass,
      },
    });
  }

  // SQLite refuses to create the database when its directory is missing, and
  // the default path points at ./data — which is gitignored, so a fresh clone
  // has no such directory.
  mkdirSync(dirname(dbConfig.path), { recursive: true });

  return Knex.default({
    client: 'better-sqlite3',
    connection: { filename: dbConfig.path },
    useNullAsDefault: true,
  });
}

export async function closeDb(): Promise<void> {
  if (db) {
    await db.destroy();
    db = null;
  }
}
