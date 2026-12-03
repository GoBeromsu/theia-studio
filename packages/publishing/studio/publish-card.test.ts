// The publish card (cards/publish) end to end over the real StudioDriver, the local fake Studio in headless Chrome
// and the W0b fake YouTube replayer behind the W0b fake PublishingPort:
// AC10a every step done with a readback; AC10b one agent-browser retry through the card's own callWorker, then
// the owner, with every video left private.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CardWorkerRequest, WorkerRunResult, YtListingFile } from "@studio/contracts";
import { createPublishingPort } from "../src/index.ts";
import { digestInput, openDb, seedReady, VIDEO, type Harness } from "../test/harness.ts";
import runner, { type YtPublishedFile } from "../../../cards/publish/run.ts";
import { context, tempDirs } from "../../../cards/upload/suite.ts";
import { readOutput } from "../../workers-fake/src/testkit.ts";
import { createStudioDriver, publishingStudioDriver } from "./index.ts";
import { FakeStudio, fakeStudioBrowser, memoryRecorder } from "./testing/index.ts";

const tmp = tempDirs();
const browsers: ReturnType<typeof fakeStudioBrowser>[] = [];
afterAll(async () => {
  for (const b of browsers) await b.dispose();
}, 30_000);

async function world() {
  const h = await context({ card: "publish", dataDir: tmp(), approved: true });
  const youtube = h.publishing!.youtube;
  const studio = new FakeStudio(youtube);
  const browser = fakeStudioBrowser(studio);
  browsers.push(browser);
  const recorder = memoryRecorder();
  const driver = createStudioDriver({
    browser,
    read: youtube,
    revertToPrivate: (_v, id, reason) => youtube.revertToPrivate(id, reason),
    verifyApproval: async (token) => {
      if (token.videoId !== h.ctx.videoId) throw new Error("token for another video");
    },
    verifyConfirmation: () => {
      throw new Error("no confirmations in this test");
    },
    recorder,
    timeoutMs: 1500,
  });
  h.ctx.publishing = { ...h.ctx.publishing!, studio: (worker) => driver.withWorker(worker) };
  const listing = readOutput<YtListingFile>(h.ctx.dataDir, { outputs: [{ role: "yt.listing", path: h.ctx.inputs["yt.listing"]!.path.slice(h.ctx.dataDir.length + 1), sha256: "" }] } as never, "yt.listing");
  return { h, youtube, studio, recorder, listing };
}

/**
 * The publish card over WS5a's real publishing service (PublishGuard, publish_actions, the Writer) with the
 * StudioDriver on the fake Studio, over the W0b fake YouTube seeded from the card's inputs.
 */
async function realWorld() {
  const { h, youtube, studio, listing } = await world();
  const db = openDb();
  const dir = mkdtempSync(join(tmpdir(), "publish-once-"));
  mkdirSync(join(dir, VIDEO), { recursive: true });
  const browser = fakeStudioBrowser(studio);
  browsers.push(browser);
  const pub = createPublishingPort({ db, youtube: () => ({ read: youtube, write: youtube }), events: { emit: () => {} }, videoDir: (v) => join(dir, v), studioBrowser: browser });
  const now = "2026-11-14T00:00:00Z";
  db.prepare("INSERT INTO videos (id, title, status, source_path, created_at, updated_at) VALUES (?, 't', 'awaiting_approval', '/src.mov', ?, ?)").run(VIDEO, now, now);
  const content = { current: { digestInput: digestInput(), finalVideo: { path: "cards/render/final.mp4", sha256: "9".repeat(64), duration_ms: 60000 }, thumbnails: [{ slot: "a" as const, path: "cards/thumbnail/a.png", sha256: "1".repeat(64) }] } };
  seedReady({ db, api: null as never, pub, events: [], content, dataDir: dir, restart: () => pub } as Harness);
  await pub.guard.recordApproval(VIDEO, await pub.guard.currentDigest(VIDEO));
  h.ctx.videoId = VIDEO;
  h.ctx.publishing = { ...pub.port(VIDEO, "publish"), studio: (worker) => publishingStudioDriver(pub, { browser, timeoutMs: 1500 }).withWorker(worker) };
  const comments = () => ({
    inserts: youtube.requests.filter((r) => r.endpoint === "commentThreads.insert").length,
    rows: db.prepare("SELECT status FROM publish_actions WHERE kind = 'insert_comment'").all() as { status: string }[],
  });
  return { h, youtube, studio, listing, comments };
}

describe("publish posts the pinned comment once across runs (AC10c)", () => {
  it("publish run twice: one commentThreads.insert and one insert_comment row; the second run reuses the comment", async () => {
    const { h, comments } = await realWorld();
    const first = readOutput<YtPublishedFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.published");
    expect(first.stopped).toBeNull();
    const second = readOutput<YtPublishedFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.published");
    expect(second.stopped).toBeNull();
    expect(second.pinned_comment).toMatchObject({ present: true, pinned: true });
    expect(comments().inserts).toBe(1);
    expect(comments().rows).toEqual([{ status: "done" }]);
  }, 60_000);

  it("publish that stops at a Studio step handed to the owner, then retries: still one commentThreads.insert and one insert_comment row", async () => {
    const { h, youtube, studio, listing, comments } = await realWorld();
    studio.faults.renamed.add("test_compare");
    h.ctx.callWorker = async () =>
      ({ output: { actions: [{ type: "give_up", ref: null, value: null, reason: "cannot find the control" }] }, usage: { calls: 1, wait_ms: 0, input_tokens: 0, output_tokens: 0 } }) as unknown as WorkerRunResult;
    const stopped = readOutput<YtPublishedFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.published");
    expect(stopped.stopped).toMatch(/^Studio test_compare handed_to_owner/);
    expect(youtube.video(listing.youtube_video_id)?.privacyStatus).toBe("private");
    expect(comments().inserts).toBe(1);
    studio.faults.renamed.clear();
    const retried = readOutput<YtPublishedFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.published");
    expect(retried.stopped).toBeNull();
    expect(retried.video.privacy).toBe("public");
    expect(retried.pinned_comment).toMatchObject({ present: true, pinned: true });
    expect(comments().inserts).toBe(1);
    expect(comments().rows).toEqual([{ status: "done" }]);
    expect(studio.video(listing.youtube_video_id).pinnedCommentIds).toHaveLength(1);
  }, 60_000);
});

describe("publish card over the StudioDriver (AC10a, AC10b)", () => {
  it("AC10a: after approval the end screen, every short's related video, test-and-compare and the pinned comment are done in Studio, then the long video and shorts are public, all read back", async () => {
    const { h, youtube, studio, recorder, listing } = await world();
    const pinned = listing.digest_input.studio_plan.pinned_comment!;
    // Change 015: publish posts the comment with commentThreads.insert, then Studio pins that comment id.
    const out = await runner.run(h.ctx);
    const file = readOutput<YtPublishedFile>(h.ctx.dataDir, out, "yt.published");
    expect(file.stopped).toBeNull();
    const shortLinks = file.shorts.map(() => "related_video:done");
    expect(file.studio.map((s) => `${s.kind}:${s.status}`)).toEqual(["end_screen:done", ...shortLinks, "test_compare:done", "pin_comment:done"]);
    // Every short links to the long video (Studio's related video), read back from the reloaded editor.
    expect(file.studio.filter((s) => s.kind === "related_video").map((s) => s.readback)).toEqual(file.shorts.map(() => ({ related_video: listing.youtube_video_id })));
    for (const s of file.shorts) expect(studio.video(s.youtube_video_id).relatedVideo).toBe(listing.youtube_video_id);
    const step = (kind: string) => file.studio.find((s) => s.kind === kind)!;
    expect(step("test_compare").readback).toEqual({ thumbnails: listing.thumbnails.map((t) => t.sha256) });
    expect(step("pin_comment").readback).toMatchObject({ text: pinned, pinned: true });
    expect(studio.video(listing.youtube_video_id).testCompare).toEqual(listing.thumbnails.map((t) => t.sha256));
    expect(studio.video(listing.youtube_video_id).pinnedCommentIds).toHaveLength(1);
    expect(file.video.privacy).toBe("public");
    expect(file.shorts.length).toBeGreaterThan(0);
    expect(file.shorts.every((s) => s.privacy === "public")).toBe(true);
    expect(file.pinned_comment).toEqual({ text: pinned, present: true, pinned: true });
    expect(recorder.rows.map((r) => `${r.kind}:${r.status}`)).toEqual(["end_screen:done", ...shortLinks, "test_compare:done", "pin_comment:done"]);
    const rows = await runner.machineChecks(h.ctx, out);
    expect(rows.filter((r) => !r.pass)).toEqual([]);
    const ours = [listing.youtube_video_id, ...file.shorts.map((s) => s.youtube_video_id)];
    expect(studio.requests.every((r) => r.served === "aborted" || ours.some((id) => r.url.startsWith(`https://studio.youtube.com/video/${id}/`) || r.url.startsWith(`https://studio.youtube.com/fake-studio/${id}/`)))).toBe(true);
  }, 60_000);

  it("AC10b: a failing script gets exactly one agent-browser retry through the card's callWorker; the second failure goes to the owner and every video stays private", async () => {
    const { h, youtube, studio, listing } = await world();
    studio.faults.renamed.add("test_compare");
    const calls: CardWorkerRequest[] = [];
    h.ctx.callWorker = async (req) => {
      calls.push(req);
      return { output: { actions: [{ type: "give_up", ref: null, value: null, reason: "cannot find the control" }] }, usage: { calls: 1, wait_ms: 0, input_tokens: 0, output_tokens: 0 } } as unknown as WorkerRunResult;
    };
    const out = await runner.run(h.ctx);
    const file = readOutput<YtPublishedFile>(h.ctx.dataDir, out, "yt.published");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt.startsWith("card: publish\n")).toBe(true);
    expect(file.studio.map((s) => `${s.kind}:${s.status}`)).toEqual(["end_screen:done", ...file.shorts.map(() => "related_video:done"), "test_compare:handed_to_owner"]);
    expect(file.stopped).toMatch(/^Studio test_compare handed_to_owner; every video stays private\. Open https:\/\/studio\.youtube\.com\/video\//);
    const ids = [listing.youtube_video_id, ...file.shorts.map((s) => s.youtube_video_id)];
    expect(ids.map((id) => youtube.video(id)?.privacyStatus)).toEqual(ids.map(() => "private"));
    expect(youtube.requests.filter((r) => r.endpoint === "videos.update" && JSON.stringify(r).includes("public"))).toEqual([]);
    const failing = (await runner.machineChecks(h.ctx, out)).filter((r) => !r.pass).map((r) => r.id);
    expect(failing).toEqual(expect.arrayContaining(["publish.completed", "publish.studio.test_compare"]));
  }, 60_000);
});
