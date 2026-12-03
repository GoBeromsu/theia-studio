import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cardSpec, rerunSet, strictModeViolations } from "@studio/contracts";
import type { CardContext, EdlBase, ShortsFilesFile, ShortsMetaFile } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { createCardContext, fixtureMediaTools, validatorFor } from "@studio/workers-fake";
import { readOutput, runCard, tempDirs } from "@studio/workers-fake/testkit";
import { schemaErrors } from "../captions/kit.ts";
import { ScriptedWorker, readJson } from "../captions/test-kit.ts";
import runner, { SHORTS_WORK_SCHEMA, cleanMeta, scoredWindows, windowTarget, type ShortsWork } from "./run.ts";
import type { YtShortsIdsFile as ShortsIds, ShortsWindowsFile as ShortsWindows } from "@studio/contracts";

const bundle = readJson<{ $defs: Record<string, unknown> }>(fileURLToPath(new URL("../../contracts/gen/bundle.schema.json", import.meta.url)));
const WINDOWS_SCHEMA = { ...(bundle.$defs.ShortsWindowsFile as object), $defs: bundle.$defs };
const IDS_SCHEMA = { ...(bundle.$defs.YtShortsIdsFile as object), $defs: bundle.$defs };

const meta = (suffix = ""): ShortsWork => ({
  shorts: ["sw_1", "sw_2", "sw_3"].map((id, i) => ({
    window_id: id,
    start_ms: 0,
    end_ms: 0,
    title: `Short ${i + 1}: one recording, one loop${suffix}`,
    description: `Clip ${i + 1} of the studio loop.`,
    tags: ["agent studio", "sx-should-be-dropped", "#editing"],
  })),
});

const tmp = tempDirs();
const SETTINGS = { transcribe_language: "ko", shorts_count: 3, wrapup_note_path: null } as const;

async function harness(dataDir: string, answers: (prompt: string, i: number) => ShortsWork = () => meta(), settings: CardContext["settings"] = SETTINGS) {
  const adapter = new ScriptedWorker({ shorts: answers });
  const h = await createCardContext({ card: "shorts", dataDir, adapter, settings, tools: fixtureMediaTools() });
  return { ...h, adapter };
}

const writes = (h: { publishing: { writes: { method: string }[] } | undefined }) => h.publishing!.writes.map((w) => w.method);

async function confirm(ctx: CardContext) {
  const id = await ctx.publishing!.requestConfirmation(ctx.videoId, "delete_reupload", { summary: "Replace shorts", long_video: false, shorts: [] });
  const token = await ctx.publishing!.awaitConfirmation(id);
  if (token === "declined") throw new Error("declined");
  return token;
}

describe("shorts card (WS4b)", () => {
  it("rejects landscape and square shorts based on probed files", async () => {
    for (const height of [360, 640]) {
      const { ctx, out } = await runCard(runner, { card: "shorts", dataDir: tmp(), adapter: new ScriptedWorker({ shorts: () => meta() }), settings: SETTINGS, tools: fixtureMediaTools() });
      const files = readOutput<ShortsFilesFile>(ctx.dataDir, out, "shorts.files");
      for (const f of files.files) {
        const path = join(ctx.dataDir, f.file.path);
        writeFileSync(path, canonicalJson({ ...JSON.parse(readFileSync(path, "utf8")), width: 640, height }));
      }
      expect((await runner.machineChecks(ctx, out)).find((r) => r.id === "shorts.vertical")).toMatchObject({ pass: false, severity: "major" });
    }
  });

  it("returns card-output/1 with the four C11 roles as schema-valid canonical files and passing machine checks", async () => {
    const { ctx, out } = await runCard(runner, { card: "shorts", dataDir: tmp(), adapter: new ScriptedWorker({ shorts: () => meta() }), settings: SETTINGS, tools: fixtureMediaTools() });
    const vOut = validatorFor("CardOutput");
    expect(vOut(out), JSON.stringify(vOut.errors)).toBe(true);
    expect(out.outputs.map((o) => o.role)).toEqual(cardSpec("shorts").outputs.map((o) => o.role));
    for (const o of out.outputs) {
      const text = readFileSync(join(ctx.dataDir, o.path), "utf8");
      expect(text).toBe(canonicalJson(JSON.parse(text)));
    }
    expect(schemaErrors(WINDOWS_SCHEMA, readOutput(ctx.dataDir, out, "shorts.windows"))).toBeNull();
    expect(schemaErrors(IDS_SCHEMA, readOutput(ctx.dataDir, out, "yt.shorts_ids"))).toBeNull();
    const vF = validatorFor("ShortsFilesFile");
    expect(vF(readOutput(ctx.dataDir, out, "shorts.files")), JSON.stringify(vF.errors)).toBe(true);
    const vM = validatorFor("ShortsMetaFile");
    expect(vM(readOutput(ctx.dataDir, out, "shorts.meta")), JSON.stringify(vM.errors)).toBe(true);
    const rows = await runner.machineChecks(ctx, out);
    expect(rows.find((r) => r.id === "shorts.vertical")).toMatchObject({ pass: true, severity: "major", detail: "1080x1920, 1080x1920, 1080x1920" });
    expect(rows.filter((r) => !r.pass), JSON.stringify(rows)).toEqual([]);
  });

  it("makes 3 windows by default, cut from video.final on the edited timeline, with one private upload per short through the fake port only", async () => {
    const h = await harness(tmp());
    const out = await runner.run(h.ctx);
    const windows = readOutput<ShortsWindows>(h.ctx.dataDir, out, "shorts.windows");
    expect(SETTINGS.shorts_count).toBe(3);
    // edl.base sw_1 1050-21950 ms of the source is 0-17957 ms of the edited video (two pauses and the filler removed).
    expect(windows.windows.map((w) => [w.id, w.start_ms, w.end_ms])).toEqual([
      ["sw_1", 0, 17957],
      ["sw_2", 17957, 31157],
      ["sw_3", 31157, 44357],
    ]);
    const ids = readOutput<ShortsIds>(h.ctx.dataDir, out, "yt.shorts_ids");
    expect(ids.shorts.map((x) => x.window_id)).toEqual(["sw_1", "sw_2", "sw_3"]);
    expect(writes(h)).toEqual(["insertVideoPrivate", "insertVideoPrivate", "insertVideoPrivate"]);
    const videos = await h.ctx.publishing!.read.getVideos(ids.shorts.map((x) => x.youtube_video_id));
    expect(videos.map((v) => v.privacyStatus)).toEqual(["private", "private", "private"]);
    const files = readOutput<ShortsFilesFile>(h.ctx.dataDir, out, "shorts.files");
    expect(ids.shorts.map((x) => x.file_sha256)).toEqual(files.files.map((f) => f.file.sha256));
  });

  it("cuts each window's audio with audio-process and renders without re-burning captions or overlays", async () => {
    const h = await harness(tmp());
    const out = await runner.run(h.ctx);
    const windows = readOutput<ShortsWindows>(h.ctx.dataDir, out, "shorts.windows");
    const w = windows.windows[1]!;
    const base = readJson<{ segments: { src_in_ms: number; src_out_ms: number }[] }>(join(h.ctx.dataDir, `cards/shorts/windows/${w.id}/edl-base.json`));
    expect(base.segments).toEqual([{ id: "seg_1", src_in_ms: w.start_ms, src_out_ms: w.end_ms }]);
    const resolved = readJson<{ captions: { cues: unknown[] }; overlays: unknown[]; duration_ms: number; audio: { master: { path: string } } }>(join(h.ctx.dataDir, `cards/shorts/windows/${w.id}/edl-resolved.json`));
    expect(resolved.captions.cues).toEqual([]);
    expect(resolved.overlays).toEqual([]);
    expect(resolved.duration_ms).toBe(w.end_ms - w.start_ms);
    expect(resolved.audio.master.path.endsWith(`windows/${w.id}/audio/short-${w.id}.wav`)).toBe(true);
  });

  it("makes one window per usable edl.base candidate when there are fewer than Settings.shorts_count, in time order", async () => {
    const h = await harness(tmp());
    const input = h.ctx.inputs["edl.base"]!;
    const base = readJson<EdlBase>(input.path);
    // Two candidates, the later one scored higher: the windows still go in time order.
    const two: EdlBase = { ...base, shorts: [base.shorts[0]!, { ...base.shorts[2]!, score: 99 }] };
    writeFileSync(input.path, canonicalJson(two));
    h.ctx.inputs["edl.base"] = { ...input, sha256: sha256Hex(canonicalJson(two)) };
    const out = await runner.run(h.ctx);
    expect(readOutput<ShortsWindows>(h.ctx.dataDir, out, "shorts.windows").windows.map((w) => w.id)).toEqual(["sw_1", "sw_3"]);
    const rows = await runner.machineChecks(h.ctx, out);
    expect(rows.filter((r) => !r.pass), JSON.stringify(rows)).toEqual([]);
    expect(rows.find((r) => r.id === "shorts.count")!.detail).toBe("2 windows, Settings.shorts_count 3, 2 usable edl.base candidate(s) up to that count");
  });

  it("skips a candidate that overlaps a better-scored one on the edited timeline, in the run and in the window count", async () => {
    const h = await harness(tmp());
    const input = h.ctx.inputs["edl.base"]!;
    const base = readJson<EdlBase>(input.path);
    // sw_9 covers the end of sw_1 and the start of sw_2 and scores highest: sw_1 and sw_2 overlap it and are skipped.
    const sw1 = base.shorts[0]!;
    const sw2 = base.shorts[1]!;
    const overlapping: EdlBase = { ...base, shorts: [...base.shorts, { ...sw1, id: "sw_9", src_in_ms: sw1.src_out_ms - 6000, src_out_ms: sw2.src_in_ms + 6000, score: 99 }] };
    const picked = scoredWindows(overlapping, overlapping.shorts.length);
    expect(picked.map((w) => w.id)).toEqual(["sw_9", "sw_3"]);
    for (const [i, a] of picked.entries()) for (const b of picked.slice(i + 1)) expect(a.end_ms <= b.start_ms || b.end_ms <= a.start_ms, `${a.id} overlaps ${b.id}`).toBe(true);
    expect(windowTarget(overlapping, 3)).toBe(2);
    writeFileSync(input.path, canonicalJson(overlapping));
    h.ctx.inputs["edl.base"] = { ...input, sha256: sha256Hex(canonicalJson(overlapping)) };
    const out = await runner.run(h.ctx);
    expect(readOutput<ShortsWindows>(h.ctx.dataDir, out, "shorts.windows").windows.map((w) => w.id)).toEqual(["sw_9", "sw_3"]);
    const rows = await runner.machineChecks(h.ctx, out);
    expect(rows.filter((r) => !r.pass), JSON.stringify(rows)).toEqual([]);
  });

  it("uses Settings.shorts_count, not a default (AC6), and records the defaults it takes", async () => {
    const h = await harness(tmp(), () => meta(), { transcribe_language: "ko", shorts_count: 1, wrapup_note_path: null });
    const out = await runner.run(h.ctx);
    expect(readOutput<ShortsFilesFile>(h.ctx.dataDir, out, "shorts.files").files.map((f) => f.window_id)).toEqual(["sw_1"]);
    expect(readOutput<ShortsMetaFile>(h.ctx.dataDir, out, "shorts.meta").shorts.map((m) => m.window_id)).toEqual(["sw_1"]);
    expect(out.defaults_taken.map((d) => d.key)).toEqual(["shorts.loudness_lufs"]);
    expect(out.defaults_taken[0]!.reason).toMatch(/^no owner default; /);
  });

  it("writes title, description and tags per short: #Shorts added, the sx- marker and duplicates dropped", async () => {
    const h = await harness(tmp());
    const out = await runner.run(h.ctx);
    const m = readOutput<ShortsMetaFile>(h.ctx.dataDir, out, "shorts.meta").shorts[0]!;
    expect(m.title).toBe("Short 1: one recording, one loop");
    expect(m.description).toBe("Clip 1 of the studio loop.\n\n#Shorts");
    expect(m.tags).toEqual(["agent studio", "editing", "youtube agent studio", "video editing", "automation", "captions", "behind the scenes", "shorts"]);
    expect(cleanMeta({ title: "x".repeat(130), description: "#Shorts now", tags: [] }, "", []).title).toHaveLength(100);
  });

  it("makes one strict-mode work call (AC5: verification is the engine's, with another adapter)", async () => {
    expect(strictModeViolations(SHORTS_WORK_SCHEMA)).toEqual([]);
    expect(strictModeViolations(WINDOWS_SCHEMA)).toEqual([]);
    expect(strictModeViolations(IDS_SCHEMA)).toEqual([]);
    const h = await harness(tmp());
    const out = await runner.run(h.ctx);
    expect(h.adapter.calls).toEqual([expect.objectContaining({ card: "shorts", kind: "work" })]);
    expect(out.usage.calls).toBe(cardSpec("shorts").work_calls);
    expect(cardSpec("shorts").verification).toMatchObject({ machine: true, llm: true });
    expect(out.checks.verdict).toBe("cards/shorts/verdict.json");
  });

  it("a metadata-only change keeps every file and id and only updates the listings (no videos.insert)", async () => {
    const dataDir = tmp();
    const h = await harness(dataDir, (_p, i) => meta(i === 0 ? "" : " (v2)"));
    const first = await runner.run(h.ctx);
    const second = await runner.run(h.ctx);
    expect(writes(h)).toEqual(["insertVideoPrivate", "insertVideoPrivate", "insertVideoPrivate", "updateListing", "updateListing", "updateListing"]);
    for (const role of ["shorts.windows", "shorts.files", "yt.shorts_ids"]) expect(second.outputs.find((o) => o.role === role)).toEqual(first.outputs.find((o) => o.role === role));
    expect(second.outputs.find((o) => o.role === "shorts.meta")).not.toEqual(first.outputs.find((o) => o.role === "shorts.meta"));
    const third = await runner.run(h.ctx);
    expect(writes(h)).toHaveLength(6);
    expect(third.outputs).toEqual(second.outputs);
    // C11: the re-run table sends a metadata change to shorts too.
    expect(rerunSet({ kind: "reorder", card: "metadata" }).cards).toContain("shorts");
  });

  it("does not upload a changed short without a confirmation; with one it deletes the old upload first", async () => {
    const h = await harness(tmp());
    await runner.run(h.ctx);
    const path = join(h.ctx.dataDir, "replacement.mp4");
    writeFileSync(path, "changed final");
    const longVideo = readJson<{ final_video: { sha256: string } }>(h.ctx.inputs["yt.video_id"]!.path);
    const ytPath = join(h.ctx.dataDir, "yt-video-id.changed.json");
    writeFileSync(ytPath, canonicalJson({ ...longVideo, final_video: { ...longVideo.final_video, path: "replacement.mp4", sha256: sha256Hex("changed final") } }));
    h.ctx.inputs["video.final"] = { path, sha256: sha256Hex("changed final") };
    h.ctx.inputs["yt.video_id"] = { path: ytPath, sha256: sha256Hex(readFileSync(ytPath)) };
    await expect(runner.run(h.ctx)).rejects.toThrow(/needs an accepted delete_reupload confirmation/);
    expect(writes(h)).toEqual(["insertVideoPrivate", "insertVideoPrivate", "insertVideoPrivate"]);
    h.ctx.confirmation = await confirm(h.ctx);
    await runner.run(h.ctx);
    expect(writes(h).slice(3)).toEqual(["deleteVideo", "deleteVideo", "deleteVideo", "insertVideoPrivate", "insertVideoPrivate", "insertVideoPrivate"]);
  });

  it("a shorts re-order lets the worker choose windows by the owner's note; only changed shorts are replaced", async () => {
    const dataDir = tmp();
    const answers = (_p: string, i: number): ShortsWork =>
      i === 0
        ? meta()
        : {
            shorts: [
              { window_id: "sw_1", start_ms: 0, end_ms: 0, title: "Keep the opener", description: "", tags: [] },
              { window_id: null, start_ms: 42407, end_ms: 47537, title: "The approval moment", description: "", tags: [] },
              { window_id: "sw_2", start_ms: 0, end_ms: 0, title: "Motion lands", description: "", tags: [] },
            ],
          };
    const h = await harness(dataDir, answers);
    await runner.run(h.ctx);
    h.ctx.reorder = { note: "Swap the last short for the approval part", segments: null };
    h.ctx.confirmation = await confirm(h.ctx);
    const out = await runner.run(h.ctx);
    const windows = readOutput<ShortsWindows>(dataDir, out, "shorts.windows");
    expect(windows.windows.map((w) => [w.id, w.origin])).toEqual([
      ["sw_1", "edl.base"],
      ["sw_2", "edl.base"],
      ["sw_4", "reorder"],
    ]);
    expect(writes(h).slice(3)).toEqual(["deleteVideo", "updateListing", "updateListing", "insertVideoPrivate"]);
    expect(h.adapter.prompts[1]).toContain("Owner re-order note (follow it): Swap the last short");
    expect((await runner.machineChecks(h.ctx, out)).filter((r) => !r.pass)).toEqual([]);
    expect(rerunSet({ kind: "reorder", card: "shorts" }).cards).toEqual(["shorts", "publish", "wrapup"]);
  });

  it("fails closed without a PublishingPort and on a worker answer outside the schema", async () => {
    const h = await harness(tmp());
    await expect(runner.run({ ...h.ctx, publishing: undefined })).rejects.toThrow(/publishing is required/);
    const bad = await harness(tmp(), () => ({ shorts: [{ window_id: "sw_1", title: "t" }] }) as unknown as ShortsWork);
    await expect(runner.run(bad.ctx)).rejects.toThrow(/does not match the outputSchema/);
    expect(writes(bad)).toEqual([]);
  });

  it("machine checks catch a short that is no longer private", async () => {
    const h = await harness(tmp());
    const out = await runner.run(h.ctx);
    const ids = readOutput<ShortsIds>(h.ctx.dataDir, out, "yt.shorts_ids");
    const port = { ...h.ctx.publishing!, read: { ...h.ctx.publishing!.read, getVideos: async (list: string[]) => (await h.ctx.publishing!.read.getVideos(list)).map((v, i) => (i === 0 ? { ...v, privacyStatus: "public" as const } : v)) } };
    const failed = (await runner.machineChecks({ ...h.ctx, publishing: port }, out)).filter((r) => !r.pass).map((r) => r.id);
    expect(failed).toEqual(["shorts.private"]);
    expect(ids.shorts).toHaveLength(3);
  });
});
