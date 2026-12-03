// C4 storage: SQLite (WAL) through node:sqlite, migrated with every contract migration (contracts/db/migrations).
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type Db = DatabaseSync;

const require = createRequire(import.meta.url);

const MIGRATIONS_DIR = dirname(require.resolve("@studio/contracts/db/migrations/0001_init.sql"));

/** Contract migrations in apply order (NNNN_<name>.sql). PRAGMA user_version tracks the applied count. */
export const MIGRATIONS: readonly string[] = readdirSync(MIGRATIONS_DIR).filter((f) => /^[0-9]{4}_.+\.sql$/.test(f)).sort();

function migrationSql(name: string): string {
  return readFileSync(join(MIGRATIONS_DIR, name), "utf8");
}

export function migrate(db: Db): void {
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let i = user_version; i < MIGRATIONS.length; i++) db.exec(migrationSql(MIGRATIONS[i]!));
}

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

/** Runs fn inside BEGIN IMMEDIATE ... COMMIT; inside an open transaction it just runs fn. */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function all<T>(db: Db, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function get<T>(db: Db, sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function run(db: Db, sql: string, ...params: SQLInputValue[]): void {
  db.prepare(sql).run(...params);
}

export const nowIso = (ms: number): string => new Date(ms).toISOString();
