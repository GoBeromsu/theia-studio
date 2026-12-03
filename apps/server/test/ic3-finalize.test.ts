// `pnpm ic3` finalize (docs/briefs/ic3-runner-hardening.md points 1 and 3): a fatal source that keeps failing while
// the run finalizes never ends it before the after snapshot, the checks and the report; and an upload in flight when
// the wait times out settles before the after snapshot, so AC8 and AC1c cover it.
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { InsertVideoMeta } from "@studio/contracts";
import { createPublishingPort } from "@studio/publishing";
import { FakeYouTube } from "@studio/youtube/fake";
import type { ActionRow, CheckLine } from "../ic3/checks.ts";
import { createFinalizer, quiesceWrites, snapshotChecks, type FinalizerDeps } from "../ic3/finalize.ts";
import { writeReport, type Ic3Summary } from "../ic3/report.ts";
import { fakeRequests } from "../ic3/requests.ts";
import { readSnapshotReader, takeSnapshot, type ChannelSnapshot, type SnapshotReader } from "../ic3/snapshot.ts";
import { installFatalHandlers } from "../ic3/wait.ts";
import { REPO_ROOT } from "../src/runtime.ts";
import { youtubeFromEnv } from "../src/youtube.ts";

const summaryOf = (): Ic3Summary => ({
  schema: "ic3-summary/1",
  mode: "fake",
  commit: "abc",
  started_at: "2026-11-14T00:00:00Z",
  command: "pnpm ic3 --fake --lang en",
  lang: "en",
  exit_code: 1,
  preflight: [],
  source: null,
  video_id: "vid_1",
  web_link: null,
  settings: {},
  timeline: [],
  checks: [],
  metrics: null,
  snapshots: null,
  stopped: null,
});

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

describe("finalize after a fatal error", () => {
  it("a fatal source that keeps rejecting during finalize still produces summary.json with the after snapshot and the check lines", async () => {
    const target = new EventEmitter();
    const dir = mkdtempSync(join(tmpdir(), "ic3-finalize-"));
    const files = { summaryFile: join(dir, "artifacts", "summary.json"), mdFile: join(dir, "IC3.md") };
    const summary = summaryOf();
    const logs: string[] = [];
    const exits: number[] = [];
    const steps: string[] = [];
    let reports = 0;
    const deps: FinalizerDeps = {
      summary,
      canCheck: () => true,
      quiesce: async () => {
        steps.push("quiesce");
        target.emit("unhandledRejection", new Error("still failing 0"));
        await tick(5);
        return { ac: "writes quiesced", status: "PASS", proof: "nothing in flight" };
      },
      afterChecks: async (checks) => {
        // The source keeps failing while the after snapshot is read.
        for (let i = 1; i <= 4; i++) {
          target.emit(i % 2 ? "unhandledRejection" : "uncaughtException", new Error(`still failing ${i}`));
          await tick(5);
        }
        steps.push("after snapshot");
        writeFileSync(join(dir, "snapshot-after.json"), "{}");
        summary.snapshots = { before: "snapshot-before.json", after: "snapshot-after.json", diff: "snapshot-diff.json", differences: 1 };
        checks.push({ ac: "AC8", status: "PASS", proof: "private" }, { ac: "AC1c", status: "PASS", proof: "explained" }, { ac: "AC14", status: "PASS", proof: "ledger = requests" });
      },
      shutdown: async () => {
        steps.push("shutdown");
        target.emit("SIGINT");
      },
      results: () => void steps.push("results"),
      report: () => {
        reports++;
        steps.push("report");
        writeReport(summary, { repoRoot: "/nowhere/repo", home: "/nowhere/home", ...files });
      },
      event: (e) => void summary.timeline.push({ t_s: 0, event: e }),
      log: (m) => void logs.push(m),
    };
    const fin = createFinalizer(deps);
    installFatalHandlers(target, { onFatal: async (r) => void exits.push(await fin.stop(r)), onAgain: (r) => fin.again(r) });

    target.emit("unhandledRejection", new Error("youtube read failed"));
    await tick();
    expect(fin.finalizing).toBe(true);
    expect(fin.signal.aborted).toBe(true);
    const code = await fin.finalize();
    await tick();

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(reports).toBe(1);
    expect(steps).toEqual(["quiesce", "after snapshot", "shutdown", "results", "report"]);
    const late = " while finalizing: logged only; the after snapshot, the checks and the report still run";
    expect(logs).toEqual([
      `unhandled rejection: still failing 0${late}`,
      `unhandled rejection: still failing 1${late}`,
      `uncaught exception: still failing 2${late}`,
      `unhandled rejection: still failing 3${late}`,
      `uncaught exception: still failing 4${late}`,
      `interrupted (SIGINT)${late}`,
    ]);
    const written = JSON.parse(readFileSync(files.summaryFile, "utf8")) as Ic3Summary;
    expect(written.stopped).toBe("unhandled rejection: youtube read failed");
    expect(written.exit_code).toBe(1);
    expect(written.snapshots?.after).toBe("snapshot-after.json");
    expect(written.checks.map((c) => `${c.status} ${c.ac}`)).toEqual(["PASS writes quiesced", "PASS AC8", "PASS AC1c", "PASS AC14"]);
    expect(written.timeline.map((t) => t.event)).toEqual(["STOPPED: unhandled rejection: youtube read failed"]);
    expect(readFileSync(files.mdFile, "utf8")).toContain("AC1c");
  });

  it("a fatal error after a normal finalize started is logged only and changes nothing", async () => {
    const summary = summaryOf();
    const logs: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fin = createFinalizer({
      summary,
      canCheck: () => true,
      quiesce: async () => ({ ac: "writes quiesced", status: "PASS", proof: "-" }),
      afterChecks: async (checks) => {
        await gate;
        checks.push({ ac: "AC8", status: "PASS", proof: "-" });
      },
      shutdown: async () => {},
      results: () => {},
      report: () => {},
      event: () => {},
      log: (m) => void logs.push(m),
    });
    const done = fin.finalize();
    await tick();
    const late = fin.stop("uncaught exception: late");
    release();
    expect(await done).toBe(0);
    expect(await late).toBe(0);
    expect(summary.stopped).toBeNull();
    expect(summary.checks.map((c) => c.ac)).toEqual(["writes quiesced", "AC8"]);
    expect(logs).toEqual(["uncaught exception: late while finalizing: logged only; the after snapshot, the checks and the report still run"]);
  });

  it("a stop before the channel snapshot reports the after checks as not run", async () => {
    const summary = summaryOf();
    let quiesced = false;
    const fin = createFinalizer({
      summary,
      canCheck: () => false,
      quiesce: async () => ((quiesced = true), { ac: "writes quiesced", status: "PASS", proof: "-" }),
      afterChecks: async () => {},
      shutdown: async () => {},
      results: () => {},
      report: () => {},
      event: () => {},
      log: () => {},
    });
    expect(await fin.stop("server start failed: EADDRINUSE")).toBe(1);
    expect(quiesced).toBe(false);
    expect(summary.checks).toEqual([{ ac: "after checks", status: "FAIL", proof: "not run: the run stopped before the channel snapshot (server start failed: EADDRINUSE)" }]);
  });
});

// ---------------------------------------------------------------------------------------------- point 3

const VID = "vid_01JCZ0000000000000000000IC";
const meta: InsertVideoMeta = { title: "IC3", description: "", tags: [], categoryId: "22", defaultLanguage: "en", madeForKids: false };

function openDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  const dir = join(REPO_ROOT, "contracts", "db", "migrations");
  for (const m of readdirSync(dir).filter((f) => /^[0-9]{4}_.+\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, m), "utf8"));
  const now = "2026-11-14T00:00:00Z";
  db.prepare("INSERT INTO videos (id, title, status, source_path, created_at, updated_at) VALUES (?, 't', 'producing', '/src.mov', ?, ?)").run(VID, now, now);
  return db;
}

/** IC3 publishing (fake YouTube) with an upload card write held open after its upload session opened. */
async function uploadInFlight() {
  const db = openDb();
  const fake = new FakeYouTube();
  const dir = mkdtempSync(join(tmpdir(), "ic3-upload-"));
  const pub = createPublishingPort({ db, youtube: youtubeFromEnv({}, false, fake).publishing, events: { emit: () => {} }, videoDir: (v) => join(dir, v), ic3: true });
  const reader = readSnapshotReader(pub.readFor("insight"));
  const before = await takeSnapshot(reader, []);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let opened!: () => void;
  const sessionOpened = new Promise<void>((r) => (opened = r));
  const upload = pub.port(VID, "upload").write.insertVideoPrivate(join(dir, "final.mp4"), meta, "", {
    resumableUri: null,
    onSession: async () => {
      opened();
      await gate;
    },
  });
  await sessionOpened;
  const actions = () => db.prepare("SELECT id, kind, status, target_youtube_id, request_json FROM publish_actions ORDER BY created_at, rowid").all() as unknown as ActionRow[];
  return { db, fake, pub, reader, before, release, upload, actions };
}

describe("an upload in flight when the wait times out", () => {
  it("settles before the after snapshot; AC8 and AC1c cover the uploaded video", async () => {
    const u = await uploadInFlight();
    expect(u.actions().map((a) => `${a.kind} ${a.status}`)).toEqual(["insert_video pending"]);
    const seen: string[] = [];
    // What the after snapshot sees: the upload row's status at each read.
    const watching: SnapshotReader = { source: u.reader.source, read: (ids) => (seen.push(u.actions().map((a) => a.status).join(",")), u.reader.read(ids)) };
    const events: string[] = [];
    let after: ChannelSnapshot | null = null;
    const summary = summaryOf();
    const fin = createFinalizer({
      summary,
      canCheck: () => true,
      quiesce: () =>
        quiesceWrites({
          closeWrites: (reason) => u.pub.writer.close(reason),
          // The engine stops; the upload's last chunk lands a little later.
          stopEngine: async () => void setTimeout(u.release, 30),
          settle: (ms) => u.pub.writer.settle(ms),
          event: (e) => void events.push(e),
        }),
      afterChecks: async (checks) => {
        const s = await snapshotChecks({ reader: watching, before: u.before, actions: u.actions, requests: () => fakeRequests(u.fake.requests), approvals: () => 0, sleep: async () => {} });
        after = s.after;
        checks.push(...s.checks);
      },
      shutdown: async () => {},
      results: () => {},
      report: () => {},
      event: (e) => void events.push(e),
      log: () => {},
    });
    summary.stopped = "timed out after 180 min waiting for awaiting_approval (video producing)";
    expect(await fin.finalize()).toBe(1);
    const id = await u.upload;

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s === "done")).toBe(true);
    expect(after!.uploads.map((x) => x.video_id)).toContain(id);
    const byAc = Object.fromEntries(summary.checks.map((c: CheckLine) => [c.ac, c]));
    expect(byAc["writes quiesced"]).toMatchObject({ status: "PASS" });
    expect(byAc["writes quiesced"]!.proof).toContain(`settled in`);
    expect(byAc["writes quiesced"]!.proof).toContain(`insert_video ${VID}; still running: none`);
    expect(byAc.AC8).toMatchObject({ status: "PASS" });
    expect(byAc.AC8!.proof).toContain(`private with no publishAt in the after snapshot (videos.list status): ${id}`);
    expect(byAc.AC1c).toMatchObject({ status: "PASS" });
    expect(byAc.AC1c!.proof).toContain(`upload ${id} added (private) <- publish_actions`);
    expect(events.some((e) => e.startsWith("writes quiesced:"))).toBe(true);

    // Closed for good: no write can start after the snapshot either.
    const requests = u.fake.requests.length;
    await expect(u.pub.port(VID, "listing").write.updateListing(id, { title: "x", description: "", tags: [], localizations: {} })).rejects.toThrow("writes are closed");
    expect(u.fake.requests.length).toBe(requests);
    expect(u.actions()).toHaveLength(1);
  });

  it("without the settle, the same snapshot would miss the upload (AC8 has no done upload to check)", async () => {
    const u = await uploadInFlight();
    const s = await snapshotChecks({ reader: u.reader, before: u.before, actions: u.actions, requests: () => fakeRequests(u.fake.requests), approvals: () => 0, sleep: async () => {} });
    expect(s.checks.find((c) => c.ac === "AC8")).toMatchObject({ status: "FAIL" });
    u.release();
    await u.upload;
  });

  it("a write that does not settle within the limit makes the quiesce line FAIL and names it", async () => {
    const u = await uploadInFlight();
    const line = await quiesceWrites({ closeWrites: (r) => u.pub.writer.close(r), stopEngine: async () => {}, settle: (ms) => u.pub.writer.settle(ms), limitMs: 20, event: () => {} });
    expect(line).toMatchObject({ ac: "writes quiesced", status: "FAIL" });
    expect(line.proof).toContain(`still running: insert_video ${VID}`);
    u.release();
    await u.upload;
  });

  it("an engine that does not stop within the limit is recorded, and the settle still runs", async () => {
    const u = await uploadInFlight();
    setTimeout(u.release, 5);
    const line = await quiesceWrites({ closeWrites: (r) => u.pub.writer.close(r), stopEngine: () => new Promise<void>(() => {}), settle: (ms) => u.pub.writer.settle(Math.max(ms, 1000)), limitMs: 20, event: () => {} });
    expect(line.proof).toContain("engine did not stop within 0 s");
    expect(line).toMatchObject({ status: "PASS" });
    await u.upload;
  });
});
