import type { InsertVideoMeta } from "@studio/contracts";
import type { StudioTask } from "@studio/youtube";
import { CHUNK_QUANTUM } from "@studio/youtube/google/write";
import { describe, expect, it } from "vitest";
import { ledgerMethods, makeHarness, seedReady, tmpFile, VIDEO, type Harness } from "./harness.ts";

const meta: InsertVideoMeta = { title: "제목", description: "설명", tags: ["a"], categoryId: "22", defaultLanguage: "ko", madeForKids: false };

function file(h: Harness) {
  return tmpFile(h.dataDir, "final.mp4", Buffer.alloc(CHUNK_QUANTUM * 4 + 123, 1));
}

/** Starts an upload that the "server kill" interrupts; the returned promise never settles. */
async function killMidUpload(h: Harness, path: string) {
  const stalled = h.api.whenStalled();
  void h.pub.port(VIDEO, "upload").write.insertVideoPrivate(path, meta, "", { resumableUri: null, onSession: async () => {} });
  await stalled;
  return h.db.prepare("SELECT * FROM publish_actions WHERE kind = 'insert_video'").get() as { id: string; status: string; resumable_uri: string | null; idempotency_marker: string };
}

function expectLedgerMatchesRequests(h: Harness) {
  expect(ledgerMethods(h)).toEqual(h.api.log.map((r) => r.method));
}

describe("AC10c: server killed mid-upload", () => {
  it("resumes through the recorded resumable_uri; the channel gains exactly one video", async () => {
    const h = makeHarness();
    const before = h.api.uploads.length;
    h.api.hangOnChunk = 2;
    const act = await killMidUpload(h, file(h));
    expect(act).toMatchObject({ status: "pending", idempotency_marker: `sx-${act.id}` });
    expect(act.resumable_uri).toMatch(/upload_id=/);
    expect(h.api.uploads.length).toBe(before);

    const restarted = h.restart();
    const report = await restarted.recoverPending();
    expect(report).toEqual([{ actionId: act.id, kind: "insert_video", outcome: "resumed" }]);
    expect(h.api.uploads.length).toBe(before + 1);
    expect(h.api.count("videos.insert")).toBe(1);
    const done = h.db.prepare("SELECT status, target_youtube_id, readback_json FROM publish_actions WHERE id = ?").get(act.id) as Record<string, string>;
    expect(done.status).toBe("done");
    expect(JSON.parse(done.readback_json ?? "null")).toEqual({ videoId: done.target_youtube_id, privacyStatus: "private", marker: true });
    expect(await restarted.recoverPending()).toEqual([]);
    expectLedgerMatchesRequests(h);
  });

  it("adopts the uploaded video by its marker tag when the session is gone", async () => {
    const h = makeHarness();
    h.api.addVideo({ title: "older upload" });
    const before = h.api.uploads.length;
    h.api.hangAfterComplete = true; // all bytes arrive, the answer never does
    const act = await killMidUpload(h, file(h));
    expect(h.api.uploads.length).toBe(before + 1);
    h.api.hangAfterComplete = false;
    h.api.expireSessions();

    const report = await h.restart().recoverPending();
    expect(report).toEqual([{ actionId: act.id, kind: "insert_video", outcome: "adopted" }]);
    expect(h.api.uploads.length).toBe(before + 1);
    expect(h.api.count("videos.insert")).toBe(1);
    const row = h.db.prepare("SELECT target_youtube_id FROM publish_actions WHERE id = ?").get(act.id) as { target_youtube_id: string };
    expect(row.target_youtube_id).toBe(h.api.uploads[0]);
    expectLedgerMatchesRequests(h);
  });

  it("uploads anew only when neither the session nor the marker exists", async () => {
    const h = makeHarness();
    h.api.hangOnChunk = 3;
    const act = await killMidUpload(h, file(h));
    h.api.expireSessions();
    const report = await h.restart().recoverPending();
    expect(report).toEqual([{ actionId: act.id, kind: "insert_video", outcome: "reuploaded" }]);
    expect(h.api.uploads.length).toBe(1);
    expect(h.api.count("videos.insert")).toBe(2);
    expectLedgerMatchesRequests(h);
  });

  it("a card that runs again after the restart finishes the pending upload instead of starting a second one", async () => {
    const h = makeHarness();
    h.api.hangOnChunk = 2;
    const path = file(h);
    const act = await killMidUpload(h, path);
    const id = await h.restart().port(VIDEO, "upload").write.insertVideoPrivate(path, meta, "", { resumableUri: null, onSession: async () => {} });
    expect(h.api.uploads).toEqual([id]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM publish_actions").get()).toEqual({ n: 1 });
    expect((h.db.prepare("SELECT status FROM publish_actions WHERE id = ?").get(act.id) as { status: string }).status).toBe("done");
  });

  it("a card that runs again after recovery already finished the upload gets that video, not a second one", async () => {
    const h = makeHarness();
    h.api.hangOnChunk = 2;
    const path = file(h);
    const act = await killMidUpload(h, path);
    const restarted = h.restart();
    expect(await restarted.recoverPending()).toEqual([{ actionId: act.id, kind: "insert_video", outcome: "resumed" }]);
    const id = await restarted.port(VIDEO, "upload").write.insertVideoPrivate(path, meta, "", { resumableUri: null, onSession: async () => {} });
    expect(h.api.uploads).toEqual([id]);
    expect(h.api.count("videos.insert")).toBe(1);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM publish_actions").get()).toEqual({ n: 1 });
  });
});

describe("an upload of the same request reuses a finished one only when it is safe", () => {
  const upload = (h: Harness, card: "upload" | "shorts", path: string, m: InsertVideoMeta = meta) =>
    h.pub.port(VIDEO, card).write.insertVideoPrivate(path, m, "", { resumableUri: null, onSession: async () => {} });

  it("reads the video back first and uploads anew when it is gone from the channel", async () => {
    const h = makeHarness();
    const path = file(h);
    const first = await upload(h, "upload", path);
    h.api.videos.delete(first);
    h.api.uploads.splice(h.api.uploads.indexOf(first), 1);
    const lists = h.api.count("videos.list");
    const second = await upload(h, "upload", path);
    expect(second).not.toBe(first);
    expect(h.api.count("videos.list")).toBeGreaterThan(lists);
    expect(h.api.count("videos.insert")).toBe(2);
    expect(h.api.uploads).toEqual([second]);
    expectLedgerMatchesRequests(h);
  });

  it("reuses the id when videos.list still finds it", async () => {
    const h = makeHarness();
    const path = file(h);
    const first = await upload(h, "upload", path);
    expect(await upload(h, "upload", path)).toBe(first);
    expect(h.api.count("videos.insert")).toBe(1);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM publish_actions").get()).toEqual({ n: 1 });
  });

  it("two shorts with identical bytes get their own ids (the window is part of the match)", async () => {
    const h = makeHarness();
    const path = file(h);
    const a = await upload(h, "shorts", path, { ...meta, title: "Short sw_1" });
    const b = await upload(h, "shorts", path, { ...meta, title: "Short sw_2" });
    expect(b).not.toBe(a);
    expect(h.api.count("videos.insert")).toBe(2);
    expect(await upload(h, "shorts", path, { ...meta, title: "Short sw_2" })).toBe(b);
  });

  it("another card uploading the same bytes does not get the first card's id", async () => {
    const h = makeHarness();
    const path = file(h);
    const long = await upload(h, "upload", path);
    const short = await upload(h, "shorts", path);
    expect(short).not.toBe(long);
    expect(h.api.count("videos.insert")).toBe(2);
  });

  it.each(["pending", "failed"] as const)("a delete_video that is %s (did not reach done) blocks reuse", async (status) => {
    const h = makeHarness();
    const path = file(h);
    const first = await upload(h, "upload", path);
    const del = h.pub.actions.begin({ videoId: VIDEO, card: "upload", kind: "delete_video", targetYoutubeId: first, request: {} });
    if (status === "failed") h.pub.actions.fail(del.id, "videos.delete answered 500");
    const second = await upload(h, "upload", path);
    expect(second).not.toBe(first);
    expect(h.api.count("videos.insert")).toBe(2);
  });
});

describe("AC10c: a pending Studio pin_comment step after a restart", () => {
  function pendingPin(h: Harness, yt: string): { id: string; task: StudioTask } {
    const task: StudioTask = { kind: "pin_comment", videoId: yt, text: "고정 댓글", commentId: "cmt1" };
    const row = h.pub.actions.begin({ videoId: VIDEO, card: "publish", kind: "studio_pin_comment", targetYoutubeId: yt, request: { task } });
    return { id: row.id, task };
  }

  it("re-runs the Studio step with an ApprovalToken even when the comment is on the video (presence does not prove pinning)", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    const { id } = pendingPin(h, yt);
    h.api.postOwnerComment(yt, "고정 댓글"); // the Studio step finished just before the kill
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const runs: { actionId: string; action: string }[] = [];
    const report = await h.restart({ studio: async (_task, approval, actionId) => (runs.push({ actionId, action: approval.action }), { pinned: true }) }).recoverPending();
    expect(report).toEqual([{ actionId: id, kind: "studio_pin_comment", outcome: "rerun" }]);
    expect(runs).toEqual([{ actionId: id, action: "studio_pin_comment" }]);
    expect(h.api.comments.get(yt)).toHaveLength(1);
  });

  it("the recovered row is done with the Studio readback as evidence, and later restarts change nothing", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    const { id } = pendingPin(h, yt);
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const studio = async (task: StudioTask) => (task.kind === "pin_comment" ? { text: task.text, pinned: true, comment_id: task.commentId } : null);
    expect(await h.restart({ studio }).recoverPending()).toEqual([{ actionId: id, kind: "studio_pin_comment", outcome: "rerun" }]);
    const done = h.db.prepare("SELECT status, readback_json FROM publish_actions WHERE id = ?").get(id) as { status: string; readback_json: string };
    expect(done.status).toBe("done");
    expect(JSON.parse(done.readback_json)).toEqual({ rerun: true, readback: { text: "고정 댓글", pinned: true, comment_id: "cmt1" } });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM publish_actions").get()).toEqual({ n: 1 });
    expect(await h.restart({ studio }).recoverPending()).toEqual([]);
  });

  it("a Studio step that fails again in recovery fails its row (the owner's task now)", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    const { id } = pendingPin(h, yt);
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const studio = async () => {
      throw new Error("studio pin_comment handed_to_owner: open the comments");
    };
    expect(await h.restart({ studio }).recoverPending()).toEqual([{ actionId: id, kind: "studio_pin_comment", outcome: "failed", detail: "studio pin_comment handed_to_owner: open the comments" }]);
    expect(h.db.prepare("SELECT status FROM publish_actions WHERE id = ?").get(id)).toEqual({ status: "failed" });
    expect(await h.restart({ studio }).recoverPending()).toEqual([]);
  });

  it("without approval the Studio step is not re-run", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    const { id } = pendingPin(h, yt);
    let studioRuns = 0;
    const report = await h.restart({ studio: async () => (studioRuns++, null) }).recoverPending();
    expect(report).toMatchObject([{ actionId: id, outcome: "left_pending" }]);
    expect(studioRuns).toBe(0);
  });
});

describe("AC10c: the pinned comment is posted once across publish retries", () => {
  const commentRows = (h: Harness) => h.db.prepare("SELECT status FROM publish_actions WHERE kind = 'insert_comment' ORDER BY rowid").all() as { status: string }[];

  it("a second insertComment of the same text reuses the posted comment after a commentThreads.list readback", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const port = h.pub.port(VIDEO, "publish");
    const first = await port.write.insertComment(yt, "고정 댓글", await port.requireApproved(VIDEO, "insert_comment"));
    const lists = h.api.count("commentThreads.list");
    const second = await h.restart().port(VIDEO, "publish").write.insertComment(yt, "고정 댓글", await port.requireApproved(VIDEO, "insert_comment"));
    expect(second).toBe(first);
    expect(h.api.count("commentThreads.insert")).toBe(1);
    expect(h.api.count("commentThreads.list")).toBe(lists + 1);
    expect(commentRows(h)).toEqual([{ status: "done" }]);
    expect(h.api.comments.get(yt)).toHaveLength(1);
    expectLedgerMatchesRequests(h);
  });

  it("a done insert_comment whose comment no longer reads back is inserted again; other text is its own comment", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const port = h.pub.port(VIDEO, "publish");
    const token = await port.requireApproved(VIDEO, "insert_comment");
    const first = await port.write.insertComment(yt, "고정 댓글", token);
    h.api.comments.set(yt, []);
    const again = await port.write.insertComment(yt, "고정 댓글", token);
    expect(again).not.toBe(first);
    await port.write.insertComment(yt, "다른 댓글", token);
    expect(h.api.count("commentThreads.insert")).toBe(3);
    expect(commentRows(h)).toEqual([{ status: "done" }, { status: "done" }, { status: "done" }]);
    expectLedgerMatchesRequests(h);
  });
});

describe("pending writes are re-run only after readback", () => {
  it("recovers an inserted owner comment without duplicating it, and retries a missing approved comment", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    h.api.postOwnerComment(yt, "already inserted");
    const existing = h.pub.actions.begin({ videoId: VIDEO, card: "publish", kind: "insert_comment", targetYoutubeId: yt, request: { text: "already inserted" } });
    const missing = h.pub.actions.begin({ videoId: VIDEO, card: "publish", kind: "insert_comment", targetYoutubeId: yt, request: { text: "missing" } });
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    expect(await h.restart().recoverPending()).toEqual([
      { actionId: existing.id, kind: "insert_comment", outcome: "confirmed" },
      { actionId: missing.id, kind: "insert_comment", outcome: "rerun" },
    ]);
    expect(h.api.count("commentThreads.insert")).toBe(1);
    expect(h.api.comments.get(yt)).toHaveLength(2);
    expect(await h.restart().recoverPending()).toEqual([]);
  });
  it("update_listing already applied is confirmed; one not applied runs again", async () => {
    const h = makeHarness();
    const yt = h.api.addVideo({ tags: ["a", "sx-act_x"] });
    const listing = { title: "새 제목", description: "설명", tags: ["a"], localizations: {} };
    const applied = h.pub.actions.begin({ videoId: VIDEO, card: "listing", kind: "update_listing", targetYoutubeId: yt, request: { listing } });
    const v = h.api.videos.get(yt);
    if (v?.snippet) Object.assign(v.snippet, { title: "새 제목", description: "설명", tags: ["a"] });
    const report1 = await h.restart().recoverPending();
    expect(report1).toEqual([{ actionId: applied.id, kind: "update_listing", outcome: "confirmed" }]);
    expect(h.api.count("videos.update")).toBe(0);

    const other = h.pub.actions.begin({ videoId: VIDEO, card: "listing", kind: "update_listing", targetYoutubeId: yt, request: { listing: { ...listing, title: "또 다른 제목" } } });
    const report2 = await h.restart().recoverPending();
    expect(report2).toEqual([{ actionId: other.id, kind: "update_listing", outcome: "rerun" }]);
    expect(h.api.videos.get(yt)?.snippet?.title).toBe("또 다른 제목");
    expectLedgerMatchesRequests(h);
  });
  it("update_listing whose tags YouTube reads back sorted is confirmed, not rerun", async () => {
    const h = makeHarness();
    const yt = h.api.addVideo({});
    const listing = { title: "제목", description: "설명", tags: ["엔비디아", "NVIDIA", "AMD"], localizations: {} };
    const applied = h.pub.actions.begin({ videoId: VIDEO, card: "listing", kind: "update_listing", targetYoutubeId: yt, request: { listing } });
    const v = h.api.videos.get(yt);
    if (v?.snippet) Object.assign(v.snippet, { title: "제목", description: "설명", tags: ["AMD", "NVIDIA", "엔비디아"] });
    expect(await h.restart().recoverPending()).toEqual([{ actionId: applied.id, kind: "update_listing", outcome: "confirmed" }]);
    expect(h.api.count("videos.update")).toBe(0);
  });
});

describe("AC14: quota_ledger equals the real request count", () => {
  it("prices every request of a full upload + listing + publish pass, by purpose", async () => {
    const h = makeHarness();
    seedReady(h);
    const port = h.pub.port(VIDEO, "upload");
    const id = await port.write.insertVideoPrivate(file(h), meta, "", { resumableUri: null, onSession: async () => {} });
    const srt = tmpFile(h.dataDir, "ko.srt", Buffer.from("1\n00:00:00,000 --> 00:00:01,000\n안녕\n"));
    const png = tmpFile(h.dataDir, "a.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await port.write.updateListing(id, { title: "제목", description: "설명", tags: ["a"], localizations: { en: { title: "Title", description: "Desc" } } });
    await port.write.setThumbnail(id, png);
    await port.write.upsertCaptionTrack(id, { language: "ko", name: "한국어", file: srt });
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    await port.write.setPrivacy(id, "public", await port.requireApproved(VIDEO, "set_privacy"));
    await port.read.getVideos([id]);
    await h.pub.readFor("discover").searchChannels("owner", 3);

    expectLedgerMatchesRequests(h);
    const usage = h.pub.ledger.daily();
    expect(usage.requests).toBe(h.api.count());
    expect(usage.buckets).toEqual({
      // insert readback 1; listing list 1 + update 50 + readback 1; thumbnail 50 + readback 1;
      // caption list 50 + insert 400 + readback list 50; privacy list 1 + update 50 + readback 1; port read 1; discover channels.list 1
      shared: 1 + (1 + 50 + 1) + (50 + 1) + (50 + 400 + 50) + (1 + 50 + 1) + 1 + 1,
      upload: 1,
      search: 1,
      analytics: 0,
    });
    const byPurpose = h.db.prepare("SELECT purpose, COUNT(*) AS n FROM quota_ledger GROUP BY purpose ORDER BY purpose").all();
    expect(byPurpose).toEqual([
      { purpose: "discover", n: 2 },
      { purpose: "publish", n: 1 + 5 + 2 + 1 + 2 + 2 },
      { purpose: "readback", n: 1 + 1 + 1 + 1 + 1 + 1 },
    ]);
    // Every publish/readback row of a write points at its publish action.
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM quota_ledger WHERE purpose = 'publish' AND publish_action_id IS NULL").get()).toEqual({ n: 0 });
  });

  it("a request outside any ledger context is refused before it is sent", async () => {
    const h = makeHarness();
    const { createGoogleYouTube } = await import("@studio/youtube/google/write");
    const yt = createGoogleYouTube({ auth: { accessToken: async () => "t" }, meter: h.pub.ledger.meter, fetch: h.api.fetch });
    await expect(yt.read.getVideos(["abc"])).rejects.toThrow(/outside a quota ledger context/);
    expect(h.api.count()).toBe(0);
  });
});
