import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ApprovalToken, ConfirmationToken, InsertVideoMeta, YtChannel, YtVideo } from "@studio/contracts";
import { FakeYouTube, FakeYouTubeError } from "@studio/youtube/fake";

const dir = mkdtempSync(join(tmpdir(), "w0b-yt-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, "final.mp4");
writeFileSync(file, "fake video bytes");
const meta: InsertVideoMeta = { title: "One recording to a finished video", description: "d", tags: ["studio"], madeForKids: false, categoryId: "28", defaultLanguage: "en" };
const upload = (uris: string[] = []) => ({ resumableUri: null, onSession: async (u: string) => void uris.push(u) });
const token = { videoId: "vid_01JW0B00000000000000000000", approvalId: "ap_00000000000000000000000001", action: "set_privacy", digest: "0".repeat(64) } as unknown as ApprovalToken;

describe("FakeYouTube replayer (C12)", () => {
  it("uploads private with the sx- marker in tags, logging quota units", async () => {
    const yt = new FakeYouTube();
    const id = await yt.insertVideoPrivate(file, meta, "sx-abc123", upload());
    expect(id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(yt.video(id)).toMatchObject({ privacyStatus: "private", tags: ["studio", "sx-abc123"] });
    expect(yt.requestsOf("videos.insert")).toHaveLength(1);
    expect(yt.quotaUsed).toBe(1600);
    await expect(yt.insertVideoPrivate(file, meta, "nope", upload())).rejects.toBeInstanceOf(FakeYouTubeError);
  });

  it("resumes an interrupted upload with the session uri; an expired session is gone; crashAfterUpload leaves the video", async () => {
    const yt = new FakeYouTube();
    yt.faults.interruptUpload = 1;
    const uris: string[] = [];
    await expect(yt.insertVideoPrivate(file, meta, "sx-r1", upload(uris))).rejects.toThrow(/interrupted/);
    const id = await yt.insertVideoPrivate(file, meta, "sx-r1", { resumableUri: uris[0]!, onSession: async () => {} });
    expect(await yt.insertVideoPrivate(file, meta, "sx-r1", { resumableUri: uris[0]!, onSession: async () => {} })).toBe(id);

    yt.faults.interruptUpload = 1;
    const uris2: string[] = [];
    await expect(yt.insertVideoPrivate(file, meta, "sx-r2", upload(uris2))).rejects.toThrow();
    yt.expireSession(uris2[0]!);
    await expect(yt.insertVideoPrivate(file, meta, "sx-r2", { resumableUri: uris2[0]!, onSession: async () => {} })).rejects.toThrow(/gone/);

    yt.faults.crashAfterUpload = 1;
    await expect(yt.insertVideoPrivate(file, meta, "sx-c1", upload())).rejects.toThrow(/crash/);
    const mine = (await yt.getChannel({ mine: true }))!;
    const items = (await yt.listPlaylistItems(mine.uploadsPlaylistId)).items;
    const videos = await yt.getVideos(items.map((i) => i.videoId));
    expect(videos.some((v) => v.tags.includes("sx-c1"))).toBe(true);
  });

  it("refuses setPrivacy without a set_privacy ApprovalToken and deleteVideo without a delete_reupload confirmation", async () => {
    const yt = new FakeYouTube();
    const id = await yt.insertVideoPrivate(file, meta, "sx-p1", upload());
    await expect(yt.setPrivacy(id, "public", null as never)).rejects.toThrow(/ApprovalToken/);
    await expect(yt.setPrivacy(id, "public", { ...token, action: "delete_reupload" } as never)).rejects.toThrow();
    expect(yt.video(id)!.privacyStatus).toBe("private");
    await yt.setPrivacy(id, "public", token);
    expect(yt.video(id)!.privacyStatus).toBe("public");
    await expect(yt.deleteVideo(id, {} as ConfirmationToken)).rejects.toThrow(/confirmation/i);
    expect(yt.refused.map((r) => r.reason)).toEqual(["approval_required", "approval_required", "confirmation_required"]);
    await yt.deleteVideo(id, { confirmationId: "cf_1", kind: "delete_reupload" } as unknown as ConfirmationToken);
    expect(yt.video(id)).toBeUndefined();
  });

  it("serves the fixture world: channels, paged uploads, sections, search, owner comments, analytics", async () => {
    const yt = new FakeYouTube({ pageSize: 2 });
    const alpha = (await yt.getChannel({ handle: "alpha-edits" }))!;
    expect(alpha.title).toBe("Alpha Edits");
    const p1 = await yt.listPlaylistItems(alpha.uploadsPlaylistId);
    expect(p1.items).toHaveLength(2);
    const p2 = await yt.listPlaylistItems(alpha.uploadsPlaylistId, p1.nextPageToken!);
    expect(p2.items[0]!.publishedAt <= p1.items[1]!.publishedAt).toBe(true);
    expect((await yt.listChannelSections(alpha.id))[0]!.channelIds).toHaveLength(2);
    expect((await yt.searchChannels("Video editing workflow", 5)).map((c) => c.title)).toEqual(["Epsilon Studio", "Gamma Motion"]);
    expect((await yt.listOwnerComments("mineVid0001")).map((c) => c.id)).toEqual(["cm_mine_1"]);
    const rows = await yt.analytics({ videoIds: ["mineVid0001"], metrics: ["audienceWatchRatio"], dimensions: ["elapsedVideoTimeRatio"], startDate: "2026-10-25", endDate: "2026-11-14" });
    expect(rows).toHaveLength(11);
    expect(yt.requestsOf("search.list")[0]!.units).toBe(100);
  });

  it("appends the request log as JSON lines", async () => {
    const log = join(dir, "requests.jsonl");
    const yt = new FakeYouTube({ logFile: log });
    await yt.getVideos(["mineVid0001"]);
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { endpoint: string });
    expect(lines.map((l) => l.endpoint)).toEqual(["videos.list"]);
  });

  it("fixture state ids follow C12 id shapes", () => {
    const state = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/youtube/state.json", import.meta.url), "utf8")) as { videos: YtVideo[]; channels: YtChannel[] };
    for (const v of state.videos) expect(v.id, v.id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    for (const c of state.channels) expect(c.id, c.id).toMatch(/^UC[A-Za-z0-9_-]{22}$/);
    for (const c of state.channels) expect(c.uploadsPlaylistId).toBe(`UU${c.id.slice(2)}`);
  });
});
