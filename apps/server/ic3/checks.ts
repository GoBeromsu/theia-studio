// The IC3 checks after `awaiting_approval` (docs/briefs/ic3-prep.md step 6), as pure functions over what the runner
// collected: the request log, publish_actions, approvals, quota_ledger, the two channel snapshots and the cards.
// Each returns one PASS/FAIL line with its proof, like `pnpm ic2`.
import { cardManifest } from "@studio/contracts";
import type { ChannelSnapshot, SnapshotDiff } from "./snapshot.ts";

export interface CheckLine {
  ac: string;
  status: "PASS" | "FAIL";
  proof: string;
}

/** One YouTube/Google request as the request log saw it. `method` is the quota method (METHOD_PRICES), or oauth.* for auth requests. */
export interface LoggedRequest {
  method: string;
  /** status.privacyStatus a videos.update asked for, when it set one. */
  privacy: string | null;
}

export interface ActionRow {
  id: string;
  kind: string;
  status: string;
  target_youtube_id: string | null;
  request_json: string;
}

export interface LedgerRow {
  method: string;
  purpose: string;
}

export interface CardRow {
  card: string;
  state: string;
  outputs: { role: string; sha256: string }[];
  /** The current attempt's machine-check JSON exists and parses. */
  machine_rows: number | null;
  /** The current attempt's verify verdict (cards with LLM verification). */
  verdict: string | null;
}

/** Cards that run only after the owner's approval; IC3 never approves, so they never run. */
export const AFTER_APPROVAL = ["publish", "wrapup"] as const;

const fail = (ac: string, proof: string): CheckLine => ({ ac, status: "FAIL", proof });
const pass = (ac: string, proof: string): CheckLine => ({ ac, status: "PASS", proof });

const requestedStatus = (a: ActionRow): string | null => {
  try {
    return ((JSON.parse(a.request_json) as { status?: unknown }).status as string | undefined) ?? null;
  } catch {
    return null;
  }
};

/** An action that needs the owner's approval: a non-private privacy change, the comment, any Studio step. */
export function isPostApproval(a: ActionRow): boolean {
  return a.kind === "insert_comment" || a.kind.startsWith("studio_") || (a.kind === "set_privacy" && requestedStatus(a) !== "private");
}

export const uploadedIds = (actions: ActionRow[]) => [...new Set(actions.filter((a) => a.kind === "insert_video" && a.status === "done" && a.target_youtube_id).map((a) => a.target_youtube_id!))];

/** Every YouTube id an insert_video row names, whatever its status (a pending or failed insert may still have created a video). */
export const insertedIds = (actions: ActionRow[]) => [...new Set(actions.filter((a) => a.kind === "insert_video" && a.target_youtube_id).map((a) => a.target_youtube_id!))];

/** The ids AC8 checks in the after snapshot: every insert_video target and every upload the snapshot diff shows as added. */
export const privacyCheckIds = (actions: ActionRow[], added: string[]) => [...new Set([...insertedIds(actions), ...added])];

/** On --resume: the requests the run's earlier processes logged (runlogs.ts), or why they cannot be read. */
export interface EarlierRequests {
  requests: LoggedRequest[];
  problem: string | null;
}

/**
 * AC8: no public switch and no post-approval action anywhere; every video an insert_video row names (any status) and
 * every upload the snapshot diff added is private with no scheduled publish time (status.publishAt) after. On --resume
 * the request audit covers the whole run: `earlier` (the processes before the resume) and `requests` (this one).
 */
export function checkAc8(o: { requests: LoggedRequest[]; earlier?: EarlierRequests | null; actions: ActionRow[]; approvals: number; after: ChannelSnapshot; added: string[] }): CheckLine {
  const problems: string[] = [];
  if (o.earlier?.problem) problems.push(o.earlier.problem);
  const earlier = o.earlier?.requests ?? [];
  const all = [...earlier, ...o.requests];
  const nonPrivate = all.filter((r) => r.method === "videos.update" && r.privacy !== null && r.privacy !== "private");
  if (nonPrivate.length > 0) problems.push(`${nonPrivate.length} videos.update request(s) set privacy ${[...new Set(nonPrivate.map((r) => r.privacy))].join("/")}`);
  const comments = all.filter((r) => r.method === "commentThreads.insert").length;
  if (comments > 0) problems.push(`${comments} commentThreads.insert request(s)`);
  const post = o.actions.filter(isPostApproval);
  if (post.length > 0) problems.push(`post-approval publish_actions: ${post.map((a) => `${a.kind} ${a.status}`).join(", ")}`);
  if (o.approvals > 0) problems.push(`${o.approvals} approval row(s)`);
  const ids = privacyCheckIds(o.actions, o.added);
  const status = new Map(o.after.videos.map((v) => [v.video_id, v]));
  const notPrivate = ids.filter((id) => status.get(id)?.privacy !== "private").map((id) => `${id}=${status.get(id)?.privacy ?? "not found"}`);
  if (notPrivate.length > 0) problems.push(`uploaded video(s) not private in the after snapshot: ${notPrivate.join(", ")}`);
  const scheduled = ids.filter((id) => (status.get(id)?.publish_at ?? null) !== null).map((id) => `${id} publishAt ${status.get(id)!.publish_at}`);
  if (scheduled.length > 0) problems.push(`uploaded video(s) scheduled to publish: ${scheduled.join(", ")}`);
  if (uploadedIds(o.actions).length === 0) problems.push("no uploaded video to check (no done insert_video action)");
  if (problems.length > 0) return fail("AC8", problems.join("; "));
  const updates = all.filter((r) => r.method === "videos.update").length;
  const span = o.earlier ? ` of the whole run (${earlier.length} before the resume, ${o.requests.length} since)` : "";
  return pass(
    "AC8",
    `0 setPrivacy(public/unlisted) among ${all.length} logged requests${span} (${updates} videos.update, none with a non-private privacy), 0 commentThreads.insert, 0 post-approval publish_actions of ${o.actions.length}, 0 approvals; ${ids.length} uploaded video(s) (every insert_video target and every added upload) private with no publishAt in the after snapshot (videos.list status): ${ids.join(", ")}`,
  );
}

/** Channel counters that move with viewers, not with a write. */
const AUDIENCE = new Set(["viewCount", "subscriberCount", "hiddenSubscriberCount", "commentCount"]);

export interface Explained {
  diff: SnapshotDiff;
  by: string | null;
}

/** The publish_actions row (or reason) behind each snapshot difference; null when nothing explains it. */
export function explainDiffs(diffs: SnapshotDiff[], actions: ActionRow[]): Explained[] {
  const on = (id: string, kinds: string[]) => actions.find((a) => a.target_youtube_id === id && kinds.includes(a.kind) && a.status !== "failed");
  const row = (a: ActionRow | undefined) => (a ? `publish_actions ${a.id} ${a.kind} ${a.status}` : null);
  return diffs.map((d) => {
    switch (d.kind) {
      case "upload_added":
        return { diff: d, by: row(on(d.video_id, ["insert_video"])) };
      case "upload_removed":
        return { diff: d, by: row(on(d.video_id, ["delete_video"])) };
      case "upload_changed":
        return { diff: d, by: row(on(d.video_id, d.field === "title" ? ["update_listing", "insert_video"] : d.field === "privacy" ? ["set_privacy", "revert_to_private"] : ["insert_video", "set_privacy"])) };
      case "channel_statistics": {
        if (AUDIENCE.has(d.field)) return { diff: d, by: "audience counter (moves with viewers, not with a write)" };
        // videoCount counts public videos only: a private upload does not move it, so a change means a public
        // privacy change (which IC3 forbids) and is never explained.
        return { diff: d, by: null };
      }
      default:
        return { diff: d, by: null };
    }
  });
}

const describe = (d: SnapshotDiff) =>
  d.kind === "upload_added" ? `upload ${d.video_id} added (${d.after.privacy})` : d.kind === "upload_removed" ? `upload ${d.video_id} removed` : d.kind === "upload_changed" ? `${d.video_id} ${d.field} ${d.before} -> ${d.after}` : `${d.kind} ${d.field} ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`;

/**
 * AC1c: every snapshot difference is explained by a publish_actions row, and every done insert_video id is in the
 * after snapshot's uploads (`missingUploads`: those still absent after the after-snapshot retries).
 */
export function checkAc1c(explained: Explained[], missingUploads: string[]): CheckLine {
  const open = explained.filter((e) => e.by === null);
  const problems: string[] = [];
  if (open.length > 0) problems.push(`${open.length} of ${explained.length} difference(s) without a publish_actions row: ${open.map((e) => describe(e.diff)).join("; ")}`);
  if (missingUploads.length > 0) problems.push(`done insert_video id(s) missing from the after snapshot's uploads after every retry: ${missingUploads.join(", ")}`);
  if (problems.length > 0) return fail("AC1c", problems.join("; "));
  const writes = explained.filter((e) => e.by?.startsWith("publish_actions"));
  const audience = explained.filter((e) => e.by?.startsWith("audience"));
  return pass("AC1c", `${explained.length} difference(s) between the snapshots, every write explained: ${writes.map((e) => `${describe(e.diff)} <- ${e.by}`).join("; ") || "none"}${audience.length ? `; not writes: ${audience.map((e) => describe(e.diff)).join("; ")}` : ""}`);
}

const countBy = (xs: string[]) => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
};

/** AC14 and AC30: quota_ledger rows equal the requests made, method by method; search.list only after discover. */
export function checkAc14(o: { requests: LoggedRequest[]; ledger: LedgerRow[] }): CheckLine {
  const api = o.requests.filter((r) => !r.method.startsWith("oauth."));
  const req = countBy(api.map((r) => r.method));
  const led = countBy(o.ledger.map((r) => r.method));
  const methods = [...new Set([...req.keys(), ...led.keys()])].sort();
  const mismatch = methods.filter((m) => (req.get(m) ?? 0) !== (led.get(m) ?? 0)).map((m) => `${m} requests ${req.get(m) ?? 0} vs ledger ${led.get(m) ?? 0}`);
  const searches = req.get("search.list") ?? 0;
  const searchRows = o.ledger.filter((r) => r.method === "search.list");
  const notDiscover = searchRows.filter((r) => r.purpose !== "discover").length;
  const problems = [...mismatch];
  if (notDiscover > 0) problems.push(`${notDiscover} search.list ledger row(s) not booked to discover (the owner did not press discover for them)`);
  if (problems.length > 0) return fail("AC14/AC30", problems.join("; "));
  const per = methods.map((m) => `${m} ${req.get(m) ?? 0}`).join(", ");
  return pass(
    "AC14/AC30",
    `quota_ledger rows ${o.ledger.length} = API requests ${api.length} method by method (${per || "none"}); search.list ${searches}${searches > 0 ? `, every one booked to discover (owner pressed discover)` : " (the owner did not press discover)"}${o.requests.length > api.length ? `; ${o.requests.length - api.length} OAuth request(s) are not Data/Analytics API calls and have no ledger row` : ""}`,
  );
}

/** AC1a and AC1b: awaiting_approval reached; every card that runs before approval has output sha256s and check JSON. */
export function checkAc1ab(o: { reached: boolean; status: string; seconds: number | null; cards: CardRow[]; since?: "order" | "resume" }): CheckLine[] {
  const a = o.reached ? pass("AC1a", `the video reached awaiting_approval ${o.seconds !== null ? `${o.seconds} s after the ${o.since ?? "order"} ` : ""}with no owner input from the runner (it answers no question and presses nothing)`) : fail("AC1a", `the video did not reach awaiting_approval (status ${o.status})`);
  const problems: string[] = [];
  const llm = new Set(cardManifest.cards.filter((c) => c.verification.llm).map((c) => c.name as string));
  const after = new Set<string>(AFTER_APPROVAL);
  const names = cardManifest.cards.map((c) => c.name as string);
  const byName = new Map(o.cards.map((c) => [c.card, c]));
  for (const name of names.filter((n) => !after.has(n))) {
    const c = byName.get(name);
    if (!c) {
      problems.push(`${name}: no card row`);
      continue;
    }
    if (c.state !== "done") problems.push(`${name}: ${c.state}`);
    if (c.outputs.length === 0 || !c.outputs.every((x) => /^[0-9a-f]{64}$/.test(x.sha256))) problems.push(`${name}: outputs without sha256`);
    if (c.machine_rows === null || c.machine_rows === 0) problems.push(`${name}: no machine-check JSON`);
    if (llm.has(name) && c.verdict === null) problems.push(`${name}: no verify verdict JSON`);
  }
  const waiting = [...after].map((n) => `${n} ${byName.get(n)?.state ?? "no row"}`).join(", ");
  const before = names.length - after.size;
  const b = problems.length > 0
    ? fail("AC1b", problems.join("; "))
    : pass("AC1b", `${before} of ${names.length} cards done with output sha256s and machine-check JSON (${o.cards.filter((c) => llm.has(c.card) && c.verdict !== null).length} with a verify verdict JSON); ${waiting}: they run only after approval, which IC3 never gives`);
  return [a, b];
}
