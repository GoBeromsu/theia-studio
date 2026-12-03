// Open blocker computation (C4 last paragraph, C5, C6). Open blockers are never stored: for each card take the
// latest finished attempt's hard_blockers and drop those whose latest blocker_decisions row for the same id and
// target sha256 is "yes". What is left is pending (no row), no (latest row no) or machine_check (never decided).
import { compareDecisions, type CardName, type HardBlocker, type OwnerDecision } from "@studio/contracts";
import { all, type Db } from "./db.ts";
import { getOrder, latestAttempt, latestFinishedAttempt, listCards, parseOutput, parseVerdict, type AttemptRow, type CardRow } from "./store.ts";

export type OpenBlockerStatus = "pending" | "no" | "machine_check";

export interface OpenBlocker {
  card: CardName;
  blocker: HardBlocker;
  status: OpenBlockerStatus;
  /** Status no only: the owner's note on that decision, when given (change 021). */
  note?: string;
}

export interface DecisionRow {
  id: string;
  blocker_id: string;
  sha256: string;
  decision: "yes" | "no";
  note: string | null;
  created_at: string;
  /** Insertion order: breaks a same-millisecond created_at tie (compareDecisions). */
  rowid: number;
}

const decisionKey = (blockerId: string, sha256: string) => `${blockerId}|${sha256}`;

/** The latest decision row per (blocker_id, sha256): the one that counts (C4, append-only rows; compareDecisions). */
export function latestDecisions(decisions: readonly DecisionRow[]): Map<string, DecisionRow> {
  const latest = new Map<string, DecisionRow>();
  for (const d of [...decisions].sort(compareDecisions)) latest.set(decisionKey(d.blocker_id, d.sha256), d);
  return latest;
}

export const decisionRows = (db: Db, videoId: string): DecisionRow[] =>
  all<DecisionRow>(db, "SELECT rowid, id, blocker_id, sha256, decision, note, created_at FROM blocker_decisions WHERE video_id = ?", videoId);

/** Blockers reported by one attempt: the card-output envelope plus the LLM verdict, deduplicated by id. */
export function attemptBlockers(a: AttemptRow): HardBlocker[] {
  const out = new Map<string, HardBlocker>();
  for (const b of parseOutput(a)?.hard_blockers ?? []) out.set(b.id, b);
  for (const b of parseVerdict(a)?.hard_blockers ?? []) if (!out.has(b.id)) out.set(b.id, b);
  return [...out.values()];
}

/** Pure rule: latest blockers per card + every decision row -> open blockers. */
export function computeOpenBlockers(latest: ReadonlyMap<CardName, readonly HardBlocker[]>, decisions: readonly DecisionRow[]): OpenBlocker[] {
  const latestDecision = latestDecisions(decisions);
  const open: OpenBlocker[] = [];
  for (const [card, blockers] of latest) {
    for (const blocker of blockers) {
      if (blocker.scope === "machine_check") {
        open.push({ card, blocker, status: "machine_check" });
        continue;
      }
      const d = latestDecision.get(decisionKey(blocker.id, blocker.target.sha256));
      if (d?.decision === "yes") continue;
      open.push(d ? { card, blocker, status: "no", ...(d.note ? { note: d.note } : {}) } : { card, blocker, status: "pending" });
    }
  }
  return open;
}

export function openBlockers(db: Db, videoId: string): OpenBlocker[] {
  const latest = new Map<CardName, HardBlocker[]>();
  for (const card of listCards(db, videoId)) {
    const a = latestFinishedAttempt(db, card.id);
    if (a) latest.set(card.card, attemptBlockers(a));
  }
  return computeOpenBlockers(latest, decisionRows(db, videoId));
}

/**
 * CardContext.decisions (change 021): the latest decision per (blocker id, target sha256) of the video, oldest
 * first, each with the blocker it answers as an attempt of the video reported it.
 */
export function ownerDecisions(db: Db, videoId: string): OwnerDecision[] {
  const blockers = new Map<string, { card: CardName; blocker: HardBlocker }>();
  for (const a of all<AttemptRow>(db, "SELECT * FROM attempts WHERE video_id = ? ORDER BY started_at, id", videoId)) {
    for (const b of attemptBlockers(a)) blockers.set(decisionKey(b.id, b.target.sha256), { card: a.card, blocker: b });
  }
  return [...latestDecisions(decisionRows(db, videoId)).values()]
    .sort(compareDecisions)
    .flatMap((d) => {
      const found = blockers.get(decisionKey(d.blocker_id, d.sha256));
      return found ? [{ card: found.card, blocker: found.blocker, decision: d.decision, note: d.note, created_at: d.created_at }] : [];
    });
}

/**
 * C5 owner_decided guard for a needs_owner card (change 021): its latest attempt reported at least one decidable
 * (privacy, credential, policy) blocker and no machine_check one, the latest decision on every one of them is yes,
 * and one of those decisions came after the card's newest attempt started, so no attempt has received it yet. A decision no, a
 * pending blocker or a machine_check blocker keeps the card where it is. The card's order must be active, or done
 * (the engine reopens it); a card left on a discarded order (restoreOrder found no attempt to go back to) never resumes.
 */
export function ownerDecidedAll(db: Db, card: CardRow): boolean {
  if (card.state !== "needs_owner") return false;
  const order = card.order_id ? getOrder(db, card.order_id) : undefined;
  if (order?.status !== "active" && order?.status !== "done") return false;
  const a = latestFinishedAttempt(db, card.id);
  if (!a) return false;
  const blockers = attemptBlockers(a);
  if (blockers.length === 0 || blockers.some((b) => b.scope === "machine_check")) return false;
  const latest = latestDecisions(decisionRows(db, card.video_id));
  const answers = blockers.map((b) => latest.get(decisionKey(b.id, b.target.sha256)));
  if (answers.some((d) => d?.decision !== "yes")) return false;
  // Against the newest attempt of any status: an attempt that errored before an envelope still received them.
  const newest = latestAttempt(db, card.id)!;
  return answers.some((d) => d!.created_at > newest.started_at);
}

/** Open privacy, credential or policy blockers: these hold upload, listing and shorts (C5 held, C6). */
export const holdingBlockers = (open: readonly OpenBlocker[]): OpenBlocker[] => open.filter((b) => b.status !== "machine_check");
