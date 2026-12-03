import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `<prefix>_<ULID>` (C4 EntityId), e.g. ch_, rv_, snap_, mvs_, fld_, sug_, job_, diag_. */
export function newId(prefix: string, now: Date = new Date()): string {
  let time = now.getTime();
  let timePart = "";
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  const bytes = randomBytes(16);
  let randomPart = "";
  for (let i = 0; i < 16; i++) randomPart += CROCKFORD[(bytes[i] as number) % 32];
  return `${prefix}_${timePart}${randomPart}`;
}

/** RFC 3339 UTC with milliseconds. */
export function iso(date: Date): string {
  return date.toISOString();
}

/** Quota day: YouTube quotas reset at midnight Pacific Time (C4 quota_ledger.day, YYYY-MM-DD). */
export function pacificDay(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** YYYY-MM-DD in UTC (Analytics date range). */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function median(values: number[]): number {
  if (values.length === 0) throw new Error("median of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
