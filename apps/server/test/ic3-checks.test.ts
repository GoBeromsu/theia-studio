// `pnpm ic3` snapshot, request log and checks: the Google snapshot reader and the request-log classifier with HTTP
// stubbed, the snapshot diff, and each check line's pass and fail branches.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cardManifest } from "@studio/contracts";
import { GoogleClient, type ApiCall } from "@studio/youtube/google/client";
import { FakeYouTube } from "@studio/youtube/fake";
import { AFTER_APPROVAL, checkAc14, checkAc1ab, checkAc1c, checkAc8, explainDiffs, isPostApproval, type ActionRow, type CardRow } from "../ic3/checks.ts";
import { fakeRequests, googleMethod, installGoogleRequestLog } from "../ic3/requests.ts";
import { diffSnapshots, googleSnapshotReader, readSnapshotReader, takeSnapshot, type ChannelSnapshot } from "../ic3/snapshot.ts";

const snap = (over: Partial<ChannelSnapshot> = {}): ChannelSnapshot => ({
  schema: "ic3-channel-snapshot/1",
  taken_at: "2026-11-14T00:00:00Z",
  source: "google",
  channel: { title: "Owner", statistics: { viewCount: "100", subscriberCount: "10", videoCount: "3" }, status: { privacyStatus: "public", isLinked: true } },
  uploads: [{ video_id: "old1", title: "Old", privacy: "public", published_at: "2026-01-01T00:00:00Z" }],
  videos: [],
  ...over,
});
const action = (id: string, kind: string, target: string | null, request: object = {}, status = "done"): ActionRow => ({ id, kind, status, target_youtube_id: target, request_json: JSON.stringify(request) });

describe("Google snapshot reader (read-only, every request metered)", () => {
  it("reads channel statistics and status, the uploads playlist page by page and videos.list status, and stores no channel id", async () => {
    const urls: URL[] = [];
    const methods: string[] = [];
    const fetch = async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      urls.push(url);
      expect(init?.method).toBe("GET");
      if (url.pathname.endsWith("/channels")) return Response.json({ items: [{ id: "UCsecretchannel", snippet: { title: "Owner" }, statistics: { viewCount: "5", videoCount: "2" }, status: { privacyStatus: "public" }, contentDetails: { relatedPlaylists: { uploads: "UUsecret" } } }] });
      if (url.pathname.endsWith("/playlistItems")) {
        return url.searchParams.get("pageToken")
          ? Response.json({ items: [{ snippet: { title: "B" }, status: { privacyStatus: "private" }, contentDetails: { videoId: "vidB" } }] })
          : Response.json({ nextPageToken: "p2", items: [{ snippet: { title: "A" }, status: { privacyStatus: "public" }, contentDetails: { videoId: "vidA", videoPublishedAt: "2026-01-01T00:00:00Z" } }] });
      }
      return Response.json({ items: [{ id: "vidB", status: { privacyStatus: "private", uploadStatus: "processed" } }] });
    };
    const client = new GoogleClient({ auth: { accessToken: async () => "tok" }, meter: (c: ApiCall) => void methods.push(c.method), fetch });
    const s = await takeSnapshot(googleSnapshotReader(client), ["vidB"]);
    expect(s.channel).toEqual({ title: "Owner", statistics: { viewCount: "5", videoCount: "2" }, status: { privacyStatus: "public" } });
    expect(s.uploads).toEqual([
      { video_id: "vidA", title: "A", privacy: "public", published_at: "2026-01-01T00:00:00Z" },
      { video_id: "vidB", title: "B", privacy: "private", published_at: null },
    ]);
    expect(s.videos).toEqual([{ video_id: "vidB", privacy: "private", upload_status: "processed", publish_at: null }]);
    expect(JSON.stringify(s)).not.toContain("UCsecretchannel");
    expect(methods).toEqual(["channels.list", "playlistItems.list", "playlistItems.list", "videos.list"]);
    expect(urls[0]!.searchParams.get("part")).toBe("snippet,statistics,status,contentDetails");
    expect(urls[3]!.searchParams.get("part")).toBe("status");
  });

  it("the fake reader reads the replayer through YouTubeRead", async () => {
    const fake = new FakeYouTube();
    const s = await takeSnapshot(readSnapshotReader(fake), []);
    expect(s.source).toBe("fake");
    expect(s.uploads.length).toBeGreaterThan(0);
    expect(s.channel.status).toBeNull();
    // videoCount counts public uploads only, like YouTube's channel statistics.
    expect(s.channel.statistics.videoCount).toBe(s.uploads.filter((u) => u.privacy === "public").length);
    expect(fake.requests.map((r) => r.endpoint)).toContain("channels.list");
  });
});

describe("snapshot diff and AC1c", () => {
  it("finds an added private upload and an audience counter move; explains each by publish_actions or as audience", () => {
    const before = snap();
    const after = snap({
      channel: { title: "Owner", statistics: { viewCount: "130", subscriberCount: "10", videoCount: "3" }, status: { privacyStatus: "public", isLinked: true } },
      uploads: [...before.uploads, { video_id: "new1", title: "IC3", privacy: "private", published_at: "2026-11-14T01:00:00Z" }],
    });
    const diff = diffSnapshots(before, after);
    expect(diff.map((d) => `${d.kind}:${"field" in d ? d.field : d.video_id}`)).toEqual(["channel_statistics:viewCount", "upload_added:new1"]);
    const explained = explainDiffs(diff, [action("pa1", "insert_video", "new1"), action("pa2", "update_listing", "new1")]);
    const line = checkAc1c(explained, []);
    expect(line.status).toBe("PASS");
    expect(line.proof).toContain("upload new1 added (private) <- publish_actions pa1 insert_video done");
    expect(line.proof).toContain("not writes: channel_statistics viewCount");
  });

  it("fails on a change no publish_actions row explains", () => {
    const before = snap();
    const after = snap({ uploads: [{ ...before.uploads[0]!, privacy: "unlisted" }, { video_id: "ghost", title: "?", privacy: "private", published_at: null }], channel: { ...before.channel, status: { privacyStatus: "public", isLinked: false } } });
    const line = checkAc1c(explainDiffs(diffSnapshots(before, after), [action("pa1", "insert_video", "other")]), []);
    expect(line.status).toBe("FAIL");
    expect(line.proof).toContain("3 of 3 difference(s) without a publish_actions row");
    expect(line.proof).toContain("old1 privacy public -> unlisted");
    expect(line.proof).toContain("upload ghost added");
    expect(line.proof).toContain("channel_status isLinked");
  });

  it("a public videoCount move is never explained: a private upload does not move it, only a public privacy change would", () => {
    const before = snap();
    const after = snap({ channel: { ...before.channel, statistics: { ...before.channel.statistics, videoCount: "4" } } });
    const line = checkAc1c(explainDiffs(diffSnapshots(before, after), [action("pa1", "insert_video", "x"), action("pa2", "set_privacy", "x", { status: "private" })]), []);
    expect(line).toMatchObject({ status: "FAIL", proof: expect.stringContaining('channel_statistics videoCount "3" -> "4"') });
  });

  it("fails when a done insert_video id is still missing from the after snapshot's uploads", () => {
    const line = checkAc1c(explainDiffs(diffSnapshots(snap(), snap()), []), ["new1"]);
    expect(line).toMatchObject({ status: "FAIL", proof: expect.stringContaining("done insert_video id(s) missing from the after snapshot's uploads after every retry: new1") });
  });

  it("no difference passes", () => {
    expect(checkAc1c(explainDiffs(diffSnapshots(snap(), snap()), []), [])).toMatchObject({ status: "PASS", proof: expect.stringContaining("0 difference(s)") });
  });
});

describe("AC8", () => {
  const after = snap({ videos: [{ video_id: "new1", privacy: "private", upload_status: "processed", publish_at: null }] });
  const base = { requests: [{ method: "videos.insert", privacy: null }, { method: "videos.update", privacy: null }, { method: "videos.update", privacy: "private" }], actions: [action("pa1", "insert_video", "new1"), action("pa2", "set_privacy", "new1", { status: "private" })], approvals: 0, after, added: [] as string[] };

  it("passes with no public switch, no post-approval action, no approval and every upload private", () => {
    expect(checkAc8(base)).toMatchObject({ status: "PASS", proof: expect.stringContaining("1 uploaded video(s) (every insert_video target and every added upload) private with no publishAt in the after snapshot (videos.list status): new1") });
  });

  it("checks a pending insert_video that has an id, whatever its status", () => {
    const actions = [...base.actions, action("pa3", "insert_video", "pend1", {}, "pending")];
    expect(checkAc8({ ...base, actions }).proof).toContain("pend1=not found");
    const unlisted = snap({ videos: [...after.videos, { video_id: "pend1", privacy: "unlisted", upload_status: "uploaded", publish_at: null }] });
    expect(checkAc8({ ...base, actions, after: unlisted })).toMatchObject({ status: "FAIL", proof: expect.stringContaining("pend1=unlisted") });
    const ok = snap({ videos: [...after.videos, { video_id: "pend1", privacy: "private", upload_status: "uploaded", publish_at: null }] });
    expect(checkAc8({ ...base, actions, after: ok }).status).toBe("PASS");
  });

  it("checks an upload the snapshot diff added even with no publish_actions row", () => {
    const withGhost = snap({ videos: [...after.videos, { video_id: "ghost", privacy: "public", upload_status: "processed", publish_at: null }] });
    expect(checkAc8({ ...base, after: withGhost, added: ["ghost"] })).toMatchObject({ status: "FAIL", proof: expect.stringContaining("ghost=public") });
    expect(checkAc8({ ...base, added: ["ghost"] }).proof).toContain("ghost=not found");
  });

  it("fails on a scheduled publish time (status.publishAt) even when private", () => {
    const scheduled = snap({ videos: [{ video_id: "new1", privacy: "private", upload_status: "processed", publish_at: "2026-12-01T00:00:00Z" }] });
    expect(checkAc8({ ...base, after: scheduled })).toMatchObject({ status: "FAIL", proof: expect.stringContaining("scheduled to publish: new1 publishAt 2026-12-01T00:00:00Z") });
  });

  it("fails on a public videos.update, a comment, a Studio action, an approval or a non-private upload", () => {
    expect(checkAc8({ ...base, requests: [...base.requests, { method: "videos.update", privacy: "public" }] }).proof).toContain("set privacy public");
    expect(checkAc8({ ...base, requests: [...base.requests, { method: "commentThreads.insert", privacy: null }] }).proof).toContain("1 commentThreads.insert");
    expect(checkAc8({ ...base, actions: [...base.actions, action("pa3", "studio_end_screen", "new1")] }).proof).toContain("studio_end_screen done");
    expect(checkAc8({ ...base, approvals: 1 }).proof).toContain("1 approval row(s)");
    expect(checkAc8({ ...base, after: snap({ videos: [{ video_id: "new1", privacy: "unlisted", upload_status: null, publish_at: null }] }) }).proof).toContain("new1=unlisted");
    expect(checkAc8({ ...base, after: snap() }).proof).toContain("new1=not found");
    expect(checkAc8({ ...base, actions: [] }).proof).toContain("no uploaded video");
  });

  it("on --resume audits the whole run: a public switch or comment logged before the resume fails, a missing earlier log fails", () => {
    const clean = { requests: [{ method: "videos.list", privacy: null }], problem: null };
    expect(checkAc8({ ...base, earlier: clean })).toMatchObject({ status: "PASS", proof: expect.stringContaining(`of the whole run (1 before the resume, ${base.requests.length} since)`) });
    expect(checkAc8({ ...base, earlier: { requests: [{ method: "videos.update", privacy: "public" }], problem: null } })).toMatchObject({ status: "FAIL", proof: expect.stringContaining("set privacy public") });
    expect(checkAc8({ ...base, earlier: { requests: [{ method: "commentThreads.insert", privacy: null }], problem: null } }).proof).toContain("1 commentThreads.insert");
    expect(checkAc8({ ...base, earlier: { requests: [], problem: "the request log belongs to another run" } })).toMatchObject({ status: "FAIL", proof: expect.stringContaining("belongs to another run") });
  });

  it("isPostApproval: comment, Studio steps and non-private privacy only", () => {
    expect(isPostApproval(action("a", "insert_comment", "x"))).toBe(true);
    expect(isPostApproval(action("a", "studio_pin_comment", "x"))).toBe(true);
    expect(isPostApproval(action("a", "set_privacy", "x", { status: "public" }))).toBe(true);
    expect(isPostApproval(action("a", "set_privacy", "x", { status: "private" }))).toBe(false);
    expect(isPostApproval(action("a", "revert_to_private", "x"))).toBe(false);
    expect(isPostApproval(action("a", "update_listing", "x"))).toBe(false);
  });
});

describe("AC14/AC30", () => {
  it("passes when ledger rows equal the requests method by method; OAuth requests have no ledger row", () => {
    const line = checkAc14({ requests: [{ method: "oauth.token", privacy: null }, { method: "videos.list", privacy: null }, { method: "videos.insert", privacy: null }], ledger: [{ method: "videos.insert", purpose: "publish" }, { method: "videos.list", purpose: "readback" }] });
    expect(line).toMatchObject({ status: "PASS", proof: expect.stringContaining("quota_ledger rows 2 = API requests 2") });
    expect(line.proof).toContain("search.list 0 (the owner did not press discover)");
  });

  it("fails on a count mismatch and on search.list outside discover", () => {
    expect(checkAc14({ requests: [{ method: "videos.list", privacy: null }], ledger: [] }).proof).toContain("videos.list requests 1 vs ledger 0");
    const s = checkAc14({ requests: [{ method: "search.list", privacy: null }], ledger: [{ method: "search.list", purpose: "insight" }] });
    expect(s).toMatchObject({ status: "FAIL", proof: expect.stringContaining("not booked to discover") });
    expect(checkAc14({ requests: [{ method: "search.list", privacy: null }], ledger: [{ method: "search.list", purpose: "discover" }] }).status).toBe("PASS");
  });
});

describe("AC1a/AC1b", () => {
  const llm = new Set(cardManifest.cards.filter((c) => c.verification.llm).map((c) => c.name as string));
  const cards = (): CardRow[] =>
    cardManifest.cards.map((c) =>
      (AFTER_APPROVAL as readonly string[]).includes(c.name)
        ? { card: c.name, state: "blocked", outputs: [], machine_rows: null, verdict: null }
        : { card: c.name, state: "done", outputs: [{ role: "r", sha256: "a".repeat(64) }], machine_rows: 2, verdict: llm.has(c.name) ? "pass" : null },
    );

  it("passes when awaiting_approval is reached and the 14 pre-approval cards are done with sha256s and check JSON", () => {
    const [a, b] = checkAc1ab({ reached: true, status: "awaiting_approval", seconds: 42, cards: cards() });
    expect(a).toMatchObject({ ac: "AC1a", status: "PASS" });
    expect(b).toMatchObject({ ac: "AC1b", status: "PASS", proof: expect.stringContaining("14 of 16 cards done") });
    expect(b!.proof).toContain("publish blocked, wrapup blocked");
  });

  it("fails on a missing sha256, check JSON, verdict or state, and when the status was not reached", () => {
    const c = cards();
    c.find((x) => x.card === "cut")!.verdict = null;
    c.find((x) => x.card === "audio")!.machine_rows = null;
    c.find((x) => x.card === "render")!.outputs = [{ role: "r", sha256: "xyz" }];
    c.find((x) => x.card === "upload")!.state = "failed";
    const [a, b] = checkAc1ab({ reached: false, status: "producing", seconds: null, cards: c });
    expect(a!.status).toBe("FAIL");
    expect(b!.status).toBe("FAIL");
    for (const p of ["audio: no machine-check JSON", "cut: no verify verdict JSON", "render: outputs without sha256", "upload: failed"]) expect(b!.proof).toContain(p);
  });
});

describe("request log", () => {
  const cls = (url: string, method: string, headers: Record<string, string> = {}) => googleMethod(new URL(url), method, new Headers(headers));

  it("maps Google requests to the quota method names of the ledger", () => {
    const D = "https://www.googleapis.com/youtube/v3";
    const U = "https://www.googleapis.com/upload/youtube/v3";
    expect(cls(`${D}/videos?part=status&id=a`, "GET")).toBe("videos.list");
    expect(cls(`${D}/videos?part=status`, "PUT")).toBe("videos.update");
    expect(cls(`${D}/videos?id=a`, "DELETE")).toBe("videos.delete");
    expect(cls(`${U}/videos?uploadType=resumable&part=snippet,status`, "POST")).toBe("videos.insert");
    expect(cls(`${U}/videos?uploadType=resumable&upload_id=x`, "PUT", { "content-range": "bytes 0-9/100" })).toBe("videos.insert.chunk");
    expect(cls(`${U}/videos?uploadType=resumable&upload_id=x`, "PUT", { "content-range": "bytes */100" })).toBe("videos.insert.status");
    expect(cls(`${U}/thumbnails/set?videoId=a`, "POST")).toBe("thumbnails.set");
    expect(cls(`${U}/captions?part=snippet`, "POST")).toBe("captions.insert");
    expect(cls(`${U}/captions?part=snippet`, "PUT")).toBe("captions.update");
    expect(cls(`${D}/captions?videoId=a`, "GET")).toBe("captions.list");
    expect(cls(`${D}/commentThreads?part=snippet`, "POST")).toBe("commentThreads.insert");
    expect(cls(`${D}/channels?mine=true`, "GET")).toBe("channels.list");
    expect(cls(`${D}/search?q=x`, "GET")).toBe("search.list");
    expect(cls("https://youtubeanalytics.googleapis.com/v2/reports?ids=x", "GET")).toBe("youtubeAnalytics.reports.query");
    expect(cls("https://oauth2.googleapis.com/token", "POST")).toBe("oauth.token");
  });

  it("logs Google requests from the global fetch with the privacy of a videos.update, and no query, header or token", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
    const file = join(mkdtempSync(join(tmpdir(), "ic3-req-")), "requests.jsonl");
    const logged = installGoogleRequestLog(file);
    try {
      await fetch("https://www.googleapis.com/youtube/v3/videos?part=status&id=SECRETID", { method: "PUT", headers: { authorization: "Bearer TOKEN123" }, body: JSON.stringify({ id: "SECRETID", status: { privacyStatus: "public" } }) });
      await fetch("https://example.com/x");
    } finally {
      logged.uninstall();
      globalThis.fetch = original;
    }
    expect(logged.entries).toEqual([{ method: "videos.update", privacy: "public" }]);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("SECRETID");
    expect(text).not.toContain("TOKEN123");
  });

  it("maps the fake replayer's requests to the same names", () => {
    expect(fakeRequests([
      { seq: 1, endpoint: "videos.insert.resume", units: 0, args: {} },
      { seq: 2, endpoint: "videos.update", units: 50, args: { privacyStatus: "private" } },
    ])).toEqual([{ method: "videos.insert.status", privacy: null }, { method: "videos.update", privacy: "private" }]);
  });
});
