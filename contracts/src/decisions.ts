// The one "latest decision" rule of blocker_decisions (C4): rows are append-only and the latest row per (blocker_id,
// target sha256) counts. Latest = greatest created_at; rows with the same created_at (same millisecond) are ordered
// by insertion (SQLite rowid), so the row written last wins. The engine (open blockers, owner_decided,
// CardContext.decisions) and the publishing guard (blocker status, approval) both use it, so they agree on a
// same-millisecond yes/no.

/** ORDER BY clause, oldest first. */
export const DECISION_ORDER_SQL = "created_at ASC, rowid ASC";
/** ORDER BY clause, latest first. */
export const LATEST_DECISION_ORDER_SQL = "created_at DESC, rowid DESC";

/** The columns the rule reads; select `rowid` with the row. */
export interface DecisionOrderKey {
  created_at: string;
  rowid: number | bigint;
}

/** Oldest first: negative when `a` was decided before `b`. */
export function compareDecisions(a: DecisionOrderKey, b: DecisionOrderKey): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return Number(BigInt(a.rowid) - BigInt(b.rowid));
}
