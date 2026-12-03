// Row shapes and queries for the C4 tables WS1 writes (videos, orders, cards, card_edges, attempts, draft_gate,
// selections, owner_edits, candidates, owner_defaults). All SQL of the engine lives here.
import type { CardName, CardOutput, CardState, OrderSettings, Selection, SelectionSlot, VerifyVerdict } from "@studio/contracts";
import { all, get, type Db } from "./db.ts";

export interface VideoRow {
  id: string;
  title: string | null;
  status: string;
  source_path: string;
  transcribe_language: string;
  source_sha256: string | null;
  current_order_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderRow {
  id: string;
  video_id: string;
  kind: "initial" | "reorder" | "selection" | "owner_edit";
  card: CardName | null;
  note: string | null;
  segments_json: string | null;
  settings_json: string;
  status: "active" | "done" | "discarded";
  calls: number;
  created_at: string;
  finished_at: string | null;
}

export interface CardRow {
  id: string;
  video_id: string;
  card: CardName;
  state: CardState;
  order_id: string | null;
  attempt: number;
  current_attempt_id: string | null;
  rate_limit_wait_ms: number;
  updated_at: string;
}

export interface AttemptRow {
  id: string;
  card_id: string;
  video_id: string;
  card: CardName;
  order_id: string;
  attempt: number;
  status: "running" | "verifying" | "passed" | "failed" | "needs_owner";
  input_digest: string;
  output_json: string | null;
  verdict_json: string | null;
  usage_json: string;
  work_adapter: string | null;
  verify_adapter: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface DraftGateRow {
  video_id: string;
  state: "waiting" | "counting" | "held" | "open";
  timer_started_at: string | null;
  last_owner_activity_at: string | null;
  deadline_at: string | null;
  timeout_ms: number;
  opened_at: string | null;
  opened_by: "owner" | "timer" | null;
}

export interface SelectionRow {
  id: string;
  video_id: string;
  slot: SelectionSlot;
  value: string | null;
  order_id: string | null;
  created_at: string;
}

export interface OwnerEditRow {
  id: string;
  video_id: string;
  kind: "restore" | "rerequest";
  target_id: string;
  note: string | null;
  order_id: string;
  status: "active" | "discarded";
  created_at: string;
}

export interface CandidateRow {
  id: string;
  video_id: string;
  card: CardName;
  slot: SelectionSlot;
  candidate_id: string;
  label: string;
  preview_path: string;
  sha256: string;
  attempt_id: string;
  created_at: string;
}

export interface AttemptUsage {
  calls: number;
  wait_ms: number;
  input_tokens?: number;
  output_tokens?: number;
}

export const parseOutput = (a: AttemptRow): CardOutput | null => (a.output_json ? (JSON.parse(a.output_json) as CardOutput) : null);
export const parseVerdict = (a: AttemptRow): VerifyVerdict | null => (a.verdict_json ? (JSON.parse(a.verdict_json) as VerifyVerdict) : null);
export const parseUsage = (a: AttemptRow): AttemptUsage => JSON.parse(a.usage_json) as AttemptUsage;

export const getVideo = (db: Db, id: string) => get<VideoRow>(db, "SELECT * FROM videos WHERE id = ?", id);
export const listVideos = (db: Db) => all<VideoRow>(db, "SELECT * FROM videos ORDER BY created_at, id");
export const getOrder = (db: Db, id: string) => get<OrderRow>(db, "SELECT * FROM orders WHERE id = ?", id);
export const getCardById = (db: Db, id: string) => get<CardRow>(db, "SELECT * FROM cards WHERE id = ?", id);
export const getCard = (db: Db, videoId: string, card: CardName) =>
  get<CardRow>(db, "SELECT * FROM cards WHERE video_id = ? AND card = ?", videoId, card);
export const listCards = (db: Db, videoId: string) => all<CardRow>(db, "SELECT * FROM cards WHERE video_id = ?", videoId);
export const getAttempt = (db: Db, id: string) => get<AttemptRow>(db, "SELECT * FROM attempts WHERE id = ?", id);
export const getDraftGate = (db: Db, videoId: string) => get<DraftGateRow>(db, "SELECT * FROM draft_gate WHERE video_id = ?", videoId);

export function cardMap(db: Db, videoId: string): Map<CardName, CardRow> {
  return new Map(listCards(db, videoId).map((c) => [c.card, c]));
}

/** The most recent attempt row of a card, whatever its status. */
export const latestAttempt = (db: Db, cardId: string) =>
  get<AttemptRow>(db, "SELECT * FROM attempts WHERE card_id = ? ORDER BY started_at DESC, id DESC LIMIT 1", cardId);

/**
 * The most recent attempt that produced a card-output envelope, ignoring attempts of discarded orders. This is
 * "the latest attempt" of the open-blocker rule (C4 last paragraph, C5).
 */
export const latestFinishedAttempt = (db: Db, cardId: string) =>
  get<AttemptRow>(
    db,
    `SELECT a.* FROM attempts a JOIN orders o ON o.id = a.order_id
     WHERE a.card_id = ? AND a.output_json IS NOT NULL AND a.status IN ('passed','failed','needs_owner') AND o.status <> 'discarded'
     ORDER BY a.started_at DESC, a.id DESC LIMIT 1`,
    cardId,
  );

/** Failed attempts of a card within one order, oldest first (priorFailures). */
export const failedAttemptsInOrder = (db: Db, cardId: string, orderId: string) =>
  all<AttemptRow>(
    db,
    "SELECT * FROM attempts WHERE card_id = ? AND order_id = ? AND status IN ('failed','needs_owner') AND verdict_json IS NOT NULL ORDER BY started_at, id",
    cardId,
    orderId,
  );

export function orderSettingsOf(db: Db, videoId: string): OrderSettings {
  const row = get<{ settings_json: string }>(
    db,
    "SELECT settings_json FROM orders WHERE video_id = ? AND kind = 'initial' ORDER BY created_at LIMIT 1",
    videoId,
  );
  if (!row) throw new Error(`video ${videoId} has no initial order`);
  return JSON.parse(row.settings_json) as OrderSettings;
}

/** All selection rows of non-discarded orders, oldest first. */
export const selectionHistory = (db: Db, videoId: string) =>
  all<SelectionRow>(
    db,
    `SELECT s.* FROM selections s LEFT JOIN orders o ON o.id = s.order_id
     WHERE s.video_id = ? AND (o.id IS NULL OR o.status <> 'discarded') ORDER BY s.created_at, s.id`,
    videoId,
  );

/** Motion segment re-orders (non-discarded) with their segments, oldest first. */
export function motionSegmentReorders(db: Db, videoId: string): { created_at: string; id: string; segments: number[] }[] {
  return all<{ id: string; created_at: string; segments_json: string }>(
    db,
    "SELECT id, created_at, segments_json FROM orders WHERE video_id = ? AND card = 'motion' AND segments_json IS NOT NULL AND status <> 'discarded' ORDER BY created_at, id",
    videoId,
  ).map((r) => ({ id: r.id, created_at: r.created_at, segments: JSON.parse(r.segments_json) as number[] }));
}

/**
 * Current selections: the latest row per slot whose order is not discarded (C4 selections). A motion segment
 * re-order empties motion.seg.<n> for the requested segments (C2), so a pick older than that re-order is dropped.
 */
export function currentSelections(db: Db, videoId: string): Selection[] {
  const latest = new Map<SelectionSlot, SelectionRow>();
  for (const row of selectionHistory(db, videoId)) latest.set(row.slot, row);
  const reorders = motionSegmentReorders(db, videoId);
  const out: Selection[] = [];
  for (const row of [...latest.values()].sort((a, b) => a.slot.localeCompare(b.slot))) {
    if (row.slot.startsWith("motion.seg.")) {
      const seg = Number(row.slot.slice("motion.seg.".length));
      const cleared = reorders.some((r) => r.segments.includes(seg) && laterThan(r, row));
      if (cleared) continue;
    }
    out.push({ slot: row.slot, value: row.value });
  }
  return out;
}

const ulidPart = (id: string): string => id.slice(id.indexOf("_") + 1);

function laterThan(a: { created_at: string; id: string }, b: { created_at: string; id: string }): boolean {
  if (a.created_at !== b.created_at) return a.created_at > b.created_at;
  return ulidPart(a.id) > ulidPart(b.id);
}

export const activeOwnerEdits = (db: Db, videoId: string) =>
  all<OwnerEditRow>(db, "SELECT * FROM owner_edits WHERE video_id = ? AND status = 'active' ORDER BY created_at, id", videoId);

/** Candidates of the current attempt of each card. */
export const currentCandidates = (db: Db, videoId: string) =>
  all<CandidateRow>(
    db,
    `SELECT cand.* FROM candidates cand JOIN cards c ON c.current_attempt_id = cand.attempt_id
     WHERE cand.video_id = ? ORDER BY cand.slot, cand.candidate_id`,
    videoId,
  );

/** Video-wide worker calls: the sum over all orders (C11 per-video alarm). */
export const videoCalls = (db: Db, videoId: string): number =>
  get<{ n: number }>(db, "SELECT COALESCE(SUM(calls), 0) AS n FROM orders WHERE video_id = ?", videoId)!.n;
