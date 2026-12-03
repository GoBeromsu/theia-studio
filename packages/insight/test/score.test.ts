// AC12 (score part): age-bucket outlier score, bucket merging, pending under 7 days, 3.0 threshold.
import { describe, expect, it } from "vitest";
import { openDb, setSetting, testConfig } from "./helpers.ts";
import { readConfig } from "../src/config.ts";
import { PENDING_BUCKET, scoreVideos, type ScoreInput } from "../src/score.ts";
import { DAY, NOW } from "./helpers.ts";

const cfg = testConfig().outlier;
const v = (id: string, ageDays: number, views: number): ScoreInput => ({ id, publishedAt: new Date(NOW.getTime() - ageDays * DAY).toISOString(), views });
const byId = (list: ReturnType<typeof scoreVideos>) => new Map(list.map((s) => [s.id, s]));

describe("outlier score by age bucket", () => {
  it("divides views by the median of the same bucket and keeps buckets apart", () => {
    const young = [10, 12, 14, 16, 18].map((d, i) => v(`y${i}`, d, 1000 * (i + 1))); // [7,30): median 3000
    const mid = [35, 40, 50, 60, 70].map((d, i) => v(`m${i}`, d, 10_000 * (i + 1))); // [30,90): median 30000
    const s = byId(scoreVideos([...young, ...mid], NOW, cfg));
    expect(s.get("y2")).toMatchObject({ bucket: "d7_30", score: 1, baseline: 3000 });
    expect(s.get("y4")).toMatchObject({ bucket: "d7_30", score: 5000 / 3000 });
    expect(s.get("m0")).toMatchObject({ bucket: "d30_90", score: 10_000 / 30_000, baseline: 30_000 });
  });

  it("marks videos younger than 7 days as pending with no score", () => {
    const list = [v("p", 6.9, 1_000_000), ...[8, 9, 10, 11, 12].map((d, i) => v(`a${i}`, d, 100))];
    const s = byId(scoreVideos(list, NOW, cfg));
    expect(s.get("p")).toMatchObject({ bucket: PENDING_BUCKET, score: null, outlier: false });
    expect(s.get("a0")?.bucket).toBe("d7_30");
    // exactly 7 days is no longer pending
    expect(byId(scoreVideos([v("e", 7, 5)], NOW, cfg)).get("e")?.bucket).not.toBe(PENDING_BUCKET);
  });

  it("uses >= 3.0 as the outlier threshold", () => {
    const base = [8, 9, 10, 11, 12, 13].map((d, i) => v(`b${i}`, d, 100)); // median 100
    const s = byId(scoreVideos([...base, v("at", 14, 300), v("below", 15, 299)], NOW, cfg));
    expect(s.get("at")).toMatchObject({ score: 3, outlier: true });
    expect(s.get("below")?.outlier).toBe(false);
    expect(s.get("b0")?.outlier).toBe(false);
  });

  it("merges a bucket with fewer than 5 videos into the next bucket", () => {
    const young = [10, 20].map((d, i) => v(`y${i}`, d, 100)); // only 2 in [7,30)
    const mid = [40, 50, 60, 70, 80].map((d, i) => v(`m${i}`, d, 200));
    const old = [100, 120, 140, 160, 200].map((d, i) => v(`o${i}`, d, 1000));
    const s = byId(scoreVideos([...young, ...mid, ...old], NOW, cfg));
    expect(s.get("y0")?.bucket).toBe("d7_90");
    expect(s.get("m0")?.bucket).toBe("d7_90");
    expect(s.get("y0")?.baseline).toBe(200); // median of [100,100,200,200,200,200,200]
    expect(s.get("o0")).toMatchObject({ bucket: "d90_365", baseline: 1000 });
  });

  it("chains merges and folds a short oldest bucket into the previous group", () => {
    const young = [10, 20, 25].map((d, i) => v(`y${i}`, d, 100)); // 3
    const mid = [40, 50].map((d, i) => v(`m${i}`, d, 100)); // 3 + 2 = 5 -> d7_90
    const old = [100, 200, 300, 330, 360, 364].map((d, i) => v(`o${i}`, d, 500)); // 6 -> d90_365
    const ancient = [400, 800].map((d, i) => v(`a${i}`, d, 5000)); // 2, last bucket -> merges back
    const s = byId(scoreVideos([...young, ...mid, ...old, ...ancient], NOW, cfg));
    expect(s.get("y0")?.bucket).toBe("d7_90");
    expect(s.get("m1")?.bucket).toBe("d7_90");
    expect(s.get("o0")?.bucket).toBe("d90_plus");
    expect(s.get("a0")?.bucket).toBe("d90_plus");
    expect(s.get("a0")?.baseline).toBe(500);
    expect(s.get("a0")?.score).toBe(10);
  });

  it("carries a short bucket across an empty one", () => {
    const young = [10, 20].map((d, i) => v(`y${i}`, d, 100)); // 2, then [30,90) is empty
    const old = [100, 120, 140].map((d, i) => v(`o${i}`, d, 400)); // 2 + 3 = 5
    const s = byId(scoreVideos([...young, ...old], NOW, cfg));
    expect(s.get("y0")).toMatchObject({ bucket: "d7_365", baseline: 400, score: 0.25 });
  });

  it("scores a channel with fewer than 5 eligible videos in one group", () => {
    const s = scoreVideos([v("a", 10, 100), v("b", 400, 300), v("c", 3, 50)], NOW, cfg);
    expect(s.map((x) => x.bucket)).toEqual(["d7_plus", "d7_plus", PENDING_BUCKET]);
    expect(s[0]?.baseline).toBe(200);
  });

  it("takes every number from the configuration", () => {
    const custom = { ...cfg, bucketBoundsDays: [1, 10], minBucketSize: 2, threshold: 2 };
    const s = byId(scoreVideos([v("p", 0.5, 1), v("a", 2, 100), v("b", 3, 100), v("c", 4, 200), v("d", 20, 1000), v("e", 30, 1000)], NOW, custom));
    expect(s.get("p")?.bucket).toBe(PENDING_BUCKET);
    expect(s.get("a")?.bucket).toBe("d1_10");
    expect(s.get("c")).toMatchObject({ score: 2, outlier: true });
    expect(s.get("d")?.bucket).toBe("d10_plus");
    // The settings path refuses bounds that are not strictly ascending.
    const db = openDb();
    const settings = JSON.parse((db.prepare("SELECT value_json FROM settings WHERE key = 'insight'").get() as { value_json: string }).value_json);
    for (const bounds of [[30, 7], [7, 7], []]) {
      setSetting(db, "insight", { ...settings, outlier: { ...settings.outlier, bucket_bounds_days: bounds } });
      expect(() => readConfig({ db } as Parameters<typeof readConfig>[0])).toThrow(/ascending/);
    }
    setSetting(db, "insight", { ...settings, outlier: { ...settings.outlier, bucket_bounds_days: [1, 10] } });
    expect(readConfig({ db } as Parameters<typeof readConfig>[0]).outlier.bucketBoundsDays).toEqual([1, 10]);
    db.close();
  });

  it("gives no score when the bucket median is 0", () => {
    const s = scoreVideos([8, 9, 10, 11, 12].map((d, i) => v(`z${i}`, d, 0)), NOW, cfg);
    expect(s.every((x) => x.score === null && !x.outlier)).toBe(true);
  });
});
