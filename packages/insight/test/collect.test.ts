// AC11: registering a fixture channel returns the video list and first scores well within 60 s.
// AC14: collection makes zero search.list calls and the quota ledger equals the real call count.
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelRegistered, InsightJob, RefVideoList } from "@studio/contracts";
import insightRoutes from "../routes/index.ts";
import { STALE_BUCKET } from "../src/collect.ts";
import { assertSchema, channel, harness, ledgerCounts, logCounts, video, ytVideoId, type Harness } from "./helpers.ts";

const ref = channel("ref");

/** 80 uploads newest first: 12 Shorts, one 61 s regular video, one 10x outlier, 2 pending (< 7 days). */
function fixture() {
  const uploads = [];
  const shortIds: string[] = [];
  for (let i = 0; i < 80; i++) {
    const age = 1 + i * 5;
    if (i % 6 === 3 && shortIds.length < 12) {
      const v = video(ref.id, `s${i}`, age, 50_000, 45_000);
      shortIds.push(v.id);
      uploads.push(v);
    } else if (i === 4) {
      uploads.push(video(ref.id, `r${i}`, age, 900, 61_000)); // 61 s but not a Short (S5: /shorts/<id> redirects)
    } else {
      uploads.push(video(ref.id, `r${i}`, age, i === 10 ? 10_000 : 1000 + (i % 3) * 10));
    }
  }
  return { uploads, shortIds };
}

let h: Harness;
afterEach(() => h?.db.close());

describe("reference collection", () => {
  it("registers a channel URL and serves the video list and first scores within 60 s (AC11)", async () => {
    const { uploads, shortIds } = fixture();
    h = harness({ channels: [ref], uploads: { [ref.uploadsPlaylistId]: uploads } }, { shortIds });
    const app = Fastify();
    await app.register(insightRoutes, { insight: h.insight, suggest: h.suggest });

    const started = performance.now();
    const res = await app.inject({ method: "POST", url: "/insight/channels", payload: { channel: `https://www.youtube.com/channel/${ref.id}` } });
    expect(res.statusCode).toBe(200);
    const registered = assertSchema<ChannelRegistered>("ChannelRegistered", res.json());
    let job: InsightJob = registered.job;
    while (job.status === "queued" || job.status === "running") {
      await new Promise((r) => setTimeout(r, 5));
      job = assertSchema<InsightJob>("InsightJob", (await app.inject({ method: "GET", url: `/insight/jobs/${job.id}` })).json());
    }
    const list = assertSchema<RefVideoList>("RefVideoList", (await app.inject({ method: "GET", url: `/insight/channels/${registered.channel.id}/outliers` })).json());
    const elapsedMs = performance.now() - started;
    console.log(`AC11 timing: register -> job done -> outliers listed in ${elapsedMs.toFixed(1)} ms (limit 60000 ms)`);

    expect(job.status).toBe("done");
    expect(elapsedMs).toBeLessThan(60_000);
    expect(list.videos.length).toBe(58); // 60 non-Shorts sampled minus 2 pending (ages 1 and 6 days)
    expect(list.videos[0]).toMatchObject({ youtube_video_id: ytVideoId("r10"), is_short: false });
    expect(list.videos[0]?.score).toBeGreaterThanOrEqual(3);
    expect(h.insight.isOutlier(list.videos[0] as { score: number })).toBe(true);
    expect(list.videos.some((v) => v.youtube_video_id === ytVideoId("r4"))).toBe(true);
    expect(list.videos.some((v) => shortIds.includes(v.youtube_video_id))).toBe(false);

    const channels = (await app.inject({ method: "GET", url: "/insight/channels" })).json();
    expect(channels.channels[0]).toMatchObject({ id: registered.channel.id, video_count: 72, source: "owner" });
    expect(channels.channels[0].last_collected_at).not.toBeNull();

    // SSE insight.job: queued -> running -> ... -> done, each a valid sse-insight.job/1 payload.
    const events = h.sse.filter((e) => e.job_id === job.id);
    for (const e of events) assertSchema("SseInsightJob", e);
    expect(events[0]?.status).toBe("queued");
    expect(events.at(-1)?.status).toBe("done");
    await app.close();
  });

  it("makes zero search.list calls and records exactly one ledger row per request (AC14)", async () => {
    const { uploads, shortIds } = fixture();
    h = harness({ channels: [ref], uploads: { [ref.uploadsPlaylistId]: uploads } }, { shortIds });
    const { channel: ch } = await h.insight.registerChannel(`@chanref`);
    await h.insight.idle();
    h.insight.refreshChannel(ch.id);
    await h.insight.idle();

    expect(h.fake.requestsOf("search.list").length).toBe(0);
    const calls = logCounts(h.fake);
    expect(calls).toEqual({ "channels.list": 1, "playlistItems.list": 4, "videos.list": 4 });
    expect(ledgerCounts(h.db)).toEqual(calls);
    expect(ledgerCounts(h.db, "insight")).toEqual(calls);
    const units = h.db.prepare("SELECT SUM(units) AS u FROM quota_ledger").get() as { u: number };
    expect(Number(units.u)).toBe(h.fake.requests.length);
    // Only videos of at most 180 s are checked against /shorts/<id>.
    expect(new Set(h.shorts.calls)).toEqual(new Set([...shortIds, ytVideoId("r4")]));
  });

  it("samples only the latest 60 non-Shorts and keeps snapshots per collection", async () => {
    const { uploads, shortIds } = fixture();
    h = harness({ channels: [ref], uploads: { [ref.uploadsPlaylistId]: uploads } }, { shortIds });
    const { channel: ch } = await h.insight.registerChannel(ref.id);
    await h.insight.idle();
    const sampled = h.db.prepare("SELECT COUNT(*) AS n FROM ref_videos WHERE is_short = 0 AND age_bucket != ?").get(STALE_BUCKET) as { n: number };
    expect(Number(sampled.n)).toBe(60);
    const shorts = h.db.prepare("SELECT COUNT(*) AS n FROM ref_videos WHERE is_short = 1 AND score IS NULL").get() as { n: number };
    expect(Number(shorts.n)).toBe(12);

    h.insight.refreshChannel(ch.id);
    await h.insight.idle();
    const snaps = h.db.prepare("SELECT COUNT(*) AS n FROM ref_video_snapshots").get() as { n: number };
    expect(Number(snaps.n)).toBe(2 * 72);
  });

  it("answers 400, 404 and 409 as routes.json says", async () => {
    const { uploads } = fixture();
    h = harness({ channels: [ref], uploads: { [ref.uploadsPlaylistId]: uploads } });
    const app = Fastify();
    await app.register(insightRoutes, { insight: h.insight, suggest: h.suggest });
    const post = (payload: unknown) => app.inject({ method: "POST", url: "/insight/channels", payload: payload as object });
    expect((await post({})).statusCode).toBe(400);
    expect((await post({ channel: "https://example.com/x" })).statusCode).toBe(400);
    const missing = await post({ channel: "@nobody" });
    expect(missing.statusCode).toBe(404);
    assertSchema("ApiError", missing.json());
    expect((await post({ channel: ref.id })).statusCode).toBe(200);
    expect((await post({ channel: "@chanref" })).statusCode).toBe(409);
    await h.insight.idle();
    expect((await app.inject({ method: "GET", url: "/insight/channels/ch_00000000000000000000000000/outliers" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/insight/jobs/job_00000000000000000000000000" })).statusCode).toBe(404);
    await app.close();
  });
});
