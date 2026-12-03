// shorts (C11, WS4b). Cuts Settings.shorts_count clip windows (default 3) out of video.final, uploads each privately
// through ctx.publishing only (C8; never youtube/write) and writes:
//   shorts.windows  shorts-windows/1 (contracts bundle): ranges of video.final with the input
//                   sha256 they were chosen from
//   shorts.files    shorts-files/1 (change 006): the rendered file per window
//   yt.shorts_ids   yt-shorts-ids/1 (contracts bundle): the private upload per window
//   shorts.meta     shorts-meta/1 (change 006): title, description and tags per window
// Windows, files and ids depend only on video.final, edl.base and edl.captions (C11 depends_on): by default the top
// edl.base shorts candidates by score, reused unchanged while those three inputs are unchanged (window reuse), and
// chosen by the worker only on a re-order of shorts (the owner's note). One work call writes the metadata; a
// metadata-only change keeps every file and id and updates the listing (videos.update, no videos.insert).
// A short whose file changed replaces the earlier upload: deleteVideo needs ctx.confirmation (an accepted
// delete_reupload, change 003); without one the card fails before any upload. The sx- marker tag is added by the
// PublishingPort (C5); cards pass an empty marker.
// Audio: video.final already carries the mastered audio, burned captions and overlays, so a window is cut from it
// with no captions or overlays added; audio-process cuts the window's audio so the C9 render (which plays the
// master from 0) stays in sync. Shorts preserve the entire edited picture on a blurred-fill 9:16 canvas.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { CandidatesFile, CardRunner, EdlBase, EdlCaptions, EdlResolved, PublishingPort, ShortsFilesFile, ShortsMetaFile, YouTubeVideoId, YtVideoIdFile } from "@studio/contracts";
import { CardRun, dataBlock, editedDuration, fileMatches, inputJson, machineChecks, outputJson, row, toEdited, type JsonSchema } from "../captions/kit.ts";
import type { ShortsWindowsFile as ShortsWindows, YtShortsIdsFile as ShortsIds } from "@studio/contracts";

type ShortsWindow = ShortsWindows["windows"][number];

const WINDOWS_FILE = "shorts-windows.json";
const FILES_FILE = "shorts-files.json";
const IDS_FILE = "yt-shorts-ids.json";
const META_FILE = "shorts-meta.json";
/** YouTube Shorts are at most 3 minutes; shorter than 5 s is not a clip. */
export const SHORT_MIN_MS = 5_000;
export const SHORT_MAX_MS = 180_000;
const MAX_TAGS = 15;
const SHORTS_TAG = "#Shorts";
const MARKER_TAG = /^sx-/;

/** Output schema of the work call (OpenAI strict mode, C3). */
export const SHORTS_WORK_SCHEMA: JsonSchema = {
  title: "ShortsWork",
  type: "object",
  additionalProperties: false,
  required: ["shorts"],
  properties: {
    shorts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["window_id", "start_ms", "end_ms", "title", "description", "tags"],
        properties: {
          window_id: { type: ["string", "null"], description: "A given window id; null only for a new window on a re-order." },
          start_ms: { type: "integer", description: "Start on the edited timeline (used only for a new window)." },
          end_ms: { type: "integer", description: "End on the edited timeline (used only for a new window)." },
          title: { type: "string", description: "At most 100 characters, in the video's language." },
          description: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

export interface ShortsWork {
  shorts: { window_id: string | null; start_ms: number; end_ms: number; title: string; description: string; tags: string[] }[];
}

function port(p: PublishingPort | undefined): PublishingPort {
  if (!p) throw new Error("shorts: CardContext.publishing is required");
  return p;
}

const isLufs = (v: unknown): v is number => typeof v === "number" && v <= -5 && v >= -30;

/**
 * The top `count` edl.base shorts candidates by score, mapped onto the edited timeline (video.final), in time order.
 * A candidate that overlaps one already taken on the edited timeline is skipped (two shorts never share footage).
 * Fewer than `count` when edl.base has fewer usable candidates (a short recording cannot give Settings.shorts_count).
 */
export function scoredWindows(base: EdlBase, count: number): ShortsWindow[] {
  const out: ShortsWindow[] = [];
  for (const w of [...base.shorts].sort((a, b) => b.score - a.score || a.src_in_ms - b.src_in_ms)) {
    if (out.length >= count) break;
    const at = toEdited(base, w.src_in_ms, w.src_out_ms);
    if (!at || at.end_ms - at.start_ms < SHORT_MIN_MS) continue;
    const window: ShortsWindow = { id: w.id, start_ms: at.start_ms, end_ms: Math.min(at.end_ms, at.start_ms + SHORT_MAX_MS), hook: w.hook, score: w.score, origin: "edl.base" };
    if (out.some((c) => window.start_ms < c.end_ms && c.start_ms < window.end_ms)) continue;
    out.push(window);
  }
  return out.sort((a, b) => a.start_ms - b.start_ms);
}

/** How many windows a run makes: Settings.shorts_count, or every usable edl.base candidate when there are fewer. */
export const windowTarget = (base: EdlBase, count: number): number => Math.min(count, scoredWindows(base, base.shorts.length).length);

/** Title, description and tags for YouTube: trimmed to the API limits, #Shorts in the description, no marker tags. */
export function cleanMeta(m: { title: string; description: string; tags: string[] }, fallbackTitle: string, baseTags: string[]): { title: string; description: string; tags: string[] } {
  const title = ([...m.title.trim()].slice(0, 100).join("") || [...fallbackTitle].slice(0, 100).join("")).trim() || "Short";
  const desc = m.description.trim();
  const description = [...(desc.includes(SHORTS_TAG) ? desc : `${desc}${desc ? "\n\n" : ""}${SHORTS_TAG}`)].slice(0, 5000).join("");
  const tags: string[] = [];
  for (const t of [...m.tags, ...baseTags, "shorts"]) {
    const tag = t.trim().replace(/^#/, "");
    if (tag && !MARKER_TAG.test(tag) && !tags.some((x) => x.toLowerCase() === tag.toLowerCase()) && tags.length < MAX_TAGS) tags.push(tag);
  }
  return { title, description, tags };
}

const sameMeta = (a: { title: string; description: string; tags: string[] } | undefined, b: { title: string; description: string; tags: string[] }): boolean =>
  !!a && a.title === b.title && a.description === b.description && JSON.stringify(a.tags) === JSON.stringify(b.tags);

async function priorJson<T>(s: CardRun, file: string): Promise<T | null> {
  const path = s.abs(s.rel(file));
  return existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as T) : null;
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const publishing = port(ctx.publishing);
    const base = await s.inputJson<EdlBase>("edl.base");
    const captions = await s.inputJson<EdlCaptions>("edl.captions");
    const meta = await s.inputJson<CandidatesFile>("meta.candidates");
    const longVideo = await s.inputJson<YtVideoIdFile>("yt.video_id");
    const video = s.input("video.final");
    if (longVideo.final_video.sha256 !== video.sha256) throw new Error("shorts: yt.video_id names another final video than video.final");
    const total = editedDuration(base);
    const count = ctx.settings.shorts_count;
    const inputs = { video_final: video.sha256, edl_base: s.input("edl.base").sha256, edl_captions: s.input("edl.captions").sha256 };
    const reorder = ctx.reorder !== null;

    // Windows: reuse while the inputs they depend on are unchanged and the owner did not re-order shorts.
    const priorWindows = await priorJson<ShortsWindows>(s, WINDOWS_FILE);
    const reuse = !reorder && priorWindows !== null && JSON.stringify(priorWindows.inputs) === JSON.stringify(inputs) && priorWindows.windows.length === windowTarget(base, count);
    let windows = reuse ? priorWindows.windows : scoredWindows(base, count);

    const payload = (meta.payload ?? {}) as { tags?: unknown; description?: unknown };
    const baseTags = Array.isArray(payload.tags) ? payload.tags.filter((t): t is string => typeof t === "string") : [];
    const cuesIn = (w: { start_ms: number; end_ms: number }) => captions.cues.filter((c) => c.start_ms < w.end_ms && c.end_ms > w.start_ms).map((c) => c.text).join(" ");
    const titles = meta.slots.find((sl) => sl.slot === "meta.title")?.candidates.map((c) => c.label) ?? [];
    const work = await s.work<ShortsWork>(
      [
        reorder
          ? `The owner re-ordered the shorts. Choose ${count} windows that follow the note: reuse a candidate by its window_id, or set window_id null with start_ms/end_ms on the edited timeline (${SHORT_MIN_MS}-${SHORT_MAX_MS} ms long, inside 0-${total} ms). Write the title, description and tags of each.`
          : `Write the YouTube Shorts title, description and tags for each of these ${windows.length} windows; return them in the same order with their window_id (start_ms and end_ms are ignored).`,
        `Write in the video's language (${captions.language}). Titles at most 100 characters and different from each other.`,
        dataBlock("windows", (reorder ? scoredWindows(base, base.shorts.length) : windows).map((w) => ({ window_id: w.id, start_ms: w.start_ms, end_ms: w.end_ms, hook: w.hook, text: cuesIn(w) }))),
        dataBlock("long video metadata", { titles, description: typeof payload.description === "string" ? payload.description : "", tags: baseTags }),
        reorder ? dataBlock("edited-timeline captions", captions.cues.map((c) => ({ start_ms: c.start_ms, end_ms: c.end_ms, text: c.text }))) : "",
      ].join("\n"),
      SHORTS_WORK_SCHEMA,
    );

    if (reorder) {
      const candidates = scoredWindows(base, base.shorts.length);
      let next = Math.max(0, ...base.shorts.map((w) => Number(w.id.slice(3))), ...(priorWindows?.windows ?? []).map((w) => Number(w.id.slice(3)))) + 1;
      const chosen: ShortsWindow[] = [];
      for (const a of work.shorts) {
        if (chosen.length >= count) break;
        let w: ShortsWindow | undefined;
        if (a.window_id !== null) w = candidates.find((c) => c.id === a.window_id);
        else if (a.start_ms >= 0 && a.end_ms <= total && a.end_ms - a.start_ms >= SHORT_MIN_MS && a.end_ms - a.start_ms <= SHORT_MAX_MS) {
          w = { id: `sw_${next++}`, start_ms: a.start_ms, end_ms: a.end_ms, hook: a.title, score: null, origin: "reorder" };
          a.window_id = w.id;
        }
        if (w && !chosen.some((c) => c.id === w.id || (w.start_ms < c.end_ms && c.start_ms < w.end_ms))) chosen.push(w);
      }
      const filled = candidates.filter((c) => !chosen.some((x) => x.id === c.id || (c.start_ms < x.end_ms && x.start_ms < c.end_ms))).slice(0, count - chosen.length);
      if (filled.length > 0) s.noteDefault("shorts.windows", filled.map((w) => w.id), `the worker chose ${chosen.length} usable windows of ${count}; filled with the top edl.base candidates by score`);
      windows = [...chosen, ...filled].sort((a, b) => a.start_ms - b.start_ms);
    }
    if (windows.length === 0) throw new Error("shorts: no usable window (edl.base has no shorts candidate of at least 5 s on the edited timeline)");
    await s.emitJson("shorts.windows", WINDOWS_FILE, { schema: "shorts-windows/1", inputs, windows } satisfies ShortsWindows);

    // Files: one cut of video.final per window, its audio cut by audio-process so it plays in sync.
    const lufs = s.takeDefault("shorts.loudness_lufs", -14, "no owner default; -14 LUFS integrated, the YouTube playback reference, as for the long video", isLufs);
    const files: ShortsFilesFile["files"] = [];
    for (const w of windows) {
      const duration = w.end_ms - w.start_ms;
      const windowBase: EdlBase = {
        schema: "edl-base/1",
        source: { sha256: video.sha256, duration_ms: longVideo.final_video.duration_ms },
        segments: [{ id: "seg_1", src_in_ms: w.start_ms, src_out_ms: w.end_ms }],
        removed: [],
        covers: [],
        cold_open: null,
        shorts: [],
      };
      const baseRef = await s.writeJson(s.rel(`windows/${w.id}/edl-base.json`), windowBase);
      const audio = await s.tool("audio-process", `windows/${w.id}/audio`, {
        schema: "tool.audio-process.in/1",
        source: video.path,
        edl_base: s.abs(baseRef.path),
        target_lufs: lufs,
        true_peak_dbtp: -1,
        denoise: "off",
        ducking: [],
        output: `short-${w.id}.wav`,
      });
      const windowEdl: EdlResolved = {
        schema: "edl-resolved/1",
        fragments: { edl_base: baseRef.sha256, edl_audio: video.sha256, audio_master: audio.master.sha256, edl_captions: inputs.edl_captions, edl_overlays: video.sha256 },
        selections: [],
        duration_ms: duration,
        segments: [{ id: "seg_1", src_in_ms: w.start_ms, src_out_ms: w.end_ms }],
        cold_open: null,
        audio: { master: audio.master, ducking: [], bgm: null },
        captions: { style: captions.styles.find((st) => st.id === captions.default_style) ?? captions.styles[0], cues: [] },
        overlays: [],
      };
      const edlRef = await s.writeJson(s.rel(`windows/${w.id}/edl-resolved.json`), windowEdl);
      const rendered = await s.tool("render", `windows/${w.id}/render`, { schema: "tool.render.in/1", source: video.path, edl_resolved: s.abs(edlRef.path), mode: "final", frame: "vertical", output: `short-${w.id}.mp4` });
      files.push({ window_id: w.id, file: s.refOf(rendered.video) });
    }
    await s.emitJson("shorts.files", FILES_FILE, { schema: "shorts-files/1", files } satisfies ShortsFilesFile);

    // Metadata per window, in window order.
    const shortsMeta: ShortsMetaFile = {
      schema: "shorts-meta/1",
      shorts: windows.map((w, i) => {
        const a = work.shorts.find((x) => x.window_id === w.id) ?? (reorder ? undefined : work.shorts[i]);
        return { window_id: w.id, ...cleanMeta(a ?? { title: w.hook, description: "", tags: [] }, w.hook, baseTags) };
      }),
    };

    // Uploads: unchanged file -> keep the id (and update the listing if its metadata changed); changed or dropped ->
    // delete with the confirmation token, then upload again.
    const priorIds = await priorJson<ShortsIds>(s, IDS_FILE);
    const priorMeta = await priorJson<ShortsMetaFile>(s, META_FILE);
    const replaced = (priorIds?.shorts ?? []).filter((p) => !files.some((f) => f.file.sha256 === p.file_sha256));
    if (replaced.length > 0 && !ctx.confirmation) {
      throw new Error(`shorts: ${replaced.length} uploaded short(s) (${replaced.map((p) => p.window_id).join(", ")}) would be replaced; that needs an accepted delete_reupload confirmation (ctx.confirmation)`);
    }
    for (const p of replaced) await publishing.write.deleteVideo(p.youtube_video_id, ctx.confirmation!);
    const ids: ShortsIds["shorts"] = [];
    for (const [i, f] of files.entries()) {
      const m = shortsMeta.shorts[i]!;
      const kept = priorIds?.shorts.find((p) => p.file_sha256 === f.file.sha256);
      let id: YouTubeVideoId;
      if (kept) {
        id = kept.youtube_video_id;
        const before = priorMeta?.shorts.find((x) => x.window_id === kept.window_id);
        if (!sameMeta(before, m)) await publishing.write.updateListing(id, { title: m.title, description: m.description, tags: m.tags, localizations: {} });
      } else {
        id = await publishing.write.insertVideoPrivate(
          s.abs(f.file.path),
          { title: m.title, description: m.description, tags: m.tags, categoryId: "22", defaultLanguage: captions.language, madeForKids: false },
          "",
          { resumableUri: null, onSession: async () => {} },
        );
      }
      ids.push({ window_id: f.window_id, youtube_video_id: id, file_sha256: f.file.sha256 });
    }
    await s.emitJson("yt.shorts_ids", IDS_FILE, { schema: "yt-shorts-ids/1", shorts: ids } satisfies ShortsIds);
    await s.emitJson("shorts.meta", META_FILE, shortsMeta);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return machineChecks(ctx, out, async () => {
      const windows = await outputJson<ShortsWindows>(ctx, out, "shorts.windows");
      const files = await outputJson<ShortsFilesFile>(ctx, out, "shorts.files");
      const ids = await outputJson<ShortsIds>(ctx, out, "yt.shorts_ids");
      const meta = await outputJson<ShortsMetaFile>(ctx, out, "shorts.meta");
      const base = await inputJson<EdlBase>(ctx, "edl.base");
      const total = editedDuration(base);
      const wids = windows.windows.map((w) => w.id).join();
      const videos = await port(ctx.publishing).read.getVideos(ids.shorts.map((x) => x.youtube_video_id));
      const fileOk = await Promise.all(files.files.map((f) => fileMatches(ctx, f.file)));
      const checks = new CardRun(ctx);
      const sizes = await Promise.all(files.files.map((f) => checks.tool("probe", `checks/${f.window_id}/probe`, { schema: "tool.probe.in/1", source: checks.abs(f.file.path) })));
      const timing = windows.windows.every((w, i) => w.start_ms >= 0 && w.end_ms <= total && w.end_ms - w.start_ms >= SHORT_MIN_MS && w.end_ms - w.start_ms <= SHORT_MAX_MS && (i === 0 || windows.windows[i - 1]!.end_ms <= w.start_ms));
      const count = ctx.settings.shorts_count;
      const target = windowTarget(base, count);
      // A re-order may add windows the worker chose outside edl.base, up to Settings.shorts_count.
      const countOk = windows.windows.length === count || windows.windows.length === target || (ctx.reorder !== null && windows.windows.length >= target && windows.windows.length <= count);
      return [
        row("shorts.vertical", sizes.length > 0 && sizes.every((p) => p.video !== null && p.video.height > p.video.width), "major", sizes.map((p) => p.video ? `${p.video.width}x${p.video.height}` : "no video").join(", "), "shorts-files#/files"),
        row("shorts.count", windows.windows.length > 0 && countOk, windows.windows.length > 0 ? "major" : "blocker", `${windows.windows.length} windows, Settings.shorts_count ${count}, ${target} usable edl.base candidate(s) up to that count`, "shorts-windows#/windows"),
        row("shorts.timing", timing, "blocker", `windows ordered, non-overlapping, ${SHORT_MIN_MS / 1000}-${SHORT_MAX_MS / 1000} s, inside the ${total} ms final video`, "shorts-windows#/windows"),
        row("shorts.files", files.files.map((f) => f.window_id).join() === wids && fileOk.every(Boolean), "blocker", `${fileOk.filter(Boolean).length} of ${windows.windows.length} window files present`, "shorts-files#/files"),
        row("shorts.joined", meta.shorts.map((m) => m.window_id).join() === wids && ids.shorts.map((x) => x.window_id).join() === wids && ids.shorts.every((x, i) => x.file_sha256 === files.files[i]?.file.sha256), "blocker", "shorts.meta, shorts.files and yt.shorts_ids list the same windows in order", "shorts-meta#/shorts"),
        row("shorts.private", videos.length === ids.shorts.length && videos.every((v) => v.privacyStatus === "private"), "blocker", `${videos.filter((v) => v.privacyStatus === "private").length} of ${ids.shorts.length} shorts read back private`, "yt-shorts-ids#/shorts"),
        row("shorts.meta", meta.shorts.every((m) => m.title.length > 0 && m.description.includes(SHORTS_TAG) && !m.tags.some((t) => MARKER_TAG.test(t))) && new Set(meta.shorts.map((m) => m.title)).size === meta.shorts.length, "major", "distinct titles, #Shorts in every description, no sx- marker in the tags", "shorts-meta#/shorts"),
      ];
    });
  },
};

export default runner;
