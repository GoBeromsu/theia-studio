import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StudioPlanFile, YtListingFile } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { readOutput } from "@studio/workers-fake/testkit";
import runner from "./run.ts";
import { checks, context, expectCardImports, expectEnvelope, failing, tempDirs } from "../upload/suite.ts";

const tmp = tempDirs();

interface Candidates {
  slots: { slot: string; candidates: { candidate_id: string; label: string; preview: { path: string; sha256: string } }[] }[];
}
const json = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

describe("listing (WS5b)", () => {
  it("writes title, description, tags, localizations, the thumbnail and caption tracks while private, and yt-listing/1", async () => {
    const h = await context({ card: "listing", dataDir: tmp() });
    const out = await runner.run(h.ctx);
    expectEnvelope(h.ctx.dataDir, out);
    const file = readOutput<YtListingFile>(h.ctx.dataDir, out, "yt.listing");
    const yt = h.publishing!.youtube;
    const video = yt.video(file.youtube_video_id)!;
    expect(video.privacyStatus).toBe("private");
    expect(video.title).toBe(file.digest_input.title);
    expect(video.description).toBe(file.digest_input.description);
    expect(file.digest_input.tags.some((t) => t.startsWith("sx-"))).toBe(false);
    expect(Object.keys(video.localizations).sort()).toEqual(file.digest_input.localizations.map((l) => l.language).sort());
    expect(yt.thumbnailSha(file.youtube_video_id)).toBe(file.digest_input.thumbnails.a);
    expect((await yt.listCaptionTracks(file.youtube_video_id)).map((c) => c.language)).toEqual(file.digest_input.caption_tracks.map((c) => c.language));
    const methods = h.publishing!.writes.map((w) => w.method);
    expect(methods.slice(0, 2)).toEqual(["updateListing", "setThumbnail"]);
    expect(methods.slice(2).every((m) => m === "upsertCaptionTrack")).toBe(true);
    expect(methods).not.toContain("setPrivacy");
    // The digest covers the approved studio_plan and the A/B/C thumbnails (change 006).
    expect(file.digest_input.studio_plan).toEqual(json<StudioPlanFile>(h.ctx.inputs["meta.studio_plan"]!.path).plan);
    expect(file.thumbnails.map((t) => t.slot)).toEqual(["a", "b", "c"]);
    for (const t of file.thumbnails) expect(sha256Hex(readFileSync(join(h.ctx.dataDir, t.path)))).toBe(t.sha256);
    expect(file.digest_input.shorts).toEqual([]);
    expect(out.defaults_taken.map((d) => d.key)).toEqual(["meta.title", "thumbnail.pick"]);
    expect(failing(await checks(runner, h, out), true)).toEqual([]);
  });

  it("applies the owner's meta.title and thumbnail.pick selections; the picked thumbnail becomes A", async () => {
    const dataDir = tmp();
    const probe = await context({ card: "listing", dataDir });
    const meta = json<Candidates>(probe.ctx.inputs["meta.candidates"]!.path);
    const thumbs = json<Candidates>(probe.ctx.inputs["thumb.candidates"]!.path);
    const title = meta.slots[0]!.candidates.at(-1)!;
    const thumb = thumbs.slots[0]!.candidates[1]!;
    const h = await context({
      card: "listing",
      dataDir,
      selections: [
        { slot: "meta.title", value: title.candidate_id } as never,
        { slot: "thumbnail.pick", value: thumb.candidate_id } as never,
      ],
    });
    const out = await runner.run(h.ctx);
    const file = readOutput<YtListingFile>(h.ctx.dataDir, out, "yt.listing");
    expect(file.digest_input.title).toBe(title.label);
    expect(file.thumbnails[0]).toEqual({ slot: "a", path: thumb.preview.path, sha256: thumb.preview.sha256 });
    expect(h.publishing!.youtube.thumbnailSha(file.youtube_video_id)).toBe(thumb.preview.sha256);
    expect(out.defaults_taken).toEqual([]);
  });

  it("without a selection takes the owner's default title and thumbnail when they name a candidate (AC26)", async () => {
    const dataDir = tmp();
    const probe = await context({ card: "listing", dataDir });
    const meta = json<Candidates>(probe.ctx.inputs["meta.candidates"]!.path);
    const thumbs = json<Candidates>(probe.ctx.inputs["thumb.candidates"]!.path);
    const title = meta.slots[0]!.candidates.at(-1)!;
    const thumb = thumbs.slots[0]!.candidates[1]!;
    const od = (slot: string, value: string) => ({ slot, value, source: "selection", source_video_id: "vid_01JW0B00000000000000000001", rationale: "selection approved with apr_1", at: "2026-11-01T00:00:00.000Z" });
    const h = await context({ card: "listing", dataDir, ownerDefaults: { "meta.title": od("meta.title", title.candidate_id), "thumbnail.pick": od("thumbnail.pick", thumb.candidate_id) } as never });
    const out = await runner.run(h.ctx);
    const file = readOutput<YtListingFile>(h.ctx.dataDir, out, "yt.listing");
    expect(file.digest_input.title).toBe(title.label);
    expect(file.thumbnails[0]).toMatchObject({ slot: "a", sha256: thumb.preview.sha256 });
    expect(out.defaults_taken).toEqual([
      { key: "meta.title", value: title.candidate_id, reason: "owner default (selection): selection approved with apr_1" },
      { key: "thumbnail.pick", value: thumb.candidate_id, reason: "owner default (selection): selection approved with apr_1" },
    ]);
    const stale = await context({ card: "listing", dataDir: tmp(), ownerDefaults: { "meta.title": od("meta.title", "t_gone") } as never });
    const staleOut = await runner.run(stale.ctx);
    expect(staleOut.defaults_taken[0]).toMatchObject({ key: "meta.title", reason: "no meta.title selection; metadata default title" });
  });

  it("refuses an excluded title or primary thumbnail before any write", async () => {
    for (const slot of ["meta.title", "thumbnail.pick"]) {
      const h = await context({ card: "listing", dataDir: tmp(), selections: [{ slot, value: null } as never] });
      await expect(runner.run(h.ctx)).rejects.toThrow(/cannot be excluded/);
      expect(h.publishing!.writes).toEqual([]);
    }
  });

  it("machine checks read the listing back and fail when YouTube differs", async () => {
    const h = await context({ card: "listing", dataDir: tmp() });
    const out = await runner.run(h.ctx);
    const file = readOutput<YtListingFile>(h.ctx.dataDir, out, "yt.listing");
    await h.publishing!.youtube.updateListing(file.youtube_video_id, { title: "edited in Studio", description: "x", tags: [], localizations: {} });
    expect(failing(await checks(runner, h, out)).sort()).toEqual(["listing.description", "listing.localizations", "listing.tags", "listing.title"].filter((id) => id !== "listing.localizations" || file.digest_input.localizations.length > 0).sort());
  });

  it("machine checks accept tags that YouTube reads back sorted", async () => {
    const h = await context({ card: "listing", dataDir: tmp() });
    const out = await runner.run(h.ctx);
    const file = readOutput<YtListingFile>(h.ctx.dataDir, out, "yt.listing");
    const d = file.digest_input;
    expect(d.tags.length).toBeGreaterThan(1);
    const localizations = Object.fromEntries(d.localizations.map((l) => [l.lang, { title: l.title, description: l.description }]));
    await h.publishing!.youtube.updateListing(file.youtube_video_id, { title: d.title, description: d.description, tags: [...d.tags].reverse(), localizations });
    expect(failing(await checks(runner, h, out))).not.toContain("listing.tags");
  });

  it("imports only contracts and the WS5b kit (C8: writes go through PublishingPort)", () => {
    expectCardImports(import.meta.url);
  });
});
