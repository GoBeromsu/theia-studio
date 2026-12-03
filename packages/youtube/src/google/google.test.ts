import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalToken, ConfirmationToken, InsertVideoMeta } from "@studio/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { CredentialError, KeychainOAuth, REQUIRED_SCOPES } from "./auth.ts";
import type { ApiCall } from "./client.ts";
import { FakeYouTubeApi } from "./testing/fake-api.ts";
import { CHUNK_QUANTUM, createGoogleYouTube, ResumableSessionGoneError, WriteRefusedError } from "./write.ts";

const auth = { accessToken: async () => "test-access-token" };
const meta: InsertVideoMeta = { title: "T", description: "D", tags: ["a"], categoryId: "22", defaultLanguage: "ko", madeForKids: false };
const dir = mkdtempSync(join(tmpdir(), "yt-google-"));
const video = join(dir, "final.mp4");
writeFileSync(video, Buffer.alloc(CHUNK_QUANTUM * 3 + 1000, 7));
const srt = join(dir, "ko.srt");
writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,000\n안녕\n");
const png = join(dir, "a.png");
writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

const fakeApproval = { videoId: "vid_01JCZ0000000000000000000AB", approvalId: "appr_01JCZ0000000000000000000AB", action: "set_privacy", digest: "0".repeat(64) } as unknown as ApprovalToken;

let api: FakeYouTubeApi;
let calls: ApiCall[];
let yt: ReturnType<typeof createGoogleYouTube>;

beforeEach(() => {
  api = new FakeYouTubeApi();
  calls = [];
  yt = createGoogleYouTube({ auth, meter: (c) => calls.push(c), fetch: api.fetch, chunkSize: CHUNK_QUANTUM });
});

/** Every HTTP request was metered, with the same method name, in the same order (AC14 basis). */
function expectMeterMatchesLog() {
  expect(calls.map((c) => c.method)).toEqual(api.log.map((r) => r.method));
}

describe("insertVideoPrivate (resumable, C5)", () => {
  it("uploads private with the marker tag, persists the session before any byte and meters every request", async () => {
    const order: string[] = [];
    const id = await yt.write.insertVideoPrivate(video, meta, "sx-act_1", {
      resumableUri: null,
      onSession: async (uri) => {
        order.push(`session:${api.count()}`);
        expect(uri).toMatch(/upload_id=/);
      },
    });
    const v = api.videos.get(id);
    expect(v?.status?.privacyStatus).toBe("private");
    expect(v?.snippet?.tags).toEqual(["a", "sx-act_1"]);
    expect(order).toEqual(["session:1"]); // only the initiating POST went out before onSession
    expect(api.count("videos.insert")).toBe(1);
    expect(api.count("videos.insert.chunk")).toBe(4);
    expect(calls.filter((c) => c.bucket === "upload").reduce((n, c) => n + c.units, 0)).toBe(1);
    expectMeterMatchesLog();
  });

  it("resumes from the recorded session after the process died mid-upload", async () => {
    api.hangOnChunk = 2;
    let uri: string | null = null;
    const stalled = api.whenStalled();
    void yt.write.insertVideoPrivate(video, meta, "sx-act_2", { resumableUri: null, onSession: async (u) => void (uri = u) });
    await stalled;
    expect(uri).not.toBeNull();
    expect(api.uploads).toHaveLength(0);

    const restarted = createGoogleYouTube({ auth, meter: (c) => calls.push(c), fetch: api.fetch, chunkSize: CHUNK_QUANTUM });
    const id = await restarted.write.insertVideoPrivate(video, meta, "sx-act_2", { resumableUri: uri, onSession: async () => expect.fail("no new session") });
    expect(api.uploads).toEqual([id]);
    expect(api.count("videos.insert")).toBe(1);
    expect(api.count("videos.insert.status")).toBe(1);
    expectMeterMatchesLog();
  });

  it("returns the finished video when the final answer was lost and reports a gone session", async () => {
    api.hangAfterComplete = true;
    let uri: string | null = null;
    const stalled = api.whenStalled();
    void yt.write.insertVideoPrivate(video, meta, "sx-act_3", { resumableUri: null, onSession: async (u) => void (uri = u) });
    await stalled;
    api.hangAfterComplete = false;
    const id = await yt.write.insertVideoPrivate(video, meta, "sx-act_3", { resumableUri: uri, onSession: async () => {} });
    expect(api.uploads).toEqual([id]);

    api.expireSessions();
    await expect(yt.write.insertVideoPrivate(video, meta, "sx-act_3", { resumableUri: uri, onSession: async () => {} })).rejects.toBeInstanceOf(ResumableSessionGoneError);
  });

  it("refuses a marker that is not sx-<id> without a request", async () => {
    await expect(yt.write.insertVideoPrivate(video, meta, "act_4", { resumableUri: null, onSession: async () => {} })).rejects.toBeInstanceOf(WriteRefusedError);
    expect(api.count()).toBe(0);
  });
});

describe("privacy and delete guards", () => {
  it("setPrivacy(public) without an ApprovalToken sends zero requests", async () => {
    const id = api.addVideo({});
    await expect(yt.write.setPrivacy(id, "public", undefined as unknown as ApprovalToken)).rejects.toBeInstanceOf(WriteRefusedError);
    await expect(yt.write.setPrivacy(id, "unlisted", null as unknown as ApprovalToken)).rejects.toBeInstanceOf(WriteRefusedError);
    expect(api.count()).toBe(0);
    expect(api.videos.get(id)?.status?.privacyStatus).toBe("private");
  });

  it("setPrivacy with a token keeps the other writable status fields", async () => {
    const id = api.addVideo({});
    await yt.write.setPrivacy(id, "public", fakeApproval);
    expect(api.videos.get(id)?.status).toMatchObject({ privacyStatus: "public", embeddable: true, license: "youtube", selfDeclaredMadeForKids: false });
    expectMeterMatchesLog();
  });

  it("revertToPrivate needs no token and only goes private", async () => {
    const id = api.addVideo({ privacyStatus: "public" });
    await yt.write.revertToPrivate(id, "privacy_watch");
    expect(api.videos.get(id)?.status?.privacyStatus).toBe("private");
    expect(api.log.map((r) => r.method)).toEqual(["videos.list", "videos.update"]);
  });

  it("revertToPrivate and setPrivacy(private) drop a scheduled publishAt (no public release stays scheduled)", async () => {
    for (const go of [(id: string) => yt.write.revertToPrivate(id, "privacy_watch"), (id: string) => yt.write.setPrivacy(id, "private", null as unknown as ApprovalToken)]) {
      const id = api.addVideo({});
      Object.assign(api.videos.get(id)!.status!, { privacyStatus: "private", publishAt: "2030-01-01T00:00:00Z" });
      await go(id);
      const status = api.videos.get(id)?.status;
      expect(status?.privacyStatus).toBe("private");
      expect(status).not.toHaveProperty("publishAt");
      expect(status).toMatchObject({ embeddable: true, license: "youtube" });
    }
  });

  it("deleteVideo needs a delete_reupload ConfirmationToken", async () => {
    const id = api.addVideo({});
    const dub = { kind: "auto_dub_change" } as unknown as ConfirmationToken;
    await expect(yt.write.deleteVideo(id, dub)).rejects.toBeInstanceOf(WriteRefusedError);
    await expect(yt.write.deleteVideo(id, undefined as unknown as ConfirmationToken)).rejects.toBeInstanceOf(WriteRefusedError);
    expect(api.count()).toBe(0);
    await yt.write.deleteVideo(id, { kind: "delete_reupload" } as unknown as ConfirmationToken);
    expect(api.videos.has(id)).toBe(false);
  });
});

describe("listing writes", () => {
  it("updateListing keeps categoryId and replaces tags and localizations", async () => {
    const id = api.addVideo({ tags: ["a", "sx-act_9"] });
    await yt.write.updateListing(id, { title: "New", description: "Desc", tags: ["a"], localizations: { en: { title: "New EN", description: "D EN" } } });
    const v = api.videos.get(id);
    expect(v?.snippet).toMatchObject({ title: "New", tags: ["a"], categoryId: "22" });
    expect(v?.localizations).toEqual({ en: { title: "New EN", description: "D EN" } });
  });

  it("upsertCaptionTrack inserts once, then updates the same language and name", async () => {
    const id = api.addVideo({});
    await yt.write.upsertCaptionTrack(id, { language: "ko", name: "한국어", file: srt });
    await yt.write.upsertCaptionTrack(id, { language: "ko", name: "한국어", file: srt });
    expect(api.captions.get(id)).toHaveLength(1);
    expect(api.log.map((r) => r.method)).toEqual(["captions.list", "captions.insert", "captions.list", "captions.update"]);
    expect(calls.reduce((n, c) => n + c.units, 0)).toBe(50 + 400 + 50 + 450);
  });

  it("setThumbnail uploads the image", async () => {
    const id = api.addVideo({});
    await yt.write.setThumbnail(id, png);
    expect(api.thumbnailSets.get(id)).toBe(1);
    await expect(yt.write.setThumbnail(id, srt)).rejects.toBeInstanceOf(WriteRefusedError);
    expect(api.count("thumbnails.set")).toBe(1);
  });
});

describe("reads", () => {
  it("batches getVideos by 50 ids and maps the resource", async () => {
    const ids = Array.from({ length: 51 }, () => api.addVideo({}));
    const vids = await yt.read.getVideos(ids);
    expect(vids).toHaveLength(51);
    expect(vids[0]).toMatchObject({ privacyStatus: "private", durationMs: 60_000, channelId: api.channel.id });
    expect(api.count("videos.list")).toBe(2);
  });

  it("reads channel, uploads pages, owner comments, sections, search and analytics", async () => {
    for (let i = 0; i < 3; i++) api.addVideo({});
    const ch = await yt.read.getChannel({ mine: true });
    expect(ch?.uploadsPlaylistId).toBe(api.channel.uploadsPlaylistId);
    const page = await yt.read.listPlaylistItems(api.channel.uploadsPlaylistId);
    expect(page.items).toHaveLength(3);
    api.postOwnerComment(api.uploads[0] ?? "", "고정 댓글");
    expect(await yt.read.listOwnerComments(api.uploads[0] ?? "")).toMatchObject([{ text: "고정 댓글" }]);
    expect(await yt.read.listChannelSections(api.channel.id)).toMatchObject([{ type: "multipleChannels" }]);
    expect(await yt.read.searchChannels("owner", 5)).toMatchObject([{ id: api.channel.id }]);
    expect(await yt.read.analytics({ videoIds: ["abc"], metrics: ["views"], startDate: "2026-11-01", endDate: "2026-11-13", dimensions: ["video"] })).toEqual([
      { dimensions: { video: "abc" }, metrics: { views: 7 } },
    ]);
    expect(calls.find((c) => c.method === "search.list")).toMatchObject({ bucket: "search", units: 1 });
    expect(calls.find((c) => c.method === "youtubeAnalytics.reports.query")).toMatchObject({ api: "analytics" });
    expectMeterMatchesLog();
  });
});

describe("KeychainOAuth", () => {
  const secret = JSON.stringify({ client_id: "cid", client_secret: "csecret", refresh_token: "rtoken" });
  const tokenAnswer = (scope: string) => async () => new Response(JSON.stringify({ access_token: "atoken", expires_in: 3600, scope }), { status: 200 });

  it("reads the keychain item once and caches the access token", async () => {
    let reads = 0;
    let refreshes = 0;
    const answer = tokenAnswer(REQUIRED_SCOPES.join(" "));
    const oauth = new KeychainOAuth({
      readSecret: async (item) => {
        reads++;
        expect(item).toEqual({ service: "youtube-agent-studio", account: "youtube-oauth" });
        return secret;
      },
      fetch: async () => {
        refreshes++;
        return answer();
      },
    });
    expect(await oauth.accessToken()).toBe("atoken");
    expect(await oauth.accessToken()).toBe("atoken");
    expect([reads, refreshes]).toEqual([1, 1]);
  });

  it("rejects a token without the analytics scope and never echoes secret values", async () => {
    const oauth = new KeychainOAuth({ readSecret: async () => secret, fetch: tokenAnswer(REQUIRED_SCOPES[0]) });
    const err = await oauth.accessToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(String(err)).toContain("yt-analytics.readonly");
    expect(String(err)).not.toMatch(/csecret|rtoken|atoken/);
  });

  it("reports a malformed keychain item without its content", async () => {
    const oauth = new KeychainOAuth({ readSecret: async () => '{"client_id":"cid","refresh_token":"rtoken"}', fetch: tokenAnswer("") });
    const err = await oauth.accessToken().catch((e: unknown) => e);
    expect(String(err)).toContain("lacks client_secret");
    expect(String(err)).not.toContain("rtoken");
  });
});
