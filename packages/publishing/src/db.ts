// Storage access for the WS5a tables of C4 migration 0001 (confirmations, approvals, blocker_decisions,
// publish_actions, quota_ledger, privacy_watch). WS5a reads the WS1 tables (videos, cards, attempts, settings) and
// never writes them. The handle is the server's studio.db connection (node:sqlite DatabaseSync or any driver with
// the same synchronous prepare/run/get/all shape); only positional parameters are used.
import { randomBytes } from "node:crypto";

export type SqlValue = string | number | null;

export interface SqlStatement {
  run(...params: SqlValue[]): unknown;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

export interface SqlDb {
  prepare(sql: string): SqlStatement;
  exec(sql: string): void;
}

export function row<T>(db: SqlDb, sql: string, ...params: SqlValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function rows<T>(db: SqlDb, sql: string, ...params: SqlValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function run(db: SqlDb, sql: string, ...params: SqlValue[]): void {
  db.prepare(sql).run(...params);
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** ULID: 48-bit ms time + 80 random bits, Crockford base32 (26 chars). */
export function ulid(now: number = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(16);
  let tail = "";
  for (let i = 0; i < 16; i++) tail += CROCKFORD[(rand[i] ?? 0) % 32];
  return time + tail;
}

/** EntityId `<prefix>_<ULID>` (common.schema.json EntityId). */
export const newId = (prefix: string, now?: number) => `${prefix}_${ulid(now)}`;

/** RFC 3339 UTC with ms. Rows written in the same ms are ordered by rowid ("latest row wins" queries). */
export const isoNow = (now: number = Date.now()) => new Date(now).toISOString();

/** YouTube quota resets at midnight Pacific Time; quota_ledger.day is the Pacific date (YYYY-MM-DD). */
export function pacificDay(now: number = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

export function transaction<T>(db: SqlDb, fn: () => T): T {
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
