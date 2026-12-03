// AC13: diagnosis order CTR -> 30 s drop-off -> topic and its thresholds, "insufficient data" under 1,000
// impressions, 72 h wait, and the manual-input path for CTR when Analytics returns no impressions/CTR (S5).
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AnalyticsQuery, AnalyticsRow } from "@studio/youtube";
import type { MyVideoList } from "@studio/contracts";
import insightRoutes from "../routes/index.ts";
import { testConfig } from "./helpers.ts";
import { diagnose, retentionAt, SLOT_MAP, type DiagnosisInput } from "../src/diagnose.ts";
import type { DiagnosisReadyEvent } from "@studio/contracts";
import { assertSchema, channel, DAY, harness, NOW, video, ytVideoId, type Harness } from "./helpers.ts";

const cfg = testConfig().diagnosis;
const old = new Date(NOW.getTime() - 30 * DAY).toISOString();
const input = (over: Partial<DiagnosisInput>): DiagnosisInput => ({
  publishedAt: old,
  impressions: 5000,
  ctr: 0.08,
  retention30s: 0.7,
  views: 1000,
  baselineViews: 1000,
  ...over,
});

describe("diagnosis rules", () => {
  it("waits 72 h after publish", () => {
    expect(diagnose(input({ publishedAt: new Date(NOW.getTime() - 71.9 * 3_600_000).toISOString(), ctr: 0.01 }), NOW, cfg).status).toBe("waiting");
    expect(diagnose(input({ publishedAt: new Date(NOW.getTime() - 72 * 3_600_000).toISOString(), ctr: 0.01 }), NOW, cfg).stage).toBe("ctr");
  });

  it("asks for manual input when impressions or CTR are unknown", () => {
    expect(diagnose(input({ ctr: null }), NOW, cfg)).toEqual({ status: "manual_input", stage: null, findings: [] });
    expect(diagnose(input({ impressions: null }), NOW, cfg).status).toBe("manual_input");
  });

  it("reports insufficient data under 1,000 impressions", () => {
    expect(diagnose(input({ impressions: 999, ctr: 0.01 }), NOW, cfg)).toEqual({ status: "insufficient_data", stage: null, findings: [] });
    expect(diagnose(input({ impressions: 1000, ctr: 0.01 }), NOW, cfg).stage).toBe("ctr");
  });

  it("checks CTR first (< 5.0%) and maps it to thumbnail.style and meta.title_style", () => {
    const out = diagnose(input({ ctr: 0.0499, retention30s: 0.1, views: 1 }), NOW, cfg);
    expect(out.stage).toBe("ctr");
    expect(out.findings.map((f) => f.slot)).toEqual(["thumbnail.style", "meta.title_style"]);
    expect(out.findings[0]?.evidence).toEqual({ metric: "ctr", value: 0.0499, baseline: 0.05 });
    expect(diagnose(input({ ctr: 0.05 }), NOW, cfg).stage).toBeNull();
  });

  it("checks the 30 s drop-off second (> 50%) and maps it to cut.cold_open", () => {
    const out = diagnose(input({ retention30s: 0.49, views: 1 }), NOW, cfg);
    expect(out.stage).toBe("retention_30s");
    expect(out.findings).toEqual([{ stage: "retention_30s", slot: "cut.cold_open", value: SLOT_MAP.retention_30s[0]?.value, evidence: { metric: "dropoff_30s", value: 0.51, baseline: 0.5 } }]);
    expect(diagnose(input({ retention30s: 0.5 }), NOW, cfg).stage).toBeNull();
    expect(diagnose(input({ retention30s: null }), NOW, cfg).status).toBe("insufficient_data");
  });

  it("checks the topic last: views under the channel median", () => {
    const out = diagnose(input({ views: 999, baselineViews: 1000 }), NOW, cfg);
    expect(out).toMatchObject({ status: "diagnosed", stage: "topic" });
    expect(out.findings[0]).toMatchObject({ slot: "meta.topic", evidence: { metric: "views", value: 999, baseline: 1000 } });
    expect(diagnose(input({ views: 999, baselineViews: null }), NOW, cfg)).toEqual({ status: "diagnosed", stage: null, findings: [] });
  });

  it("takes thresholds from the configuration", () => {
    const custom = { ...cfg, ctrMin: 0.1, minImpressions: 10, waitHours: 1 };
    expect(diagnose(input({ ctr: 0.08, impressions: 10, publishedAt: new Date(NOW.getTime() - 2 * 3_600_000).toISOString() }), NOW, custom).stage).toBe("ctr");
  });

  it("reads 30 s retention off the elapsed-ratio curve", () => {
    const curve = [
      { ratio: 0, watch: 1 },
      { ratio: 0.1, watch: 0.5 },
      { ratio: 1, watch: 0.1 },
    ];
    expect(retentionAt(curve, 600_000, 30)).toBeCloseTo(0.75); // 30 s of 600 s = ratio 0.05
    expect(retentionAt(curve, 20_000, 30)).toBeNull();
    expect(retentionAt([{ ratio: 0.01, watch: 1.3 }], 600_000, 30)).toBe(1);
  });
});

const me = channel("me");
interface Fixture {
  seed: string;
  ageDays: number;
  views: number;
  impressions?: number;
  ctr?: number;
  retention: number;
}
const VIDEOS: Fixture[] = [
  { seed: "lowctr", ageDays: 30, views: 2000, impressions: 5000, ctr: 0.03, retention: 0.3 },
  { seed: "dropoff", ageDays: 31, views: 2000, impressions: 5000, ctr: 0.08, retention: 0.4 },
  { seed: "few", ageDays: 32, views: 500, impressions: 800, ctr: 0.02, retention: 0.2 },
  { seed: "young", ageDays: 2, views: 50, impressions: 2000, ctr: 0.01, retention: 0.2 },
  { seed: "topic", ageDays: 33, views: 100, impressions: 5000, ctr: 0.08, retention: 0.7 },
  { seed: "fine", ageDays: 34, views: 5000, impressions: 9000, ctr: 0.09, retention: 0.8 },
];

function analytics(withReach: boolean) {
  return (q: AnalyticsQuery): AnalyticsRow[] => {
    const rows = VIDEOS.filter((f) => q.videoIds.includes(ytVideoId(f.seed)));
    if (q.dimensions?.includes("elapsedVideoTimeRatio")) {
      const f = rows[0] as Fixture;
      return Array.from({ length: 101 }, (_, i) => {
        const ratio = i / 100;
        return { dimensions: { elapsedVideoTimeRatio: ratio }, metrics: { audienceWatchRatio: ratio <= 0.05 ? 1 - ((1 - f.retention) * ratio) / 0.05 : f.retention } };
      });
    }
    return rows.map((f) => ({
      dimensions: { video: ytVideoId(f.seed) },
      metrics: { views: f.views, ...(withReach ? { impressions: f.impressions, impressionsClickThroughRate: f.ctr } : {}) },
    }));
  };
}

function myHarness(withReach: boolean): Harness {
  const uploads = VIDEOS.map((f) => video(me.id, f.seed, f.ageDays, f.views));
  return harness({ channels: [me], uploads: { [me.uploadsPlaylistId]: uploads }, mineChannelId: me.id, analytics: analytics(withReach) });
}

let h: Harness;
afterEach(() => h?.db.close());

describe("my videos: analytics, findings and insight.diagnosis_ready", () => {
  it("diagnoses each video in funnel order and announces the findings", async () => {
    h = myHarness(true);
    const events: DiagnosisReadyEvent[] = [];
    h.insight.onDiagnosisReady((e) => void events.push(e));
    h.insight.refreshMyVideos();
    await h.insight.idle();

    const status = Object.fromEntries(VIDEOS.map((f) => [f.seed, h.insight.diagnosis(ytVideoId(f.seed))]));
    expect(status["lowctr"]).toMatchObject({ status: "diagnosed", stage: "ctr" });
    expect(status["dropoff"]).toMatchObject({ status: "diagnosed", stage: "retention_30s" });
    expect(status["few"]).toMatchObject({ status: "insufficient_data", findings: [] });
    expect(status["young"]).toMatchObject({ status: "waiting", findings: [] });
    expect(status["topic"]).toMatchObject({ status: "diagnosed", stage: "topic" }); // 100 views vs median 2000
    expect(status["fine"]).toMatchObject({ status: "diagnosed", stage: null });

    const bySeed = Object.fromEntries(events.map((e) => [e.youtube_video_id, e.findings.map((f) => `${f.stage}:${f.slot}`)]));
    expect(bySeed).toEqual({
      [ytVideoId("lowctr")]: ["ctr:thumbnail.style", "ctr:meta.title_style"],
      [ytVideoId("dropoff")]: ["retention_30s:cut.cold_open"],
      [ytVideoId("topic")]: ["topic:meta.topic"],
    });
    const rows = h.db.prepare("SELECT stage, slot FROM diagnosis_findings ORDER BY rowid").all();
    expect(rows).toHaveLength(4);
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM owner_defaults").get() as { n: number }).n).toBe(0); // the engine writes those

    // Same data again: no duplicate rows, no repeated event.
    h.insight.refreshMyVideos();
    await h.insight.idle();
    expect(events).toHaveLength(3);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM diagnosis_findings").get()).toEqual({ n: 4 });

    const app = Fastify();
    await app.register(insightRoutes, { insight: h.insight, suggest: h.suggest });
    const list = assertSchema<MyVideoList>("MyVideoList", (await app.inject({ method: "GET", url: "/insight/my-videos" })).json());
    expect(list.videos.map((v) => v.youtube_video_id)[0]).toBe(ytVideoId("young"));
    const dropoff = list.videos.find((v) => v.youtube_video_id === ytVideoId("dropoff"));
    expect(dropoff).toMatchObject({ impressions: 5000, ctr: 0.08, views: 2000, ctr_source: "api", diagnosis_status: "diagnosed", diagnosis_stage: "retention_30s" });
    expect(dropoff?.retention_30s).toBeCloseTo(0.4);
    expect(dropoff?.findings[0]).toMatchObject({ stage: "retention_30s", slot: "cut.cold_open" });
    await app.close();
  });

  it("switches CTR to manual input when Analytics returns no impressions or CTR", async () => {
    h = myHarness(false);
    const events: DiagnosisReadyEvent[] = [];
    h.insight.onDiagnosisReady((e) => void events.push(e));
    h.insight.refreshMyVideos();
    await h.insight.idle();
    const lowctr = ytVideoId("lowctr");
    expect(h.insight.diagnosis(lowctr)).toEqual({ status: "manual_input", stage: null, findings: [] });
    expect(h.insight.myVideos().find((v) => v.youtube_video_id === lowctr)).toMatchObject({ impressions: null, ctr: null, views: 2000 });
    expect(events).toHaveLength(0);

    const after = await h.insight.recordManualStats(lowctr, { impressions: 5000, ctr: 0.03 });
    expect(after).toMatchObject({ diagnosis_status: "diagnosed", diagnosis_stage: "ctr" });
    expect(events.map((e) => e.youtube_video_id)).toEqual([lowctr]);
    expect(h.insight.myVideos().find((v) => v.youtube_video_id === lowctr)).toMatchObject({ impressions: 5000, ctr: 0.03 });

    await expect(h.insight.recordManualStats(ytVideoId("few"), { impressions: 10, ctr: 0.02 })).resolves.toMatchObject({ diagnosis_status: "insufficient_data" });
    await expect(h.insight.recordManualStats(lowctr, { impressions: 10, ctr: 2 })).rejects.toMatchObject({ status: 400 });
    await expect(h.insight.recordManualStats("zzzzzzzzzzz", { impressions: 10, ctr: 0.1 })).rejects.toMatchObject({ status: 404 });
  });

  it("links stats to the studio video that uploaded them", async () => {
    h = myHarness(true);
    const vid = "vid_01JZ0000000000000000000000";
    h.db.prepare("INSERT INTO videos (id, title, status, source_path, created_at, updated_at) VALUES (?, 't', 'done', '/x', ?, ?)").run(vid, NOW.toISOString(), NOW.toISOString());
    h.db
      .prepare("INSERT INTO publish_actions (id, video_id, kind, status, target_youtube_id, request_json, created_at) VALUES ('act_1', ?, 'insert_video', 'done', ?, '{}', ?)")
      .run(vid, ytVideoId("dropoff"), NOW.toISOString());
    const events: DiagnosisReadyEvent[] = [];
    h.insight.onDiagnosisReady((e) => void events.push(e));
    h.insight.refreshMyVideos();
    await h.insight.idle();
    expect(events.find((e) => e.youtube_video_id === ytVideoId("dropoff"))?.video_id).toBe(vid);
    expect(h.insight.myVideos().find((v) => v.youtube_video_id === ytVideoId("dropoff"))?.video_id).toBe(vid);
  });
});
