// `pnpm ic3 --fake --resume` end to end (docs/briefs/ic3-resume.md step 4), as two runner processes over one work dir:
//   1 `pnpm ic3 --fake --fake-script review-decision`: review fails 3 times on two hard blockers and goes needs_owner;
//     the runner prints the question and keeps waiting, and the owner stops it (SIGINT): exit 1, no channel write.
//   2 `pnpm ic3 --fake --fake-script review-decision --resume <work dir>`: same video, the original before snapshot;
//     the test answers both blockers yes through the HTTP API (as the web UI does), review runs once more with the
//     decisions and passes, the video reaches awaiting_approval and every check line is PASS: exit 0.
// Between them, a live holder of the work dir's ic3.lock refuses both a resume and a fresh run before any log is
// deleted, and the resume takes over a stale lock; it appends to the request log and AC8 audits the whole run.
// The runner itself never writes a decision. IC3_ARTIFACTS keeps the summary, the logs and IC3.md in a temp dir.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import type { CardBoard } from "@studio/contracts";
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";
import { REPO_ROOT } from "../src/runtime.ts";
import type { Ic3Summary } from "../ic3/report.ts";
import { recordingFixture } from "./recording-fixture.ts";

const narratedRecording = recordingFixture("narration");
const SERVER_DIR = join(REPO_ROOT, "apps", "server");
const root = mkdtempSync(join(tmpdir(), "studio-ic3-resume-"));
const WORK = join(root, "work");
const ARTIFACTS = join(root, "artifacts");
const children: ChildProcess[] = [];

afterAll(() => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exit: Promise<number | null>;
}

function ic3(args: string[]): Run {
  // Use the public synthetic recording and fixture media; do not inherit account/model settings.
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, TMPDIR: root, IC3_ARTIFACTS: ARTIFACTS, STUDIO_TOOLS: "fixture" };
  if (args.includes("--fake") && !args.includes("--resume")) env.IC3_RECORDING = narratedRecording();
  const child = spawn(process.execPath, ["ic3/run.ts", ...args], { cwd: SERVER_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  return { child, out: () => out, err: () => err, exit: new Promise((done) => child.on("exit", (code) => done(code))) };
}

async function until<T>(what: string, fn: () => T | null | undefined | Promise<T | null | undefined>, run: Run, timeoutMs = 240_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (run.child.exitCode !== null) throw new Error(`ic3 exited ${run.child.exitCode} before ${what}:\n${run.out()}\n${run.err()}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}:\n${run.out()}\n${run.err()}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const summary = () => JSON.parse(readFileSync(join(ARTIFACTS, "summary.json"), "utf8")) as Ic3Summary;
const requestLog = () =>
  readFileSync(join(ARTIFACTS, "youtube-requests.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { seq: number; method: string });

describe("pnpm ic3 --fake --resume (change 021)", { timeout: 600_000 }, () => {
  let videoId = "";

  it("a fake run stops while review needs the owner", async () => {
    const run = ic3(["--fake", "--fake-script", "review-decision", "--lang", "en", "--no-web", "--work", WORK]);
    videoId = await until("the review question", () => /review needs the owner: see .*\/board\/(vid_[0-9A-Z]+)/.exec(run.out())?.[1], run);
    run.child.kill("SIGINT");
    expect(await run.exit).toBe(1);
    const s = summary();
    expect(s.stopped).toMatch(/SIGINT/);
    expect(s.video_id).toBe(videoId);
    expect(s.snapshots?.differences).toBe(0);
    expect(existsSync(join(WORK, "snapshot-before.json"))).toBe(true);
    // The lock went with the process; the request log of the original run is there for the resume's AC8.
    expect(existsSync(join(WORK, "ic3.lock"))).toBe(false);
    expect(requestLog().length).toBeGreaterThan(0);
    const db = new DatabaseSync(join(WORK, "studio.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT state, attempt FROM cards WHERE video_id = ? AND card = 'review'").get(videoId)).toEqual({ state: "needs_owner", attempt: 3 });
      expect(db.prepare("SELECT count(*) AS n FROM blocker_decisions").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT count(*) AS n FROM publish_actions").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("refuses a resume or a fresh run while a live runner holds the work dir's lock, before deleting any log", async () => {
    const logBefore = readFileSync(join(ARTIFACTS, "youtube-requests.jsonl"), "utf8");
    writeFileSync(join(WORK, "ic3.lock"), `${process.pid}\n`);
    try {
      const resume = ic3(["--fake", "--resume", WORK, "--no-web"]);
      expect(await resume.exit).toBe(1);
      expect(resume.err()).toMatch(new RegExp(`refused: work dir .* is in use by another pnpm ic3 process \\(pid ${process.pid}`));
      const fresh = ic3(["--fake", "--lang", "en", "--no-web", "--work", WORK]);
      expect(await fresh.exit).toBe(1);
      expect(fresh.err()).toMatch(/is in use by another pnpm ic3 process/);
      expect(readFileSync(join(ARTIFACTS, "youtube-requests.jsonl"), "utf8")).toBe(logBefore);
      expect(existsSync(join(WORK, "studio.db"))).toBe(true);
      expect(readFileSync(join(WORK, "ic3.lock"), "utf8").trim()).toBe(String(process.pid));
    } finally {
      rmSync(join(WORK, "ic3.lock"), { force: true });
    }
  });

  it("refuses a resume without --fake, with another --lang, and of a work dir without a before snapshot", async () => {
    const real = ic3(["--resume", WORK, "--no-web"]);
    expect(await real.exit).toBe(1);
    expect(real.err()).toMatch(/refused: .*from a --fake run; resume it with --fake/);
    const lang = ic3(["--fake", "--resume", WORK, "--lang", "ko", "--no-web"]);
    expect(await lang.exit).toBe(1);
    expect(lang.err()).toMatch(/refused: --lang ko differs from the video's language en/);
    const empty = ic3(["--fake", "--resume", root, "--no-web"]);
    expect(await empty.exit).toBe(1);
    expect(empty.err()).toMatch(/refused: .*has no studio\.db/);
  });

  it("the resume reuses the video; the owner answers yes through the API; awaiting_approval with every line PASS", async () => {
    const before = readFileSync(join(WORK, "snapshot-before.json"), "utf8");
    const earlier = requestLog();
    // A lock left by a killed runner (its pid is gone) is taken over.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    writeFileSync(join(WORK, "ic3.lock"), `${dead}\n`);
    const run = ic3(["--fake", "--fake-script", "review-decision", "--resume", WORK, "--no-web"]);
    await until("the lock takeover", () => run.out().includes(`stale lock of pid ${dead}`), run);
    await until("the lock", () => existsSync(join(WORK, "ic3.lock")) && readFileSync(join(WORK, "ic3.lock"), "utf8").trim() === String(run.child.pid), run);
    const base = await until("the server", () => /server (http:\/\/127\.0\.0\.1:[0-9]+)/.exec(run.err())?.[1], run);
    await until("the resume event", () => run.out().includes(`resumed ${videoId} (producing`), run);
    expect(run.out()).toContain(`/blockers/${videoId}`);
    const board = (await (await fetch(`${base}/videos/${videoId}/cards`)).json()) as CardBoard;
    const review = board.cards.find((c) => c.card === "review")!;
    expect(review.state).toBe("needs_owner");
    expect(review.open_blockers).toHaveLength(2);
    for (const b of review.open_blockers) {
      const res = await fetch(`${base}/blockers/${b.blocker.id}/decision`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ decision: "yes" }) });
      expect(res.status).toBe(200);
    }
    expect(await run.exit).toBe(0);
    expect(run.out()).toMatch(/review: needs_owner -> (ready|running|verifying|done)/);
    expect(run.out()).toMatch(/awaiting_approval after [0-9]+ s/);
    expect(run.out()).toMatch(/PASS AC1a: the video reached awaiting_approval [0-9]+ s after the resume/);
    const s = summary();
    expect(s.exit_code).toBe(0);
    expect(s.settings).toMatchObject({ media_tools: "fixture", work_adapter: "fake", verify_adapter: "api-fake-verifier" });
    expect(s.video_id).toBe(videoId);
    expect(s.resumed).toMatchObject({ video_id: videoId, status: "producing" });
    expect(s.checks.length).toBeGreaterThan(5);
    expect(s.checks.filter((c) => c.status !== "PASS")).toEqual([]);
    expect(readFileSync(join(ARTIFACTS, "IC3.md"), "utf8")).toContain("## Resume and owner decisions");
    // The logs were appended to: the original run's requests come first, seq continues, and AC8 audits all of them.
    const all = requestLog();
    expect(all.length).toBeGreaterThan(earlier.length);
    expect(all.slice(0, earlier.length)).toEqual(earlier);
    expect(all.map((r) => r.seq)).toEqual(all.map((_, i) => i + 1));
    expect(s.checks.find((c) => c.ac === "AC8")!.proof).toContain(`of the whole run (${earlier.length} before the resume, ${all.length - earlier.length} since)`);
    expect(existsSync(join(WORK, "ic3.lock"))).toBe(false);
    // The original before snapshot is reused, not retaken.
    expect(readFileSync(join(WORK, "snapshot-before.json"), "utf8")).toBe(before);
    const db = new DatabaseSync(join(WORK, "studio.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT count(*) AS n FROM videos").get()).toEqual({ n: 1 });
      expect(db.prepare("SELECT count(*) AS n FROM attempts WHERE card = 'review'").get()).toEqual({ n: 4 });
      expect(db.prepare("SELECT count(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("refuses to resume a video already at or past awaiting_approval", async () => {
    // awaiting_approval is where IC3 ends; a further resume finds nothing to wait for and the fake channel has a write.
    const again = ic3(["--fake", "--resume", WORK, "--no-web"]);
    expect(await again.exit).toBe(1);
    expect(again.err()).toMatch(/refused: /);
  });
});
