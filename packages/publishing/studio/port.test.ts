// The StudioDriver over WS5a's real publishing service (PublishGuard tokens, publish_actions, Writer reverts) and
// the W0b fake YouTube replayer: rows are pending first and done with the readback, the guard refuses forged
// tokens, auto_dub_change needs an accepted confirmation, reverts are recorded, and the port binds a worker.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ApprovalToken, CardWorkerRequest, WorkerRunResult } from "@studio/contracts";
import { FakeYouTube } from "@studio/youtube/fake";
import { createPublishingPort, type EventInput, type Publishing } from "../src/index.ts";
import { digestInput, openDb, seedReady, VIDEO, type Harness } from "../test/harness.ts";
import { publishingStudioDriver, studioExecutor } from "./index.ts";
import { FakeStudio, fakeStudioBrowser } from "./testing/index.ts";

const LISTED = "dQw4w9WgXcQ";
const OTHER = "fkOTHER0001";
const browsers: ReturnType<typeof fakeStudioBrowser>[] = [];
afterAll(async () => {
  for (const b of browsers) await b.dispose();
}, 30_000);

function world(): { h: Harness; pub: Publishing; youtube: FakeYouTube; studio: FakeStudio; events: EventInput[] } {
  const db = openDb();
  const youtube = new FakeYouTube();
  youtube.seedVideo({ id: LISTED, title: "listed" });
  youtube.seedVideo({ id: OTHER, title: "other" });
  const dataDir = join(process.env.TMPDIR ?? "/tmp", `ws5b-port-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(dataDir, VIDEO), { recursive: true });
  const events: EventInput[] = [];
  const studio = new FakeStudio(youtube);
  const browser = fakeStudioBrowser(studio);
  browsers.push(browser);
  const pub = createPublishingPort({ db, youtube: () => ({ read: youtube, write: youtube }), events: { emit: (e) => events.push(e) }, videoDir: (v) => join(dataDir, v), studioBrowser: browser });
  const now = "2026-11-14T00:00:00Z";
  db.prepare("INSERT INTO videos (id, title, status, source_path, created_at, updated_at) VALUES (?, 't', 'awaiting_approval', '/src.mov', ?, ?)").run(VIDEO, now, now);
  const content = { current: { digestInput: digestInput(), finalVideo: { path: "cards/render/final.mp4", sha256: "9".repeat(64), duration_ms: 60000 }, thumbnails: [{ slot: "a" as const, path: "cards/thumbnail/a.png", sha256: "1".repeat(64) }] } };
  const h = { db, api: null as never, pub, events, content, dataDir, restart: () => pub } as Harness;
  seedReady(h);
  return { h, pub, youtube, studio, events };
}

function driverFor(w: ReturnType<typeof world>) {
  const browser = fakeStudioBrowser(w.studio);
  browsers.push(browser);
  return publishingStudioDriver(w.pub, { browser, timeoutMs: 1500 });
}

const rows = (w: ReturnType<typeof world>) =>
  w.h.db.prepare("SELECT kind, status, card, target_youtube_id, approval_id, confirmation_id, request_json, readback_json FROM publish_actions ORDER BY rowid").all() as {
    kind: string;
    status: string;
    card: string | null;
    target_youtube_id: string;
    approval_id: string | null;
    confirmation_id: string | null;
    request_json: string;
    readback_json: string | null;
  }[];

describe("StudioDriver on WS5a publishing", () => {
  it("records a Studio step in publish_actions (pending -> done with readback) under the approval", async () => {
    const w = world();
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    const token = await w.pub.guard.requireApproved(VIDEO, "studio_end_screen");
    const statuses: string[] = [];
    const r = await driverFor(w).run({ kind: "end_screen", videoId: LISTED, elements: [{ kind: "subscribe", target: null }] }, token);
    for (const e of w.events) if (e.type === "publish.action") statuses.push(String((e as { status: string }).status));
    expect(r.status).toBe("done");
    expect(statuses).toEqual(["pending", "done"]);
    const [row] = rows(w);
    expect(row).toMatchObject({ kind: "studio_end_screen", status: "done", card: "publish", target_youtube_id: LISTED, approval_id: token.approvalId });
    expect(JSON.parse(row!.request_json)).toEqual({ task: { kind: "end_screen", videoId: LISTED, elements: [{ kind: "subscribe", target: null }] }, via: "script" });
    expect(JSON.parse(row!.readback_json!)).toEqual({ elements: [{ kind: "subscribe", target: null }] });
  }, 30_000);

  it("refuses a token PublishGuard did not issue, and one whose bundle changed, with zero requests", async () => {
    const w = world();
    const forged = { videoId: VIDEO, approvalId: "appr_x", action: "studio_end_screen", digest: "0".repeat(64) } as unknown as ApprovalToken;
    const d = driverFor(w);
    expect(await d.run({ kind: "end_screen", videoId: LISTED, elements: [] }, forged)).toMatchObject({ status: "refused", actions: 0 });
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    const token = await w.pub.guard.requireApproved(VIDEO, "studio_end_screen");
    w.h.content.current!.digestInput.title = "changed after approval";
    seedReady(w.h);
    const r = await d.run({ kind: "end_screen", videoId: LISTED, elements: [] }, token);
    expect(r.status).toBe("refused");
    expect(r.instructions).toMatch(/ApprovalToken refused/);
    expect(w.youtube.requests).toEqual([]);
    expect(w.studio.requests).toEqual([]);
    expect(rows(w)).toEqual([]);
  }, 30_000);

  it("auto_dub_change runs only with an accepted auto_dub_change confirmation", async () => {
    const w = world();
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    const token = await w.pub.guard.requireApproved(VIDEO, "studio_auto_dub");
    const d = driverFor(w);
    const pendingId = w.pub.guard.requestConfirmation(VIDEO, "auto_dub_change", { summary: "Turn on automatic dubbing", long_video: true, shorts: [] });
    const declinedId = w.pub.guard.requestConfirmation(VIDEO, "auto_dub_change", { summary: "Turn on automatic dubbing", long_video: true, shorts: [] });
    w.pub.guard.resolveConfirmation(declinedId, "declined");
    expect(await w.pub.guard.awaitConfirmation(declinedId)).toBe("declined");
    w.pub.guard.resolveConfirmation(pendingId, "accepted");
    const accepted = await w.pub.guard.awaitConfirmation(pendingId);
    if (accepted === "declined") throw new Error("expected a token");
    expect((await d.run({ kind: "auto_dub_change", videoId: LISTED, enabled: true }, token)).status).toBe("refused");
    expect(w.youtube.requests).toEqual([]);
    const r = await d.run({ kind: "auto_dub_change", videoId: LISTED, enabled: true }, token, accepted);
    expect(r).toMatchObject({ status: "done", readback: { enabled: true } });
    expect(rows(w)[0]).toMatchObject({ kind: "studio_auto_dub", status: "done", confirmation_id: pendingId });
  }, 30_000);

  it("an unapproved privacy change is reverted through the Writer and recorded as revert_to_private", async () => {
    const w = world();
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    const token = await w.pub.guard.requireApproved(VIDEO, "studio_related_video");
    w.studio.faults.flipPublicOnSave = OTHER;
    const r = await driverFor(w).run({ kind: "related_video", videoId: LISTED, relatedVideoId: OTHER }, token);
    expect(r).toMatchObject({ status: "done", revertedVideoIds: [OTHER], actions: 2 });
    expect(rows(w).map((x) => `${x.kind}:${x.status}:${x.target_youtube_id}`)).toEqual([`studio_related_video:done:${LISTED}`, `revert_to_private:done:${OTHER}`]);
    expect(w.youtube.video(OTHER)?.privacyStatus).toBe("private");
  }, 30_000);

  it("binds the card's worker for the fallback; studioExecutor fails a task that was not done", async () => {
    const w = world();
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    const browser = fakeStudioBrowser(w.studio);
    browsers.push(browser);
    const executor = studioExecutor(w.pub, { browser, timeoutMs: 1500 });
    const port = w.pub.port(VIDEO, "publish");
    expect(typeof port.write.setPrivacy).toBe("function");
    const calls: CardWorkerRequest[] = [];
    w.studio.faults.renamed.add("end_screen");
    const bound = port.studio(async (req) => {
      calls.push(req);
      return { output: { actions: [{ type: "give_up", ref: null, value: null, reason: "test" }] }, usage: { calls: 1, wait_ms: 0, input_tokens: 0, output_tokens: 0 } } as unknown as WorkerRunResult;
    });
    const token = await port.requireApproved(VIDEO, "studio_end_screen");
    expect((await bound!.run({ kind: "end_screen", videoId: LISTED, elements: [] }, token)).status).toBe("handed_to_owner");
    expect(calls).toHaveLength(1);
    const rowsBefore = rows(w).length;
    await expect(executor({ kind: "end_screen", videoId: LISTED, elements: [] }, token, "act_pending")).rejects.toThrow(/handed_to_owner/);
    w.studio.faults.renamed.clear();
    await expect(executor({ kind: "end_screen", videoId: LISTED, elements: [] }, token, "act_pending")).resolves.toEqual({ elements: [] });
    // The executor records on the row it is given; it begins none of its own.
    expect(rows(w)).toHaveLength(rowsBefore);
  }, 60_000);

  it("restart recovery runs a pending Studio step on its own row: no second publish_actions row, done with the Studio readback", async () => {
    const w = world();
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    const task = { kind: "end_screen" as const, videoId: LISTED, elements: [{ kind: "subscribe" as const, target: null }] };
    const pending = w.pub.actions.begin({ videoId: VIDEO, card: "publish", kind: "studio_end_screen", targetYoutubeId: LISTED, request: { task, via: "script" } });
    expect(await w.pub.recoverPending()).toEqual([{ actionId: pending.id, kind: "studio_end_screen", outcome: "rerun" }]);
    const all = rows(w);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ kind: "studio_end_screen", status: "done" });
    expect(JSON.parse(all[0]!.readback_json!)).toEqual({ rerun: true, readback: { elements: [{ kind: "subscribe", target: null }] } });
    expect(w.studio.video(LISTED).endScreen).toEqual([{ kind: "subscribe", target: null }]);
    expect(await w.pub.recoverPending()).toEqual([]);
  }, 60_000);

  it("restart recovery fails the pending row when the Studio script fails (the owner's task now), still with one row", async () => {
    const w = world();
    await w.pub.guard.recordApproval(VIDEO, await w.pub.guard.currentDigest(VIDEO));
    w.studio.faults.renamed.add("end_screen");
    const task = { kind: "end_screen" as const, videoId: LISTED, elements: [] };
    const pending = w.pub.actions.begin({ videoId: VIDEO, card: "publish", kind: "studio_end_screen", targetYoutubeId: LISTED, request: { task, via: "script" } });
    const [report] = await w.pub.recoverPending();
    expect(report).toMatchObject({ actionId: pending.id, outcome: "failed", detail: expect.stringMatching(/handed_to_owner/) });
    expect(rows(w).map((r) => `${r.kind}:${r.status}`)).toEqual(["studio_end_screen:failed"]);
  }, 60_000);
});
