// CardContext.history (C8, change 014): the order history and blocker decisions the wrapup card reports. Built from
// orders, attempts (usage_json wait_ms) and blocker_decisions; the blocker of a decision (card, scope, rule) is
// found among the hard blockers any attempt of the video reported.
import type { CardHistory, CardName, HardBlocker } from "@studio/contracts";
import { attemptBlockers } from "./blockers.ts";
import { all, type Db } from "./db.ts";
import type { AttemptRow } from "./store.ts";

interface OrderRow {
  id: string;
  kind: "initial" | "reorder" | "selection" | "owner_edit";
  card: CardName | null;
  note: string | null;
  calls: number;
  created_at: string;
  finished_at: string | null;
}

export function cardHistory(db: Db, videoId: string): CardHistory {
  const attempts = all<AttemptRow>(db, "SELECT * FROM attempts WHERE video_id = ? ORDER BY started_at, id", videoId);
  const waits = new Map<string, number>();
  const blockers = new Map<string, { card: CardName; blocker: HardBlocker }>();
  for (const a of attempts) {
    const wait = (JSON.parse(a.usage_json) as { wait_ms?: number }).wait_ms ?? 0;
    waits.set(a.order_id, (waits.get(a.order_id) ?? 0) + wait);
    for (const b of attemptBlockers(a)) blockers.set(b.id, { card: a.card, blocker: b });
  }
  const orders = all<OrderRow>(db, "SELECT id, kind, card, note, calls, created_at, finished_at FROM orders WHERE video_id = ? ORDER BY created_at, id", videoId).map((o) => ({
    order_id: o.id,
    kind: o.kind === "initial" ? ("order" as const) : ("reorder" as const),
    card: o.kind === "reorder" ? o.card : null,
    note: o.note,
    started_at: o.created_at,
    finished_at: o.finished_at,
    calls: o.calls,
    wait_ms: waits.get(o.id) ?? 0,
  }));
  const decisions = all<{ blocker_id: string; decision: "yes" | "no"; note: string | null; created_at: string }>(
    db,
    "SELECT blocker_id, decision, note, created_at FROM blocker_decisions WHERE video_id = ? ORDER BY created_at, id",
    videoId,
  ).flatMap((d) => {
    const b = blockers.get(d.blocker_id);
    if (!b) return [];
    return [{ blocker_id: d.blocker_id, card: b.card, scope: b.blocker.scope, rule: b.blocker.rule, decision: d.decision, note: d.note, created_at: d.created_at }];
  });
  return { orders, decisions };
}
