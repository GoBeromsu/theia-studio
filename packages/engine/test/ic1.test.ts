import { it, expect } from "vitest";
import Fastify from "fastify";
import { writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import routes from "../routes/index.ts";
import { createTestKit } from "../src/testing/index.ts";
import { dataRoot } from "../src/settings.ts";
import { indexCandidates } from "../src/candidates.ts";

it("stores language defaults and explicit language and passes video settings to cards", async () => {
  const k = createTestKit();
  const first = await k.engine.createVideo(k.order());
  expect(first.transcribe_language).toBe("ko");
  k.engine.updateSettings({ transcribe_language: "fr" });
  expect((await k.engine.videoView(first.id)).transcribe_language).toBe("ko");
  const second = await k.engine.createVideo(k.order({ transcribe_language: "en" }));
  expect(second.transcribe_language).toBe("en");
  expect(isAbsolute(dataRoot({ ...k.engine.getSettings(), data_root: "relative-media" }))).toBe(true);
  await k.engine.whenIdle();
  expect(k.contexts.find((c) => c.videoId === second.id && c.card === "transcript")?.settings).toEqual({ transcribe_language: "en", shorts_count: k.engine.getSettings().shorts_count, wrapup_note_path: null });
  await k.engine.stop();
  k.db.close();
});

it("indexes the candidates/1 previews verbatim", async () => {
  const k = createTestKit();
  const file = join(k.root, "candidates.json");
  const sha = "a".repeat(64);
  writeFileSync(file, JSON.stringify({ schema: "candidates/1", card: "captions", slots: [{ slot: "captions.style", candidates: [{ candidate_id: "c1", label: "Clean", preview: { path: "previews/a.png", sha256: sha } }] }], payload: {} }));
  expect(await indexCandidates(k.root, "captions", [{ role: "captions.candidates", abs: file, rel: "candidates.json", sha256: sha }])).toEqual([{ slot: "captions.style", candidate_id: "c1", label: "Clean", preview_path: "previews/a.png", sha256: sha }]);
  k.db.close();
});

it("streams files and single ranges with C7 errors", async () => {
  const k = createTestKit();
  const video = await k.engine.createVideo(k.order());
  await k.engine.whenIdle();
  const app = Fastify();
  await routes(app, { db: k.db, engine: k.engine, events: k.events, port: k.publishing, publishing: undefined, insight: undefined, diagnosis: { diagnosisReady() {} } });
  const insight = { ...k.engine.getSettings().insight, diagnosis: { min_impressions: 15, wait_hours: 12 } };
  const patched = await app.inject({ method: "PUT", url: "/settings", payload: { insight, diagnosis_baselines: { ctr: 0.1, retention_30s: 0.6 } } });
  expect(patched.statusCode).toBe(200);
  expect(patched.json().insight).toEqual(insight);
  expect(patched.json().diagnosis_baselines).toEqual({ ctr: 0.1, retention_30s: 0.6 });
  // PUT /settings refuses what the schema cannot express, and stores nothing of the refused patch.
  const before = k.engine.getSettings();
  for (const bounds of [[30, 7], [7, 7, 30]]) {
    const bad = await app.inject({ method: "PUT", url: "/settings", payload: { insight: { ...insight, outlier: { ...insight.outlier, bucket_bounds_days: bounds } } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("invalid_settings");
  }
  const same = await app.inject({ method: "PUT", url: "/settings", payload: { verify_adapter: before.work_adapter } });
  expect(same.statusCode).toBe(400);
  expect(same.json().error.message).toMatch(/4\.5 rule 2/);
  expect(k.engine.getSettings()).toEqual(before);
  const swapped = await app.inject({ method: "PUT", url: "/settings", payload: { work_adapter: before.verify_adapter, verify_adapter: before.work_adapter } });
  expect(swapped.statusCode).toBe(200);
  expect(swapped.json()).toMatchObject({ work_adapter: before.verify_adapter, verify_adapter: before.work_adapter });
  writeFileSync(join(k.engine.videoDir(video.id), "sample.txt"), "abcdef");
  const url = `/videos/${video.id}/files/sample.txt`;
  const full = await app.inject({ url });
  expect(full.statusCode).toBe(200);
  expect(full.body).toBe("abcdef");
  expect(full.headers["accept-ranges"]).toBe("bytes");
  const range = await app.inject({ url, headers: { range: "bytes=1-3" } });
  expect(range.statusCode).toBe(206);
  expect(range.body).toBe("bcd");
  expect(range.headers["content-range"]).toBe("bytes 1-3/6");
  expect((await app.inject({ url: `/videos/${video.id}/files/missing.txt` })).statusCode).toBe(404);
  expect((await app.inject({ url: `/videos/${video.id}/files/%2e%2e%2fsample.txt` })).statusCode).toBe(400);
  expect((await app.inject({ url, headers: { range: "bytes=8-9" } })).statusCode).toBe(416);
  await app.close();
  await k.engine.stop();
  k.db.close();
});
