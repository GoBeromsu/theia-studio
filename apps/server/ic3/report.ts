// docs/IC3.md from an IC3 summary (docs/briefs/ic3-prep.md step 7). The same template serves the dry run (`--fake`)
// and the orchestrator's real run; a dry run says so at the top and in every section that was only dry-run.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CheckLine } from "./checks.ts";
import type { PreflightLine } from "./preflight.ts";

export interface TimelineEntry {
  t_s: number;
  event: string;
}

export interface Ic3Summary {
  schema: "ic3-summary/1";
  mode: "fake" | "real";
  commit: string;
  started_at: string;
  command: string;
  lang: string;
  /** Set by `pnpm ic3 --resume <work dir>`: the reopened run and its video's status when the resume started. */
  resumed?: { work: string; video_id: string; status: string; ordered_at: string } | null;
  exit_code: number;
  preflight: PreflightLine[];
  source: {
    kind: "cleanshot" | "plain";
    recording: string;
    order_file: string;
    sha256: string;
    duration_s: number;
    voice: string;
    audio_streams: string[];
    /** Camera/screen start offset: both estimates and what was applied (CleanShot composite only). */
    sync: string | null;
    ffmpeg_command: string | null;
    /** Wall time of the ffmpeg composite or remux, null when the file passed through. */
    encode_s: number | null;
  } | null;
  video_id: string | null;
  web_link: string | null;
  settings: Record<string, unknown>;
  timeline: TimelineEntry[];
  checks: CheckLine[];
  metrics: {
    seconds_to_awaiting_approval: number | null;
    worker_calls: number;
    live: number;
    cached: number;
    per_card: Record<string, { work: number; verify: number; adapters: string[] }>;
  } | null;
  snapshots: { before: string; after: string; diff: string; differences: number } | null;
  stopped: string | null;
}

export interface ScrubRoots {
  repoRoot: string;
  home: string;
}

/** Replaces the repo root with <repo> and the home folder with ~ everywhere in `text`. */
export function scrubText(text: string, o: ScrubRoots): string {
  let t = o.repoRoot.length > 1 ? text.split(o.repoRoot).join("<repo>") : text;
  if (o.home.length > 1) t = t.split(o.home).join("~");
  return t;
}

/** `value` with scrubText applied to every string in it (keys included). */
export function scrubPaths<T>(value: T, o: ScrubRoots): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrubText(v, o);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k, o), walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** Writes summary.json and docs/IC3.md with the repo root and the home folder replaced in every string. */
export function writeReport(summary: Ic3Summary, o: ScrubRoots & { summaryFile: string; mdFile: string }): void {
  const clean = scrubPaths(summary, o);
  mkdirSync(dirname(o.summaryFile), { recursive: true });
  writeFileSync(o.summaryFile, `${JSON.stringify(clean, null, 2)}\n`);
  writeFileSync(o.mdFile, scrubText(renderIc3Md(clean), o));
}

const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The fixed "Resume and owner decisions" section (change 021); docs/IC3.md carries it whatever run wrote the file. */
export const RESUME_SECTION: readonly string[] = [
  "## Resume and owner decisions",
  "",
  "When a card ends `needs_owner` with hard blockers (run 3: review, 7 blockers), the owner answers each one yes or no on the blockers page (`/blockers/<video>`, or `POST /blockers/:id/decision` with the header `X-Studio-Client: web`, which the server requires on every write). The runner prints that link and answers nothing; it never writes a decision.",
  "",
  "- Once every hard blocker of the card's last attempt has a decision and all of them are **yes**, the engine moves the card `needs_owner -> ready` (trigger `owner_decided`) for **one** more attempt; the order is reopened if it had ended. That attempt receives the decisions (`CardContext.decisions`). Review treats a finding the owner accepted (same blocker id: card, scope, rule and the target's sha256) as accepted, not as a blocker, and its prompt carries the decisions. A finding not answered before (a new blocker) still holds upload, listing and shorts.",
  "- A **no** keeps the card in `needs_owner`; the note is stored with the decision and shown with the blocker. Changing it to yes resumes the card. A card whose attempts ended on a machine check gets no extra attempt from decisions.",
  "- The extra attempt counts as the last one (attempt limit 3): if it fails again, the card goes back to `needs_owner` with that attempt's blockers.",
  "- Decisions only resume a card whose blockers are the reason it stopped. If the attempts also failed on quality rows (run 3: review's media and text passes), the extra attempt can fail on those again.",
  "",
  "`pnpm ic3 --resume <work dir> [--fake]` reopens a stopped run instead of starting a new video: the work dir's `studio.db` (video, cards, attempts, decisions), the card outputs and the original `snapshot-before.json`. It runs the preflight on the stored source, starts the server and the web UI, prints the blockers link and waits with the normal timeout; the after snapshot and every check (AC1a/b/c, AC8, AC14/30, writes quiesced) run as in a fresh run against the original before snapshot, and the request and worker logs are appended to, not deleted: AC8's write audit covers the whole run (the requests logged from the original start through the resume). AC14 still compares this process's requests with the quota rows booked since the resume, and `time and calls` counts from the resume. A fresh run and a resume hold the work dir's `ic3.lock` (the runner's pid) while they run: a second runner on the same work dir is refused before it deletes anything, and a stale lock (dead pid) is taken over with a message. It refuses, before starting anything, a work dir without `studio.db` or `snapshot-before.json`, a video already past `awaiting_approval`, a `--fake` work dir resumed without `--fake` (or the reverse), and a fake run whose fake channel already took a write (the fake channel does not persist).",
];

export function renderIc3Md(s: Ic3Summary): string {
  const dry = s.mode === "fake";
  const out: string[] = [];
  const allPass = s.exit_code === 0;
  out.push(dry ? "# IC3 (DRY RUN: fake YouTube, fake workers, stub preflight, 60 s fixture)" : "# IC3 (real channel, private upload, stops at the approval screen)");
  out.push("");
  out.push("Brief: `docs/briefs/ic3-prep.md`. IC3 definition: `docs/plan.md:666` (plan section 9, step 4).");
  out.push("");
  if (dry) {
    out.push(
      "> **This is a dry run (`pnpm ic3 --fake`), not IC3.** Nothing here touched YouTube, Google, the keychain or a real worker. The real IC3 run is the orchestrator's: `pnpm ic3 --lang <code> --recording <CleanShot folder>`. It rewrites this file with the real results.",
    );
    out.push("");
  }
  out.push(`Overall: **${allPass ? "PASS" : "FAIL"}**${dry ? " (dry run)" : ""}${s.stopped ? `; stopped: ${s.stopped}` : ""}. Run on ${code(s.commit)} at ${s.started_at}.`);
  out.push("");

  if (s.resumed) {
    out.push(`Resumed run: work dir ${code(s.resumed.work)}, video ${code(s.resumed.video_id)} (${s.resumed.status} at the resume, ordered ${s.resumed.ordered_at}); no new order, the original before snapshot.`);
    out.push("");
  }
  out.push("## Command");
  out.push("");
  out.push("```");
  out.push(`$ ${s.command}`);
  out.push("```");
  out.push("");
  out.push(
    "`pnpm ic3` (apps/server/ic3/run.ts): preflight, source preparation, the real server in this process with `STUDIO_IC3=1` (the publishing gate refuses approval and every post-approval action), a channel snapshot, one order with `--lang` and the server's default order settings, a wait for `awaiting_approval` that prints every card state change and every question for the owner with the web link (the runner answers nothing), a second snapshot, the checks below, `artifacts/ic3/summary.json` and this file.",
  );
  out.push("");
  if (dry) {
    out.push(
      "Dry-run differences from the real run: `STUDIO_YOUTUBE=fake` (the W0b replayer; requests from its own list), work adapter `fake` and verify adapter `api-fake-verifier` (fake worker script `default`), preflight against injected stubs (only the recording check is real), the 60 s fixture as a plain file (no CleanShot composite), and a 6 s draft gate instead of the server's 120 min default so the dry run finishes.",
    );
    out.push("");
  }

  out.push("## Preflight");
  out.push("");
  out.push("| Check | Result | Detail |");
  out.push("|---|---|---|");
  for (const l of s.preflight) out.push(`| ${l.check} | ${l.status} | ${cell(l.detail)} |`);
  out.push("");
  if (dry) out.push("Only dry-run: bstack, keychain and scope lines ran against stubs. Their real branches (settings files, `security find-generic-password` without `-w`, in-memory refresh plus `tokeninfo`) are covered by `apps/server/test/ic3-preflight.test.ts` with `security` and HTTP stubbed.\n");

  out.push("## Source");
  out.push("");
  if (s.source) {
    out.push(`- Recording: ${code(s.source.recording)} (${s.source.kind === "cleanshot" ? "CleanShot folder" : "plain video file"})`);
    out.push(`- Ordered file: ${code(s.source.order_file)}, sha256 ${code(s.source.sha256)}, ${s.source.duration_s.toFixed(1)} s`);
    out.push(`- Voice: ${s.source.voice}`);
    out.push(`- Audio streams scored by speech activity (share of 1 s windows above the speech level): ${s.source.audio_streams.join("; ") || "none"}`);
    if (s.source.sync) out.push(`- Camera/screen sync: ${s.source.sync}`);
    out.push(`- ffmpeg: ${s.source.ffmpeg_command ? code(s.source.ffmpeg_command) : "none (plain file passes through)"}${s.source.encode_s !== null ? `, ${s.source.encode_s.toFixed(1)} s` : ""}`);
  } else out.push("Not prepared (the run stopped before).");
  out.push("");
  if (dry) out.push("Only dry-run: the CleanShot composite (screen at most 2560 px wide, camera overlay bottom-right, voice track chosen by speech activity, camera/screen start offset from metadata and audio cross-correlation) ran only on short synthetic inputs in `apps/server/test/ic3-source.test.ts` (including a camera that starts 700 ms after the screen), not on the owner's recording.\n");

  out.push("## Timeline");
  out.push("");
  if (s.video_id) out.push(`Video ${code(s.video_id)}${s.web_link ? `, web ${s.web_link}` : ""}. Settings: ${code(JSON.stringify(s.settings))}.`);
  out.push("");
  if (s.timeline.length > 0) {
    out.push("| t (s) | Event |");
    out.push("|---|---|");
    for (const e of s.timeline) out.push(`| ${e.t_s} | ${cell(e.event)} |`);
  } else out.push("No events.");
  out.push("");

  out.push("## Checks");
  out.push("");
  out.push("| Check | Result | Proof |");
  out.push("|---|---|---|");
  for (const c of s.checks) out.push(`| ${c.ac} | ${c.status} | ${cell(c.proof)} |`);
  out.push("");
  if (s.metrics) {
    const m = s.metrics;
    out.push(`Time to awaiting_approval: ${m.seconds_to_awaiting_approval ?? "not reached"} s. Worker calls: ${m.worker_calls} (${m.live} live, ${m.cached} cached).`);
    out.push("");
    out.push("| Card | Work calls | Verify calls | Adapters |");
    out.push("|---|---|---|---|");
    for (const [card, c] of Object.entries(m.per_card)) out.push(`| ${card} | ${c.work} | ${c.verify} | ${c.adapters.join(", ")} |`);
    out.push("");
  }
  if (s.snapshots) out.push(`Snapshots: ${code(s.snapshots.before)}, ${code(s.snapshots.after)}, diff ${code(s.snapshots.diff)} (${s.snapshots.differences} difference(s)).\n`);
  if (dry) out.push("Only dry-run: every check line ran on the fake replayer's request list and channel, and on fake worker answers. The Google request log (`apps/server/ic3/requests.ts`) and the Google snapshot reader are covered by unit tests with stubbed HTTP only.\n");

  out.push("## What the owner judges by hand");
  out.push("");
  out.push("- **AC18**: the private video's quality against the current bstack result for the same recording (cut and flow, motion graphics, captions, audio). The owner watches the private upload in Studio; the runner records nothing for this.");
  out.push("- **AC12**: whether the common patterns and hook slots of the reference outliers are useful (the insight screen). Deferred if Q7 moved it after IC3.");
  out.push("- The approval screen: the owner looks at the bundle and does **not** press approve. With `STUDIO_IC3=1` the server would refuse it anyway (409 `gate_locked`).");
  if (dry) out.push("- Nothing to judge from this dry run: the fake workers produce fixture answers.");
  out.push("");

  out.push(...RESUME_SECTION);
  out.push("");

  out.push("## Open items");
  out.push("");
  if (dry) {
    out.push("- The real IC3 run itself (orchestrator): real channel, real workers, the owner's 2026-11-12 recording, the 120 min draft gate (the runner waits up to `--timeout`, default 3 h).");
    out.push("- The CleanShot composite on the real 7.6 min recording: which stream carries the voice and the camera/screen start offset are measured at run time and printed (`--voice` and `--offset-ms` override them).");
  }
  out.push("- AC1b counts the 14 cards that run before approval; `publish` and `wrapup` run only after approval, which IC3 never gives, so their outputs are checked only by IC1/IC2 (fake replayer).");
  out.push("- AC10a, AC10b, AC28 and the after-approval path of AC8 are not checked on the real channel (plan section 9 step 4); IC2 covers them on the fake replayer.");
  out.push("");
  return `${out.join("\n")}\n`;
}
