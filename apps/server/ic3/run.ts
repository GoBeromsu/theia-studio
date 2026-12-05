// `pnpm ic3` (docs/briefs/ic3-prep.md, plan section 9 step 4): IC3 on the owner's real channel in one command, up to
// a private upload and the approval screen. Nothing here presses approve, and the server runs with STUDIO_IC3=1, so
// the publishing gate refuses approval and every post-approval action whatever happens (defence in depth), the
// privacy watch runs (it only ever writes private), and no Studio browser is wired, so no Studio step can execute.
//
//   pnpm ic3 --lang <code> --recording <CleanShot folder or video file>   real channel, real workers (orchestrator)
//   pnpm ic3 --fake --lang en                                             dry run: fake YouTube, fake workers, stub
//                                                                         preflight, the 60 s fixture
//   pnpm ic3 --resume <work dir> [--fake]                                 resume a stopped run (docs/IC3.md, Resume)
// Flags: --lang <code> (required: the owner's spoken language, never detected), --recording <path> (or env
// IC3_RECORDING; the --fake default is the 60 s fixture), --timeout <n>[h|m|s] (default 3h), --work <dir> (default
// artifacts/ic3/run), --no-web (no web UI dev server), --max-poll-failures <n> (consecutive failed poll passes
// tolerated, default 10), --voice <screen|camera>:<audio index> (override the voice choice), --offset-ms <n> (the
// camera started n ms after the screen; overrides the measured offset), --fake-script <name> (--fake only: the fake
// worker script, default "default"; review-decision makes review stop at two hard blockers until the owner answers).
//
// --resume <work dir> reopens a stopped run instead of ordering a new video (resume.ts): the work dir's studio.db
// (the video, its cards, attempts and the owner's decisions) and card outputs, its video id and its original
// snapshot-before.json. The preflight runs against the stored source blob, there is no source step and no order,
// the server and the web UI start, the blockers URL is printed, and the wait, the after snapshot and every check run
// as in a fresh run, against the original before snapshot. The request and worker logs are appended to, not deleted
// (runlogs.ts), and AC8 audits the whole run's requests (the original start through the resume); AC14 compares this
// process's requests with the quota rows booked since the resume, and "time and calls" counts from the resume. --lang is taken from the video (when given, it must match); --recording, --work,
// --voice and --offset-ms are refused. The runner never writes a blocker decision: the owner answers in the web UI
// (or POST /blockers/:id/decision), and the engine re-runs the card with the decisions.
//
// Steps: 1 preflight (bstack off, keychain item present, token scopes, ffmpeg and ffprobe, recording sha256 and
// duration) and stop on any FAIL; 2 source preparation (CleanShot folder -> one MP4, camera/screen offset applied);
// 3 the real server in this process; 4 channel snapshot; 5 the order with --lang and the server's default order
// settings, then a wait for awaiting_approval that prints card state changes and the owner's questions with the web
// link and answers nothing; 6 the second snapshot and the checks; 7 artifacts/ic3/summary.json and docs/IC3.md.
// A fresh run and a resume take the work dir's ic3.lock (lock.ts) before deleting or writing anything: a lock held
// by a live process refuses the start, a stale one (dead pid) is taken over with a message; it goes on exit.
// Env IC3_ARTIFACTS=<dir> (tests): the summary, the logs and IC3.md go to that dir instead (docs/IC3.md untouched).
// Exit code 1 when anything fails. An unhandled rejection, an uncaught exception or SIGINT after step 3 still records
// why the run stopped, ends the wait loop, takes the after snapshot (when a before snapshot exists), runs the checks,
// writes the report, stops the server and the web UI, and exits 1; a further fatal error while that runs is only
// logged (finalize.ts). Before the after snapshot, writes are closed, the engine is stopped and the writes in flight
// settle (at most 5 min), so no YouTube write starts or finishes after it. Every request to the server times out
// after 30 s and counts as a failed poll pass (http.ts).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Video } from "@studio/contracts";
import { KeychainOAuth } from "@studio/youtube/google/auth";
import { GoogleClient } from "@studio/youtube/google/client";
import { buildServer } from "../src/app.ts";
import { REPO_ROOT, createRuntime, createSteeredRuntime, type Runtime, type RuntimeOptions } from "../src/runtime.ts";
import { fixtureMediaSteering } from "./fixture-media.ts";
import { recordingRegistry, type WorkerCallRecord } from "../ic2/workers.ts";
import { AFTER_APPROVAL, checkAc14, checkAc1ab, type ActionRow, type CardRow, type CheckLine, type EarlierRequests, type LedgerRow, type LoggedRequest } from "./checks.ts";
import { displayPath, realPreflightDeps, runPreflight, stubPreflightDeps, type PreflightLine } from "./preflight.ts";
import { scrubPaths, scrubText, writeReport, type Ic3Summary, type TimelineEntry } from "./report.ts";
import { fakeRequests, installGoogleRequestLog, type GoogleRequestLog } from "./requests.ts";
import { googleSnapshotReader, readSnapshotReader, takeSnapshot, type ChannelSnapshot, type SnapshotReader } from "./snapshot.ts";
import { describeStream, parseVoice, prepareSource, type PreparedSource, type VoiceChoice } from "./source.ts";
import { createFinalizer, quiesceWrites, snapshotChecks } from "./finalize.ts";
import { serverHttp } from "./http.ts";
import { installFatalHandlers, waitForApproval } from "./wait.ts";
import { inspectResume, ResumeRefused, type ResumeTarget } from "./resume.ts";
import { acquireRunLock, LOCK_FILE, RunLocked, type RunLock } from "./lock.ts";
import { resumeRunLogs, startRunLogs } from "./runlogs.ts";

// ------------------------------------------------------------------------------------------------ arguments

function usage(message: string): never {
  process.stderr.write(
    `pnpm ic3: ${message}\nusage: pnpm ic3 [--fake [--fake-script <name>]] --lang <code> [--recording <path>] [--timeout <n>[h|m|s]] [--work <dir>] [--no-web] [--max-poll-failures <n>] [--voice <screen|camera>:<index>] [--offset-ms <n>]\n       pnpm ic3 [--fake [--fake-script <name>]] --resume <work dir> [--lang <code>] [--timeout <n>[h|m|s]] [--no-web] [--max-poll-failures <n>]\n`,
  );
  process.exit(2);
}

const argv = process.argv.slice(2).filter((a) => a !== "--");
function flag(name: string): string | null {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) usage(`${name} needs a value`);
  return v;
}
const known = new Set(["--fake", "--no-web", "--lang", "--recording", "--timeout", "--work", "--max-poll-failures", "--voice", "--offset-ms", "--resume", "--fake-script"]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (!known.has(a)) usage(`unknown argument ${a}`);
  if (!["--fake", "--no-web"].includes(a)) i++;
}

const FAKE = argv.includes("--fake");
const WEB = !argv.includes("--no-web");
const RESUME_ARG = flag("--resume");
if (RESUME_ARG !== null) {
  for (const f of ["--recording", "--work", "--voice", "--offset-ms"]) if (argv.includes(f)) usage(`${f} does not go with --resume: the work dir keeps the source, the voice and the offset of the original run`);
}
const FAKE_SCRIPT = flag("--fake-script") ?? "default";
if (!FAKE && argv.includes("--fake-script")) usage("--fake-script needs --fake");
if (!/^[a-z0-9-]+$/.test(FAKE_SCRIPT)) usage(`--fake-script ${FAKE_SCRIPT} is not a script name such as default or review-decision`);
const langArg = flag("--lang");
if (langArg !== null && !/^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(langArg)) usage(`--lang ${langArg} is not a language tag such as en or ko`);
let RESUME: ResumeTarget | null = null;
if (RESUME_ARG !== null) {
  try {
    RESUME = inspectResume(RESUME_ARG, { fake: FAKE, lang: langArg });
  } catch (err) {
    if (!(err instanceof ResumeRefused)) throw err;
    process.stderr.write(`pnpm ic3 --resume refused: ${scrubText(err.message, { repoRoot: REPO_ROOT, home: homedir() })}\nNothing was started, written or ordered.\n`);
    process.exit(1);
  }
}
// Report a mismatched work dir first. inspectResume is read-only; the native guard still precedes
// the lock, preflight, runtime, credential access and every write.
if (!FAKE) {
  process.stderr.write("IC3 legacy account/recording preflight is disabled for the native runtime. Use --fake for fixtures. No preflight, model or upload was started.\n");
  process.exit(2);
}
const LANG = RESUME?.lang ?? langArg ?? usage("--lang <code> is required: the spoken language of the recording (no default, no detection)");
function parseDuration(text: string): number {
  const m = /^([0-9]+(?:\.[0-9]+)?)(h|m|s)?$/.exec(text);
  if (!m) throw new Error(`${text} is not a duration such as 3h, 90m or 600s`);
  return Math.round(Number(m[1]) * { h: 3_600_000, m: 60_000, s: 1000 }[(m[2] ?? "s") as "h" | "m" | "s"]);
}
let TIMEOUT_MS = 3 * 3_600_000;
try {
  const t = flag("--timeout");
  if (t) TIMEOUT_MS = parseDuration(t);
} catch (err) {
  usage((err as Error).message);
}
const maxFailuresText = flag("--max-poll-failures") ?? "10";
if (!/^[1-9][0-9]*$/.test(maxFailuresText)) usage(`--max-poll-failures ${maxFailuresText} is not a positive whole number`);
const MAX_POLL_FAILURES = Number(maxFailuresText);
let VOICE: VoiceChoice | undefined;
try {
  const v = flag("--voice");
  if (v) VOICE = parseVoice(v);
} catch (err) {
  usage((err as Error).message);
}
const offsetText = flag("--offset-ms");
if (offsetText !== null && !/^-?[0-9]+$/.test(offsetText)) usage(`--offset-ms ${offsetText} is not a whole number of milliseconds`);
const OFFSET_MS = offsetText === null ? undefined : Number(offsetText);
const FIXTURE = join(REPO_ROOT, "contracts", "fixtures", "recording", "ic1-60s.mp4");
const recordingArg = RESUME ? RESUME.sourceBlob : (flag("--recording") ?? process.env.IC3_RECORDING ?? (FAKE ? FIXTURE : null));
if (!recordingArg) usage("--recording <CleanShot folder or video file> (or env IC3_RECORDING) is required without --fake");
/** The recording the preflight checks: on --resume, the ordered file as the engine stored it. */
const RECORDING = resolve(recordingArg);
const ARTIFACTS = process.env.IC3_ARTIFACTS ? resolve(process.env.IC3_ARTIFACTS) : join(REPO_ROOT, "artifacts", "ic3");
const MD_FILE = process.env.IC3_ARTIFACTS ? join(ARTIFACTS, "IC3.md") : join(REPO_ROOT, "docs", "IC3.md");
const WORK = RESUME ? RESUME.work : resolve(flag("--work") ?? join(ARTIFACTS, "run"));
const DATA = join(WORK, "data");
const REQUEST_LOG = join(ARTIFACTS, "youtube-requests.jsonl");
const WORKER_LOG = join(ARTIFACTS, "worker-calls.jsonl");
/** Dry run only: the server's draft gate default is 120 min; the dry run uses this. */
const FAKE_DRAFT_GATE_MS = 6000;
const ROOTS = { repoRoot: REPO_ROOT, home: homedir() };

const rel = (p: string) => (p.startsWith(`${REPO_ROOT}/`) ? relative(REPO_ROOT, p) : displayPath(p));
const t0 = Date.now();
const elapsed = () => Math.round((Date.now() - t0) / 1000);
const log = (m: string) => process.stderr.write(`[ic3 ${new Date().toISOString().slice(11, 19)}] ${scrubText(m, ROOTS)}\n`);
const say = (m: string) => process.stdout.write(`${scrubText(m, ROOTS)}\n`);
const timeline: TimelineEntry[] = [];
const event = (e: string) => {
  timeline.push({ t_s: elapsed(), event: e });
  say(`[+${elapsed()}s] ${e}`);
};
const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout.trim() || "unknown";
const command = `pnpm ic3 ${argv.map((a) => (isAbsolute(a) ? displayPath(a) : a)).join(" ")}`.trim();

// One runner per work dir (lock.ts), taken before anything is deleted or written; released when the process exits.
let LOCK: RunLock;
try {
  LOCK = acquireRunLock(WORK, { displayWork: rel(WORK) });
} catch (err) {
  if (!(err instanceof RunLocked)) throw err;
  process.stderr.write(`pnpm ic3 refused: ${scrubText(err.message, ROOTS)}\nNothing was started, deleted or ordered.\n`);
  process.exit(1);
}
process.on("exit", () => LOCK.release());
if (LOCK.tookOverFrom !== null) say(`stale lock of pid ${LOCK.tookOverFrom} in ${rel(LOCK.file)} (that process is gone) taken over`);

// The server and every child started from here run in IC3 mode.
process.env.STUDIO_IC3 = "1";
mkdirSync(ARTIFACTS, { recursive: true });
const LOG_FILES = { work: WORK, artifacts: ARTIFACTS, requestLog: REQUEST_LOG, workerLog: WORKER_LOG };
/** On --resume: the requests the run logged before it (the logs are appended to, not deleted); AC8 audits them too. */
let EARLIER: EarlierRequests | null = null;
if (RESUME) EARLIER = resumeRunLogs(LOG_FILES);
else {
  for (const name of readdirSync(WORK)) if (name !== LOCK_FILE) rmSync(join(WORK, name), { recursive: true, force: true });
  startRunLogs(LOG_FILES, new Date(t0).toISOString());
}

const summary: Ic3Summary = {
  schema: "ic3-summary/1",
  mode: FAKE ? "fake" : "real",
  commit,
  started_at: new Date(t0).toISOString(),
  command,
  lang: LANG,
  resumed: RESUME ? { work: rel(RESUME.work), video_id: RESUME.videoId, status: RESUME.status, ordered_at: RESUME.orderedAt } : null,
  exit_code: 1,
  preflight: [],
  source: null,
  video_id: null,
  web_link: null,
  settings: {},
  timeline,
  checks: [],
  metrics: null,
  snapshots: null,
  stopped: null,
};

/** Writes summary.json and docs/IC3.md (repo root and home folder scrubbed from every string). */
function report(): void {
  writeReport(summary, { ...ROOTS, summaryFile: join(ARTIFACTS, "summary.json"), mdFile: MD_FILE });
  say(`\nsummary: ${rel(join(ARTIFACTS, "summary.json"))}; report: ${rel(MD_FILE)}${FAKE ? " (dry run)" : ""}`);
}

/** Ends the run before step 3 (preflight or source failure): the report, then exit. */
function finish(code: number): never {
  summary.exit_code = code;
  report();
  process.exit(code);
}

say(`IC3 ${FAKE ? "DRY RUN (--fake: fake YouTube, fake workers, stub preflight)" : "on the real channel (private upload, stops at the approval screen)"}; lang ${LANG}; recording ${rel(RECORDING)}; timeout ${Math.round(TIMEOUT_MS / 60_000)} min`);
if (RESUME) say(`RESUME of ${rel(RESUME.work)}: video ${RESUME.videoId} (${RESUME.status}, ordered ${RESUME.orderedAt}); before snapshot ${rel(RESUME.beforeFile)} (${RESUME.before.taken_at}); no new order`);

// ------------------------------------------------------------------------------------------------ run state

/** Installed at step 3, after the preflight, so the preflight's own OAuth requests are not in the request log. */
let googleLog: GoogleRequestLog | null = null;
const workerCalls: WorkerCallRecord[] = [];
let rt: Runtime | undefined;
let app: FastifyInstance | undefined;
let web: ChildProcess | null = null;
let stopPrivacyWatch: (() => void) | null = null;
let base = "";
let webBase: string | null = null;
let reader: SnapshotReader | null = null;
let before: ChannelSnapshot | null = null;
let beforeFile = "";
let video: Video | null = null;
let reached: Video | null = null;
let secondsToApproval: number | null = null;
let status = "";
let tOrder = 0;

function stopWeb(): void {
  const pid = web?.pid;
  if (!pid || web?.exitCode !== null) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // already gone
  }
}

let shutDown = false;
async function shutdown(): Promise<void> {
  if (shutDown) return;
  shutDown = true;
  stopWeb();
  stopPrivacyWatch?.();
  await rt?.engine.stop();
  await app?.close();
  rt?.db.close();
  googleLog?.uninstall();
}

const finalizer = createFinalizer({
  summary,
  canCheck: () => !!(rt && before && reader),
  quiesce: () =>
    quiesceWrites({
      closeWrites: (reason) => rt!.publishing.writer.close(reason),
      stopEngine: async () => {
        // The privacy watch writes too (revert_to_private); its reads must not land between the log and the ledger.
        stopPrivacyWatch?.();
        await rt!.engine.stop();
      },
      settle: (limitMs) => rt!.publishing.writer.settle(limitMs),
      event,
    }),
  afterChecks: (checks) => afterChecks(rt!, before!, reader!, checks),
  shutdown,
  results: (checks) => {
    say(`\nIC3 results (${FAKE ? "DRY RUN: fake YouTube, fake workers" : "real channel"})${video ? `, video ${video.id}` : ""}`);
    for (const c of checks) say(`${c.status} ${c.ac}: ${c.proof}`);
    say(`after-approval cards not run (IC3 never approves): ${AFTER_APPROVAL.join(", ")}`);
    const failed = checks.filter((c) => c.status === "FAIL").length;
    say(`\n${checks.length - failed} passed, ${failed} failed${summary.stopped ? `; stopped: ${summary.stopped}` : ""}; logs under ${rel(ARTIFACTS)}/`);
  },
  report,
  event,
  log,
});

/** Steps 6 and 7 (finalize.ts), once; exits with the run's code. */
async function finalize(): Promise<never> {
  process.exit(await finalizer.finalize());
}

/** Records why the run stopped, then the after snapshot, the checks and the report; exits 1. */
async function stop(reason: string): Promise<never> {
  process.exit(await finalizer.stop(reason));
}

installFatalHandlers(process, {
  onFatal: (reason) => stop(reason),
  // A further fatal error while stopping is only logged: the after snapshot, the checks and the report still run.
  onAgain: (reason) => finalizer.again(reason),
});

// ------------------------------------------------------------------------------------------------ 1 preflight

say("\nPreflight");
const preflight: PreflightLine[] = await runPreflight(FAKE ? stubPreflightDeps() : realPreflightDeps(REPO_ROOT), RECORDING, rel(RECORDING));
summary.preflight = preflight;
for (const l of preflight) say(`${l.status} ${l.check}: ${l.detail}`);
if (preflight.some((l) => l.status === "FAIL")) {
  summary.stopped = `preflight failed: ${preflight.filter((l) => l.status === "FAIL").map((l) => l.check).join(", ")}`;
  say(`\nIC3 stopped: ${summary.stopped}. Fix it and run again; nothing was ordered and no YouTube request was made by the runner.`);
  finish(1);
}

// ------------------------------------------------------------------------------------------------ 2 source

/** Step 2 of a fresh run: the order file and source.json. */
function prepare(): PreparedSource {
  say("\nSource");
  let source: PreparedSource;
  try {
    source = prepareSource(RECORDING, WORK, { voice: VOICE, offsetMs: OFFSET_MS });
  } catch (err) {
    summary.stopped = `source preparation failed: ${(err as Error).message}`;
    say(`FAIL source: ${(err as Error).message}`);
    finish(1);
  }
  for (const s of source.audio_streams) say(`audio candidate ${describeStream(s)}${s === source.voice ? "  <- voice" : ""}`);
  const voiceText = `${describeStream(source.voice)} (chosen by ${source.voice_by})`;
  if (source.sync) {
    for (const s of source.sync.streams) say(`stream ${s}`);
    say(`camera/screen offset: ${source.sync.text}`);
  }
  summary.source = {
    kind: source.kind,
    recording: rel(RECORDING),
    order_file: rel(source.path),
    sha256: source.sha256,
    duration_s: source.duration_ms / 1000,
    voice: voiceText,
    audio_streams: source.audio_streams.map(describeStream),
    sync: source.sync ? source.sync.text : null,
    ffmpeg_command: source.ffmpeg_command ? source.ffmpeg_command.join(" ") : null,
    encode_s: source.encode_ms === null ? null : source.encode_ms / 1000,
  };
  writeFileSync(join(WORK, "source.json"), `${JSON.stringify(scrubPaths({ ...summary.source, sync_streams: source.sync?.streams ?? [], inputs: source.inputs.map((i) => ({ name: i.name, sha256: i.sha256, duration_ms: i.duration_ms })) }, ROOTS), null, 2)}\n`);
  say(`PASS source: ${source.kind === "cleanshot" && source.ffmpeg_command ? "CleanShot composite" : source.ffmpeg_command ? "remuxed to the video and the voice" : "plain file, passes through"} ${rel(source.path)}, sha256 ${source.sha256}, ${(source.duration_ms / 1000).toFixed(1)} s; voice ${voiceText}`);
  if (source.ffmpeg_command) say(`ffmpeg (${((source.encode_ms ?? 0) / 1000).toFixed(1)} s): ${source.ffmpeg_command.join(" ")}`);
  return source;
}
/** The ordered file: on --resume the video already exists, so there is no source step and no order. */
let source: PreparedSource | null = null;
if (RESUME) {
  summary.source = RESUME.source;
  say(`\nSource\nPASS source: reused from the original run (${RESUME.source ? `${RESUME.source.order_file}, ${RESUME.source.voice}` : "no source.json"}); stored blob ${rel(RESUME.sourceBlob)}, sha256 ${RESUME.sourceSha256}`);
} else source = prepare();

// ------------------------------------------------------------------------------------------------ 3 server

// A normal dry run still exercises real media. Automated fake-channel scenarios can opt into
// deterministic C9 media without requiring uv, transcription models or a model download.
const fixtureMedia = FAKE && process.env.STUDIO_TOOLS === "fixture";
const ENV: NodeJS.ProcessEnv = { ...process.env, STUDIO_DB: join(WORK, "studio.db"), STUDIO_DATA_ROOT: DATA, STUDIO_TOOLS: fixtureMedia ? "fixture" : "real", STUDIO_IC3: "1" };
for (const k of ["STUDIO_RUNTIME", "STUDIO_STUB_STEER", "STUDIO_YOUTUBE", "STUDIO_YOUTUBE_LOG", "STUDIO_YOUTUBE_STATE", "STUDIO_FAKE_WORKER_SCRIPT"]) delete ENV[k];
if (FAKE) {
  // No STUDIO_YOUTUBE_LOG: the replayer's own log holds absolute file paths; the runner writes the sanitized one.
  ENV.STUDIO_YOUTUBE = "fake";
  ENV.STUDIO_FAKE_WORKER_SCRIPT = FAKE_SCRIPT;
  process.env.STUDIO_FAKE_WORKER_SCRIPT = FAKE_SCRIPT;
}

/** The web UI dev server against this API server; its URL is what the owner opens. */
async function startWeb(): Promise<string | null> {
  return new Promise((done) => {
    const child = spawn("pnpm", ["--filter", "@studio/web", "exec", "vite", "--host", "127.0.0.1"], { cwd: REPO_ROOT, env: { ...process.env, STUDIO_API_URL: base }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    web = child;
    let out = "";
    const timer = setTimeout(() => done(null), 60_000);
    const onData = (d: Buffer) => {
      out += d.toString();
      // eslint-disable-next-line no-control-regex
      const m = /Local:\s+(http:\/\/[^\s/]+)\//.exec(out.replace(/\u001b\[[0-9;]*m/g, ""));
      if (m) {
        clearTimeout(timer);
        done(m[1]!);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", () => {
      clearTimeout(timer);
      done(null);
    });
  });
}
const link = (path: string) => (webBase ? `${webBase}${path}` : `(web UI not running) ${path}`);

/** Requests to this run's server: 30 s timeout each, cut short once the run is finalizing. */
const http = serverHttp(() => base, { signal: finalizer.signal });
const rows = <T>(sql: string, ...args: (string | number | null)[]): T[] => rt!.db.prepare(sql).all(...args) as T[];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const writeJson = (name: string, value: unknown) => {
  writeFileSync(join(WORK, name), `${JSON.stringify(value, null, 2)}\n`);
  return rel(join(WORK, name));
};

googleLog = FAKE ? null : installGoogleRequestLog(REQUEST_LOG, { seqFrom: EARLIER?.requests.length ?? 0 });
try {
  const options: RuntimeOptions = {
    env: ENV,
    log: (level, message, fields) => (level === "error" || message === "ic3 refusal") && log(`server ${level}: ${message} ${JSON.stringify(scrubPaths(fields ?? {}, ROOTS))}`),
    // Observation only, no answer cache: every worker call of IC3 is live and logged.
    observeWorkers: (registry, dataRoot) => recordingRegistry(registry, { cacheDir: null, logFile: WORKER_LOG, dataRoot, onCall: (r) => void workerCalls.push(r) }),
  };
  rt = fixtureMedia ? await createSteeredRuntime(options, fixtureMediaSteering) : await createRuntime(options);
  if (FAKE !== (rt.youtube !== null)) throw new Error(`YouTube wiring ${rt.youtube ? "fake" : "google"} does not match ${FAKE ? "--fake" : "the real run"}`);
  if (!rt.publishing.guard.ic3) throw new Error("the publishing gate is not in IC3 mode");
  app = await buildServer(rt);
  await rt.publishing.recoverPending();
  await rt.engine.start();
  // The privacy watch only ever writes private (revertToPrivate); in IC3 it guards the upload like in production.
  stopPrivacyWatch = rt.publishing.startPrivacyWatch();
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  log(`server ${base}, work dir ${rel(WORK)}`);
} catch (err) {
  await stop(`server start failed: ${(err as Error).message}`);
}
const runtime = rt!;
if (WEB) {
  webBase = await startWeb();
  if (webBase) log(`web UI ${webBase}`);
  else say(`WARN web: the web UI dev server did not start; start it with STUDIO_API_URL=${base} pnpm --filter @studio/web dev`);
}

// ------------------------------------------------------------------------------------------------ 4 snapshot before

/** Snapshot reads are booked in quota_ledger (purpose insight), so AC14 counts them like any other request. */
reader = FAKE
  ? readSnapshotReader(runtime.publishing.readFor("insight"))
  : (() => {
      const g = googleSnapshotReader(new GoogleClient({ auth: new KeychainOAuth(), meter: runtime.publishing.ledger.meter }));
      return { source: g.source, read: (ids: string[]) => runtime.publishing.ledger.within({ purpose: "insight", publishActionId: null }, () => g.read(ids)) };
    })();

if (RESUME) {
  // The original run's snapshot, taken before its order: the after-checks explain every difference since then.
  before = RESUME.before;
  beforeFile = rel(RESUME.beforeFile);
} else {
  try {
    before = await takeSnapshot(reader, []);
  } catch (err) {
    await stop(`channel snapshot failed: ${(err as Error).message}`);
  }
  beforeFile = writeJson("snapshot-before.json", before);
}
event(`snapshot before${RESUME ? ` (original, ${before!.taken_at})` : ""}: ${before!.uploads.length} uploads (${before!.uploads.filter((u) => u.privacy === "public").length} public), statistics ${JSON.stringify(before!.channel.statistics)}`);

// ------------------------------------------------------------------------------------------------ 5 order and wait

try {
  if (FAKE && !RESUME) await http("PUT", "/settings", { work_adapter: "fake", verify_adapter: "api-fake-verifier", draft_gate_timeout_ms: FAKE_DRAFT_GATE_MS });
  const settings = await http<{ default_order_settings: Record<string, unknown>; work_adapter: string; verify_adapter: string; draft_gate_timeout_ms: number }>("GET", "/settings");
  summary.settings = { media_tools: ENV.STUDIO_TOOLS, order: settings.default_order_settings, work_adapter: settings.work_adapter, verify_adapter: settings.verify_adapter, draft_gate_timeout_ms: settings.draft_gate_timeout_ms };
  tOrder = Date.now();
  video = RESUME
    ? await http<Video>("GET", `/videos/${RESUME.videoId}`)
    : await http<Video>("POST", "/videos", { source_path: source!.path, title_hint: basename(RECORDING).replace(/\.[^.]+$/, ""), settings: settings.default_order_settings, transcribe_language: LANG });
  summary.video_id = video.id;
  summary.web_link = webBase ? link(`/board/${video.id}`) : null;
  status = video.status;
  const adapters = `lang ${LANG}, work ${settings.work_adapter}, verify ${settings.verify_adapter}, draft gate ${Math.round(settings.draft_gate_timeout_ms / 1000)} s`;
  if (RESUME) event(`resumed ${video.id} (${video.status}; ${adapters}); blockers ${link(`/blockers/${video.id}`)}, board ${link(`/board/${video.id}`)}; the runner answers nothing`);
  else event(`ordered ${video.id} (${adapters}); board ${link(`/board/${video.id}`)}`);
} catch (err) {
  await stop(`${RESUME ? "resume" : "order"} failed: ${(err as Error).message}`);
}

const waited = await waitForApproval(video!, tOrder, {
  get: (path) => http("GET", path),
  sleep,
  now: Date.now,
  event,
  link,
  timeoutMs: TIMEOUT_MS,
  maxFailures: MAX_POLL_FAILURES,
  signal: finalizer.signal,
});
reached = waited.reached;
status = waited.status;
secondsToApproval = reached ? Math.round((Date.now() - tOrder) / 1000) : null;
if (waited.stopped) summary.stopped ??= waited.stopped;
await finalize();

// ------------------------------------------------------------------------------------------------ 6 snapshot after and checks

/** After quiesceWrites: the after snapshot, AC8, AC1c, AC14, AC1a/b and the metrics. */
async function afterChecks(rt: Runtime, before: ChannelSnapshot, reader: SnapshotReader, checks: CheckLine[]): Promise<void> {
  const actionRows = () => rows<ActionRow>("SELECT id, kind, status, target_youtube_id, request_json FROM publish_actions ORDER BY created_at, rowid");
  const s = await snapshotChecks({
    reader,
    before,
    actions: actionRows,
    requests: (): LoggedRequest[] => (FAKE ? fakeRequests(rt.youtube!.requests) : googleLog!.entries.slice()),
    earlier: EARLIER,
    approvals: () => rows<{ n: number }>("SELECT count(*) AS n FROM approvals")[0]!.n,
    onRetry: (ids, attempt) => event(`after snapshot ${attempt}: done upload(s) ${ids.join(", ")} not in the uploads playlist yet; retrying in 30 s`),
  });
  const requests = s.requests;
  // On --resume the fake requests are appended after the earlier processes' lines, like the real log.
  const seqFrom = EARLIER?.requests.length ?? 0;
  if (FAKE) appendFileSync(REQUEST_LOG, requests.map((r, i) => `${JSON.stringify({ seq: seqFrom + i + 1, ...r })}\n`).join(""));
  // AC14 compares this process's requests with the quota rows booked since it started (on --resume: since the
  // resume; the earlier processes' rows stay out). AC8 above audits the whole run's requests.
  const ledger = rows<LedgerRow>("SELECT method, purpose FROM quota_ledger WHERE created_at >= ? ORDER BY created_at, rowid", new Date(t0).toISOString());
  if (s.after) {
    const afterFile = writeJson("snapshot-after.json", s.after);
    const diffFile = writeJson("snapshot-diff.json", s.explained);
    summary.snapshots = { before: beforeFile, after: afterFile, diff: diffFile, differences: s.diff.length };
    event(`snapshot after: ${s.after.uploads.length} uploads, ${s.diff.length} difference(s)`);
  }
  checks.push(...s.checks);
  checks.push(checkAc14({ requests, ledger }));
  if (!video) return;

  const cardRows: CardRow[] = rows<{ card: string; state: string; output_json: string | null; verdict_json: string | null }>(
    "SELECT c.card, c.state, a.output_json, a.verdict_json FROM cards c LEFT JOIN attempts a ON a.id = c.current_attempt_id WHERE c.video_id = ?",
    video.id,
  ).map((r) => {
    const out = r.output_json ? (JSON.parse(r.output_json) as { outputs: { role: string; sha256: string }[]; checks: { machine: string | null } }) : null;
    let machineRows: number | null = null;
    if (out?.checks.machine && existsSync(join(DATA, video!.id, out.checks.machine))) {
      try {
        machineRows = (JSON.parse(readFileSync(join(DATA, video!.id, out.checks.machine), "utf8")) as { rows: unknown[] }).rows.length;
      } catch {
        machineRows = null;
      }
    }
    const verdict = r.verdict_json ? ((JSON.parse(r.verdict_json) as { verdict?: string }).verdict ?? null) : null;
    return { card: r.card, state: r.state, outputs: out?.outputs ?? [], machine_rows: machineRows, verdict };
  });
  checks.push(...checkAc1ab({ reached: reached !== null, status, seconds: secondsToApproval, cards: cardRows, since: RESUME ? "resume" : "order" }));

  const videoCalls = workerCalls.filter((c) => c.video_id === video!.id || c.video_id === null);
  const perCard: Record<string, { work: number; verify: number; adapters: string[] }> = {};
  for (const c of videoCalls) {
    const k = c.card ?? "(no card)";
    const e = (perCard[k] ??= { work: 0, verify: 0, adapters: [] });
    if (c.role === "verify") e.verify++;
    else e.work++;
    if (!e.adapters.includes(c.adapter)) e.adapters.push(c.adapter);
  }
  const live = videoCalls.filter((c) => !c.cached).length;
  const orderCalls = rows<{ calls: number }>("SELECT calls FROM orders WHERE video_id = ? AND kind = 'initial'", video.id)[0]?.calls ?? 0;
  summary.metrics = { seconds_to_awaiting_approval: secondsToApproval, worker_calls: videoCalls.length, live, cached: videoCalls.length - live, per_card: perCard };
  checks.push({
    ac: "time and calls",
    status: reached ? "PASS" : "FAIL",
    proof: `${reached ? `awaiting_approval ${secondsToApproval} s after the ${RESUME ? "resume" : "order"}` : "awaiting_approval not reached"}; ${videoCalls.length} worker calls (${live} live, ${videoCalls.length - live} cached; order counter ${orderCalls}): ${Object.entries(perCard).map(([k, v]) => `${k} ${v.work}w/${v.verify}v`).join(", ") || "none"}; adapters ${[...new Set(videoCalls.map((c) => c.adapter))].join(", ") || "-"}`,
  });
}
