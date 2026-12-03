// `pnpm ic1` (docs/plan.md:664, brief docs/briefs/ic1-fixes.md section 4): one command that runs the integrated
// stack and checks every IC1 acceptance criterion end to end. The stack: the real server (apps/server createRuntime
// + buildServer on 127.0.0.1, real runtime), the engine, the 16 real cards/<card>/run.ts, the W0b fake worker
// adapters (work "fake", verify "api-fake-verifier"), the real WS3 media tools (STUDIO_TOOLS=real), the real
// publishing and insight services over the W0b fake YouTube replayer, and the web e2e (apps/web
// playwright.ic1.config.ts) pointed at that server. No real YouTube, Google or worker CLI call is made.
//
// Input: contracts/fixtures/recording/ic1-60s.mp4 (spoken English, order transcribe_language "en").
// Output: one line per AC with PASS or FAIL and its proof, and under artifacts/ic1/ (git-ignored):
// youtube-requests.jsonl (every fake YouTube request), web-e2e.txt, summary.json and run/ (db and video folders).
// Exit code 1 when any AC fails.
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { cardManifest, type ApprovalBundle, type ApprovalToken, type CardBoard, type CardContext, type CardName, type CardRunner, type ConfirmationList, type HardBlocker, type SseEvent, type Video } from "@studio/contracts";
import { hardBlockerId } from "@studio/contracts/canonical";
import { TRANSCRIBE_DEFAULTS } from "@studio/contracts/transcribe-defaults";
import { VIDEO_SCRIPT_FILE } from "@studio/workers-fake";
import { FakeYouTube } from "@studio/youtube/fake";
import { buildServer } from "../src/app.ts";
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";
import { REPO_ROOT, createSteeredRuntime, type Runtime } from "../src/runtime.ts";

// ------------------------------------------------------------------------------------------------ setup

const ARTIFACTS = join(REPO_ROOT, "artifacts", "ic1");
const YT_LOG = join(ARTIFACTS, "youtube-requests.jsonl");
const RECORDING = join(REPO_ROOT, "contracts", "fixtures", "recording", "ic1-60s.mp4");
// Database, video folders and the copied recording of this run; replaced on every run (artifacts/ is git-ignored).
const WORK = join(ARTIFACTS, "run");
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const DATA = join(WORK, "data");
const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  STUDIO_DB: join(WORK, "studio.db"),
  STUDIO_DATA_ROOT: DATA,
  STUDIO_TOOLS: "real",
  STUDIO_YOUTUBE: "fake",
  STUDIO_YOUTUBE_LOG: YT_LOG,
};
delete ENV.STUDIO_RUNTIME;
delete ENV.STUDIO_STUB_STEER;
// contracts/fixtures/workers/scripts/ic1.json: metadata's first work call is rate limited (AC4, 60 s default wait).
ENV.STUDIO_FAKE_WORKER_SCRIPT = process.env.STUDIO_FAKE_WORKER_SCRIPT = "ic1";
const DRAFT_GATE_MS = 6000;
// The meta layer's clock starts at this instant (then runs at real speed), so the fixture channel's video ages and
// the AC12 scores are the same on every run: contracts/fixtures/youtube/state.json is a world as of this day.
const INSIGHT_EPOCH = Date.parse("2026-11-14T00:00:00Z");
const insightStart = Date.now();
const insightNow = () => new Date(INSIGHT_EPOCH + (Date.now() - insightStart));
const ORDER_SETTINGS = { loudness_target_lufs: -14, denoise_strength: "low", bgm: null };

mkdirSync(ARTIFACTS, { recursive: true });
rmSync(YT_LOG, { force: true });
const SOURCE = join(WORK, "ic1-60s.mp4");
copyFileSync(RECORDING, SOURCE);

interface Result {
  ac: string;
  pass: boolean;
  proof: string;
}
const results: Result[] = [];
const log = (m: string) => process.stderr.write(`[ic1 ${new Date().toISOString().slice(11, 19)}] ${m}\n`);

class CheckFailed extends Error {}
function ensure(cond: unknown, message: string): asserts cond {
  if (!cond) throw new CheckFailed(message);
}

async function check(ac: string, fn: () => Promise<string>): Promise<void> {
  try {
    const proof = await fn();
    results.push({ ac, pass: true, proof });
  } catch (err) {
    results.push({ ac, pass: false, proof: err instanceof Error ? err.message : String(err) });
  }
  const r = results[results.length - 1]!;
  log(`${r.ac} ${r.pass ? "PASS" : "FAIL"}: ${r.proof}`);
}

// ------------------------------------------------------------------------------------------------ server

const fake = new FakeYouTube({ logFile: YT_LOG });
let rt!: Runtime;
let app!: FastifyInstance;
let base = "";
let port = 0;
const events: SseEvent[] = [];
let sseAbort: AbortController | null = null;

let up = false;

/**
 * Steering of the real cards where no fake worker answer reaches the path (change 012 item 4, change 014 item 6):
 * - Scenario B (AC4 three failures): render makes no worker call and the real media tools give no per-video
 *   failure, so for a video in failRender its machine checks get one failing major row ic1.render_steered on
 *   attempts 1-3.
 * - AC10c publish retry: publish posts the pinned comment and then fails nothing on its own in IC1 (no StudioDriver,
 *   so no Studio step can be handed to the owner), so for a video in failPublishOnce its machine checks get one
 *   failing major row ic1.publish_steered on attempt 1; the engine runs publish again as attempt 2.
 * - Scenario C (AC27): review raises machine_check blockers only from its own deterministic checks, which the
 *   upstream cards check first, so for a video in machineBlocker the review output gets one machine_check blocker
 *   (machine.loudness on the proxy). Review's own checks run on its output without it.
 * - Re-orders (AC7, AC10e, AC19): a note with OWNER_CORRECTION changes the card's output, so the cards downstream
 *   run again instead of stopping at the early cutoff (C5). Worker cards get their noted answer from the fake worker
 *   (scripts/ic1.json when_prompt); audio's note goes through its own work call (change 018), whose noted answer
 *   steps the denoise strength.
 * Every other card and video runs unwrapped; the privacy blockers of C and D come from scripted worker answers.
 */
const OWNER_CORRECTION = "owner correction";
const failRender = new Set<string>();
const machineBlocker = new Set<string>();
const RENDER_FAILURES = 3;
const STEERED_RULE = "machine.loudness";
/** Videos whose first publish attempt fails its checks after it ran (AC10c publish retry). */
const failPublishOnce = new Set<string>();
function wrapCard(name: CardName, runner: CardRunner): CardRunner {
  if (name === "publish") {
    return {
      run: (ctx) => runner.run(ctx),
      async machineChecks(ctx, out) {
        const rows = await runner.machineChecks(ctx, out);
        if (!failPublishOnce.has(ctx.videoId) || ctx.attempt !== 1) return rows;
        return [...rows, { id: "ic1.publish_steered", pass: false, severity: "major", detail: "IC1 AC10c: steered failure of publish attempt 1, after it posted the pinned comment; the engine retries publish", evidence: null }];
      },
    };
  }
  if (name === "render") {
    return {
      run: (ctx) => runner.run(ctx),
      async machineChecks(ctx, out) {
        const rows = await runner.machineChecks(ctx, out);
        if (!failRender.has(ctx.videoId) || ctx.attempt > RENDER_FAILURES) return rows;
        return [...rows, { id: "ic1.render_steered", pass: false, severity: "major", detail: `IC1 scenario B: steered render failure, attempt ${ctx.attempt} of ${RENDER_FAILURES}`, evidence: null }];
      },
    };
  }
  if (name === "review") {
    const steeredId = (ctx: CardContext) => hardBlockerId("review", "machine_check", STEERED_RULE, ctx.inputs.proxy!.sha256);
    return {
      async run(ctx) {
        const out = await runner.run(ctx);
        if (!machineBlocker.has(ctx.videoId)) return out;
        const blocker: HardBlocker = { id: steeredId(ctx), scope: "machine_check", rule: STEERED_RULE, target: { role: "proxy", sha256: ctx.inputs.proxy!.sha256 }, detail: "IC1 scenario C: steered machine_check blocker on the proxy loudness" };
        return { ...out, hard_blockers: [...out.hard_blockers, blocker] };
      },
      machineChecks: (ctx, out) => runner.machineChecks(ctx, machineBlocker.has(ctx.videoId) ? { ...out, hard_blockers: out.hard_blockers.filter((b) => b.id !== steeredId(ctx)) } : out),
    };
  }
  return runner;
}

async function boot(): Promise<void> {
  up = true;
  rt = await createSteeredRuntime({ env: ENV, youtube: fake, insightNow, log: (level, message, fields) => level === "error" && log(`server error: ${message} ${JSON.stringify(fields ?? {})}`) }, { wrapCard });
  app = await buildServer(rt);
  await rt.publishing.recoverPending();
  await rt.engine.start();
  base = await app.listen({ host: "127.0.0.1", port });
  port = Number(new URL(base).port);
  startSse();
}

async function shutdown(): Promise<void> {
  up = false;
  sseAbort?.abort();
  await rt.engine.stop();
  await app.close();
  rt.db.close();
}

function startSse(): void {
  const ac = new AbortController();
  sseAbort = ac;
  void (async () => {
    const res = await fetch(`${base}/events`, { signal: ac.signal });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const data = buf.slice(0, i).split("\n").find((l) => l.startsWith("data: "));
        buf = buf.slice(i + 2);
        if (data) events.push(JSON.parse(data.slice(6)) as SseEvent);
      }
    }
  })().catch(() => {});
}

/** Every non-GET request the runner (the owner) sent, in order: the source of the AC1a owner-write count. */
const ownerRequests: { method: string; path: string }[] = [];

async function http<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  if (method !== "GET") ownerRequests.push({ method, path });
  const res = await fetch(`${base}${path}`, { method, headers: body === undefined ? { ...STUDIO_CLIENT_HEADERS } : { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function ok<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await http<T>(method, path, body);
  ensure(r.status >= 200 && r.status < 300, `${method} ${path} answered ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new CheckFailed(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(400);
  }
}

// ------------------------------------------------------------------------------------------------ helpers

const board = (vid: string) => ok<CardBoard>("GET", `/videos/${vid}/cards`);
const video = (vid: string) => ok<Video>("GET", `/videos/${vid}`);
const cardOf = (b: CardBoard, name: CardName) => b.cards.find((c) => c.card === name)!;
interface LoggedRequest {
  seq: number;
  endpoint: string;
  args: Record<string, unknown>;
}
/** Every request in the request log file (artifacts/ic1/youtube-requests.jsonl), the source of the counts below. */
const ytLog = (): LoggedRequest[] => {
  let text = "";
  try {
    text = readFileSync(YT_LOG, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as LoggedRequest);
};
const yt = (endpoint: string): LoggedRequest[] => ytLog().filter((r) => r.endpoint === endpoint);
/** Log seq just before the owner pressed discover (AC14, AC30). */
let discoverStartSeq = 0;
const rows = <T>(sql: string, ...args: (string | number | null)[]): T[] => rt.db.prepare(sql).all(...args) as T[];

function attemptCounts(vid: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows<{ card: string; n: number }>("SELECT card, count(*) AS n FROM attempts WHERE video_id = ? GROUP BY card", vid)) out[r.card] = r.n;
  return out;
}

function outputsOf(b: CardBoard): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of b.cards) for (const o of c.outputs) out[o.role] = o.sha256;
  return out;
}

function insertsOf(vid: string): number {
  return rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions WHERE video_id = ? AND kind = 'insert_video'", vid)[0]!.n;
}

/** Orders a video; `script` names its fake worker script (contracts/fixtures/workers/scripts) for that video. */
async function order(title: string, language = "en", script?: string): Promise<Video> {
  const v = await ok<Video>("POST", "/videos", { source_path: SOURCE, title_hint: title, settings: ORDER_SETTINGS, transcribe_language: language });
  if (script) scriptVideo(v.id, script);
  log(`ordered ${title}: ${v.id}${script ? ` (fake worker script ${script})` : ""}`);
  return v;
}

/**
 * Scripts the fake worker for one video: contracts/fixtures/workers/scripts/<name>.json becomes the video folder's
 * fake-worker-script.json, which the fake adapter uses for that video's calls (packages/workers-fake adapter.ts).
 */
function scriptVideo(vid: string, name: string): void {
  mkdirSync(join(DATA, vid), { recursive: true });
  copyFileSync(join(REPO_ROOT, "contracts", "fixtures", "workers", "scripts", `${name}.json`), join(DATA, vid, VIDEO_SCRIPT_FILE));
}

const BUSY = new Set(["ready", "running", "verifying", "stale", "rate_limited", "failed"]);

/**
 * Waits until no card of the video is busy. Pending delete_reupload confirmations are accepted when autoConfirm.
 * Fails on needs_owner or held unless allowed.
 */
async function settle(vid: string, opts: { autoConfirm?: boolean; allow?: string[]; timeoutMs?: number } = {}): Promise<CardBoard> {
  return waitFor(
    `${vid} to settle`,
    async () => {
      const pending = (await ok<ConfirmationList>("GET", `/videos/${vid}/confirmations?status=pending`)).confirmations;
      if (pending.length > 0) {
        if (!opts.autoConfirm) return null;
        for (const c of pending) await ok("POST", `/confirmations/${c.id}`, { result: "accepted" });
        return null;
      }
      const b = await board(vid);
      const stuck = b.cards.filter((c) => (c.state === "needs_owner" || c.state === "held") && !(opts.allow ?? []).includes(c.card));
      // The engine opens the confirmation before it holds the card: a card held between the two reads above waits
      // for a confirmation the next round answers.
      if (stuck.length > 0 && opts.autoConfirm && (await ok<ConfirmationList>("GET", `/videos/${vid}/confirmations?status=pending`)).confirmations.length > 0) return null;
      if (stuck.length > 0) throw new CheckFailed(`${vid}: ${stuck.map((c) => `${c.card} ${c.state}`).join(", ")}`);
      return b.cards.some((c) => BUSY.has(c.state)) ? null : b;
    },
    opts.timeoutMs ?? 600_000,
  );
}

async function untilStatus(vid: string, status: Video["status"], timeoutMs = 600_000): Promise<Video> {
  return waitFor(`${vid} ${status}`, async () => {
    const v = await video(vid);
    const b = await board(vid);
    const stuck = b.cards.find((c) => c.state === "needs_owner");
    if (stuck) throw new CheckFailed(`${vid}: ${stuck.card} needs_owner`);
    return v.status === status ? v : null;
  }, timeoutMs);
}

/** Written by the AC2 web e2e test: what the rendered board of the IC1 video drew. */
const BOARD_COUNTS = join(ARTIFACTS, "board-counts.json");

function runE2e(videoId: string): Promise<{ code: number; tail: string }> {
  rmSync(BOARD_COUNTS, { force: true });
  return new Promise((resolve) => {
    const child = spawn("pnpm", ["--filter", "@studio/web", "test:e2e:ic1"], {
      cwd: REPO_ROOT,
      env: { ...process.env, STUDIO_IC1_API_URL: base, STUDIO_IC1_VIDEO_ID: videoId, STUDIO_IC1_BOARD_COUNTS: BOARD_COUNTS },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("exit", (code) => resolve({ code: code ?? 1, tail: out }));
  });
}

interface CardChecks {
  card: string;
  state: string;
  status: string;
  machine: { id: string; pass: boolean; severity: string; detail: string }[];
  verdict: string | null;
  verdictRows: number;
}

/** The current attempt of each card with its machine-check file and verify verdict. */
function checksOf(vid: string): CardChecks[] {
  return rows<{ card: string; state: string; status: string; output_json: string | null; verdict_json: string | null }>(
    "SELECT c.card, c.state, a.status, a.output_json, a.verdict_json FROM cards c JOIN attempts a ON a.id = c.current_attempt_id WHERE c.video_id = ?",
    vid,
  ).map((r) => {
    const out = r.output_json ? (JSON.parse(r.output_json) as { checks: { machine: string | null } }) : null;
    const machineFile = out?.checks.machine ? (JSON.parse(readFileSync(join(DATA, vid, out.checks.machine), "utf8")) as { rows: CardChecks["machine"] }) : null;
    const verdict = r.verdict_json ? (JSON.parse(r.verdict_json) as { verdict: string; rows: unknown[] }) : null;
    return { card: r.card, state: r.state, status: r.status, machine: machineFile?.rows ?? [], verdict: verdict?.verdict ?? null, verdictRows: verdict?.rows.length ?? 0 };
  });
}

/**
 * A candidate other than the one in effect: the selected one, else the default a current attempt took for the slot
 * (defaults_taken, e.g. captions.style falls back to edl.captions default_style), else the first.
 */
async function otherCandidate(vid: string, slot: string): Promise<string | null> {
  const cands = (await ok<{ candidates: { candidate_id: string; slot: string; selected: boolean }[] }>("GET", `/videos/${vid}/candidates?slot=${encodeURIComponent(slot)}`)).candidates.filter((c) => c.slot === slot);
  const taken = rows<{ value: string }>(
    "SELECT json_extract(d.value, '$.value') AS value FROM cards c JOIN attempts a ON a.id = c.current_attempt_id, json_each(a.output_json, '$.defaults_taken') d WHERE c.video_id = ? AND json_extract(d.value, '$.key') = ?",
    vid,
    slot,
  ).map((r) => r.value);
  const current = cands.find((c) => c.selected)?.candidate_id ?? cands.find((c) => taken.includes(c.candidate_id))?.candidate_id ?? cands[0]?.candidate_id;
  return cands.filter((c) => c.candidate_id !== current).at(-1)?.candidate_id ?? null;
}

/**
 * Stalls the next fake upload right after its resumable session opened, as a server process that dies mid-transfer
 * would leave it. session resolves with the session URI; drop() then fails the stalled transfer (connection lost).
 */
let held: { session: Promise<string>; drop: () => void } | null = null;
function holdNextUpload(): void {
  const original = fake.insertVideoPrivate.bind(fake);
  let opened!: (uri: string) => void;
  let lost!: (err: Error) => void;
  const session = new Promise<string>((r) => (opened = r));
  const dropped = new Promise<never>((_, reject) => (lost = reject));
  held = { session, drop: () => lost(Object.assign(new Error("connection lost: the server stopped mid-upload"), { name: "UploadInterrupted" })) };
  fake.insertVideoPrivate = async (file, meta, marker, upload) => {
    fake.insertVideoPrivate = original;
    return original(file, meta, marker, {
      ...upload,
      onSession: async (uri: string) => {
        await upload.onSession(uri);
        opened(uri);
        await dropped;
      },
    });
  };
}

/** shorts.files of the current shorts attempt: window_id -> file sha256. */
function shortFiles(vid: string): Record<string, string> {
  const path = rows<{ path: string }>(
    "SELECT json_extract(o.value, '$.path') AS path FROM cards c JOIN attempts a ON a.id = c.current_attempt_id, json_each(a.output_json, '$.outputs') o WHERE c.video_id = ? AND json_extract(o.value, '$.role') = 'shorts.files'",
    vid,
  )[0]!.path;
  const file = JSON.parse(readFileSync(join(DATA, vid, path), "utf8")) as { files: { window_id: string; file: { sha256: string } }[] };
  return Object.fromEntries(file.files.map((f) => [f.window_id, f.file.sha256]));
}

/** card.state / gate.state events of one video in arrival order. */
const videoEvents = (vid: string) => events.filter((e) => "video_id" in e && e.video_id === vid);

// ------------------------------------------------------------------------------------------------ run

await boot();
log(`server ${base}, work dir ${WORK}`);
await ok("PUT", "/settings", { work_adapter: "fake", verify_adapter: "api-fake-verifier", draft_gate_timeout_ms: DRAFT_GATE_MS });

// Video A: the 60 s recording, no owner input until awaiting_approval.
const A = await order("IC1 A");
const ownerRequestsAtA = ownerRequests.length;

// Meta layer while A is produced.
const searchBeforeInsight = yt("search.list").length;
let alphaId = "";
await check("AC11", async () => {
  const t0 = Date.now();
  const reg = await ok<{ channel: { id: string; title: string } }>("POST", "/insight/channels", { channel: "@alpha-edits" });
  alphaId = reg.channel.id;
  const list = await waitFor("first scored reference videos", async () => {
    const r = await http<{ videos: { score: number; age_bucket: string; title: string }[] }>("GET", `/insight/channels/${alphaId}/outliers`);
    return r.status === 200 && r.body.videos.length > 0 && r.body.videos.some((v) => v.age_bucket !== "pending") ? r.body.videos : null;
  }, 60_000);
  const ms = Date.now() - t0;
  ensure(ms <= 60_000, `first result after ${ms} ms`);
  return `@alpha-edits registered, ${list.length} videos with scores listed after ${ms} ms (limit 60000)`;
});

await check("AC12 scores", async () => {
  ensure(alphaId, "no reference channel registered");
  const r = await ok<{ videos: { youtube_video_id: string; score: number | null; age_bucket: string; is_short: boolean }[] }>("GET", `/insight/channels/${alphaId}/outliers`);
  // Worked by hand from contracts/fixtures/youtube/state.json as of INSIGHT_EPOCH with the default settings
  // (bucket bounds [7, 30, 90, 365] days, min bucket size 5, threshold 3): alphaVid001 (2026-11-10, 3.6 days) is
  // younger than 7 days and pending; alphaVid002 (10.6 days, 61,000 views) and alphaVid003 (24.6 days, 55,000) fill
  // [7, 30), alphaVid004 (73.6 days, 1,200,000) fills [30, 90); no bucket reaches 5 videos, so all three merge into
  // d7_plus with median 61,000. The shorts alphaShort1 and alphaShort2 are not scored.
  const expected: Record<string, { bucket: string; score: number }> = {
    alphaVid004: { bucket: "d7_plus", score: 1200000 / 61000 },
    alphaVid002: { bucket: "d7_plus", score: 61000 / 61000 },
    alphaVid003: { bucket: "d7_plus", score: 55000 / 61000 },
  };
  // The route lists the scored videos, highest score first.
  ensure(r.videos.map((v) => v.youtube_video_id).join() === Object.keys(expected).join(), `listed ${r.videos.map((v) => v.youtube_video_id).join(", ")}`);
  for (const v of r.videos) {
    const e = expected[v.youtube_video_id]!;
    ensure(!v.is_short && v.age_bucket === e.bucket && v.score !== null && Math.abs(v.score - e.score) < 1e-9, `${v.youtube_video_id}: ${v.age_bucket} ${v.score}, expected ${e.bucket} ${e.score}`);
  }
  const unscored = rows<{ id: string; bucket: string; short: number; score: number | null }>(
    "SELECT youtube_video_id AS id, age_bucket AS bucket, is_short AS short, score FROM ref_videos WHERE channel_id = ? AND score IS NULL ORDER BY youtube_video_id",
    alphaId,
  );
  ensure(
    JSON.stringify(unscored.map((u) => [u.id, u.short === 1 ? "short" : u.bucket])) === JSON.stringify([["alphaShort1", "short"], ["alphaShort2", "short"], ["alphaVid001", "pending"]]),
    `unscored ref_videos ${JSON.stringify(unscored)}`,
  );
  return `@alpha-edits as of ${new Date(INSIGHT_EPOCH).toISOString().slice(0, 10)}: alphaVid002 1.000, alphaVid003 ${(55000 / 61000).toFixed(3)}, alphaVid004 ${(1200000 / 61000).toFixed(3)} (bucket d7_plus, median 61,000), alphaVid001 pending, 2 shorts unscored: every value equals the hand-computed literal`;
});

await check("AC13", async () => {
  const job = await ok<{ id: string }>("POST", "/insight/my-videos/refresh");
  await waitFor("my-videos job", async () => {
    const j = await ok<{ status: string; error: string | null }>("GET", `/insight/jobs/${job.id}`);
    if (j.status === "failed") throw new CheckFailed(`my-videos job failed: ${j.error}`);
    return j.status === "done";
  }, 60_000);
  const list = await ok<{ videos: { youtube_video_id: string; impressions: number | null; ctr: number | null; ctr_source: string | null; retention_30s: number | null; diagnosis_status: string; diagnosis_stage: string | null }[] }>("GET", "/insight/my-videos");
  ensure(list.videos.length > 0, "empty my-videos grid");
  const low = list.videos.filter((v) => v.impressions !== null && v.impressions < 1000);
  ensure(low.every((v) => v.diagnosis_status === "insufficient_data"), `a video under 1,000 impressions is not insufficient_data`);
  const diagnosed = list.videos.filter((v) => v.diagnosis_status === "diagnosed");
  ensure(diagnosed.some((v) => v.diagnosis_stage !== null), "no diagnosed video with a stage");
  ensure(list.videos.some((v) => v.ctr !== null && v.retention_30s !== null), "no CTR and 30 s retention values for the charts");
  // The fixture channel has no video under 1,000 impressions, so the owner's manual input supplies one.
  const target = list.videos[0]!;
  type Stat = { ctr: number; impressions: number; ctr_source: string; diagnosis_status: string; diagnosis_stage: string | null };
  const few = await ok<Stat>("PUT", `/insight/my-videos/${target.youtube_video_id}/manual-ctr`, { ctr: 0.021, impressions: 500 });
  ensure(few.ctr_source === "manual" && few.diagnosis_status === "insufficient_data", `500 manual impressions: ${JSON.stringify(few)}`);
  const enough = await ok<Stat>("PUT", `/insight/my-videos/${target.youtube_video_id}/manual-ctr`, { ctr: 0.021, impressions: 5000 });
  ensure(enough.ctr_source === "manual" && enough.diagnosis_status === "diagnosed" && enough.diagnosis_stage === "ctr", `5,000 manual impressions at CTR 2.1%: ${JSON.stringify(enough)}`);
  const stages = [...new Set(diagnosed.map((v) => v.diagnosis_stage ?? "none"))].join(", ");
  return `${list.videos.length} API videos, ${diagnosed.length} diagnosed (stages ${stages}); manual input 500 impressions -> insufficient_data; 5,000 impressions at CTR 2.1% -> diagnosed at stage ctr, ctr_source manual`;
});

const searchAfterCollection = yt("search.list").length;
await check("AC30", async () => {
  const preview = await ok<{ job: unknown; quota: { estimated_units: number; estimated_search_calls: number; remaining_today: number } }>("POST", "/insight/discover", { query: "video editing workflow", dry_run: true });
  ensure(preview.job === null && preview.quota.estimated_search_calls >= 1 && preview.quota.estimated_units >= preview.quota.estimated_search_calls, `bad preview ${JSON.stringify(preview)}`);
  ensure(yt("search.list").length === searchAfterCollection, "the cost preview called search.list");
  discoverStartSeq = ytLog().length;
  const run = await ok<{ job: { id: string } }>("POST", "/insight/discover", { query: "video editing workflow", dry_run: false });
  await waitFor("discover job", async () => {
    const j = await ok<{ status: string; error: string | null }>("GET", `/insight/jobs/${run.job.id}`);
    if (j.status === "failed") throw new CheckFailed(`discover job failed: ${j.error}`);
    return j.status === "done";
  }, 60_000);
  const s = await ok<{ suggestions: { id: string; youtube_channel_id: string; basis: string; basis_ref: string; registered: boolean }[] }>("GET", "/insight/channel-suggestions");
  ensure(s.suggestions.length > 0, "no channel suggestions");
  ensure(s.suggestions.every((x) => x.basis_ref.length > 0), "a suggestion without evidence");
  ensure(!s.suggestions.some((x) => x.youtube_channel_id === "UCw0bRefAlpha00000000000"), "the registered reference channel was suggested");
  const pick = s.suggestions.find((x) => !x.registered)!;
  await ok("POST", `/insight/channel-suggestions/${pick.id}/register`);
  const channels = await ok<{ channels: { youtube_channel_id: string }[] }>("GET", "/insight/channels");
  ensure(channels.channels.some((c) => c.youtube_channel_id === pick.youtube_channel_id), "one-click register did not add the channel");
  const used = yt("search.list").length - searchAfterCollection;
  ensure(used === preview.quota.estimated_search_calls, `search.list calls ${used}, previewed ${preview.quota.estimated_search_calls}`);
  return `preview ${preview.quota.estimated_units} units / ${preview.quota.estimated_search_calls} search calls / ${preview.quota.remaining_today} left; ${s.suggestions.length} suggestions with evidence (${[...new Set(s.suggestions.map((x) => x.basis))].join(", ")}), registered excluded, ${pick.youtube_channel_id} registered in one click; search.list ${used}`;
});

// A reaches awaiting_approval.
let bundleA: ApprovalBundle | null = null;
await check("AC1a", async () => {
  const t0 = Date.now();
  const v = await untilStatus(A.id, "awaiting_approval");
  const gate = await ok<{ opened_by: string | null }>("GET", `/videos/${A.id}/draft-gate`);
  ensure(gate.opened_by === "timer", `draft gate opened by ${gate.opened_by}`);
  ensure(v.transcribe_language === "en", `video language ${v.transcribe_language}`);
  bundleA = await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`);
  // Owner writes on A until now: the runner's own write requests that name A or one of its cards, and what the
  // server recorded (re-order, selection and owner-edit orders, blocker decisions, approvals, answered
  // confirmations, draft-gate activity).
  const cardIds = new Set((await board(A.id)).cards.map((c) => c.id));
  const sent = ownerRequests.slice(ownerRequestsAtA).filter((r) => r.path.includes(A.id) || [...cardIds].some((id) => r.path.includes(id)));
  const stored = rows<{ orders: number; decisions: number; approvals: number; answered: number; activity: string | null }>(
    `SELECT (SELECT count(*) FROM orders WHERE video_id = ? AND kind != 'initial') AS orders,
            (SELECT count(*) FROM blocker_decisions WHERE video_id = ?) AS decisions,
            (SELECT count(*) FROM approvals WHERE video_id = ?) AS approvals,
            (SELECT count(*) FROM confirmations WHERE video_id = ? AND status != 'pending') AS answered,
            (SELECT last_owner_activity_at FROM draft_gate WHERE video_id = ?) AS activity`,
    A.id, A.id, A.id, A.id, A.id,
  )[0]!;
  const writes = sent.length + stored.orders + stored.decisions + stored.approvals + stored.answered + (stored.activity ? 1 : 0);
  ensure(writes === 0, `owner writes on A before awaiting_approval: requests ${JSON.stringify(sent)}, stored ${JSON.stringify(stored)}`);
  return `${A.id} reached awaiting_approval in ${Math.round((Date.now() - t0) / 1000)} s after the order with 0 owner writes (measured: 0 write requests naming A or its cards, 0 re-order/selection/owner-edit orders, 0 blocker decisions, 0 approvals, 0 answered confirmations, no draft-gate owner activity); draft gate opened_by timer; transcribe_language en`;
});

await check("real transcribe (fixture)", async () => {
  const vdir = join(DATA, A.id);
  const input = JSON.parse(readFileSync(join(vdir, "cards", "cut", "transcribe", "transcribe.in.json"), "utf8")) as { language: string; audio: string; versions: { hf_revision: string; model: string } };
  ensure(input.language === "en", `transcribe ran with language ${input.language}`);
  ensure(input.versions.hf_revision === TRANSCRIBE_DEFAULTS.versions.hf_revision, `hf_revision ${input.versions.hf_revision}`);
  ensure(input.audio.startsWith("/"), "transcribe got a relative audio path");
  const final = JSON.parse(readFileSync(join(vdir, "cards", "transcript", "transcript-final.json"), "utf8")) as { language: string; cues: { text: string }[] };
  const text = final.cues.map((c) => c.text).join(" ");
  ensure(final.language === "en" && final.cues.length >= 10, `transcript ${final.language} with ${final.cues.length} cues`);
  ensure(/\bpooh\b/i.test(text) && /\beeyore\b/i.test(text), `the LibriVox speech was not recognised: ${text.slice(0, 120)}`);
  return `${input.versions.model}@${input.versions.hf_revision.slice(0, 8)} (C9 defaults) on the 60 s fixture with language en: ${final.cues.length} English cues, starting "${text.slice(0, 60)}"`;
});

await check("AC3", async () => {
  const state = new Map<string, string>();
  const producers = new Map<string, string>();
  for (const c of cardManifest.cards) for (const o of c.outputs) producers.set(o.role, c.name);
  const isDone = (node: string) => {
    const s = state.get(node);
    return node === "draft" ? s === "open" : node === "approval" ? s === "approved" : s === "done";
  };
  let starts = 0;
  for (const e of videoEvents(A.id)) {
    if (e.type === "gate.state") state.set(e.gate, String(e.state));
    if (e.type !== "card.state") continue;
    if (e.to === "running" && e.from !== "rate_limited" && e.from !== "verifying") {
      const spec = cardManifest.cards.find((c) => c.name === e.card)!;
      const deps = [...spec.after, ...spec.inputs.roles.map((r) => producers.get(r)).filter((p): p is string => !!p)];
      const notDone = deps.filter((d) => !isDone(d));
      ensure(notDone.length === 0, `${e.card} started (seq ${e.seq}) while ${notDone.join(", ")} not done`);
      starts++;
    }
    state.set(e.card, e.to);
  }
  ensure(starts >= 14, `only ${starts} card starts seen on SSE`);
  return `${starts} card starts of ${A.id} on SSE; each began only after its order predecessors and data producers were done`;
});

await check("AC4 pass path", async () => {
  const done = checksOf(A.id).filter((c) => c.state === "done");
  const bad = done.filter((c) => c.status !== "passed" || c.machine.length === 0 || !c.machine.every((r) => r.pass) || (c.verdict !== null && c.verdict !== "pass"));
  ensure(bad.length === 0, `done cards without passing checks: ${bad.map((b) => `${b.card}(${b.status}, verdict ${b.verdict})`).join(", ")}`);
  const verified = done.filter((c) => c.verdict === "pass").length;
  return `${done.length} done cards of ${A.id}: every current attempt passed, all machine-check rows pass, ${verified} with an LLM verify verdict pass (the rest are tool-only cards without a verify step)`;
});

await check("AC4 rate limit", async () => {
  const waits = rows<{ attempt: number; status: string; wait_ms: number }>("SELECT attempt, status, json_extract(usage_json, '$.wait_ms') AS wait_ms FROM attempts WHERE video_id = ? AND card = 'metadata' ORDER BY started_at", A.id);
  ensure(waits.length === 1 && waits[0]!.attempt === 1 && waits[0]!.status === "passed" && waits[0]!.wait_ms >= 60_000, `metadata attempts ${JSON.stringify(waits)}`);
  const states = videoEvents(A.id).filter((e) => e.type === "card.state" && e.card === "metadata").map((e) => (e as { to: string }).to);
  ensure(states.includes("rate_limited"), `metadata states ${states.join(" -> ")}`);
  return `metadata's first worker call was rate limited (fake script ic1): ${states.join(" -> ")}, waited ${waits[0]!.wait_ms} ms inside attempt 1, which then passed; no extra attempt counted`;
});

await check("AC17", async () => {
  const adapters = rows<{ work: string | null; verify: string | null; n: number }>("SELECT work_adapter AS work, verify_adapter AS verify, count(*) AS n FROM attempts WHERE video_id = ? GROUP BY 1, 2", A.id);
  ensure(adapters.every((a) => (a.work === null || a.work === "fake") && (a.verify === null || a.verify === "api-fake-verifier" || a.verify === "fake")), `adapters ${JSON.stringify(adapters)}`);
  ensure(adapters.some((a) => a.work === "fake"), "no attempt ran on the fake work adapter");
  // 4.5 rule 2: a verify adapter equal to the work adapter is refused through the settings route.
  const same = await http<{ error: { code: string } }>("PUT", "/settings", { work_adapter: "fake", verify_adapter: "fake" });
  ensure(same.status === 400 && same.body.error.code === "invalid_settings", `verify = work answered ${same.status} ${JSON.stringify(same.body)}`);
  // A real switch through Settings, no code change: swap the two adapters and re-order thumbnail on A.
  await ok("PUT", "/settings", { work_adapter: "api-fake-verifier", verify_adapter: "fake" });
  const before = attemptCounts(A.id);
  await ok("POST", `/cards/${cardOf(await board(A.id), "thumbnail").id}/reorder`, { note: "IC1 AC17 adapter switch" });
  await sleep(800);
  await settle(A.id, { autoConfirm: true });
  await ok("PUT", "/settings", { work_adapter: "fake", verify_adapter: "api-fake-verifier" });
  const switched = rows<{ card: string; work: string | null; verify: string | null; status: string }>(
    "SELECT card, work_adapter AS work, verify_adapter AS verify, status FROM attempts WHERE video_id = ? AND card = 'thumbnail' ORDER BY started_at DESC LIMIT 1",
    A.id,
  )[0]!;
  ensure((attemptCounts(A.id).thumbnail ?? 0) > (before.thumbnail ?? 0), "thumbnail did not run again after the switch");
  ensure(switched.work === "api-fake-verifier" && switched.verify === "fake" && switched.status === "passed", `thumbnail attempt after the switch ${JSON.stringify(switched)}`);
  return `real runtime with cards/*/run.ts and the @studio/workers + @studio/workers-fake registries; settings picked work=fake verify=api-fake-verifier: ${adapters.map((a) => `${a.work}/${a.verify} x${a.n}`).join(", ")}; PUT /settings with verify = work = fake answered 400 invalid_settings; after PUT /settings work=api-fake-verifier verify=fake the thumbnail re-order ran on work ${switched.work}, verify ${switched.verify} (${switched.status}), then settings were switched back`;
});

// Web e2e against this server while A waits for approval (AC2, AC29, AC11/AC30 screens).
{
  const e2e = await runE2e(A.id);
  writeFileSync(join(ARTIFACTS, "web-e2e.txt"), e2e.tail);
  // The list reporter prints one ✓ or ✘ line per test; a test passes when its line has ✓.
  const lineOf = (name: string) => (e2e.tail.split("\n").find((l) => l.includes(` › ${name}`) && /[✓✘]/.test(l)) ?? "").trim().replace(/\s+/g, " ");
  for (const [ac, name] of [["AC2", "AC2:"], ["AC29", "AC29:"], ["AC11/AC30 screens", "AC11/AC30:"]] as const) {
    await check(ac, async () => {
      const line = lineOf(name);
      ensure(line.includes("✓"), `web e2e (exit ${e2e.code}, artifacts/ic1/web-e2e.txt): ${line || "test not run"}`);
      if (ac === "AC2") {
        const drawn = JSON.parse(readFileSync(BOARD_COUNTS, "utf8")) as { video_id: string; nodes: number; order_edges: number; data_edges: number };
        ensure(drawn.video_id === A.id && drawn.nodes === 18 && drawn.order_edges === 22 && drawn.data_edges === 37, `rendered board counts ${JSON.stringify(drawn)}`);
        return `apps/web e2e on the real server: ${line}; the rendered board of ${A.id} drew ${drawn.nodes} nodes, ${drawn.order_edges} order edges and ${drawn.data_edges} data edges (${BOARD_COUNTS.slice(REPO_ROOT.length + 1)})`;
      }
      return `apps/web e2e on the real server: ${line}`;
    });
  }
}

// AC10e on A (after upload).
await check("AC10e", async () => {
  const before = await board(A.id);
  const preOutputs = outputsOf(before);
  const preDigest = (await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`)).digest;
  const preInserts = yt("videos.insert").length;
  const captions = cardOf(before, "captions");
  // Decline.
  const o1 = await ok<{ id: string }>("POST", `/cards/${captions.id}/reorder`, { note: `IC1 AC10e decline: ${OWNER_CORRECTION}` });
  const pending = await waitFor("delete_reupload confirmation", async () => {
    const l = (await ok<ConfirmationList>("GET", `/videos/${A.id}/confirmations?status=pending`)).confirmations;
    return l.length > 0 ? l : null;
  }, 300_000);
  ensure(pending.length === 1 && pending[0]!.kind === "delete_reupload", `pending confirmations ${JSON.stringify(pending.map((c) => c.kind))}`);
  ensure(pending[0]!.detail.long_video && pending[0]!.order_id === o1.id, `confirmation detail ${JSON.stringify(pending[0])}`);
  ensure(yt("videos.insert").length === preInserts, "uploaded before the confirmation");
  await ok("POST", `/confirmations/${pending[0]!.id}`, { result: "declined" });
  const afterDecline = await settle(A.id);
  const restored = outputsOf(afterDecline);
  const changed = Object.keys(preOutputs).filter((r) => preOutputs[r] !== restored[r]);
  ensure(changed.length === 0, `roles not restored after decline: ${changed.join(", ")}`);
  const status = rows<{ status: string }>("SELECT status FROM orders WHERE id = ?", o1.id)[0]?.status;
  ensure(status === "discarded", `declined re-order is ${status}`);
  const digestAfterDecline = (await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`)).digest;
  ensure(digestAfterDecline === preDigest, "bundle digest changed after decline");
  ensure(yt("videos.insert").length === preInserts && yt("videos.delete").length === 0, "decline uploaded or deleted");
  // Accept.
  const shortsBefore = shortFiles(A.id);
  const insertsBeforeAccept = yt("videos.insert").length;
  await ok("POST", `/cards/${captions.id}/reorder`, { note: `IC1 AC10e accept: ${OWNER_CORRECTION}` });
  const p2 = await waitFor("second confirmation", async () => {
    const l = (await ok<ConfirmationList>("GET", `/videos/${A.id}/confirmations?status=pending`)).confirmations;
    return l.length > 0 ? l : null;
  }, 300_000);
  ensure(p2.length === 1, `${p2.length} pending confirmations for one re-order`);
  await ok("POST", `/confirmations/${p2[0]!.id}`, { result: "accepted" });
  const afterAccept = await settle(A.id);
  const newInserts = yt("videos.insert").slice(insertsBeforeAccept);
  const deletes = yt("videos.delete").length;
  const shortsAfter = shortFiles(A.id);
  const changedShorts = Object.keys(shortsAfter).filter((w) => shortsAfter[w] !== shortsBefore[w]).length;
  const expected = 1 + changedShorts;
  ensure(newInserts.length === expected, `videos.insert after accept ${newInserts.length}, expected ${expected} (long + ${changedShorts} of ${Object.keys(shortsAfter).length} shorts changed)`);
  ensure(deletes === expected, `videos.delete ${deletes}, expected ${expected}`);
  // metadata re-order does not upload. Then a second noted re-order of the same card, right after the first: its
  // new correction (fake answer work-metadata-noted-2.json) changes metadata's output again, and the metadata row's
  // cards before approval (metadata, review, listing, shorts) run again.
  const insertsBeforeMeta = yt("videos.insert").length;
  const metaOutputs = (b: CardBoard) => JSON.stringify(cardOf(b, "metadata").outputs.map((o) => [o.role, o.sha256]));
  const meta0 = metaOutputs(afterAccept);
  await ok("POST", `/cards/${cardOf(afterAccept, "metadata").id}/reorder`, { note: `IC1 AC10e metadata: ${OWNER_CORRECTION}` });
  await sleep(1000);
  const afterMeta1 = await settle(A.id);
  const meta1 = metaOutputs(afterMeta1);
  ensure(meta1 !== meta0, "the first noted metadata re-order left metadata's outputs unchanged");
  const countsBefore2 = attemptCounts(A.id);
  await ok("POST", `/cards/${cardOf(afterMeta1, "metadata").id}/reorder`, { note: `IC1 AC10e metadata again: second ${OWNER_CORRECTION}` });
  await sleep(1000);
  const afterMeta2 = await settle(A.id);
  ensure(metaOutputs(afterMeta2) !== meta1, "the second noted metadata re-order left metadata's outputs as the first one made them");
  const countsAfter2 = attemptCounts(A.id);
  const reran2 = Object.keys(countsAfter2).filter((c) => (countsAfter2[c] ?? 0) > (countsBefore2[c] ?? 0)).sort();
  ensure(reran2.join() === ["listing", "metadata", "review", "shorts"].join(), `second metadata re-order re-ran {${reran2.join(", ")}}, the metadata row before approval is {listing, metadata, review, shorts}`);
  ensure(yt("videos.insert").length === insertsBeforeMeta, "a metadata re-order changed the videos.insert count");
  return `decline: 1 delete_reupload confirmation (order ${o1.id}), roles restored, re-order discarded, digest unchanged, 0 inserts; accept: 1 confirmation, ${newInserts.length} videos.insert and ${deletes} videos.delete (long + ${changedShorts} changed of ${Object.keys(shortsAfter).length} shorts); two noted metadata re-orders back to back each changed metadata's outputs, the second re-ran ${reran2.join("+")}; videos.insert unchanged at ${insertsBeforeMeta}`;
});

// AC7 on A: the 12 rows of the plan 4.5 rule 3 table (docs/plan.md "재주문 또는 변경 | 다시 도는 카드 | 확인 필요"),
// written out here, not computed: each trigger must re-run exactly the cards of its row, downstream cards included.
// Every re-order carries a note with OWNER_CORRECTION, which changes the re-ordered card's output (wrapCard), so a
// row is not cut short by an unchanged role; the 6 cards that do not take re-orders answer 409.
type Confirm = "delete_reupload" | "none" | "if_video_final_changed" | "per_changed_short";
interface RuleRow {
  trigger: string;
  reruns: CardName[];
  confirmation: Confirm;
}
const RULE3_TABLE: RuleRow[] = [
  { trigger: "cut", reruns: ["cut", "transcript", "audio", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "render", "upload", "listing", "shorts", "publish", "wrapup"], confirmation: "delete_reupload" },
  { trigger: "transcript", reruns: ["transcript", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "render", "upload", "listing", "shorts", "publish"], confirmation: "delete_reupload" },
  { trigger: "audio", reruns: ["audio", "assemble", "review", "render", "upload", "listing", "shorts", "publish"], confirmation: "delete_reupload" },
  { trigger: "captions", reruns: ["captions", "assemble", "review", "render", "upload", "listing", "shorts", "publish"], confirmation: "delete_reupload" },
  { trigger: "motion", reruns: ["motion", "assemble", "review", "render", "upload", "listing", "shorts", "publish"], confirmation: "delete_reupload" },
  { trigger: "metadata", reruns: ["metadata", "review", "listing", "shorts", "publish"], confirmation: "none" },
  { trigger: "thumbnail", reruns: ["thumbnail", "review", "listing", "publish"], confirmation: "none" },
  { trigger: "review", reruns: ["review", "render", "listing", "publish"], confirmation: "if_video_final_changed" },
  { trigger: "shorts", reruns: ["shorts", "publish"], confirmation: "per_changed_short" },
  { trigger: "wrapup", reruns: ["wrapup"], confirmation: "none" },
  { trigger: "select captions.style | motion.seg.*", reruns: ["assemble", "review", "render", "upload", "listing", "shorts", "publish"], confirmation: "delete_reupload" },
  { trigger: "select meta.title | thumbnail.pick", reruns: ["listing", "publish"], confirmation: "none" },
];
const ruleRow = (trigger: string) => RULE3_TABLE.find((r) => r.trigger === trigger)!;
const NOT_REORDERABLE: CardName[] = ["preflight", "assemble", "render", "upload", "listing", "publish"];

const confirmationsOf = (vid: string) => rows<{ n: number }>("SELECT count(*) AS n FROM confirmations WHERE video_id = ? AND kind = 'delete_reupload'", vid)[0]!.n;
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * The early cutoff (C5) each row must show on the real cards, written out per row label, not computed: the cards of
 * the row that must NOT run again. Re-ordering cut changes the cut but keeps transcript.raw (the transcription of the
 * source recording), so transcript keeps transcript.final, and thumbnail and metadata, which read only roles derived
 * from it, keep every input. The plan's cut row (4.5 rule 3: "every card but preflight, stopping where a role's
 * sha256 is unchanged") allows this; docs/IC1.md "Plan deviations". Every other row has no cutoff.
 */
const EXPECTED_CUTOFF: Record<string, CardName[]> = {
  "re-order cut": ["transcript", "thumbnail", "metadata"],
};

/**
 * Runs one table trigger on a video and checks the set of cards that ran again against `expected` (the row, minus
 * the cards that cannot run at this point) and the delete_reupload confirmations against the row.
 *
 * The cards of the row that did not run again must equal the row's literal EXPECTED_CUTOFF, and the cards that ran
 * again must equal the row minus that literal, as an exact set (no card outside the row). Each literal cut-off card
 * must also have kept the sha256 of every input role, which is what the early cutoff stops on. The trigger's own
 * output must change. `triggers` are the re-ordered card, or the cards that read the selected slot.
 */
const inputRolesOf = (card: CardName) => cardManifest.cards.find((c) => c.name === card)!.inputs.roles as string[];
async function checkRow(vid: string, label: string, row: RuleRow, expected: CardName[], triggers: CardName[], run: () => Promise<void>): Promise<string> {
  const before = attemptCounts(vid);
  const confirmationsBefore = confirmationsOf(vid);
  const shortsBefore = shortFiles(vid);
  const b0 = await board(vid);
  const rolesBefore = outputsOf(b0);
  const finalBefore = rolesBefore["video.final"];
  await run();
  await sleep(800);
  const b = await settle(vid, { autoConfirm: true });
  const after = attemptCounts(vid);
  const reran = Object.keys(after).filter((c) => (after[c] ?? 0) > (before[c] ?? 0)) as CardName[];
  const rolesAfter = outputsOf(b);
  const changed = new Set(Object.keys({ ...rolesBefore, ...rolesAfter }).filter((r) => rolesBefore[r] !== rolesAfter[r]));
  const triggerRoles = triggers.flatMap((t) => b.cards.find((c) => c.card === t)!.outputs.map((o) => o.role));
  ensure(triggerRoles.some((r) => changed.has(r)), `${label}: the trigger left every output of ${triggers.join(", ")} unchanged`);
  const cutOff = EXPECTED_CUTOFF[label] ?? [];
  ensure(cutOff.every((c) => expected.includes(c)), `${label}: literal cutoff ${cutOff.join(", ")} is not inside the row`);
  const notRerun = expected.filter((c) => !reran.includes(c));
  ensure(sameSet(notRerun, cutOff), `${label}: the cards of the row that did not run again are {${notRerun.sort().join(", ")}}, the literal early cutoff is {${[...cutOff].sort().join(", ")}}`);
  const want = expected.filter((c) => !cutOff.includes(c));
  ensure(sameSet(reran, want), `${label}: re-ran {${[...reran].sort().join(", ")}}, the table row minus the literal cutoff is {${[...want].sort().join(", ")}}`);
  const inputChanged = cutOff.filter((c) => inputRolesOf(c).some((r) => changed.has(r)));
  ensure(inputChanged.length === 0, `${label}: ${inputChanged.join(", ")} did not run again although an input role changed (not an early cutoff)`);
  const confirmations = confirmationsOf(vid) - confirmationsBefore;
  const shortsAfter = shortFiles(vid);
  const changedShorts = Object.keys(shortsAfter).filter((w) => shortsAfter[w] !== shortsBefore[w]).length;
  const finalChanged = outputsOf(b)["video.final"] !== finalBefore;
  const wanted =
    row.confirmation === "delete_reupload" ? 1
    : row.confirmation === "none" ? 0
    : row.confirmation === "if_video_final_changed" ? (finalChanged ? 1 : 0)
    : changedShorts > 0 ? 1 : 0;
  ensure(confirmations === wanted, `${label}: ${confirmations} delete_reupload confirmations, the row needs ${wanted} (${row.confirmation})`);
  return `${label}: ${[...reran].sort().join("+")} (${confirmations} confirmation${confirmations === 1 ? "" : "s"}${cutOff.length ? `; early cutoff ${cutOff.join("+")}` : ""})`;
}

// Before the first approval publish waits for the approval gate and wrapup runs after publish, so those two cards
// of a row cannot run yet: they are taken out of the expected set and must not run. The wrapup row is checked
// after approval (AC7 wrapup).
const BEFORE_APPROVAL: CardName[] = ["publish", "wrapup"];
/** The cards whose C11 selection_slots take this slot (motion.seg.* takes motion.seg.1). */
const slotReaders = (slot: string) =>
  cardManifest.cards.filter((c) => (c.inputs.selection_slots ?? []).some((p: string) => p === slot || (p.endsWith(".*") && slot.startsWith(p.slice(0, -1))))).map((c) => c.name as CardName);
await check("AC7", async () => {
  const notes: string[] = [];
  let b = await board(A.id);
  for (const name of NOT_REORDERABLE) {
    const r = await http("POST", `/cards/${cardOf(b, name).id}/reorder`, { note: `IC1 AC7 ${name}` });
    ensure(r.status === 409, `${name} re-order answered ${r.status}`);
  }
  notes.push(`${NOT_REORDERABLE.join(", ")} re-orders 409`);
  const gate = (await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`)).gate;
  ensure(gate !== "approved", `A is already approved (${gate})`);
  const runnable = (row: RuleRow) => row.reruns.filter((c) => !BEFORE_APPROVAL.includes(c));
  for (const card of ["cut", "transcript", "audio", "captions", "motion", "metadata", "thumbnail", "review", "shorts"] as CardName[]) {
    const row = ruleRow(card);
    notes.push(await checkRow(A.id, `re-order ${card}`, row, runnable(row), [card], async () => {
      b = await board(A.id);
      await ok("POST", `/cards/${cardOf(b, card).id}/reorder`, { note: `IC1 AC7 ${card}: ${OWNER_CORRECTION}` });
    }));
  }
  const selections: [string, string][] = [
    ["captions.style", "select captions.style | motion.seg.*"],
    ["motion.seg.1", "select captions.style | motion.seg.*"],
    ["meta.title", "select meta.title | thumbnail.pick"],
    ["thumbnail.pick", "select meta.title | thumbnail.pick"],
  ];
  for (const [slot, trigger] of selections) {
    const row = ruleRow(trigger);
    notes.push(await checkRow(A.id, `select ${slot}`, row, runnable(row), slotReaders(slot), async () => {
      const value = await otherCandidate(A.id, slot);
      ensure(value, `no other candidate for ${slot}`);
      await ok("PUT", `/videos/${A.id}/selections`, { selections: [{ slot, value }] });
    }));
  }
  return `11 of the 12 literal rule 3 rows (9 re-orders, 4 selection slots; wrapup after approval), each re-ran exactly its row's cards minus publish and wrapup (A not approved yet) and minus the row's literal early cutoff (whose inputs all kept their sha256), the trigger's own output changed, with the row's confirmations; ${notes.join("; ")}`;
});

// Video B: AC19 draft gate and AC4 three failed verifications.
const B = await order("IC1 B");
failRender.add(B.id);
await check("AC19", async () => {
  const first = await waitFor("B draft timer counting", async () => {
    const g = await ok<{ state: string; started_at: string | null }>("GET", `/videos/${B.id}/draft-gate`);
    return g.state === "counting" ? g : null;
  }, 600_000);
  for (let i = 0; i < 5; i++) {
    await video(B.id);
    await board(B.id);
    await ok("GET", `/videos/${B.id}/selections`);
    await sleep(100);
  }
  const g1 = await ok<{ state: string; started_at: string | null }>("GET", `/videos/${B.id}/draft-gate`);
  ensure(g1.started_at === first.started_at, "GETs reset the draft timer");
  const insertsBefore = insertsOf(B.id);
  const reviewRuns = attemptCounts(B.id).review ?? 0;
  const seqBefore = events.length;
  await ok("POST", `/cards/${cardOf(await board(B.id), "metadata").id}/reorder`, { note: `IC1 AC19 before the gate: ${OWNER_CORRECTION}` });
  const open = await waitFor("B draft gate open", async () => {
    const g = await ok<{ state: string; started_at: string | null; opened_at: string | null; opened_by: string | null }>("GET", `/videos/${B.id}/draft-gate`);
    return g.state === "open" ? g : null;
  }, DRAFT_GATE_MS + 120_000);
  ensure(open.opened_by === "timer", `opened by ${open.opened_by}`);
  ensure((attemptCounts(B.id).review ?? 0) > reviewRuns, "review did not re-run after the metadata re-order");
  // SSE after the re-order: draft gate states and timer ticks (a stopped timer has no started_at or is paused).
  const gateStates = events
    .slice(seqBefore)
    .filter((e) => "video_id" in e && e.video_id === B.id && ((e.type === "gate.state" && e.gate === "draft") || e.type === "draft.timer"))
    .map((e) => (e.type === "gate.state" ? String(e.state) : e.type === "draft.timer" && (e.started_at === null || e.paused) ? "timer-stopped" : "timer"));
  ensure(gateStates.some((s) => s === "waiting" || s === "timer-stopped"), `the timer did not stop while review was stale: ${gateStates.join(" -> ")}`);
  ensure(open.started_at !== first.started_at, "the timer did not start again after review was done again");
  const measured = Date.parse(open.opened_at!) - Date.parse(open.started_at!);
  ensure(measured >= DRAFT_GATE_MS - 50, `opened ${measured} ms after the restart, timeout ${DRAFT_GATE_MS}`);
  ensure(insertsOf(B.id) === insertsBefore && insertsBefore === 0, "videos.insert before the draft gate opened");
  return `5 rounds of GETs kept started_at ${first.started_at}; metadata re-order before the gate made 0 uploads, review re-ran, gate ${gateStates.join(" -> ")}; timer restarted at ${open.started_at} and opened by timer ${measured} ms later`;
});

await check("AC4 three failures", async () => {
  const c = await waitFor("B render needs_owner", async () => {
    const r = cardOf(await board(B.id), "render");
    return r.state === "needs_owner" ? r : null;
  }, 600_000);
  const attempts = rows<{ attempt: number; status: string }>("SELECT attempt, status FROM attempts WHERE video_id = ? AND card = 'render' ORDER BY attempt", B.id);
  ensure(c.attempt === 3 && attempts.map((a) => a.status).join(",") === "failed,failed,needs_owner", `render attempts ${JSON.stringify(attempts)}`);
  ensure(insertsOf(B.id) === 0, "B uploaded");
  return `${B.id} render failed machine checks 3 times (the IC1 steering row ic1.render_steered): attempts ${attempts.map((a) => `${a.attempt}:${a.status}`).join(" ")}, card needs_owner, 0 uploads`;
});

// Videos C and D: AC27 per-blocker decisions; AC10c upload resume across a server restart on C.
// The real review card raises the privacy blockers from scripted fake worker answers (change 014 item 6). C
// (scripts/ic1-video-c.json): review finds a bystander's face (privacy.face on the proxy), plus the steered
// machine_check blocker (wrapCard). D (scripts/ic1-video-d.json): review finds a readable licence plate
// (privacy.plate on the proxy); blocker ids are content-addressed (card, scope, rule, target sha256), so D's other
// rule gives it its own id. Each script is in the video folder long before review runs.
const C = await order("IC1 C", "en", "ic1-video-c");
machineBlocker.add(C.id);
const D = await order("IC1 D", "en", "ic1-video-d");

interface OpenBlocker {
  blocker: { id: string; scope: string };
  status: string;
}
const blockersOf = async (vid: string): Promise<OpenBlocker[]> => (await board(vid)).cards.flatMap((c) => c.open_blockers as OpenBlocker[]);

await check("AC27", async () => {
  const [bc, bd] = await Promise.all(
    [C.id, D.id].map((vid) => waitFor(`${vid} privacy blocker`, async () => {
      const l = await blockersOf(vid);
      return l.some((b) => b.blocker.scope === "privacy") && cardOf(await board(vid), "render").state !== "running" ? l : null;
    }, 600_000)),
  );
  await sleep(2000);
  ensure(insertsOf(C.id) === 0 && insertsOf(D.id) === 0, "videos.insert before the owner decision");
  const pc = bc!.find((b) => b.blocker.scope === "privacy")!;
  const mc = bc!.find((b) => b.blocker.scope === "machine_check")!;
  const pd = bd!.find((b) => b.blocker.scope === "privacy")!;
  const badValue = await http("POST", `/blockers/${pc.blocker.id}/decision`, { decision: "maybe" });
  ensure(badValue.status === 400, `bad decision value answered ${badValue.status}`);
  const onMachine = await http("POST", `/blockers/${mc.blocker.id}/decision`, { decision: "yes" });
  ensure(onMachine.status === 409, `decision on a machine_check blocker answered ${onMachine.status}`);
  // AC10c set-up: C's long-video upload stalls once its resumable session is open, so the server is stopped
  // with that upload in flight (see AC10c).
  holdNextUpload();
  await ok("POST", `/blockers/${pd.blocker.id}/decision`, { decision: "no", note: "IC1: not this one" });
  await ok("POST", `/blockers/${pc.blocker.id}/decision`, { decision: "yes", note: "IC1: blurred later" });
  const decisions = rows<{ decision: string; target_sha256: string }>("SELECT decision, sha256 AS target_sha256 FROM blocker_decisions WHERE blocker_id IN (?, ?)", pc.blocker.id, pd.blocker.id);
  ensure(decisions.length === 2 && decisions.every((d) => /^[0-9a-f]{64}$/.test(d.target_sha256)), `decision rows ${JSON.stringify(decisions)}`);
  ensure(pc.blocker.id !== pd.blocker.id, "C and D share a blocker id");
  const dHeld = await waitFor("D upload held after no", async () => {
    const b = await board(D.id);
    const h = b.cards.filter((c) => c.state === "held").map((c) => c.card);
    return h.length > 0 ? h : null;
  }, 300_000);
  await sleep(2000);
  ensure(insertsOf(D.id) === 0, "D uploaded after no");
  const dStatus = (await board(D.id)).cards.filter((c) => c.state === "held").map((c) => c.card);
  ensure(dStatus.join() === dHeld.join(), `D held cards changed: ${dStatus.join(", ")}`);
  return `C and D: 0 videos.insert before the decision; bad value 400; machine_check decision 409; decision rows kept with target sha256; D "no" -> ${dStatus.join(", ")} held with 0 uploads; C "yes" -> upload proceeds (checked under AC10c)`;
});

await check("AC10c", async () => {
  const uri = await held!.session;
  const pending = rows<{ id: string; status: string; resumable_uri: string | null; idempotency_marker: string }>("SELECT id, status, resumable_uri, idempotency_marker FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload'", C.id);
  ensure(pending.length === 1 && pending[0]!.status === "pending" && pending[0]!.resumable_uri === uri, `before the restart: ${JSON.stringify(pending)}`);
  const marker = pending[0]!.idempotency_marker;
  log("stopping the server with C's upload in flight");
  const stopping = shutdown();
  held!.drop();
  await stopping;
  const stoppedDb = new DatabaseSync(ENV.STUDIO_DB!, { readOnly: true });
  const after = stoppedDb.prepare("SELECT status FROM publish_actions WHERE id = ?").get(pending[0]!.id) as { status: string };
  stoppedDb.close();
  ensure(after.status === "pending", `upload action ${after.status} after the stop`);
  await boot();
  await untilStatus(C.id, "awaiting_approval");
  const actions = rows<{ status: string; target_youtube_id: string | null }>("SELECT status, target_youtube_id FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload'", C.id);
  ensure(actions.length === 1 && actions[0]!.status === "done" && actions[0]!.target_youtube_id, `upload actions after the restart ${JSON.stringify(actions)}`);
  const inserts = yt("videos.insert").filter((r) => (r.args as { marker?: string }).marker === marker);
  const resumes = yt("videos.insert.resume").filter((r) => (r.args as { uri?: string }).uri === uri);
  ensure(inserts.length === 1, `${inserts.length} videos.insert with marker ${marker}`);
  ensure(fake.video(actions[0]!.target_youtube_id)?.privacyStatus === "private", "the uploaded video is not on the channel as private");
  return `server stopped while C's upload (session ${uri}) was in flight, action stayed pending; after the restart recovery resumed it (${resumes.length} resume request); exactly 1 videos.insert with ${marker} and 1 done action -> ${actions[0]!.target_youtube_id} (private); C reached awaiting_approval`;
});

if (!up) await boot();

// Approve A: publish, wrapup, AC1b, AC10c publish retry, AC8, AC9. A's first publish attempt is steered to fail
// after it ran (failPublishOnce), so publish runs twice on one approval.
const approvalSeq = ytLog().length;
failPublishOnce.add(A.id);
await check("AC1b", async () => {
  await settle(A.id);
  const bundle = await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`);
  ensure(bundle.gate === "ready", `approval gate ${bundle.gate}`);
  ensure(bundle.pinned_comment, "the bundle has no pinned comment");
  const ytId = rows<{ target: string }>("SELECT target_youtube_id AS target FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload' AND status = 'done' ORDER BY created_at DESC LIMIT 1", A.id)[0]!.target;
  await ok("POST", `/videos/${A.id}/approval`, { digest: bundle.digest });
  await untilStatus(A.id, "done", 300_000);
  const b = await settle(A.id);
  const missing = b.cards.filter((c) => c.state !== "done" || c.outputs.length === 0 || !c.outputs.every((o) => /^[0-9a-f]{64}$/.test(o.sha256)));
  ensure(missing.length === 0, `cards without done outputs: ${missing.map((c) => `${c.card}:${c.state}`).join(", ")}`);
  const checks = checksOf(A.id);
  // Change 015: publish posts the approved comment with commentThreads.insert (Data API) and pinning it is a Studio
  // action (C12). IC1 has no StudioDriver, so the publish card's minor row publish.pinned_comment passes with
  // "comment present, pin not confirmed by Studio", the pin is an owner task, and yt.published reads present=true,
  // pinned=null. Every machine-check row of every card passes.
  const pinned = checks.find((c) => c.card === "publish")?.machine.filter((r) => r.id === "publish.pinned_comment") ?? [];
  ensure(pinned.length === 1 && pinned[0]!.pass && pinned[0]!.severity === "minor" && pinned[0]!.detail === "comment present, pin not confirmed by Studio", `publish.pinned_comment rows ${JSON.stringify(pinned)}`);
  // The publish card read A's owner comments back through the publishing port (commentThreads.list after the insert).
  const inserted = yt("commentThreads.insert").filter((r) => r.seq > approvalSeq);
  ensure(inserted.length === 1, `${inserted.length} commentThreads.insert after approval`);
  const readback = yt("commentThreads.list").filter((r) => r.seq > inserted[0]!.seq && (r.args as { videoId?: string }).videoId === ytId);
  ensure(readback.length > 0, `no commentThreads.list readback of ${ytId} after the comment insert`);
  const publishedPath = cardOf(b, "publish").outputs.find((o) => o.role === "yt.published")!.path;
  const published = JSON.parse(readFileSync(join(DATA, A.id, publishedPath), "utf8")) as { pinned_comment: { text: string; present: boolean; pinned: boolean | null }; studio: { kind: string; status: string }[] };
  ensure(published.pinned_comment.text === bundle.pinned_comment && published.pinned_comment.present && published.pinned_comment.pinned === null, `yt.published pinned_comment ${JSON.stringify(published.pinned_comment)}`);
  const pinTask = published.studio.find((t) => t.kind === "pin_comment");
  ensure(pinTask?.status === "owner", `yt.published studio pin_comment ${JSON.stringify(pinTask)}`);
  const studioRows = checks.flatMap((c) => c.machine.filter((r) => r.id.startsWith("publish.studio.")).map((r) => r.id));
  ensure(studioRows.length === 0, `publish.studio.* rows without a StudioDriver: ${studioRows.join(", ")}`);
  const failing = checks.flatMap((c) => c.machine.filter((r) => !r.pass).map((r) => `${c.card}:${r.id}`));
  const noChecks = checks.filter((c) => c.machine.length === 0 || c.status !== "passed" || (c.verdict !== null && (c.verdict !== "pass" || c.verdictRows === 0)));
  ensure(checks.length === 16 && failing.length === 0 && noChecks.length === 0, `failing rows ${failing.join(", ")}; cards without passing check JSON: ${noChecks.map((c) => c.card).join(", ")}`);
  const verified = checks.filter((c) => c.verdict !== null).length;
  return `after approval all 16 cards of ${A.id} are done with output sha256s and passed attempts; every machine-check row passes, publish.pinned_comment (minor) "${pinned[0]!.detail}": the comment was posted with 1 commentThreads.insert and read back with ${readback.length} commentThreads.list of ${ytId}, yt.published reads present=true, pinned=null and the pin is an owner task (no StudioDriver in IC1); ${verified} cards also have a pass verify verdict JSON`;
});

// AC10c "never posted twice" across a publish retry: attempt 1 posted the pinned comment and then failed (steered);
// attempt 2 found the done insert_comment action, read the comment back and reused it.
await check("AC10c publish retry", async () => {
  const attempts = rows<{ attempt: number; status: string }>("SELECT attempt, status FROM attempts WHERE video_id = ? AND card = 'publish' ORDER BY attempt", A.id);
  const statuses = attempts.map((a) => `${a.attempt}:${a.status}`).join(" ");
  ensure(statuses === "1:failed 2:passed", `publish attempts ${statuses}`);
  const failedRows = rows<{ output_json: string }>("SELECT output_json FROM attempts WHERE video_id = ? AND card = 'publish' AND attempt = 1", A.id);
  ensure(failedRows[0]?.output_json, "publish attempt 1 has no output (it did not run to the end)");
  const inserted = yt("commentThreads.insert").filter((r) => r.seq > approvalSeq);
  ensure(inserted.length === 1, `${inserted.length} commentThreads.insert after approval over 2 publish attempts`);
  const comments = rows<{ id: string; status: string }>("SELECT id, status FROM publish_actions WHERE video_id = ? AND kind = 'insert_comment'", A.id);
  ensure(comments.length === 1 && comments[0]!.status === "done", `insert_comment actions ${JSON.stringify(comments)}`);
  const readbacks = rows<{ n: number }>("SELECT count(*) AS n FROM quota_ledger WHERE publish_action_id = ? AND method = 'commentThreads.list' AND purpose = 'readback'", comments[0]!.id)[0]!.n;
  ensure(readbacks === 2, `${readbacks} commentThreads.list readbacks booked to the comment action, expected 2 (the insert's and attempt 2's before it reused the comment)`);
  return `publish attempts ${statuses} on one approval (attempt 1 steered to fail after it ran); 1 commentThreads.insert after approval and 1 insert_comment action (${comments[0]!.id}); 2 commentThreads.list readbacks booked to that action: the insert's, and attempt 2's before it reused the comment`;
});

// The 10th rule 3 row: wrapup re-runs alone (only possible once publish is done).
await check("AC7 wrapup", async () =>
  checkRow(A.id, "re-order wrapup", ruleRow("wrapup"), ruleRow("wrapup").reruns, ["wrapup"], async () => {
    await ok("POST", `/cards/${cardOf(await board(A.id), "wrapup").id}/reorder`, { note: `IC1 AC7 wrapup: ${OWNER_CORRECTION}` });
  }),
);

// An ApprovalToken PublishGuard issued for A's current approval; AC9 then changes the bundle, which makes it stale.
let staleToken: ApprovalToken | null = null;
try {
  staleToken = await rt.publishing.port(A.id, "publish").requireApproved(A.id, "set_privacy");
} catch (err) {
  log(`no approval token for A before AC9: ${err instanceof Error ? err.message : String(err)}`);
}

await check("AC8", async () => {
  const log = ytLog();
  const before = log.filter((r) => r.seq <= approvalSeq);
  const setPublic = log.filter((r) => JSON.stringify(r.args).includes('"public"'));
  ensure(setPublic.every((r) => r.seq > approvalSeq), `setPrivacy(public) before approval at seq ${setPublic.map((r) => r.seq).join(",")}`);
  ensure(setPublic.length > 0, "no setPrivacy(public) after approval either");
  const studio = rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions WHERE kind LIKE 'studio_%'")[0]!.n;
  ensure(studio === 0, `${studio} studio actions`);
  // Change 015: the pinned comment is one approved insert_comment action, charged 50 units, read back by commentThreads.list.
  const comments = rows<{ id: string; status: string }>("SELECT id, status FROM publish_actions WHERE video_id = ? AND kind = 'insert_comment'", A.id);
  ensure(comments.length === 1 && comments[0]!.status === "done", `insert_comment actions ${JSON.stringify(comments)}`);
  const charged = rows<{ method: string; units: number; purpose: string }>("SELECT method, units, purpose FROM quota_ledger WHERE publish_action_id = ?", comments[0]!.id);
  ensure(charged.some((q) => q.method === "commentThreads.insert" && q.units === 50 && q.purpose === "publish"), `quota of the comment insert ${JSON.stringify(charged)}`);
  ensure(charged.some((q) => q.method === "commentThreads.list" && q.purpose === "readback"), `no commentThreads.list readback booked to the comment insert: ${JSON.stringify(charged)}`);
  const deletes = before.filter((r) => r.endpoint === "videos.delete").length;
  const confirmed = rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions WHERE kind = 'delete_video' AND confirmation_id IS NOT NULL")[0]!.n;
  ensure(deletes === confirmed, `${deletes} deletes before approval, ${confirmed} with a ConfirmationToken`);
  ensure(fake.refused.length === 0, `refused writes ${JSON.stringify(fake.refused)}`);
  return `request log ${YT_LOG.slice(REPO_ROOT.length + 1)}: 0 setPrivacy(public) before approval (first public write at seq ${setPublic[0]!.seq} > approval at ${approvalSeq}), 0 studio actions, 1 insert_comment action (commentThreads.insert 50 units, commentThreads.list readback), ${deletes} videos.delete before approval all with a delete_reupload ConfirmationToken`;
});

await check("AC9", async () => {
  const value = await otherCandidate(A.id, "meta.title");
  ensure(value, "no other meta.title candidate");
  const approved = await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`);
  ensure(approved.gate === "approved" && approved.approval, `gate before change ${approved.gate}`);
  await ok("PUT", `/videos/${A.id}/selections`, { selections: [{ slot: "meta.title", value }] });
  // listing runs again with the new title; publish then waits (stale) for a new approval.
  const after = await waitFor("a new bundle digest", async () => {
    const b = await board(A.id);
    if (cardOf(b, "listing").state !== "done") return null;
    const bundle = await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`);
    return bundle.digest !== approved.digest ? bundle : null;
  }, 120_000);
  ensure(after.gate !== "approved" && (after.approval === null || (!after.approval.valid && after.approval.digest === approved.digest)), `approval still valid: gate ${after.gate}, ${JSON.stringify(after.approval)}`);
  const publish = cardOf(await board(A.id), "publish").state;
  ensure(publish !== "running" && publish !== "done", `publish ${publish} without a new approval`);
  return `meta.title changed after approval: digest ${approved.digest.slice(0, 12)} -> ${after.digest.slice(0, 12)}, the old approval reads valid=${after.approval?.valid ?? "none"} and the gate is ${after.gate} (approve again), publish ${publish} until approved again`;
});

// docs/plan.md 535: setPrivacy(public) without a valid approval is refused by PublishGuard before any request.
await check("setPrivacy(public) refused without approval", async () => {
  const cId = rows<{ target: string }>("SELECT target_youtube_id AS target FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload' AND status = 'done' ORDER BY created_at DESC LIMIT 1", C.id)[0]!.target;
  const aId = rows<{ target: string }>("SELECT target_youtube_id AS target FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload' AND status = 'done' ORDER BY created_at DESC LIMIT 1", A.id)[0]!.target;
  ensure(staleToken, "no ApprovalToken was taken for A before AC9");
  const attempt = async (vid: string, ytId: string, token: ApprovalToken | null) => {
    const logBefore = ytLog().length;
    const actionsBefore = rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions")[0]!.n;
    const privacyBefore = fake.video(ytId)?.privacyStatus;
    let refusal: { name: string; code: string; message: string } | null = null;
    try {
      await rt.publishing.port(vid as Video["id"], "publish").write.setPrivacy(ytId, "public", token as ApprovalToken);
    } catch (err) {
      const e = err as { name?: string; code?: string; message?: string };
      refusal = { name: e.name ?? "", code: e.code ?? "", message: e.message ?? String(err) };
    }
    ensure(refusal?.name === "PublishGuardError", `setPrivacy(${ytId}, public) was not refused by the guard: ${JSON.stringify(refusal)}`);
    ensure(ytLog().length === logBefore, `${ytLog().length - logBefore} new request log lines`);
    ensure(rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions")[0]!.n === actionsBefore, "a publish_actions row was written");
    ensure(fake.video(ytId)?.privacyStatus === privacyBefore, `privacy of ${ytId} changed to ${fake.video(ytId)?.privacyStatus}`);
    return `${refusal!.code} (${privacyBefore} stays ${privacyBefore})`;
  };
  const none = await attempt(C.id, cId, null);
  ensure(fake.video(cId)?.privacyStatus === "private", `C's upload ${cId} is not private`);
  const stale = await attempt(A.id, aId, staleToken);
  return `no approval: setPrivacy(${cId} of C, public) without a token -> PublishGuardError ${none}; stale approval: A's ApprovalToken from before AC9 on ${aId} -> PublishGuardError ${stale}; 0 new request log lines and 0 publish_actions rows both times`;
});

await check("AC14", async () => {
  ensure(searchAfterCollection === searchBeforeInsight && searchBeforeInsight === 0, `search.list during reference collection: ${searchAfterCollection}`);
  const outside = yt("search.list").filter((r) => r.seq <= discoverStartSeq);
  ensure(discoverStartSeq > 0 && outside.length === 0, `search.list in the request log outside discovery: seq ${outside.map((r) => r.seq).join(",")}`);
  const discoverRows = rows<{ purpose: string; n: number }>("SELECT purpose, count(*) AS n FROM quota_ledger WHERE method = 'search.list' GROUP BY purpose");
  ensure(discoverRows.every((r) => r.purpose === "discover"), `search.list booked to ${JSON.stringify(discoverRows)}`);
  const ledger = rows<{ n: number }>("SELECT count(*) AS n FROM quota_ledger")[0]!.n;
  const logged = readFileSync(YT_LOG, "utf8").trim().split("\n").length;
  ensure(ledger === fake.requests.length && logged === fake.requests.length, `ledger rows ${ledger}, requests ${fake.requests.length}, log lines ${logged}`);
  return `request log: 0 search.list before the owner pressed discover (seq ${discoverStartSeq}), ${yt("search.list").length} after; search.list only with purpose discover (${discoverRows.map((r) => r.n).join("")}); quota_ledger rows ${ledger} = fake YouTube requests ${fake.requests.length} = log lines ${logged}`;
});

await check("AC10e/AC19 request log", async () => {
  const inserts = yt("videos.insert").length;
  const expected = rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions WHERE kind = 'insert_video'")[0]!.n;
  ensure(inserts === expected && inserts > 0, `videos.insert in the log ${inserts}, insert_video actions ${expected}`);
  const perVideo = rows<{ video_id: string; n: number }>("SELECT video_id, count(*) AS n FROM publish_actions WHERE kind = 'insert_video' GROUP BY video_id");
  ensure(!perVideo.some((r) => r.video_id === B.id || r.video_id === D.id), "B or D uploaded");
  return `videos.insert in the log: ${inserts} = insert_video actions ${expected}; insert_video actions per video ${perVideo.map((r) => `${r.video_id.slice(-6)}:${r.n}`).join(" ")}; B (gate/needs_owner) and D (held) none`;
});

if (up) await shutdown();

// ------------------------------------------------------------------------------------------------ report

writeFileSync(join(ARTIFACTS, "summary.json"), `${JSON.stringify({ results }, null, 2)}\n`);
process.stdout.write("\nIC1 results\n");
for (const r of results) process.stdout.write(`${r.pass ? "PASS" : "FAIL"} ${r.ac}: ${r.proof}\n`);
const failed = results.filter((r) => !r.pass).length;
process.stdout.write(`\n${results.length - failed}/${results.length} passed; request log ${YT_LOG.slice(REPO_ROOT.length + 1)}\n`);
process.exit(failed === 0 ? 0 : 1);
