import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ConfirmationToken, YtVideoIdFile } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { readOutput } from "@studio/workers-fake/testkit";
import runner, { type UploadReadback } from "./run.ts";
import { checks, context, expectCardImports, expectEnvelope, failing, tempDirs } from "./suite.ts";

const tmp = tempDirs();
const inserts = (h: Awaited<ReturnType<typeof context>>) => h.publishing!.youtube.requests.filter((r) => r.endpoint === "videos.insert");

async function changeFinal(h: Awaited<ReturnType<typeof context>>, body: string) {
  const path = join(h.ctx.dataDir, `final-${sha256Hex(body).slice(0, 6)}.mp4`);
  await writeFile(path, body);
  h.ctx.inputs["video.final"] = { path, sha256: sha256Hex(body) };
}

async function confirm(h: Awaited<ReturnType<typeof context>>, kind: "delete_reupload" | "auto_dub_change"): Promise<ConfirmationToken> {
  const id = await h.publishing!.requestConfirmation(h.ctx.videoId, kind, { summary: "Replace final", long_video: true, shorts: [] });
  const token = await h.publishing!.awaitConfirmation(id);
  if (token === "declined") throw new Error("fixture declined");
  return token;
}

describe("upload (WS5b)", () => {
  it("uploads video.final private and resumable through PublishingPort, reads it back and passes its machine checks", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    const out = await runner.run(h.ctx);
    expectEnvelope(h.ctx.dataDir, out);
    const file = readOutput<YtVideoIdFile>(h.ctx.dataDir, out, "yt.video_id");
    const video = h.publishing!.youtube.video(file.youtube_video_id);
    expect(video?.privacyStatus).toBe("private");
    expect(video?.tags.some((t) => /^sx-pa_/.test(t))).toBe(true);
    expect(h.publishing!.writes.map((w) => w.method)).toEqual(["insertVideoPrivate"]);
    expect(file.final_video.sha256).toBe(h.ctx.inputs["video.final"]!.sha256);
    const readback = readOutput<UploadReadback>(h.ctx.dataDir, { ...out, outputs: [{ role: "yt.video_id", path: "cards/upload/upload-readback.json", sha256: "" }] }, "yt.video_id");
    expect(readback).toMatchObject({ outcome: "uploaded", privacy: "private", youtube_video_id: file.youtube_video_id });
    expect(out.defaults_taken.map((d) => d.key)).toEqual(["upload.draft_title", "upload.category_id"]);
    expect(failing(await checks(runner, h, out), true)).toEqual([]);
  });

  it("never sets anything public: the only privacy the card writes is private", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    await runner.run(h.ctx);
    expect(h.publishing!.youtube.requests.filter((r) => r.endpoint === "videos.update")).toEqual([]);
    expect(h.publishing!.writes.some((w) => w.method === "setPrivacy")).toBe(false);
  });

  it("keeps an unchanged upload: a re-run makes no second videos.insert", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    const first = readOutput<YtVideoIdFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.video_id");
    const again = await runner.run(h.ctx);
    expect(readOutput<YtVideoIdFile>(h.ctx.dataDir, again, "yt.video_id").youtube_video_id).toBe(first.youtube_video_id);
    expect(inserts(h)).toHaveLength(1);
  });

  it("re-uploads when the earlier video is gone from the channel", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    const first = readOutput<YtVideoIdFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.video_id");
    await h.publishing!.youtube.deleteVideo(first.youtube_video_id, await confirm(h, "delete_reupload"));
    const again = readOutput<YtVideoIdFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.video_id");
    expect(again.youtube_video_id).not.toBe(first.youtube_video_id);
    expect(inserts(h)).toHaveLength(2);
  });

  it("changed bytes without an accepted delete_reupload confirmation fail before any write", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    await runner.run(h.ctx);
    await changeFinal(h, "changed final bytes");
    await expect(runner.run(h.ctx)).rejects.toThrow(/needs an accepted delete_reupload confirmation/);
    h.ctx.confirmation = await confirm(h, "auto_dub_change");
    await expect(runner.run(h.ctx)).rejects.toThrow(/is auto_dub_change .* not delete_reupload/);
    expect(h.publishing!.writes.map((w) => w.method)).toEqual(["insertVideoPrivate"]);
  });

  it("changed bytes with the confirmation delete the earlier upload, then upload the new one private", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    const first = readOutput<YtVideoIdFile>(h.ctx.dataDir, await runner.run(h.ctx), "yt.video_id");
    await changeFinal(h, "changed final bytes");
    h.ctx.confirmation = await confirm(h, "delete_reupload");
    const out = await runner.run(h.ctx);
    const file = readOutput<YtVideoIdFile>(h.ctx.dataDir, out, "yt.video_id");
    const name = (id: string | null) => (id === first.youtube_video_id ? "old" : id === file.youtube_video_id ? "new" : String(id));
    expect(h.publishing!.writes.map((w) => `${w.method}:${name(w.id)}`)).toEqual(["insertVideoPrivate:old", "deleteVideo:old", "insertVideoPrivate:new"]);
    expect(h.publishing!.youtube.video(first.youtube_video_id)).toBeUndefined();
    expect(h.publishing!.youtube.video(file.youtube_video_id)?.privacyStatus).toBe("private");
    expect(file.final_video.sha256).toBe(sha256Hex("changed final bytes"));
  });

  it("machine checks fail when the upload is no longer private", async () => {
    const h = await context({ card: "upload", dataDir: tmp() });
    const out = await runner.run(h.ctx);
    h.publishing!.youtube.setPrivacyExternally(readOutput<YtVideoIdFile>(h.ctx.dataDir, out, "yt.video_id").youtube_video_id, "unlisted");
    expect(failing(await checks(runner, h, out))).toEqual(["upload.private"]);
  });

  it("imports only contracts and its own kit (C8: writes go through PublishingPort)", () => {
    expectCardImports(import.meta.url);
  });
});
