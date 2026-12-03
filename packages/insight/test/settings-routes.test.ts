import Fastify from "fastify";
import { expect, it } from "vitest";
import insightRoutes from "../routes/index.ts";
import { assertSchema, channel, harness, setSetting, video } from "./helpers.ts";

it("reads changed settings per use and serves refresh, manual CTR and diagnosis state routes", async () => {
  const me = channel("settings");
  const ref = channel("settings-ref");
  const upload = video(me.id, "settings", 30, 100);
  const h = harness({ channels: [me, ref], mineChannelId: me.id, uploads: { [me.uploadsPlaylistId]: [upload] } });
  const app = Fastify();
  await app.register(insightRoutes, { insight: h.insight, suggest: h.suggest });
  try {
    const registered = await h.insight.registerChannel(ref.id);
    await h.insight.idle();
    expect((await app.inject({ method: "POST", url: `/insight/channels/${registered.channel.id}/refresh` })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/insight/channels/missing/refresh" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/insight/my-videos/refresh" })).statusCode).toBe(200);
    await h.insight.idle();
    expect(h.insight.myVideos()[0]).toMatchObject({ ctr_source: null, diagnosis_status: "manual_input", diagnosis_stage: null });
    const url = `/insight/my-videos/${upload.id}/manual-ctr`;
    expect((await app.inject({ method: "PUT", url, payload: { ctr: 2 } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/insight/my-videos/missing/manual-ctr", payload: { ctr: 0.1 } })).statusCode).toBe(404);
    const optional = await app.inject({ method: "PUT", url, payload: { ctr: 0.03 } });
    expect(optional.statusCode).toBe(200);
    expect(assertSchema("MyVideoStats", optional.json())).toMatchObject({ ctr_source: "manual", ctr: 0.03, impressions: null, diagnosis_status: "manual_input" });
    const diagnosed = await app.inject({ method: "PUT", url, payload: { ctr: 0.03, impressions: 5000 } });
    expect(diagnosed.json()).toMatchObject({ diagnosis_status: "diagnosed", diagnosis_stage: "ctr" });
    setSetting(h.db, "diagnosis_baselines", { ctr: 0.01, retention_30s: 0.5 });
    expect(h.insight.diagnosis(upload.id)).toMatchObject({ status: "insufficient_data", stage: null });
    const settings = JSON.parse((h.db.prepare("SELECT value_json FROM settings WHERE key = 'insight'").get() as { value_json: string }).value_json);
    settings.outlier.threshold = 20;
    settings.diagnosis.wait_hours = 1000;
    setSetting(h.db, "insight", settings);
    expect(h.insight.isOutlier({ score: 10 })).toBe(false);
    expect(h.insight.diagnosis(upload.id).status).toBe("waiting");
    h.insight.refreshMyVideos();
    await h.insight.idle();
    expect(h.insight.myVideos()[0]).toMatchObject({ ctr: 0.03, ctr_source: "manual", impressions: 5000 });
  } finally {
    await h.insight.idle();
    await app.close();
    h.db.close();
  }
});
