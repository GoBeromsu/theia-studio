import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import insightRoutes from "../../routes/index.ts";
import { assertSchema } from "../../test/helpers.ts";
import { world, type World } from "./world.ts";

let w: World | undefined;
afterEach(async () => { await w?.dispose(); w = undefined; });

it("mounts all suggestion reads and refreshes through an observable job without Data API calls", async () => {
  w = await world();
  const current = w;
  vi.spyOn(current.h.suggest, "refresh").mockImplementation(() => current.suggest.refresh());
  const app = Fastify();
  await app.register(insightRoutes, { insight: current.h.insight, suggest: current.suggest });
  try {
    const requests = current.h.fake.requests.length;
    const queued = await app.inject({ method: "POST", url: "/insight/suggestions/refresh" });
    expect(queued.statusCode).toBe(200);
    const job = assertSchema("InsightJob", queued.json());
    expect(job).toMatchObject({ kind: "suggest", status: "queued" });
    await current.h.insight.idle();
    expect(current.h.insight.job(job.id)).toMatchObject({ status: "done", progress: 1 });
    expect(current.h.sse.filter((e) => e.job_id === job.id).length).toBeGreaterThanOrEqual(3);
    expect(current.h.fake.requests).toHaveLength(requests);
    for (const [route, schema, key] of [
      ["patterns", "PatternList", "patterns"],
      ["topic-suggestions", "TopicSuggestionList", "suggestions"],
      ["style-suggestions", "StyleSuggestionList", "suggestions"],
    ]) {
      const response = await app.inject({ method: "GET", url: `/insight/${route}` });
      expect(response.statusCode).toBe(200);
      const result = assertSchema(schema!, response.json());
      expect(result[key!].length).toBeGreaterThan(0);
      expect(result[key!][0].evidence[0]).toMatchObject({ url: expect.stringContaining("youtube.com/watch?v="), value: expect.any(Number) });
    }
    const rows = current.h.db.prepare("SELECT captions_path FROM ref_videos WHERE captions_path IS NOT NULL").all() as { captions_path: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => /^insight[/\\]captions[/\\].+\.full\.json$/.test(r.captions_path))).toBe(true);
  } finally { await app.close(); }
});

it("reports refresh failures in collect and analytics jobs while preserving collected rows", async () => {
  w = await world();
  vi.spyOn(w.h.suggest, "refresh").mockRejectedValue(new Error("disk full"));
  const channel = w.h.insight.listChannels()[0]!;
  const collect = w.h.insight.refreshChannel(channel.id);
  const analytics = w.h.insight.refreshMyVideos();
  const suggest = w.h.insight.refreshSuggestions();
  await w.h.insight.idle();
  for (const job of [collect, analytics, suggest]) {
    expect(w.h.insight.job(job.id)).toMatchObject({ status: "failed", error: expect.stringContaining("suggestion refresh failed") });
    expect(w.h.sse.some((e) => e.job_id === job.id && e.status === "failed")).toBe(true);
  }
  expect(w.h.insight.outliers(channel.id).length).toBeGreaterThan(0);
  expect(w.h.insight.myVideos().length).toBeGreaterThan(0);
});
