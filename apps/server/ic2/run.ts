// `pnpm ic2` (docs/plan.md:665, brief docs/briefs/ic2.md): real cards, real workers, fake YouTube. One command that
// runs the integrated stack and checks the IC2 acceptance criteria end to end. The stack: the real server
// (createSteeredRuntime + buildServer on 127.0.0.1), the engine, the 16 real cards/<card>/run.ts, the real worker
// adapters (work claude-cli on Opus, verify codex-cli) for the main 60 s order and its re-orders, the real media
// tools (STUDIO_TOOLS=real), the publishing and insight services over the W0b fake YouTube replayer, the WS5b fake
// Studio page (headless Chrome, every request answered locally), and the web e2e pointed at that server.
//
// `pnpm ic2 --fake-workers` runs the same checks with the fake adapters (work "fake", verify "api-fake-verifier");
// lines that need a real worker are reported `skipped (needs real workers)`, never as pass.
// `pnpm ic2 --only ac20` runs AC20 alone (its four live calls and the codex sandbox probe) and exits with its result.
//
// Everything IC1 checks runs first as `pnpm ic1` (fake workers; its steered rows stay there) and its lines are
// reported here as "IC1 <ac>". Then the IC2 checks. Worker answers are cached by input_sha256 under
// artifacts/ic2-cache/, so a rerun repeats no unchanged worker call (ic2/workers.ts). Every real-worker line prints
// how many of its worker calls were live and how many cached, and fails with "no live worker call" when all came
// from the cache, unless IC2_ALLOW_CACHED=1 (then it prints `pass (cached)`). AC20 is never cached.
//
// Output: one line per check with pass, fail or skipped and its proof, and under artifacts/ic2/ (git-ignored):
// youtube-requests.jsonl, studio-requests.jsonl, worker-calls.jsonl, proxy-requests.jsonl, summary.json, run/.
// Exit code 1 when any check fails.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { cardManifest, type ApprovalBundle, type CardBoard, type CardName, type ConfirmationList, type SseEvent, type Video } from "@studio/contracts";
import { VIDEO_SCRIPT_FILE, type FakeWorkerScript } from "@studio/workers-fake";
import { FAKE_YOUTUBE_STATE, FakeYouTube, type FakeYouTubeState } from "@studio/youtube/fake";
import { publishingStudioDriver } from "@studio/publishing/studio";
import { FakeStudio, fakeStudioBrowser } from "../../../packages/publishing/studio/testing/index.ts";
import { buildServer } from "../src/app.ts";
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";
import { REPO_ROOT, createSteeredRuntime, type Runtime } from "../src/runtime.ts";
// AC20 tests the retired subscription CLIs; fake diagnostics must not even import their launchers.
const runAc20:typeof import("./ac20.ts").runAc20=(...args)=>import("./ac20.ts").then(m=>m.runAc20(...args));
import { recordingRegistry, type WorkerCallRecord } from "./workers.ts";

// ------------------------------------------------------------------------------------------------ setup

const FAKE = process.argv.includes("--fake-workers");
if (!FAKE) {
  process.stderr.write("IC2 live subscription workers have been retired. Use pnpm ic2 --fake-workers, or run the native Theia acceptance test (theia-native-e2e). No account or model was accessed.\n");
  process.exit(2);
}
const ARTIFACTS = join(REPO_ROOT, "artifacts", "ic2");
const CACHE = join(REPO_ROOT, "artifacts", "ic2-cache");
const YT_LOG = join(ARTIFACTS, "youtube-requests.jsonl");
const STUDIO_LOG = join(ARTIFACTS, "studio-requests.jsonl");
const WORKER_LOG = join(ARTIFACTS, "worker-calls.jsonl");
const PROXY_LOG = join(ARTIFACTS, "proxy-requests.jsonl");
const RECORDING = join(REPO_ROOT, "contracts", "fixtures", "recording", "ic1-60s.mp4");
const WORK = join(ARTIFACTS, "run");
const CLAUDE_MODEL = "opus";
mkdirSync(ARTIFACTS, { recursive: true });

// `pnpm ic2 --only ac20`: AC20's live calls and its codex sandbox probe, nothing else (no IC1, no server, no other
// real worker). Its logs go to artifacts/ic2/ac20-only/, so the last full run's logs stay as they were.
const onlyAt = process.argv.indexOf("--only");
if (onlyAt >= 0) {
  const only = process.argv[onlyAt + 1];
  if (only !== "ac20" || FAKE) {
    process.stderr.write(`--only takes "ac20" (real workers, without --fake-workers); got ${only ?? "nothing"}\n`);
    process.exit(2);
  }
  const dir = join(ARTIFACTS, "ac20-only");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = await runAc20({ proxyLog: join(dir, "proxy-requests.jsonl"), workerLog: join(dir, "worker-calls.jsonl"), evidenceFile: join(dir, "ac20-evidence.json"), claudeModel: CLAUDE_MODEL, logsLabel: "artifacts/ic2/ac20-only/proxy-requests.jsonl, ac20-evidence.json" });
  const exitCode = r.status === "pass" ? 0 : 1;
  writeFileSync(join(dir, "summary.json"), `${JSON.stringify({ mode: "only ac20", exit_code: exitCode, results: [{ ac: "AC20", ...r }] }, null, 2)}\n`);
  process.stdout.write(`\nIC2 --only ac20 (real workers: claude-cli ${CLAUDE_MODEL}, codex-cli)\n${r.status === "pass" ? "PASS" : "FAIL"} AC20: ${r.proof}\n`);
  process.exit(exitCode);
}

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
for (const f of [YT_LOG, STUDIO_LOG, WORKER_LOG, PROXY_LOG]) rmSync(f, { force: true });
const DATA = join(WORK, "data");
const WORK_ADAPTER = FAKE ? "fake" : "claude-cli";
const VERIFY_ADAPTER = FAKE ? "api-fake-verifier" : "codex-cli";
const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  STUDIO_DB: join(WORK, "studio.db"),
  STUDIO_DATA_ROOT: DATA,
  STUDIO_TOOLS: "real",
  STUDIO_YOUTUBE: "fake",
  STUDIO_CLAUDE_MODEL: CLAUDE_MODEL,
  STUDIO_FAKE_WORKER_SCRIPT: "default",
};
delete ENV.STUDIO_RUNTIME;
delete ENV.STUDIO_STUB_STEER;
delete ENV.STUDIO_YOUTUBE_LOG;
process.env.STUDIO_FAKE_WORKER_SCRIPT = "default";
const DRAFT_GATE_MS = 6000;
const INSIGHT_EPOCH = Date.parse("2026-11-14T00:00:00Z");
const insightStart = Date.now();
const insightNow = () => new Date(INSIGHT_EPOCH + (Date.now() - insightStart));
/** A single order may not pass this many worker calls (docs/briefs/ic2.md); the engine's cap is the same 60. */
const ORDER_CALL_STOP = cardManifest.budget.order_cap_calls;

/**
 * The IC2 order's source: the 60 s fixture's audio (contracts/fixtures/recording/ic1-60s.mp4) over a readable screen
 * instead of its ffmpeg test pattern. A real thumbnail or review verifier rightly finds no subject in a test pattern,
 * so the video shows one slide per passage of the reading, timed to the transcript (a screen recording, the kind of
 * frame the thumbnail card's default style asks for). Same duration, size and frame rate; made here, not committed.
 */
const SOURCE = join(WORK, "ic2-60s.mp4");
const SLIDES: [number, number, string][] = [
  // What the passage says (Pooh lists his friends and nearly forgets Eeyore). The first version read "Pooh, Piglet and
  // Rabbit meet Eeyore"; once the review worker could see the frames, it rightly flagged a thumbnail of that slide
  // as misleading metadata (the video never shows them meeting Eeyore).
  [0, 17, "Pooh counts his friends\nand almost forgets Eeyore"],
  [17, 31, "Rabbit: a strange animal\nis among us"],
  [31, 43.3, "She carries her family\nin her pocket"],
  [43.3, 55.5, "How many pockets?\n16, 17... 18!"],
  [55.5, 60, "A long and\nthoughtful silence"],
];
{
  const font = "/System/Library/Fonts/Supplemental/Arial Bold.ttf";
  if (!existsSync(font)) throw new Error(`no font at ${font} for the IC2 source slides`);
  const draws = SLIDES.map(([from, to, text], i) => {
    const file = join(WORK, `slide-${i}.txt`);
    writeFileSync(file, text);
    return `drawtext=fontfile='${font}':textfile='${file}':fontsize=40:fontcolor=white:line_spacing=12:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(t,${from},${to})'`;
  });
  const r = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x1d3557:s=640x360:r=25:d=60",
    "-i", RECORDING,
    "-filter_complex", `[0:v]${draws.join(",")}[v]`,
    "-map", "[v]", "-map", "1:a", "-c:v", "libx264", "-crf", "30", "-pix_fmt", "yuv420p", "-g", "250", "-c:a", "copy", "-shortest", "-movflags", "+faststart", "-map_metadata", "-1",
    SOURCE,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg could not make the IC2 source: ${r.stderr.toString()}`);
}
/** Background music for the main order (AC24): a quiet 30 s pad made here with ffmpeg, mixed by the audio card. */
const BGM = join(WORK, "bgm-pad.wav");
{
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=196:duration=30", "-f", "lavfi", "-i", "sine=frequency=247:duration=30", "-filter_complex", "amix=inputs=2,volume=0.2", "-ar", "48000", "-ac", "2", BGM]);
  if (r.status !== 0) throw new Error(`ffmpeg could not make the BGM pad: ${r.stderr.toString()}`);
}
const A_SETTINGS = { loudness_target_lufs: -14, denoise_strength: "low", bgm: { track: BGM, gain_db: -20 } };
const PLAIN_SETTINGS = { loudness_target_lufs: -14, denoise_strength: "low", bgm: null };

type Status = "pass" | "fail" | "skipped";
interface Result {
  ac: string;
  status: Status;
  /** A pass whose worker calls all came from the answer cache (only with IC2_ALLOW_CACHED=1). */
  cached?: boolean;
  proof: string;
}
const ALLOW_CACHED = process.env.IC2_ALLOW_CACHED === "1";
const label = (r: Result) => (r.status === "pass" ? (r.cached ? "PASS (cached)" : "PASS") : r.status === "fail" ? "FAIL" : "SKIPPED");
const results: Result[] = [];
const log = (m: string) => process.stderr.write(`[ic2 ${new Date().toISOString().slice(11, 19)}] ${m}\n`);

class CheckFailed extends Error {}
function ensure(cond: unknown, message: string): asserts cond {
  if (!cond) throw new CheckFailed(message);
}

function record(ac: string, status: Status, proof: string, cached = false): void {
  const r: Result = cached ? { ac, status, cached, proof } : { ac, status, proof };
  results.push(r);
  log(`${ac} ${label(r)}: ${proof}`);
}

async function check(ac: string, fn: () => Promise<string>, opts: { needsReal?: boolean } = {}): Promise<void> {
  if (opts.needsReal && FAKE) return record(ac, "skipped", "skipped (needs real workers)");
  try {
    record(ac, "pass", await fn());
  } catch (err) {
    record(ac, "fail", err instanceof Error ? err.message : String(err));
  }
}

/**
 * A line that rests on worker answers: fn returns its proof and the worker calls behind it. The line prints how many
 * were live and how many came from the input_sha256 cache, and fails with "no live worker call" when none was live,
 * unless IC2_ALLOW_CACHED=1, which turns that pass into `pass (cached)`.
 */
async function checkWorkers(ac: string, fn: () => Promise<{ proof: string; calls: WorkerCallRecord[] }>, opts: { needsReal?: boolean } = {}): Promise<void> {
  if (opts.needsReal && FAKE) return record(ac, "skipped", "skipped (needs real workers)");
  try {
    const { proof, calls } = await fn();
    const live = calls.filter((c) => !c.cached).length;
    const counts = `worker calls behind this line: ${live} live, ${calls.length - live} cached`;
    if (live > 0) return record(ac, "pass", `${proof}; ${counts}`);
    if (ALLOW_CACHED) return record(ac, "pass", `${proof}; ${counts} (IC2_ALLOW_CACHED=1)`, true);
    record(ac, "fail", `no live worker call: ${counts}; set IC2_ALLOW_CACHED=1 to accept cached answers (${proof})`);
  } catch (err) {
    record(ac, "fail", err instanceof Error ? err.message : String(err));
  }
}

// ------------------------------------------------------------------------------------------------ IC1 suite

/** Set when `pnpm ic1` ran and every line passed; without it the run exits 1 (IC2_SKIP_IC1=1 is development only). */
let ic1Passed = false;

/** Everything `pnpm ic1` checks: run it (fake workers, steered rows) and report its lines here. */
async function runIc1(): Promise<void> {
  if (process.env.IC2_SKIP_IC1 === "1") {
    record("IC1", "skipped", "skipped: IC2_SKIP_IC1=1 (development only), the IC1 suite did not run, so this run exits 1");
    return;
  }
  log("running pnpm ic1 (fake workers) for everything IC1 checks");
  const ic1Log = join(ARTIFACTS, "ic1.log");
  const code = await new Promise<number>((resolve) => {
    const child = spawn("node", ["ic1/run.ts"], { cwd: join(REPO_ROOT, "apps", "server"), env: { ...process.env, STUDIO_FAKE_WORKER_SCRIPT: "" }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d: Buffer) => appendFileSync(ic1Log, d));
    child.stderr.on("data", (d: Buffer) => appendFileSync(ic1Log, d));
    child.on("exit", (c) => resolve(c ?? 1));
  });
  const summary = join(REPO_ROOT, "artifacts", "ic1", "summary.json");
  const ic1 = existsSync(summary) ? (JSON.parse(readFileSync(summary, "utf8")) as { results: { ac: string; pass: boolean; proof: string }[] }).results : [];
  if (ic1.length === 0) return record("IC1", "fail", `pnpm ic1 exited ${code} without a summary (artifacts/ic2/ic1.log)`);
  for (const r of ic1) record(`IC1 ${r.ac}`, r.pass ? "pass" : "fail", r.proof);
  if (code !== 0 && ic1.every((r) => r.pass)) record("IC1", "fail", `pnpm ic1 exited ${code} (artifacts/ic2/ic1.log)`);
  ic1Passed = code === 0 && ic1.every((r) => r.pass);
}

// ------------------------------------------------------------------------------------------------ fake YouTube and Studio

/**
 * The IC2 world: the W0b fixture channel, with one reference title changed so the two reference outliers
 * (alphaVid004, betaVid0002) share title terms and topic suggestions exist (AC15); their automatic captions are
 * contracts/fixtures/youtube/captions/*.vtt (hooks and style candidates, AC16).
 */
function ic2State() {
  const state = JSON.parse(readFileSync(FAKE_YOUTUBE_STATE, "utf8")) as FakeYouTubeState;
  const beta2 = state.videos.find((v) => v.id === "betaVid0002");
  if (!beta2) throw new Error("fixture state has no betaVid0002");
  beta2.title = "How I pick thumbnails in my editing workflow";
  return state;
}
const fake = new FakeYouTube({ state: ic2State(), logFile: YT_LOG });
const studio = new FakeStudio(fake);
{
  const handle = studio.handle.bind(studio);
  studio.handle = async (route) => {
    const before = studio.requests.length;
    try {
      await handle(route);
    } finally {
      for (const r of studio.requests.slice(before)) appendFileSync(STUDIO_LOG, `${JSON.stringify({ seq: studio.requests.indexOf(r) + 1, at: new Date().toISOString(), ...r })}\n`);
    }
  };
}
const browser = fakeStudioBrowser(studio);

// ------------------------------------------------------------------------------------------------ server

let rt!: Runtime;
let app!: FastifyInstance;
let base = "";
const events: SseEvent[] = [];
let sseAbort: AbortController | null = null;
const workerCalls: WorkerCallRecord[] = [];
let overCap: string | null = null;

function onCall(rec: WorkerCallRecord): void {
  workerCalls.push(rec);
  if (!rt || overCap) return;
  const top = rt.db.prepare("SELECT id, video_id, calls FROM orders ORDER BY calls DESC LIMIT 1").get() as { id: string; video_id: string; calls: number } | undefined;
  if (top && top.calls > ORDER_CALL_STOP) overCap = `order ${top.id} of ${top.video_id} passed ${ORDER_CALL_STOP} worker calls (${top.calls})`;
}

async function boot(): Promise<void> {
  rt = await createSteeredRuntime(
    { env: ENV, youtube: fake, insightNow, log: (level, message, fields) => level === "error" && log(`server error: ${message} ${JSON.stringify(fields ?? {})}`) },
    {
      wrapWorkers: (registry, dataRoot) => recordingRegistry(registry, { cacheDir: CACHE, logFile: WORKER_LOG, dataRoot, onCall }),
      studioBrowser: browser,
    },
  );
  app = await buildServer(rt);
  await rt.publishing.recoverPending();
  await rt.engine.start();
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  startSse();
}

async function shutdown(): Promise<void> {
  sseAbort?.abort();
  await rt.engine.stop();
  await app.close();
  rt.db.close();
  await browser.dispose();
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

async function http<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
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
    if (overCap) throw new CheckFailed(`stopped: ${overCap}`);
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new CheckFailed(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(500);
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
const ytLog = (): LoggedRequest[] => (existsSync(YT_LOG) ? readFileSync(YT_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LoggedRequest) : []);
const yt = (endpoint: string): LoggedRequest[] => ytLog().filter((r) => r.endpoint === endpoint);
const rows = <T>(sql: string, ...args: (string | number | null)[]): T[] => rt.db.prepare(sql).all(...args) as T[];
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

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

const insertsOf = (vid: string) => rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions WHERE video_id = ? AND kind = 'insert_video'", vid)[0]!.n;

/** A role file of the video's current outputs, parsed. */
function roleJson<T>(b: CardBoard, vid: string, role: string): T {
  const o = b.cards.flatMap((c) => c.outputs).find((x) => x.role === role);
  ensure(o, `${vid} has no ${role}`);
  return readJson<T>(join(DATA, vid, o.path));
}

/** The current attempt's defaults_taken of a card. */
function defaultsOf(vid: string, card: CardName): { key: string; value: unknown; reason: string }[] {
  const r = rows<{ out: string | null }>("SELECT a.output_json AS out FROM cards c JOIN attempts a ON a.id = c.current_attempt_id WHERE c.video_id = ? AND c.card = ?", vid, card)[0];
  return r?.out ? (JSON.parse(r.out) as { defaults_taken: { key: string; value: unknown; reason: string }[] }).defaults_taken : [];
}

/** The machine-check rows of a card's current attempt. */
function machineRows(vid: string, card: CardName): { id: string; pass: boolean; severity: string; detail: string }[] {
  const r = rows<{ out: string | null }>("SELECT a.output_json AS out FROM cards c JOIN attempts a ON a.id = c.current_attempt_id WHERE c.video_id = ? AND c.card = ?", vid, card)[0];
  const out = r?.out ? (JSON.parse(r.out) as { checks: { machine: string | null } }) : null;
  return out?.checks.machine ? readJson<{ rows: ReturnType<typeof machineRows> }>(join(DATA, vid, out.checks.machine)).rows : [];
}

async function order(title: string, settings: object, script?: FakeWorkerScript): Promise<Video> {
  const v = await ok<Video>("POST", "/videos", { source_path: SOURCE, title_hint: title, settings, transcribe_language: "en" });
  if (script) {
    mkdirSync(join(DATA, v.id), { recursive: true });
    writeFileSync(join(DATA, v.id, VIDEO_SCRIPT_FILE), JSON.stringify(script));
  }
  log(`ordered ${title}: ${v.id}${script ? ` (fake worker script: ${script.description})` : ""}`);
  return v;
}

const script = (description: string, cards: FakeWorkerScript["cards"]): FakeWorkerScript => ({ schema: "fake-worker-script/1", description, defaults: { work: "work-{card}.json", verify: "verify-pass.json" }, cards });
/** A response file of cards/<card>/fixtures, as a path relative to contracts/fixtures/workers/responses. */
const cardFixture = (card: string, file: string) => `../../../../cards/${card}/fixtures/${file}`;

const BUSY = new Set(["ready", "running", "verifying", "stale", "rate_limited", "failed"]);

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
      if (stuck.length > 0 && opts.autoConfirm && (await ok<ConfirmationList>("GET", `/videos/${vid}/confirmations?status=pending`)).confirmations.length > 0) return null;
      if (stuck.length > 0) throw new CheckFailed(`${vid}: ${stuck.map((c) => `${c.card} ${c.state}`).join(", ")}`);
      return b.cards.some((c) => BUSY.has(c.state)) ? null : b;
    },
    opts.timeoutMs ?? 1_800_000,
  );
}

async function untilStatus(vid: string, status: Video["status"], timeoutMs = 1_800_000): Promise<Video> {
  return waitFor(`${vid} ${status}`, async () => {
    const v = await video(vid);
    const b = await board(vid);
    const stuck = b.cards.find((c) => c.state === "needs_owner");
    if (stuck) throw new CheckFailed(`${vid}: ${stuck.card} needs_owner`);
    return v.status === status ? v : null;
  }, timeoutMs);
}

async function untilCard(vid: string, card: CardName, states: string[], timeoutMs = 1_200_000): Promise<CardBoard> {
  return waitFor(`${vid} ${card} ${states.join("|")}`, async () => {
    const b = await board(vid);
    return states.includes(cardOf(b, card).state) ? b : null;
  }, timeoutMs);
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const inputRolesOf = (card: CardName) => cardManifest.cards.find((c) => c.name === card)!.inputs.roles as string[];
const confirmationsOf = (vid: string) => rows<{ n: number }>("SELECT count(*) AS n FROM confirmations WHERE video_id = ? AND kind = 'delete_reupload'", vid)[0]!.n;

function shortFiles(vid: string): Record<string, string> {
  const path = rows<{ path: string }>(
    "SELECT json_extract(o.value, '$.path') AS path FROM cards c JOIN attempts a ON a.id = c.current_attempt_id, json_each(a.output_json, '$.outputs') o WHERE c.video_id = ? AND json_extract(o.value, '$.role') = 'shorts.files'",
    vid,
  )[0]!.path;
  const file = readJson<{ files: { window_id: string; file: { sha256: string } }[] }>(join(DATA, vid, path));
  return Object.fromEntries(file.files.map((f) => [f.window_id, f.file.sha256]));
}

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

interface OpenBlocker {
  blocker: { id: string; scope: string; rule: string; detail: string };
  status: string;
}
const blockersOf = async (vid: string): Promise<OpenBlocker[]> => (await board(vid)).cards.flatMap((c) => c.open_blockers as unknown as OpenBlocker[]);

// ------------------------------------------------------------------------------------------------ run

await runIc1();
await boot();
log(`server ${base}, work dir ${WORK}, workers ${WORK_ADAPTER}/${VERIFY_ADAPTER}${FAKE ? "" : ` (claude model ${CLAUDE_MODEL})`}`);
await ok("PUT", "/settings", { work_adapter: WORK_ADAPTER, verify_adapter: VERIFY_ADAPTER, draft_gate_timeout_ms: DRAFT_GATE_MS });

// ---- Video A: the main 60 s order (real workers unless --fake-workers), BGM set at order time (AC24).
const tA = Date.now();
const A = await order("IC2 A", A_SETTINGS);
let aReady: Video | null = null;
let aReadyMs = 0;
try {
  aReady = await untilStatus(A.id, "awaiting_approval");
  aReadyMs = Date.now() - tA;
} catch (err) {
  log(`A did not reach awaiting_approval: ${err instanceof Error ? err.message : String(err)}`);
}
const callsOfVideo = (vid: string) => workerCalls.filter((c) => c.video_id === vid);
const perCard = (calls: WorkerCallRecord[]) => {
  const m: Record<string, number> = {};
  for (const c of calls) m[`${c.card ?? "?"}/${c.role}`] = (m[`${c.card ?? "?"}/${c.role}`] ?? 0) + 1;
  return Object.entries(m).sort().map(([k, n]) => `${k} ${n}`).join(", ");
};
const firstOrderCalls = callsOfVideo(A.id).slice();

await checkWorkers("time to awaiting_approval (real workers)", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const orderRow = rows<{ calls: number }>("SELECT calls FROM orders WHERE id = ?", A.current_order_id ?? "")[0];
  return { proof: `the 60 s fixture reached awaiting_approval ${(aReadyMs / 1000).toFixed(0)} s after the order with work ${WORK_ADAPTER} (${CLAUDE_MODEL}) and verify ${VERIFY_ADAPTER}; order calls ${orderRow?.calls ?? "?"}; ${firstOrderCalls.length} worker calls: ${perCard(firstOrderCalls)}`, calls: firstOrderCalls };
}, { needsReal: true });

/** Cards that run only after the owner's approval; A is not approved while the real-worker lines run. */
const AFTER_APPROVAL: CardName[] = ["publish", "wrapup"];

await checkWorkers("AC5", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const calls = firstOrderCalls.filter((c) => c.card && c.role !== "other");
  // Every card the manifest gives a worker call, review aside (C11: review's own call, no separate verifier), and
  // cards that run only after approval. A card with LLM verification needs both a work and a verify call, on
  // different adapters; a machine-verified one has work calls only.
  const expected = cardManifest.cards.filter((c) => c.work_calls > 0 && c.name !== "review" && !AFTER_APPROVAL.includes(c.name as CardName));
  const problems: string[] = [];
  const parts: string[] = [];
  for (const c of expected) {
    const work = new Set(calls.filter((x) => x.card === c.name && x.role === "work").map((x) => x.adapter));
    const verify = new Set(calls.filter((x) => x.card === c.name && x.role === "verify").map((x) => x.adapter));
    if (work.size === 0) problems.push(`${c.name}: no work call`);
    if (c.verification.llm) {
      if (verify.size === 0) problems.push(`${c.name}: no verify call`);
      const overlap = [...verify].filter((v) => work.has(v));
      if (overlap.length > 0) problems.push(`${c.name}: work and verify both on ${overlap.join(",")}`);
      if (![...work].every((a) => a === WORK_ADAPTER) || ![...verify].every((a) => a === VERIFY_ADAPTER)) problems.push(`${c.name}: work ${[...work].join("+")} / verify ${[...verify].join("+")}, expected ${WORK_ADAPTER} / ${VERIFY_ADAPTER}`);
    } else if (verify.size > 0) problems.push(`${c.name}: machine-verified card got a verify call on ${[...verify].join(",")}`);
    parts.push(`${c.name} work ${[...work].join("+") || "-"}${c.verification.llm ? ` / verify ${[...verify].join("+") || "-"}` : " (machine)"}`);
  }
  const review = calls.filter((x) => x.card === "review");
  if (review.some((x) => x.role === "verify")) problems.push("review got a separate verify call");
  ensure(problems.length === 0, problems.join("; "));
  return { proof: `${expected.length} worker cards of the manifest (all but review, publish and wrapup) for ${A.id}: ${parts.join("; ")}; review work only (${[...new Set(review.map((x) => x.adapter))].join("+") || "no call"}, C11 llm false)`, calls };
});

await check("AC6", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const all = cardManifest.cards.flatMap((c) => defaultsOf(A.id, c.name as CardName).map((d) => ({ card: c.name, ...d })));
  const empty = all.filter((d) => typeof d.reason !== "string" || d.reason.trim().length === 0);
  ensure(empty.length === 0, `defaults without a reason: ${empty.map((d) => `${d.card}:${d.key}`).join(", ")}`);
  // Derived from the manifest: every order setting a card takes whose schema declares a default and that A's order
  // left out, and every selection slot a card reads that A has no selection for, must be in that card's
  // defaults_taken with a reason.
  const schemaProps = (readJson<{ properties: Record<string, { default?: unknown }> }>(join(REPO_ROOT, "contracts", "schemas", "order-settings.schema.json"))).properties;
  const selected = new Set((await ok<{ selections: { slot: string }[] }>("GET", `/videos/${A.id}/selections`)).selections.map((s) => s.slot));
  const candidateSlots = [...new Set((await ok<{ candidates: { slot: string }[] }>("GET", `/videos/${A.id}/candidates`)).candidates.map((c) => c.slot))];
  const expected: { card: string; key: string }[] = [];
  for (const c of cardManifest.cards) {
    for (const k of c.inputs.order_settings as string[]) {
      const field = k.slice(k.indexOf(".") + 1);
      if (schemaProps[field] && "default" in schemaProps[field]! && !(field in A_SETTINGS)) expected.push({ card: c.name, key: k });
    }
    for (const p of (c.inputs.selection_slots ?? []) as string[]) {
      const slots = p.endsWith(".*") ? candidateSlots.filter((s) => s.startsWith(p.slice(0, -1))) : [p];
      ensure(slots.length > 0, `${c.name} reads ${p}, and A has no candidate slot for it`);
      for (const s of slots) if (!selected.has(s)) expected.push({ card: c.name, key: s });
    }
  }
  ensure(expected.length > 0, "the manifest declares no default A left open");
  const missing = expected.filter((e) => !all.some((d) => d.card === e.card && d.key === e.key));
  ensure(missing.length === 0, `defaults A left open but missing from defaults_taken: ${missing.map((m) => `${m.card}:${m.key}`).join(", ")} (taken: ${all.map((d) => `${d.card}:${d.key}`).join(", ")})`);
  const shown = expected.map((e) => all.find((d) => d.card === e.card && d.key === e.key)!);
  return `${expected.length} defaults derived from the manifest that A's order left open (order settings with a schema default not in the order: ${expected.filter((e) => e.key.startsWith("audio.")).length}; selection slots without a selection: ${expected.filter((e) => !e.key.startsWith("audio.")).length}), each in its card's defaults_taken with a reason: ${shown.map((d) => `${d.card} ${d.key}=${JSON.stringify(d.value)} ("${d.reason.slice(0, 60)}")`).join("; ")}; ${all.length} defaults_taken entries in all, none without a reason`;
});

await check("AC24", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const b = await board(A.id);
  const edl = roleJson<{ loudness: { target_lufs: number; measured_lufs: number; true_peak_dbtp: number }; denoise: { strength: string }; bgm: unknown }>(b, A.id, "edl.audio");
  const bgm = edl.bgm as { track: string; gain_db: number } | null;
  ensure(edl.loudness.target_lufs === -14 && edl.denoise.strength === "low" && bgm?.track === BGM && bgm.gain_db === -20, `edl.audio ${JSON.stringify(edl)}`);
  const pick = (card: CardName, id: string) => machineRows(A.id, card).find((r) => r.id === id);
  const need = [["audio", "audio.loudness"], ["audio", "audio.true_peak"], ["audio", "audio.order_bgm"], ["render", "render.loudness"], ["render", "render.true_peak"]] as const;
  const got = need.map(([c, id]) => ({ id, row: pick(c, id) }));
  const bad = got.filter((g) => !g.row?.pass);
  ensure(bad.length === 0, `failing loudness rows: ${bad.map((g) => `${g.id}: ${g.row?.detail ?? "missing"}`).join("; ")}`);
  return `order set target -14 LUFS, denoise low, BGM ${BGM.slice(REPO_ROOT.length + 1)} at -20 dB (edl.audio matches); ${got.map((g) => g.row!.detail).join("; ")}`;
});

await check("AC22 candidates", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const cands = (await ok<{ candidates: { candidate_id: string; slot: string; preview_path: string; sha256: string }[] }>("GET", `/videos/${A.id}/candidates?slot=captions.style`)).candidates.filter((c) => c.slot === "captions.style");
  ensure(cands.length >= 3, `${cands.length} caption style candidates`);
  for (const c of cands) {
    const r = await fetch(`${base}/videos/${A.id}/files/${c.preview_path}`);
    ensure(r.ok && (r.headers.get("content-type") ?? "").startsWith("image/"), `preview ${c.preview_path} answered ${r.status} ${r.headers.get("content-type")}`);
  }
  const row = machineRows(A.id, "captions").find((r) => r.id === "captions.previews");
  ensure(row?.pass, `captions.previews ${JSON.stringify(row)}`);
  return `${cands.length} caption style candidates (${cands.map((c) => c.candidate_id).join(", ")}), each with a preview image served by GET /videos/:id/files; captions.previews: ${row.detail}`;
});

// ---- AC10e and AC7 again with real workers on A.
/** AC10e's captions correction: one the real worker must apply to the caption text, so video.final changes. */
// "Every number" alone is ambiguous: a review run's worker kept "one morning" (not a count) three times and the
// verifier, holding it to the note's literal words, failed it each time. The note says which words it means.
const AC10E_CAPTIONS_NOTE = "Write every count in the captions as digits (Sixteen becomes 16, eighteen pockets becomes 18 pockets; \"one\" that is not a count, as in \"one morning\", stays a word) and end every caption that is a full sentence with its punctuation.";
const NOTES: Record<string, string> = {
  cut: "Keep the very first pause of the recording instead of removing it; leave every other decision as it was.",
  transcript: "Proofread every cue again and write every count as digits (\"one\" that is not a count, as in \"one morning\", stays a word); correct any word that is misheard.",
  audio: "There is a little hiss under the voice: make the denoise one step stronger and keep the loudness as it is.",
  captions: "Offer the caption styles in a different order than before, the boldest style first, and fix any misheard word.",
  motion: "Give every graphic a different look than before: different words and a different style.",
  metadata: "Rewrite the titles so each one names Rabbit's question of how many pockets he would need, and keep every title under 60 characters.",
  thumbnail: "Pick three different moments than before for the thumbnails, each with a different short text.",
  review: "Review again and pay extra attention to any readable text on screen.",
  shorts: "Choose different windows for the shorts than before, each one starting on a full sentence.",
};

if (FAKE) {
  for (const ac of ["AC10e (real workers)", "AC7 (real workers)"]) record(ac, "skipped", "skipped (needs real workers); IC1 checks the same rows with the fake adapter");
} else {
  await checkWorkers("AC10e (real workers)", async () => {
    ensure(aReady, "A did not reach awaiting_approval");
    const calls0 = workerCalls.length;
    const before = await board(A.id);
    const preOutputs = outputsOf(before);
    const preDigest = (await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`)).digest;
    const preInserts = yt("videos.insert").length;
    const captions = cardOf(before, "captions");
    const o1 = await ok<{ id: string }>("POST", `/cards/${captions.id}/reorder`, { note: `IC2 AC10e: ${AC10E_CAPTIONS_NOTE}` });
    const pending = await waitFor("delete_reupload confirmation", async () => {
      const l = (await ok<ConfirmationList>("GET", `/videos/${A.id}/confirmations?status=pending`)).confirmations;
      return l.length > 0 ? l : null;
    }, 1_200_000);
    ensure(pending.length === 1 && pending[0]!.kind === "delete_reupload" && pending[0]!.order_id === o1.id, `pending confirmations ${JSON.stringify(pending)}`);
    ensure(yt("videos.insert").length === preInserts, "uploaded before the confirmation");
    await ok("POST", `/confirmations/${pending[0]!.id}`, { result: "declined" });
    const afterDecline = await settle(A.id);
    const restored = outputsOf(afterDecline);
    const changed = Object.keys(preOutputs).filter((r) => preOutputs[r] !== restored[r]);
    ensure(changed.length === 0, `roles not restored after decline: ${changed.join(", ")}`);
    ensure(rows<{ status: string }>("SELECT status FROM orders WHERE id = ?", o1.id)[0]?.status === "discarded", "declined re-order not discarded");
    ensure((await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`)).digest === preDigest, "bundle digest changed after decline");
    ensure(yt("videos.insert").length === preInserts && yt("videos.delete").length === 0, "decline uploaded or deleted");
    const shortsBefore = shortFiles(A.id);
    const insertsBeforeAccept = yt("videos.insert").length;
    const deletesBefore = yt("videos.delete").length;
    await ok("POST", `/cards/${captions.id}/reorder`, { note: `IC2 AC10e: ${AC10E_CAPTIONS_NOTE}` });
    const p2 = await waitFor("second confirmation", async () => {
      const l = (await ok<ConfirmationList>("GET", `/videos/${A.id}/confirmations?status=pending`)).confirmations;
      return l.length > 0 ? l : null;
    }, 1_200_000);
    ensure(p2.length === 1, `${p2.length} pending confirmations for one re-order`);
    await ok("POST", `/confirmations/${p2[0]!.id}`, { result: "accepted" });
    const afterAccept = await settle(A.id);
    const newInserts = yt("videos.insert").length - insertsBeforeAccept;
    const deletes = yt("videos.delete").length - deletesBefore;
    const shortsAfter = shortFiles(A.id);
    const changedShorts = Object.keys(shortsAfter).filter((w) => shortsAfter[w] !== shortsBefore[w]).length;
    // The noted captions change must reach video.final (else the accept path checks nothing); then exactly the
    // long video and the shorts whose files changed are uploaded again, each replacing (deleting) its old upload.
    ensure(outputsOf(afterAccept)["video.final"] !== preOutputs["video.final"], `the accepted captions re-order left video.final unchanged (captions ${outputsOf(afterAccept)["captions.tracks"] === preOutputs["captions.tracks"] ? "unchanged" : "changed"})`);
    ensure(newInserts === 1 + changedShorts && deletes === 1 + changedShorts, `after accept ${newInserts} videos.insert and ${deletes} videos.delete, expected ${1 + changedShorts} each (long + ${changedShorts} changed shorts)`);
    const insertsBeforeMeta = yt("videos.insert").length;
    const metaOutputs = (b: CardBoard) => JSON.stringify(cardOf(b, "metadata").outputs.map((o) => [o.role, o.sha256]));
    const m0 = metaOutputs(afterAccept);
    await ok("POST", `/cards/${cardOf(afterAccept, "metadata").id}/reorder`, { note: `IC2 AC10e metadata: ${NOTES.metadata}` });
    await sleep(1000);
    const afterMeta = await settle(A.id);
    ensure(metaOutputs(afterMeta) !== m0, "the noted metadata re-order left metadata's outputs unchanged");
    ensure(yt("videos.insert").length === insertsBeforeMeta, "a metadata re-order uploaded");
    return { calls: workerCalls.slice(calls0), proof: `decline: 1 delete_reupload confirmation, roles restored, re-order discarded, digest unchanged, 0 inserts; accept: ${newInserts} videos.insert and ${deletes} videos.delete (long + ${changedShorts} of ${Object.keys(shortsAfter).length} shorts changed); a noted metadata re-order changed metadata with 0 uploads; work ${WORK_ADAPTER}, verify ${VERIFY_ADAPTER}` };
  });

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
  /**
   * The early cutoff each row may show on the real cards (C5), per row label: re-ordering cut keeps transcript.raw,
   * so transcript, thumbnail and metadata keep every input (docs/briefs/ic2.md decision 1). A noted re-order whose
   * real worker answer leaves the card's output as it was is not a pass: the trigger's output must change.
   */
  const EXPECTED_CUTOFF: Record<string, CardName[]> = { "re-order cut": ["transcript", "thumbnail", "metadata"] };
  const slotReaders = (slot: string) =>
    cardManifest.cards.filter((c) => (c.inputs.selection_slots ?? []).some((p: string) => p === slot || (p.endsWith(".*") && slot.startsWith(p.slice(0, -1))))).map((c) => c.name as CardName);

  /** How many of the actions fall inside one of the attempts' time spans. */
  const mineCount = (acts: { created_at: string }[], spans: { started_at: string; finished_at: string | null }[]) =>
    acts.filter((a) => spans.some((at) => a.created_at >= at.started_at && (at.finished_at === null || a.created_at <= at.finished_at))).length;

  async function checkRow(vid: string, label: string, row: RuleRow, expected: CardName[], triggers: CardName[], run: () => Promise<void>): Promise<string> {
    const before = attemptCounts(vid);
    const confirmationsBefore = confirmationsOf(vid);
    const shortsBefore = shortFiles(vid);
    const rolesBefore = outputsOf(await board(vid));
    const finalBefore = rolesBefore["video.final"];
    const callsBefore = workerCalls.length;
    const insertsBefore = yt("videos.insert").length;
    const deletesBefore = yt("videos.delete").length;
    const startedAt = new Date().toISOString();
    let shortsRounds = "";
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
    const notRerun = expected.filter((c) => !reran.includes(c));
    ensure(sameSet(notRerun, cutOff), `${label}: the cards of the row that did not run again are {${notRerun.sort().join(", ")}}, the literal early cutoff is {${[...cutOff].sort().join(", ")}}`);
    const want = expected.filter((c) => !cutOff.includes(c));
    ensure(sameSet(reran, want), `${label}: re-ran {${[...reran].sort().join(", ")}}, the table row minus the literal cutoff is {${[...want].sort().join(", ")}}`);
    const inputChanged = cutOff.filter((c) => inputRolesOf(c).some((r) => changed.has(r)));
    ensure(inputChanged.length === 0, `${label}: ${inputChanged.join(", ")} did not run again although an input role changed`);
    const confirmations = confirmationsOf(vid) - confirmationsBefore;
    const shortsAfter = shortFiles(vid);
    const changedShorts = Object.keys(shortsAfter).filter((w) => shortsAfter[w] !== shortsBefore[w]).length;
    const finalChanged = rolesAfter["video.final"] !== finalBefore;
    if (row.confirmation === "per_changed_short") {
      // Plan line 440: a shorts re-order deletes and re-uploads the shorts whose content changed, under one
      // delete_reupload confirmation that covers them together; the long video is not uploaded again. The shorts card
      // uploads inside its attempt, so a second attempt (the verifier failed the first) replaces the shorts the first
      // one uploaded: each attempt deletes exactly the shorts live before it and inserts its own.
      ensure(changedShorts >= 1, `${label}: no short's content changed, so the row's confirmation is not exercised`);
      const acts = rows<{ kind: string; card: string; created_at: string }>("SELECT kind, card, created_at FROM publish_actions WHERE video_id = ? AND kind IN ('insert_video', 'delete_video') AND created_at >= ? ORDER BY created_at", vid, startedAt);
      const notShorts = acts.filter((a) => a.card !== "shorts");
      ensure(notShorts.length === 0, `${label}: ${notShorts.map((a) => `${a.kind} by ${a.card}`).join(", ")} (only shorts may be deleted and uploaded; 0 for the long video)`);
      const shortsAttempts = rows<{ started_at: string; finished_at: string | null }>("SELECT started_at, finished_at FROM attempts WHERE video_id = ? AND card = 'shorts' AND started_at >= ? ORDER BY started_at", vid, startedAt);
      let live = Object.keys(shortsBefore).length;
      const rounds: string[] = [];
      for (const at of shortsAttempts) {
        const mine = acts.filter((a) => a.created_at >= at.started_at && (at.finished_at === null || a.created_at <= at.finished_at));
        const del = mine.filter((a) => a.kind === "delete_video").length;
        const ins = mine.filter((a) => a.kind === "insert_video").length;
        if (del === 0 && ins === 0) continue;
        ensure(del === live, `${label}: a shorts attempt deleted ${del} videos while ${live} shorts were live`);
        rounds.push(`${del} deleted, ${ins} uploaded`);
        live = ins;
      }
      ensure(rounds.length >= 1, `${label}: ${changedShorts} shorts changed and none was re-uploaded`);
      ensure(acts.length === mineCount(acts, shortsAttempts), `${label}: insert/delete actions outside every shorts attempt`);
      // The fake YouTube saw exactly those calls.
      const ytInserts = yt("videos.insert").length - insertsBefore;
      const ytDeletes = yt("videos.delete").length - deletesBefore;
      const actInserts = acts.filter((a) => a.kind === "insert_video").length;
      ensure(ytInserts === actInserts && ytDeletes === acts.length - actInserts, `${label}: YouTube saw ${ytInserts} videos.insert and ${ytDeletes} videos.delete, the shorts actions are ${actInserts} and ${acts.length - actInserts}`);
      ensure(live === Object.keys(shortsAfter).length, `${label}: ${live} shorts uploaded by the last attempt, ${Object.keys(shortsAfter).length} shorts in its output`);
      shortsRounds = rounds.join("; then ");
    }
    const wanted = row.confirmation === "delete_reupload" || row.confirmation === "per_changed_short" ? 1 : row.confirmation === "none" ? 0 : finalChanged ? 1 : 0;
    ensure(confirmations === wanted, `${label}: ${confirmations} delete_reupload confirmations, the row needs ${wanted} (${row.confirmation}${row.confirmation === "per_changed_short" ? `, ${changedShorts} shorts changed` : ""})`);
    return `${label}: ${[...reran].sort().join("+")} (${confirmations} confirmation${confirmations === 1 ? "" : "s"}, ${workerCalls.length - callsBefore} worker calls${cutOff.length ? `; early cutoff ${cutOff.join("+")}` : ""}${shortsRounds ? `; shorts ${shortsRounds}, long video 0` : ""})`;
  }

  await checkWorkers("AC7 (real workers)", async () => {
    ensure(aReady, "A did not reach awaiting_approval");
    const calls0 = workerCalls.length;
    const notes: string[] = [];
    const failures: string[] = [];
    const runnable = (row: RuleRow) => row.reruns.filter((c) => !AFTER_APPROVAL.includes(c));
    for (const card of ["cut", "transcript", "audio", "captions", "motion", "metadata", "thumbnail", "review", "shorts"] as CardName[]) {
      try {
        notes.push(await checkRow(A.id, `re-order ${card}`, ruleRow(card), runnable(ruleRow(card)), [card], async () => {
          await ok("POST", `/cards/${cardOf(await board(A.id), card).id}/reorder`, { note: `IC2 AC7 ${card}: ${NOTES[card]}` });
        }));
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
        await settle(A.id, { autoConfirm: true });
      }
    }
    for (const [slot, trigger] of [["captions.style", "select captions.style | motion.seg.*"], ["motion.seg.1", "select captions.style | motion.seg.*"], ["meta.title", "select meta.title | thumbnail.pick"], ["thumbnail.pick", "select meta.title | thumbnail.pick"]] as const) {
      try {
        notes.push(await checkRow(A.id, `select ${slot}`, ruleRow(trigger), runnable(ruleRow(trigger)), slotReaders(slot), async () => {
          const value = await otherCandidate(A.id, slot);
          ensure(value, `no other candidate for ${slot}`);
          await ok("PUT", `/videos/${A.id}/selections`, { selections: [{ slot, value }] });
        }));
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
        await settle(A.id, { autoConfirm: true });
      }
    }
    ensure(failures.length === 0, `${failures.length} of 13 rows failed: ${failures.join(" | ")}; passed: ${notes.join("; ")}`);
    return { calls: workerCalls.slice(calls0), proof: `11 of the 12 rule 3 rows with work ${WORK_ADAPTER} and verify ${VERIFY_ADAPTER} (9 noted re-orders, 4 selections; wrapup after approval): each re-ran exactly its row minus publish and wrapup and the literal early cutoff, its trigger's output changed, with the row's confirmations; ${notes.join("; ")}` };
  });
}

const realOrderCalls = rows<{ id: string; kind: string; card: string | null; calls: number }>("SELECT id, kind, card, calls FROM orders WHERE video_id = ? ORDER BY created_at", A.id);
await checkWorkers("worker calls per order (real workers)", async () => {
  ensure(realOrderCalls.length > 0, "no orders");
  const over = realOrderCalls.filter((o) => o.calls > ORDER_CALL_STOP);
  ensure(over.length === 0 && !overCap, `orders over ${ORDER_CALL_STOP} calls: ${overCap ?? JSON.stringify(over)}`);
  const calls = callsOfVideo(A.id);
  return { calls, proof: `${realOrderCalls.length} orders of ${A.id}: ${realOrderCalls.map((o) => `${o.kind}${o.card ? ` ${o.card}` : ""} ${o.calls}`).join(", ")}; max ${Math.max(...realOrderCalls.map((o) => o.calls))} of the cap ${ORDER_CALL_STOP}; ${calls.length} calls in worker-calls.jsonl; per card ${perCard(calls)}` };
}, { needsReal: true });

await checkWorkers("review row pass rate", async () => {
  const outs = rows<{ out: string | null }>("SELECT output_json AS out FROM attempts WHERE video_id = ? AND card = 'review' AND output_json IS NOT NULL ORDER BY started_at", A.id);
  const all = outs.flatMap((o) => {
    const p = (JSON.parse(o.out!) as { checks: { machine: string | null } }).checks.machine;
    return p && existsSync(join(DATA, A.id, p)) ? readJson<{ rows: { id: string; pass: boolean }[] }>(join(DATA, A.id, p)).rows : [];
  });
  ensure(all.length > 0, "no review rows");
  const passed = all.filter((r) => r.pass).length;
  const failedIds = [...new Set(all.filter((r) => !r.pass).map((r) => r.id))];
  return { calls: callsOfVideo(A.id).filter((c) => c.card === "review"), proof: `${outs.length} review attempts of ${A.id} with work ${WORK_ADAPTER}: ${passed} of ${all.length} rows passed (${((100 * passed) / all.length).toFixed(1)}%)${failedIds.length ? `; failing rows ${failedIds.join(", ")}` : ""}` };
}, { needsReal: true });

// ---- From here every order runs on the fake adapters (bounded spend): scenario videos, budget thresholds.
if (!FAKE) await ok("PUT", "/settings", { work_adapter: "fake", verify_adapter: "api-fake-verifier" });

// AC20 runs on its own adapters (with the logging proxy) while the fake-worker videos below are produced.
const ac20 = FAKE ? null : runAc20({ proxyLog: PROXY_LOG, workerLog: WORKER_LOG, evidenceFile: join(ARTIFACTS, "ac20-evidence.json"), claudeModel: CLAUDE_MODEL, logsLabel: "artifacts/ic2/proxy-requests.jsonl, ac20-evidence.json" });

// ---- Meta layer: reference channels and the owner's diagnosis (AC15, AC16, AC26 diagnosis).
async function job(path: string, body?: unknown): Promise<void> {
  const r = await ok<{ id?: string; job?: { id: string } }>("POST", path, body);
  const id = r.job?.id ?? r.id;
  if (!id) return;
  await waitFor(`job ${id}`, async () => {
    const j = await ok<{ status: string; error: string | null }>("GET", `/insight/jobs/${id}`);
    if (j.status === "failed") throw new CheckFailed(`job ${id} failed: ${j.error}`);
    return j.status === "done";
  }, 120_000);
}
const alpha = await ok<{ channel: { id: string }; job: { id: string } }>("POST", "/insight/channels", { channel: "@alpha-edits" });
const beta = await ok<{ channel: { id: string }; job: { id: string } }>("POST", "/insight/channels", { channel: "@beta-tutorials" });
for (const j of [alpha.job.id, beta.job.id]) {
  await waitFor(`collection ${j}`, async () => (await ok<{ status: string }>("GET", `/insight/jobs/${j}`)).status === "done", 120_000);
}
await job("/insight/my-videos/refresh");
await job("/insight/suggestions/refresh");

await check("AC15", async () => {
  const topics = (await ok<{ suggestions: { topic: string; evidence: { youtube_video_id: string; url: string; metric: string; value: number }[] }[] }>("GET", "/insight/topic-suggestions")).suggestions;
  ensure(topics.length > 0, "no next-video topic candidates");
  const bad = topics.filter((t) => t.evidence.length === 0 || t.evidence.some((e) => !e.youtube_video_id || !/^https:\/\/www\.youtube\.com\/watch\?v=/.test(e.url) || !e.metric || typeof e.value !== "number"));
  ensure(bad.length === 0, `candidates without a video and number: ${bad.map((t) => t.topic).join(", ")}`);
  return `${topics.length} next-video topic candidates, each with evidence links: ${topics.slice(0, 3).map((t) => `"${t.topic}" <- ${t.evidence.map((e) => `${e.youtube_video_id} ${e.metric} ${Math.round(e.value * 100) / 100}`).join(", ")}`).join("; ")}`;
});

await check("AC16", async () => {
  type Link = { youtube_video_id: string; url: string; metric: string; value: number };
  const styles = (await ok<{ suggestions: { kind: string; value: number; evidence: Link[] }[] }>("GET", "/insight/style-suggestions")).suggestions;
  const kinds = styles.map((s) => s.kind);
  ensure(styles.length >= 3, `style candidates ${JSON.stringify(kinds)}`);
  const noLinks = styles.filter((s) => s.evidence.length === 0 || s.evidence.some((l) => !l.youtube_video_id || typeof l.value !== "number"));
  ensure(noLinks.length === 0, `style candidates without evidence: ${noLinks.map((s) => s.kind).join(", ")}`);
  const patterns = (await ok<{ patterns: { kind: string; summary: string; evidence: Link[] }[] }>("GET", "/insight/patterns")).patterns;
  const outliers = (await ok<{ videos: { id: string; score: number | null }[] }>("GET", `/insight/channels/${alpha.channel.id}/outliers`)).videos;
  ensure(outliers.some((v) => typeof v.score === "number"), "no outlier scores");
  const folder = await ok<{ id: string }>("POST", "/insight/folders", { name: "IC2 references" });
  await ok("POST", `/insight/folders/${folder.id}/items`, { kind: "ref_video", ref_id: outliers[0]!.id });
  const folders = (await ok<{ folders: { id: string; items: { kind: string; ref_id: string }[] }[] }>("GET", "/insight/folders")).folders;
  ensure(folders.some((f) => f.id === folder.id && f.items.some((i) => i.ref_id === outliers[0]!.id)), "folder or its item not listed");
  const preview = await ok<{ quota: { estimated_units: number } }>("POST", "/insight/discover", { query: "editing workflow", dry_run: true });
  const patternKinds = [...new Set(patterns.filter((p) => p.evidence.length > 0).map((p) => p.kind))];
  ensure(patternKinds.includes("title") && patternKinds.includes("hook"), `GET /insight/patterns kinds with evidence: ${JSON.stringify(patternKinds)}`);
  const patternKeys = patterns.map((p) => `${p.kind} "${p.summary.slice(0, 40)}"`);
  return `style candidates ${styles.map((s) => `${s.kind} ${s.value} <- ${s.evidence.map((l) => `${l.youtube_video_id} ${l.metric} ${Math.round(l.value * 100) / 100}`).join(", ")}`).join("; ")}; absorb table rows present: outlier scores (GET /insight/channels/:id/outliers, ${outliers.length} videos), common patterns and hooks (GET /insight/patterns: ${patternKeys.join(", ")}), folders (POST/GET /insight/folders), topic suggestions (AC15) and style candidates (above), channel discovery (POST /insight/discover dry run ${preview.quota.estimated_units} units); script writing excluded`;
});

// Web e2e against this server while A waits for approval (after the reference channels exist, for AC11/AC30).
{
  const e2e = await runE2e(A.id);
  writeFileSync(join(ARTIFACTS, "web-e2e.txt"), e2e.tail);
  const lineOf = (name: string) => (e2e.tail.split("\n").find((l) => l.includes(` › ${name}`) && /[✓✘]/.test(l)) ?? "").trim().replace(/\s+/g, " ");
  await check("web e2e", async () => {
    const lines = ["AC2:", "AC29:", "AC11/AC30:"].map(lineOf);
    ensure(e2e.code === 0 && lines.every((l) => l.includes("✓")), `web e2e exit ${e2e.code} (artifacts/ic2/web-e2e.txt): ${lines.join(" | ") || "no test lines"}`);
    return `apps/web e2e against the IC2 server with ${A.id}: ${lines.join(" | ")}`;
  });
}

// ---- Approve A: AC10a (fake Studio), AC26 (selections into owner_defaults), AC28.
if (aReady) {
  // The selections AC26 carries to the next order (in real-worker mode AC7 already made some; these settle them).
  for (const slot of ["captions.style", "meta.title", "thumbnail.pick", "motion.seg.1"]) {
    const value = await otherCandidate(A.id, slot);
    if (value) await ok("PUT", `/videos/${A.id}/selections`, { selections: [{ slot, value }] });
  }
  await sleep(800);
  await settle(A.id, { autoConfirm: true }).catch((err) => log(`A settle before approval: ${String(err)}`));
}
const aSelections = aReady ? (await ok<{ selections: { slot: string; value: string | null }[] }>("GET", `/videos/${A.id}/selections`)).selections : [];

const studioBeforeApproval = studio.requests.length;
await check("AC10a", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const bundle = await ok<ApprovalBundle>("GET", `/videos/${A.id}/approval`);
  ensure(bundle.gate === "ready", `approval gate ${bundle.gate}`);
  await ok("POST", `/videos/${A.id}/approval`, { digest: bundle.digest });
  await untilStatus(A.id, "done", 600_000);
  const b = await settle(A.id);
  const file = roleJson<{ video: { youtube_video_id: string; privacy: string }; shorts: { youtube_video_id: string; privacy: string }[]; pinned_comment: { present: boolean; pinned: boolean | null }; studio: { kind: string; status: string; readback: unknown }[]; stopped: string | null }>(b, A.id, "yt.published");
  ensure(file.stopped === null, `publish stopped: ${file.stopped}`);
  ensure(file.video.privacy === "public" && fake.video(file.video.youtube_video_id)?.privacyStatus === "public", `long video ${JSON.stringify(file.video)}`);
  ensure(file.shorts.length > 0 && file.shorts.every((s) => s.privacy === "public" && fake.video(s.youtube_video_id)?.privacyStatus === "public"), `shorts ${JSON.stringify(file.shorts)}`);
  ensure(file.pinned_comment.present && file.pinned_comment.pinned === true, `pinned comment ${JSON.stringify(file.pinned_comment)}`);
  const step = (kind: string) => file.studio.filter((s) => s.kind === kind);
  const notDone = file.studio.filter((s) => (s.status !== "done" && s.status !== "fallback_done") || s.readback === null);
  ensure(notDone.length === 0, `Studio steps without done + readback: ${JSON.stringify(notDone)}`);
  ensure(step("end_screen").length === 1 && step("pin_comment").length === 1, `studio steps ${file.studio.map((s) => s.kind).join(", ")}`);
  const related = step("related_video");
  ensure(related.length === file.shorts.length && file.shorts.every((s) => studio.video(s.youtube_video_id as never).relatedVideo === file.video.youtube_video_id), `related video steps ${JSON.stringify(related)}`);
  const privacyRows = rows<{ target: string; readback: string }>("SELECT target_youtube_id AS target, readback_json AS readback FROM publish_actions WHERE video_id = ? AND card = 'publish' AND kind = 'set_privacy' AND status = 'done'", A.id);
  ensure(privacyRows.length === 1 + file.shorts.length && privacyRows.every((r) => JSON.parse(r.readback).privacyStatus === "public"), `set_privacy readbacks ${JSON.stringify(privacyRows)}`);
  const studioRows = rows<{ kind: string; readback: string | null }>("SELECT kind, readback_json AS readback FROM publish_actions WHERE video_id = ? AND kind LIKE 'studio_%' AND status = 'done'", A.id);
  ensure(studioRows.every((r) => r.readback !== null), "a done Studio action without readback");
  const pages = studio.requests.slice(studioBeforeApproval).filter((r) => r.served !== "aborted").length;
  return `after approval: long video ${file.video.youtube_video_id} public, ${file.shorts.length} shorts public (set_privacy readbacks ${privacyRows.length}), pinned comment read back pinned, end screen ${JSON.stringify(step("end_screen")[0]!.readback)}, related video on every short -> ${file.video.youtube_video_id} (${related.length} readbacks), test & compare ${JSON.stringify(step("test_compare")[0]?.readback ?? null).slice(0, 80)}; ${studioRows.length} studio_* actions done with readback; ${pages} fake Studio requests (studio-requests.jsonl)`;
});

await check("AC28", async () => {
  ensure(aReady, "A did not reach awaiting_approval");
  const ytId = rows<{ target: string }>("SELECT target_youtube_id AS target FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload' AND status = 'done' ORDER BY created_at DESC LIMIT 1", A.id)[0]!.target;
  const approval = await rt.publishing.guard.requireApproved(A.id as never, "studio_auto_dub");
  const driver = publishingStudioDriver(rt.publishing, { browser, timeoutMs: 5000 });
  const reqs0 = studio.requests.length;
  const actions0 = rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions")[0]!.n;
  const refused = await driver.run({ kind: "auto_dub_change", videoId: ytId as never, enabled: true }, approval);
  ensure(refused.status === "refused", `auto_dub_change without a ConfirmationToken: ${refused.status}`);
  ensure(studio.requests.length === reqs0, `${studio.requests.length - reqs0} Studio requests for the refused change`);
  ensure(rows<{ n: number }>("SELECT count(*) AS n FROM publish_actions")[0]!.n === actions0, "the refused change wrote a publish_actions row");
  const saves0 = studio.requests.filter((r) => r.served === "api").length;
  const read = await driver.run({ kind: "auto_dub_read", videoId: ytId as never }, approval);
  ensure(read.status === "done" && read.readback !== null, `auto_dub_read ${read.status}`);
  ensure(studio.requests.filter((r) => r.served === "api").length === saves0, "auto_dub_read saved something");
  ensure(studio.video(ytId as never).autoDub.enabled === false, "automatic dubbing changed");
  return `auto_dub_change without a ConfirmationToken: refused ("${(refused.instructions ?? "").slice(0, 90)}"), 0 Studio requests, 0 publish_actions rows; auto_dub_read (the default): done, readback ${JSON.stringify(read.readback)}, 0 Studio saves, dubbing still off`;
});

// ---- Scenario videos on the fake adapter, produced side by side.
const C = await order("IC2 C (machine_check)", PLAIN_SETTINGS, script("IC2 C: metadata's first answer puts a chapter timestamp past the end of the video (review-only check); the owner's re-order fixes it; publish's agent-browser retry gives up", {
  metadata: { work: [cardFixture("metadata", "work-metadata-late-timestamp.json"), "work-metadata.json"], when_prompt: [{ contains: "owner correction", work: "work-metadata-noted.json" }] },
  publish: { work: ["work-publish-giveup.json"] },
}));
const D = await order("IC2 D (privacy yes)", PLAIN_SETTINGS, script("IC2 D: review finds a face (privacy)", { review: { work: ["work-review-face.json", "work-review.json"] } }));
const E = await order("IC2 E (privacy no)", PLAIN_SETTINGS, script("IC2 E: review finds a licence plate (privacy)", { review: { work: ["work-review-plate.json", "work-review.json"] } }));
const B = await order("IC2 B (loudness)", { loudness_target_lufs: -1, denoise_strength: "low", bgm: null });
const G = await order("IC2 G (budget)", PLAIN_SETTINGS, script("IC2 G: every cut work call is rate limited with a reset in the past (zero wait)", { cut: { work: ["rate-limited-zero-wait.json"] } }));
// F: the next order after A's approval and the diagnosis (AC26), then AC22 pick, AC23 and AC25.
const F = await order("IC2 F (next order)", PLAIN_SETTINGS, script("IC2 F: motion recommends three segments on cues of this recording long enough for an overlay (AC23); noted motion re-orders get the noted answer", { motion: { work: ["work-motion-three.json"], when_prompt: [{ contains: "owner correction", work: "work-motion-noted.json" }] } }));

await check("AC10d privacy", async () => {
  const [bd, be] = await Promise.all(
    [D.id, E.id].map((vid) => waitFor(`${vid} privacy blocker`, async () => {
      const l = await blockersOf(vid);
      return l.some((x) => x.blocker.scope === "privacy") ? l : null;
    }, 1_200_000)),
  );
  await sleep(3000);
  ensure(insertsOf(D.id) === 0 && insertsOf(E.id) === 0 && yt("videos.insert").every((r) => !String(r.args.title ?? "").includes("IC2 D") && !String(r.args.title ?? "").includes("IC2 E")), "videos.insert before the owner decision");
  const pd = bd!.find((x) => x.blocker.scope === "privacy")!;
  const pe = be!.find((x) => x.blocker.scope === "privacy")!;
  // The notification is a yes/no question: the blocker.created SSE event (what the web app turns into a browser
  // notification and a toast) carries the question text, the finding itself; the open blocker waits for a decision,
  // and the decision route takes exactly the two choices yes and no.
  type Created = { type: string; video_id: string; blocker_id: string; scope: string; detail: string; target: { role: string; sha256: string } };
  const question = (vid: string, open: OpenBlocker) => {
    const ev = (events as unknown as Created[]).find((e) => e.type === "blocker.created" && e.video_id === vid && e.blocker_id === open.blocker.id);
    ensure(ev, `no blocker.created SSE for ${vid}'s privacy blocker ${open.blocker.id}`);
    ensure(ev.scope === "privacy" && ev.detail.trim().length > 0 && ev.detail === open.blocker.detail, `${vid} notification ${JSON.stringify(ev)}`);
    ensure(open.status === "pending", `${vid} blocker status ${open.status} before any decision`);
    return ev.detail;
  };
  const qd = question(D.id, pd);
  const qe = question(E.id, pe);
  for (const bad of ["maybe", ""]) {
    const r = await http("POST", `/blockers/${pd.blocker.id}/decision`, { decision: bad });
    ensure(r.status === 400, `decision "${bad}" answered ${r.status}, only yes and no are choices`);
  }
  ensure(rows<{ n: number }>("SELECT count(*) AS n FROM blocker_decisions WHERE blocker_id = ?", pd.blocker.id)[0]!.n === 0, "an invalid choice wrote a decision");
  await ok("POST", `/blockers/${pd.blocker.id}/decision`, { decision: "yes", note: "IC2: blurred later" });
  await ok("POST", `/blockers/${pe.blocker.id}/decision`, { decision: "no", note: "IC2: not this one" });
  const decided = rows<{ decision: string }>("SELECT decision FROM blocker_decisions WHERE blocker_id = ?", pd.blocker.id);
  ensure(decided.length === 1 && decided[0]!.decision === "yes", `D decision rows ${JSON.stringify(decided)}`);
  await untilStatus(D.id, "awaiting_approval");
  ensure(insertsOf(D.id) >= 1, "D did not upload after yes");
  const held = await waitFor("E held", async () => {
    const h = (await board(E.id)).cards.filter((c) => c.state === "held").map((c) => c.card);
    return h.length > 0 ? h : null;
  }, 600_000);
  await sleep(3000);
  ensure(insertsOf(E.id) === 0, "E uploaded after no");
  return `D (face) and E (plate): 0 videos.insert before the decision; each got a blocker.created SSE notification (scope privacy) whose question is the finding ("${qd.slice(0, 70)}", "${qe.slice(0, 70)}"), its blocker pending, and the decision route takes only the two choices (yes, no; "maybe" and "" answered 400, no decision row); D yes -> decision recorded, upload went on (${insertsOf(D.id)} insert_video), D awaiting_approval; E no -> ${held.join(", ")} held, 0 insert_video`;
});

await check("AC10d machine_check (scenario C)", async () => {
  const blockers = await waitFor("C machine_check blocker", async () => {
    const l = await blockersOf(C.id);
    return l.some((x) => x.blocker.scope === "machine_check") ? l : null;
  }, 1_200_000);
  const mc = blockers.find((x) => x.blocker.scope === "machine_check")!;
  ensure(mc.blocker.rule === "machine.timestamps", `C machine_check rule ${mc.blocker.rule}`);
  const q = await http("POST", `/blockers/${mc.blocker.id}/decision`, { decision: "yes" });
  ensure(q.status === 409, `a yes/no decision on a machine_check blocker answered ${q.status}`);
  await untilStatus(C.id, "awaiting_approval");
  ensure(insertsOf(C.id) >= 1, "C did not upload privately");
  const ytId = rows<{ target: string }>("SELECT target_youtube_id AS target FROM publish_actions WHERE video_id = ? AND kind = 'insert_video' AND card = 'upload' AND status = 'done'", C.id)[0]!.target;
  ensure(fake.video(ytId)?.privacyStatus === "private", "C's upload is not private");
  const locked = await ok<ApprovalBundle>("GET", `/videos/${C.id}/approval`);
  ensure(locked.gate === "locked", `approval gate with the machine_check blocker: ${locked.gate}`);
  const lockedApprove = await http("POST", `/videos/${C.id}/approval`, { digest: locked.digest });
  ensure(lockedApprove.status === 409, `approving while locked answered ${lockedApprove.status}`);
  await ok("POST", `/cards/${cardOf(await board(C.id), "metadata").id}/reorder`, { note: "IC2 C: owner correction, drop the chapter list" });
  await sleep(1000);
  await settle(C.id, { autoConfirm: true });
  const open = (await blockersOf(C.id)).filter((x) => x.blocker.scope === "machine_check");
  ensure(open.length === 0, `machine_check blockers still open: ${JSON.stringify(open)}`);
  const unlocked = await ok<ApprovalBundle>("GET", `/videos/${C.id}/approval`);
  ensure(unlocked.gate === "ready", `approval gate after the fix: ${unlocked.gate}`);
  return `C: review's own check machine.timestamps (a description chapter past the edited end, no steering) -> machine_check blocker without a question (decision route 409), private upload ${ytId}, approval gate locked (POST approval 409); metadata re-order with the owner's note -> review's next attempt has no finding, blocker closed, gate ready`;
});

await check("AC10b", async () => {
  const bundle = await ok<ApprovalBundle>("GET", `/videos/${C.id}/approval`);
  ensure(bundle.gate === "ready", `C approval gate ${bundle.gate}`);
  studio.faults.renamed.add("end_screen");
  const callsBefore = workerCalls.length;
  // The Studio controls stay renamed until publish settles, so the owner's screen shows the handed-over step (with
  // the fault cleared a retry would succeed and the latest attempt would hide it).
  try {
    await ok("POST", `/videos/${C.id}/approval`, { digest: bundle.digest });
    return await ac10bChecks(callsBefore);
  } finally {
    studio.faults.renamed.clear();
  }
});

async function ac10bChecks(callsBefore: number): Promise<string> {
  await waitFor("C publish attempt 1 done", async () => rows<{ n: number }>("SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'publish' AND finished_at IS NOT NULL", C.id)[0]!.n >= 1, 600_000);
  const first = rows<{ output_json: string; started_at: string; finished_at: string }>("SELECT output_json, started_at, finished_at FROM attempts WHERE video_id = ? AND card = 'publish' AND finished_at IS NOT NULL ORDER BY started_at LIMIT 1", C.id)[0]!;
  const out = JSON.parse(first.output_json) as { outputs: { role: string; path: string }[] };
  const pub = readJson<{ studio: { kind: string; status: string; instructions: string | null }[]; stopped: string | null; video: { youtube_video_id: string } }>(join(DATA, C.id, out.outputs.find((o) => o.role === "yt.published")!.path));
  const es = pub.studio.find((s) => s.kind === "end_screen");
  const link = `https://studio.youtube.com/video/${pub.video.youtube_video_id}`;
  ensure(es?.status === "handed_to_owner" && es.instructions?.startsWith(`Open ${link}`), `end_screen step ${JSON.stringify(es)}`);
  ensure(pub.stopped?.includes("handed_to_owner") && pub.stopped.includes("every video stays private"), `stopped ${pub.stopped}`);
  // Attempt 1 alone, every row of it: the script try, then exactly one agent-browser retry, both failed.
  const inAttempt = (at: string) => at >= first.started_at && at <= first.finished_at;
  const endScreenRows = rows<{ via: string; status: string; created_at: string }>("SELECT json_extract(request_json, '$.via') AS via, status, created_at FROM publish_actions WHERE video_id = ? AND kind = 'studio_end_screen' ORDER BY created_at", C.id).filter((r) => inAttempt(r.created_at));
  ensure(endScreenRows.length === 2 && endScreenRows[0]!.via === "script" && endScreenRows[0]!.status === "failed" && endScreenRows[1]!.via === "agent_browser" && endScreenRows[1]!.status === "failed", `studio_end_screen rows of publish attempt 1 ${JSON.stringify(endScreenRows)}`);
  const fallbackCalls = workerCalls.slice(callsBefore).filter((c) => c.video_id === C.id && c.card === "publish" && inAttempt(c.at));
  ensure(fallbackCalls.length === 1, `${fallbackCalls.length} agent-browser worker calls in publish attempt 1, expected exactly one`);
  ensure(fake.video(pub.video.youtube_video_id as never)?.privacyStatus === "private", "C went public after the failed Studio step");
  // What the owner sees: the approval screen's check rows (the latest finished publish attempt) carry the action text
  // with the Studio link. Wait until publish has no attempt in flight, so the latest attempt is a finished one.
  await waitFor("C publish settled", async () => {
    const latest = rows<{ finished_at: string | null; output_json: string | null }>("SELECT finished_at, output_json FROM attempts WHERE video_id = ? AND card = 'publish' ORDER BY started_at DESC LIMIT 1", C.id)[0];
    return latest?.finished_at && latest.output_json && ["needs_owner", "done"].includes(cardOf(await board(C.id), "publish").state);
  }, 600_000);
  const ownerSees = await ok<ApprovalBundle>("GET", `/videos/${C.id}/approval`);
  const shown = ownerSees.checks.find((c) => c.card === "publish")?.machine.find((r) => r.id === "publish.studio.end_screen");
  ensure(shown && !shown.pass && shown.detail.includes(es.instructions!) && shown.detail.includes(link), `the approval screen's publish.studio.end_screen row ${JSON.stringify(shown ?? null)} lacks the action text or the Studio link`);
  const settled = cardOf(await board(C.id), "publish").state;
  return `end screen script failed on the fake Studio (renamed controls) -> exactly one agent-browser retry in publish attempt 1 (1 worker call; studio_end_screen rows: script failed, agent_browser failed) -> handed to the owner; publish ${settled}, the approval screen's publish.studio.end_screen row shows "${shown.detail.slice(0, 110)}..." with ${link}; every video private`;
}

await check("scenario B (real loudness trigger)", async () => {
  const b = await waitFor("B needs_owner", async () => {
    const x = await board(B.id);
    const stuck = x.cards.find((c) => c.state === "needs_owner");
    return stuck ? { b: x, card: stuck.card } : null;
  }, 1_800_000);
  ensure(b.card === "audio", `${b.card} needs_owner, expected audio`);
  const attempts = rows<{ attempt: number; status: string }>("SELECT attempt, status FROM attempts WHERE video_id = ? AND card = 'audio' ORDER BY started_at", B.id);
  ensure(attempts.length === 3 && attempts[0]!.status === "failed" && attempts[1]!.status === "failed" && attempts[2]!.status === "needs_owner", `audio attempts ${JSON.stringify(attempts)}`);
  const lastOut = rows<{ out: string | null }>("SELECT output_json AS out FROM attempts WHERE video_id = ? AND card = 'audio' ORDER BY started_at DESC LIMIT 1", B.id)[0]?.out;
  const checksPath = lastOut ? join(DATA, B.id, (JSON.parse(lastOut) as { checks: { machine: string } }).checks.machine) : "";
  const failedRows = checksPath && existsSync(checksPath) ? readJson<{ rows: { id: string; pass: boolean; detail: string }[] }>(checksPath).rows.filter((r) => !r.pass) : [];
  ensure(failedRows.some((r) => r.id === "audio.loudness"), `failing audio rows ${JSON.stringify(failedRows)}`);
  ensure(insertsOf(B.id) === 0, "B uploaded");
  return `order target -1 LUFS (allowed range) on the 60 s recording: the true-peak ceiling keeps audio.master out of target; audio failed its machine checks on 3 attempts -> needs_owner, 0 uploads; last attempt: ${failedRows.map((r) => `${r.id}: ${r.detail}`).join("; ")}`;
});

await check("AC21", async () => {
  // The thresholds as plan AC21 states them; the manifest the engine reads must carry the same values.
  const ORDER_ALARM = 30;
  const ORDER_CAP = 60;
  const VIDEO_ALARM = 100;
  const budget = cardManifest.budget;
  ensure(budget.order_alarm_calls === ORDER_ALARM && budget.order_cap_calls === ORDER_CAP && budget.video_alarm_calls === VIDEO_ALARM, `manifest budget ${JSON.stringify(budget)}, expected alarm ${ORDER_ALARM}, cap ${ORDER_CAP}, video alarm ${VIDEO_ALARM}`);
  const live = (await ok<{ budget: typeof budget }>("GET", "/settings")).budget;
  ensure(live.order_alarm_calls === ORDER_ALARM && live.order_cap_calls === ORDER_CAP && live.video_alarm_calls === VIDEO_ALARM, `the engine's settings budget ${JSON.stringify(live)} differs from the plan's numbers`);
  await waitFor("G cut needs_owner", async () => cardOf(await board(G.id), "cut").state === "needs_owner", 1_200_000);
  const first = rows<{ id: string; calls: number }>("SELECT id, calls FROM orders WHERE video_id = ? ORDER BY created_at", G.id)[0]!;
  ensure(first.calls === ORDER_CAP, `first order calls ${first.calls}, expected ${ORDER_CAP}`);
  const alarms = events.filter((e) => e.type === "budget.alarm" && (e as { video_id: string }).video_id === G.id) as unknown as { order_id: string; calls: number; threshold: number }[];
  ensure(alarms.some((a) => a.order_id === first.id && a.threshold === ORDER_ALARM && a.calls === ORDER_ALARM), `order alarms ${JSON.stringify(alarms)}`);
  // A re-order restarts the order count; the video total passes 100.
  const o2 = await ok<{ id: string }>("POST", `/cards/${cardOf(await board(G.id), "cut").id}/reorder`, { note: "IC2 AC21: try the cut again" });
  const start = rows<{ calls: number }>("SELECT calls FROM orders WHERE id = ?", o2.id)[0]!.calls;
  ensure(start === 0, `the re-order's order started at ${start} calls`);
  await waitFor("G cut needs_owner again", async () => {
    const o = rows<{ calls: number }>("SELECT calls FROM orders WHERE id = ?", o2.id)[0]!;
    return o.calls >= ORDER_CAP && cardOf(await board(G.id), "cut").state === "needs_owner";
  }, 1_200_000);
  const second = rows<{ calls: number }>("SELECT calls FROM orders WHERE id = ?", o2.id)[0]!.calls;
  ensure(second === ORDER_CAP, `re-order stopped at ${second} calls, expected ${ORDER_CAP}`);
  const total = rows<{ n: number }>("SELECT sum(calls) AS n FROM orders WHERE video_id = ?", G.id)[0]!.n;
  const all = events.filter((e) => e.type === "budget.alarm" && (e as { video_id: string }).video_id === G.id) as unknown as { order_id: string; calls: number; threshold: number }[];
  ensure(all.some((a) => a.threshold === VIDEO_ALARM), `video alarm at ${VIDEO_ALARM} missing: ${JSON.stringify(all)}`);
  ensure(all.some((a) => a.order_id === o2.id && a.threshold === ORDER_ALARM), `no order alarm at ${ORDER_ALARM} on the re-order`);
  return `manifest budget alarm ${ORDER_ALARM} / cap ${ORDER_CAP} / video alarm ${VIDEO_ALARM} (the plan's numbers); fake adapter, cut rate limited with a past reset: order 1 alarm at ${ORDER_ALARM} calls, cut needs_owner at ${first.calls}; re-order cut started its order at ${start} calls, alarmed again at ${ORDER_ALARM} and stopped at ${second}; video total ${total} -> video alarm at ${VIDEO_ALARM}; budget.alarm SSE ${all.map((a) => `${a.threshold}@${a.calls}`).join(", ")}`;
});

// ---- F: the next order after A's approval (AC26), AC22 pick, AC23, AC25.
await check("AC26", async () => {
  ensure(aReady, "A was not approved");
  await untilStatus(F.id, "awaiting_approval");
  const od = rows<{ slot: string; source: string; source_video_id: string | null; rationale: string }>("SELECT slot, source, source_video_id, rationale FROM owner_defaults ORDER BY created_at");
  const fromA = od.filter((o) => o.source === "selection" && o.source_video_id === A.id);
  ensure(aSelections.length > 0 && aSelections.every((s) => fromA.some((o) => o.slot === s.slot)), `A's selections ${JSON.stringify(aSelections.map((s) => s.slot))} vs owner_defaults ${JSON.stringify(fromA.map((o) => o.slot))}`);
  const taken = cardManifest.cards.flatMap((c) => defaultsOf(F.id, c.name as CardName).map((d) => ({ card: c.name, ...d })));
  const viaSelection = taken.filter((d) => d.reason.startsWith("owner default (selection"));
  const slotsTaken = [...new Set(viaSelection.map((d) => d.key))];
  const missing = aSelections.map((s) => s.slot).filter((s) => !slotsTaken.includes(s));
  ensure(missing.length === 0, `A's selections not in F's defaults_taken: ${missing.join(", ")} (taken ${JSON.stringify(viaSelection.map((d) => d.key))})`);
  const diag = od.filter((o) => o.source === "diagnosis");
  ensure(diag.length > 0, "no diagnosis owner defaults");
  // Card reason formats for a diagnosis owner default: "diagnosis: <rationale> ..." (ws4c-kit) or "owner default (diagnosis, from <video>): ...".
  const viaDiagnosis = taken.filter((d) => d.reason.startsWith("diagnosis: ") || d.reason.startsWith("owner default (diagnosis"));
  ensure(viaDiagnosis.length > 0 && viaDiagnosis.every((d) => /diagnosis \w+ of [A-Za-z0-9_-]{6,}/.test(d.reason)), `diagnosis defaults in F ${JSON.stringify(viaDiagnosis)}`);
  return `on A's approval ${fromA.length} selections -> owner_defaults (source selection, ${fromA.map((o) => o.slot).join(", ")}); F's defaults_taken: ${viaSelection.map((d) => `${d.card} ${d.key}=${JSON.stringify(d.value)}`).join(", ")}; diagnosis -> ${diag.length} owner_defaults (source diagnosis), in F: ${viaDiagnosis.map((d) => `${d.card} ${d.key} ("${d.reason.slice(0, 90)}")`).join("; ")}`;
});

await check("AC22 pick", async () => {
  await settle(F.id, { autoConfirm: true });
  const before = attemptCounts(F.id);
  const value = await otherCandidate(F.id, "captions.style");
  ensure(value, "no other caption style");
  await ok("PUT", `/videos/${F.id}/selections`, { selections: [{ slot: "captions.style", value }] });
  await sleep(800);
  const b = await settle(F.id, { autoConfirm: true });
  const after = attemptCounts(F.id);
  const reran = Object.keys(after).filter((c) => (after[c] ?? 0) > (before[c] ?? 0)).sort();
  ensure(!reran.includes("captions") && reran.includes("assemble"), `re-ran ${reran.join(", ")}`);
  const resolved = roleJson<{ captions: { style: { id: string } } }>(b, F.id, "edl.resolved");
  ensure(resolved.captions.style.id === value, `edl.resolved style ${resolved.captions.style.id}`);
  return `picked ${value}: re-ran ${reran.join("+")} (from assemble, captions not re-run); edl.resolved uses ${value}`;
});

await check("AC23", async () => {
  type Cand = { candidate_id: string; slot: string; sha256: string };
  const motionCands = async () => (await ok<{ candidates: Cand[] }>("GET", `/videos/${F.id}/candidates?card=motion`)).candidates.filter((c) => c.slot.startsWith("motion.seg."));
  const bySlot = (cs: Cand[]) => {
    const m: Record<string, string[]> = {};
    for (const c of cs) (m[c.slot] ??= []).push(`${c.candidate_id}:${c.sha256}`);
    return m;
  };
  const sels = async () => Object.fromEntries((await ok<{ selections: { slot: string; value: string | null }[] }>("GET", `/videos/${F.id}/selections`)).selections.map((s) => [s.slot, s.value]));
  const c0 = bySlot(await motionCands());
  const slots = Object.keys(c0).sort();
  const overlays0 = roleJson<{ segments: { seg: number; start_ms: number; end_ms: number }[] }>(await board(F.id), F.id, "edl.overlays").segments;
  ensure(slots.length >= 3 && slots.every((s) => c0[s]!.length >= 2), `motion segments ${JSON.stringify(Object.fromEntries(slots.map((s) => [s, c0[s]!.length])))}; edl.overlays ${JSON.stringify(overlays0)}`);
  const [s1, s2, s3] = slots;
  const other = (slot: string) => c0[slot]![1]!.split(":")[0]!;
  const unchanged = (a: Record<string, string[]>, b: Record<string, string[]>, except: string) => slots.filter((s) => s !== except).every((s) => JSON.stringify(a[s]) === JSON.stringify(b[s]));
  // Pick.
  await ok("PUT", `/videos/${F.id}/selections`, { selections: [{ slot: s1!, value: other(s1!) }] });
  await sleep(800);
  await settle(F.id, { autoConfirm: true });
  const sel1 = await sels();
  const c1 = bySlot(await motionCands());
  ensure(unchanged(c0, c1, s1!) && sel1[s1!] === other(s1!) && slots.filter((s) => s !== s1).every((s) => !(s in sel1)), `after pick ${s1}: ${JSON.stringify(sel1)}`);
  // Remove.
  await ok("PUT", `/videos/${F.id}/selections`, { selections: [{ slot: s2!, value: null }] });
  await sleep(800);
  const b2 = await settle(F.id, { autoConfirm: true });
  const sel2 = await sels();
  const resolved = roleJson<{ overlays: { seg: number; candidate_id: string }[] }>(b2, F.id, "edl.resolved");
  const n2 = Number(s2!.split(".").at(-1));
  ensure(!resolved.overlays.some((o) => o.seg === n2) && resolved.overlays.some((o) => o.candidate_id === other(s1!)), `overlays after removing ${s2}: ${JSON.stringify(resolved.overlays)}`);
  ensure(sel2[s1!] === other(s1!) && sel2[s2!] === null && unchanged(c1, bySlot(await motionCands()), s2!), `after remove ${s2}: ${JSON.stringify(sel2)}`);
  // Re-order one segment.
  const target = s3!;
  const nT = Number(target.split(".").at(-1));
  const motionRuns = attemptCounts(F.id).motion ?? 0;
  await ok("POST", `/cards/${cardOf(await board(F.id), "motion").id}/reorder`, { note: "IC2 AC23: owner correction for this segment only", segments: [nT] });
  await sleep(800);
  await settle(F.id, { autoConfirm: true });
  const c3 = bySlot(await motionCands());
  const sel3 = await sels();
  ensure((attemptCounts(F.id).motion ?? 0) > motionRuns, "motion did not run again");
  ensure(unchanged(c1, c3, target), `segment re-order of ${target} changed another segment's candidates: ${JSON.stringify(slots.filter((s) => s !== target && JSON.stringify(c1[s]) !== JSON.stringify(c3[s])))}`);
  ensure(sel3[s1!] === other(s1!) && sel3[s2!] === null, `selections after the segment re-order ${JSON.stringify(sel3)}`);
  return `${slots.length} motion segments with ${slots.map((s) => c0[s]!.length).join("/")} candidates; pick ${s1}=${other(s1!)}, remove ${s2} (null: no overlay), re-order segment ${nT} alone (motion re-ran${JSON.stringify(c1[target]) !== JSON.stringify(c3[target]) ? ", its candidates changed" : ""}): every other segment's candidates and selections unchanged`;
});

await check("AC25", async () => {
  const b0 = await settle(F.id, { autoConfirm: true });
  const edl0 = roleJson<{ segments: { id: string; src_in_ms: number; src_out_ms: number }[]; removed: { id: string; kind: string; reason: string; src_in_ms: number; src_out_ms: number }[] }>(b0, F.id, "edl.base");
  ensure(edl0.removed.length >= 2 && edl0.removed.every((r) => r.reason.trim().length > 0), `removed spans ${JSON.stringify(edl0.removed)}`);
  const inOrder = (segs: { src_in_ms: number }[]) => segs.every((s, i) => i === 0 || s.src_in_ms >= segs[i - 1]!.src_in_ms);
  ensure(inOrder(edl0.segments), "segments out of source order");
  const restore = edl0.removed[edl0.removed.length - 1]!;
  const before = attemptCounts(F.id);
  await ok("POST", `/videos/${F.id}/owner-edits`, { kind: "restore", target_id: restore.id, note: "IC2 AC25: keep this" });
  await sleep(800);
  const b1 = await settle(F.id, { autoConfirm: true });
  const edl1 = roleJson<typeof edl0>(b1, F.id, "edl.base");
  ensure((attemptCounts(F.id).cut ?? 0) > (before.cut ?? 0), "cut did not run again after restore");
  ensure(!edl1.removed.some((r) => r.src_in_ms === restore.src_in_ms && r.src_out_ms === restore.src_out_ms) && inOrder(edl1.segments), `after restore: ${JSON.stringify(edl1.removed)}`);
  const edits = (await ok<{ owner_edits: { kind: string; target_id: string }[] }>("GET", `/videos/${F.id}/owner-edits`)).owner_edits;
  ensure(edits.some((e) => e.kind === "restore" && e.target_id === restore.id), `owner_edits ${JSON.stringify(edits)}`);
  const re = edl1.removed[0]!;
  const before2 = attemptCounts(F.id);
  await ok("POST", `/videos/${F.id}/owner-edits`, { kind: "rerequest", target_id: re.id, note: "IC2 AC25: owner correction, look at this cut again" });
  await sleep(800);
  const b2 = await settle(F.id, { autoConfirm: true });
  const edl2 = roleJson<typeof edl0>(b2, F.id, "edl.base");
  ensure((attemptCounts(F.id).cut ?? 0) > (before2.cut ?? 0) && inOrder(edl2.segments), "cut did not run again after the re-request, or segments out of order");
  const edits2 = (await ok<{ owner_edits: { kind: string; target_id: string }[] }>("GET", `/videos/${F.id}/owner-edits`)).owner_edits;
  ensure(edits2.some((e) => e.kind === "rerequest" && e.target_id === re.id), `owner_edits ${JSON.stringify(edits2)}`);
  const resolved = roleJson<{ segments: { src_in_ms: number }[] }>(b2, F.id, "edl.resolved");
  ensure(inOrder(resolved.segments), "edl.resolved segments out of source order");
  return `edl.base lists ${edl0.removed.length} removed spans with reasons (e.g. ${edl0.removed.slice(0, 2).map((r) => `${r.id} ${r.kind}: ${r.reason}`).join("; ")}); restore ${restore.id} and re-request ${re.id} arrived as owner_edits and re-ran from cut; segments stay in source order in edl.base and edl.resolved`;
});

if (ac20) {
  const r = await ac20;
  record("AC20", r.status, r.proof);
} else {
  record("AC20", "skipped", "skipped (needs real workers)");
}

await shutdown();

// ------------------------------------------------------------------------------------------------ report

if (overCap) record("worker call stop", "fail", `stopped: ${overCap}`);
const failed = results.filter((r) => r.status === "fail").length;
const skipped = results.filter((r) => r.status === "skipped").length;
const cachedPasses = results.filter((r) => r.status === "pass" && r.cached).length;
// IC2 includes everything IC1 checks: a run in which IC1 did not run and pass is a failure, whatever else passed.
const exitCode = failed === 0 && ic1Passed ? 0 : 1;
writeFileSync(join(ARTIFACTS, "summary.json"), `${JSON.stringify({ mode: FAKE ? "fake-workers" : "real-workers", ic1_passed: ic1Passed, allow_cached: ALLOW_CACHED, exit_code: exitCode, results }, null, 2)}\n`);
process.stdout.write(`\nIC2 results (${FAKE ? "fake workers" : `real workers: ${WORK_ADAPTER} ${CLAUDE_MODEL} / ${VERIFY_ADAPTER}`})\n`);
for (const r of results) process.stdout.write(`${label(r)} ${r.ac}: ${r.proof}\n`);
process.stdout.write(`\n${results.length - failed - skipped} passed${cachedPasses ? ` (${cachedPasses} cached)` : ""}, ${failed} failed, ${skipped} skipped${ic1Passed ? "" : "; IC1 did not run and pass, so the run fails"}; logs under artifacts/ic2/\n`);
process.exit(exitCode);
