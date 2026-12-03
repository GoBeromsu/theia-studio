// Owner yes/no decisions on hard blockers (C4 blocker_decisions, C6, AC27). Open blockers are computed, never
// stored: the hard_blockers of each card's latest attempt minus those whose latest decision row for the same
// blocker_id and target sha256 is "yes". Decision rows are append-only (the migration's triggers abort UPDATE and
// DELETE); a changed decision is a new row and the latest row wins. machine_check blockers never get a row.
import { DECISION_ORDER_SQL, LATEST_DECISION_ORDER_SQL, type BlockerDecision, type BlockerDecisionValue, type BlockerView, type CardName, type CardOutput, type HardBlocker, type VideoId } from "@studio/contracts";
import { isoNow, newId, row, rows, run, type SqlDb } from "./db.ts";
import type { EventSink } from "./events.ts";

export interface CardBlocker {
  card: CardName;
  blocker: HardBlocker;
}

export type BlockerStatus = BlockerView["status"];

export interface OpenBlocker extends CardBlocker {
  status: Exclude<BlockerStatus, "yes">;
}

interface DecisionRow {
  id: string;
  blocker_id: string;
  video_id: string;
  decision: BlockerDecisionValue;
  note: string | null;
  sha256: string;
  created_at: string;
}

const toDecision = (r: DecisionRow): BlockerDecision => ({
  id: r.id,
  blocker_id: r.blocker_id,
  video_id: r.video_id,
  decision: r.decision,
  note: r.note,
  sha256: r.sha256,
  at: r.created_at,
});

/** card + output_json of each card's latest attempt (cards.current_attempt_id, else the newest attempt). */
export const LATEST_ATTEMPTS_SQL = `
  SELECT c.card AS card, c.state AS state, a.id AS attempt_id, a.output_json AS output_json, a.verdict_json AS verdict_json
  FROM cards c
  JOIN attempts a ON a.id = COALESCE(c.current_attempt_id,
    (SELECT a2.id FROM attempts a2 WHERE a2.card_id = c.id ORDER BY a2.started_at DESC, a2.rowid DESC LIMIT 1))
  WHERE c.video_id = ?`;

export interface LatestAttempt {
  card: CardName;
  state: string;
  attempt_id: string;
  output_json: string | null;
  verdict_json: string | null;
}

export function latestAttempts(db: SqlDb, videoId: VideoId): LatestAttempt[] {
  return rows<LatestAttempt>(db, LATEST_ATTEMPTS_SQL, videoId);
}

export class BlockerDecisions {
  readonly #db: SqlDb;
  readonly #events: EventSink;
  readonly #now: () => number;

  constructor(db: SqlDb, events: EventSink, now: () => number = Date.now) {
    this.#db = db;
    this.#events = events;
    this.#now = now;
  }

  /** Every hard blocker on the latest attempt of each card of the video. */
  current(videoId: VideoId): CardBlocker[] {
    const out: CardBlocker[] = [];
    for (const a of latestAttempts(this.#db, videoId)) {
      if (!a.output_json) continue;
      const output = JSON.parse(a.output_json) as CardOutput;
      for (const blocker of output.hard_blockers ?? []) out.push({ card: a.card, blocker });
    }
    return out;
  }

  /** Latest decision for (blocker_id, sha256), or null (the shared rule of @studio/contracts compareDecisions). */
  latest(blockerId: string, sha256: string): BlockerDecisionValue | null {
    const r = row<{ decision: BlockerDecisionValue }>(
      this.#db,
      `SELECT decision FROM blocker_decisions WHERE blocker_id = ? AND sha256 = ? ORDER BY ${LATEST_DECISION_ORDER_SQL} LIMIT 1`,
      blockerId,
      sha256,
    );
    return r?.decision ?? null;
  }

  status(b: HardBlocker): BlockerStatus {
    if (b.scope === "machine_check") return "machine_check";
    return this.latest(b.id, b.target.sha256) ?? "pending";
  }

  /** Open blockers (C4): pending, no, or machine_check. */
  open(videoId: VideoId): OpenBlocker[] {
    const out: OpenBlocker[] = [];
    for (const cb of this.current(videoId)) {
      const status = this.status(cb.blocker);
      if (status !== "yes") out.push({ ...cb, status });
    }
    return out;
  }

  /** All decision rows for a blocker, oldest first (approval bundle history, AC29). */
  history(blockerId: string): BlockerDecision[] {
    return rows<DecisionRow>(this.#db, `SELECT * FROM blocker_decisions WHERE blocker_id = ? ORDER BY ${DECISION_ORDER_SQL}`, blockerId).map(toDecision);
  }

  views(videoId: VideoId): BlockerView[] {
    return this.current(videoId).map(({ card, blocker }) => ({ blocker, card, status: this.status(blocker), decisions: this.history(blocker.id) }));
  }

  /** Finds a blocker by id on any video's latest attempts. */
  find(blockerId: string): (CardBlocker & { videoId: VideoId }) | null {
    const candidates = rows<{ video_id: VideoId }>(
      this.#db,
      `SELECT DISTINCT a.video_id AS video_id FROM attempts a WHERE a.output_json LIKE ?`,
      `%${blockerId}%`,
    );
    for (const { video_id } of candidates) {
      const hit = this.current(video_id).find((cb) => cb.blocker.id === blockerId);
      if (hit) return { ...hit, videoId: video_id };
    }
    return null;
  }

  /** Appends a decision bound to the blocker's target.sha256 and raises SSE blocker.decided. */
  decide(found: CardBlocker & { videoId: VideoId }, decision: BlockerDecisionValue, note: string | null): BlockerDecision {
    const { blocker, videoId } = found;
    if (blocker.scope === "machine_check") throw new Error("machine_check blockers take no decision");
    const now = this.#now();
    const r: DecisionRow = { id: newId("bd", now), blocker_id: blocker.id, video_id: videoId, decision, note, sha256: blocker.target.sha256, created_at: isoNow(now) };
    run(
      this.#db,
      "INSERT INTO blocker_decisions (id, blocker_id, video_id, decision, note, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      r.id,
      r.blocker_id,
      r.video_id,
      r.decision,
      r.note,
      r.sha256,
      r.created_at,
    );
    this.#events.emit({
      type: "blocker.decided",
      video_id: videoId,
      at: r.created_at,
      blocker_id: blocker.id,
      scope: blocker.scope,
      target: blocker.target,
      decision,
      ...(note !== null ? { note } : {}),
    });
    return toDecision(r);
  }
}
