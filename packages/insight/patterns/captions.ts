// Reference-video captions (plan section 3 "다른 채널 자막", R7, R10): yt-dlp automatic captions only, never a
// video or audio file. The full track feeds the edit-style candidates; its first 60 s feed the hook patterns.
// Files live under `<data root>/insight/captions/` (the git-ignored media/ data root, settings.data_root):
//   <id>.<lang>.vtt   the raw WebVTT yt-dlp wrote
//   <id>.full.json    normalised segments of the whole track  (insight-captions/1)
//   <id>.hook.json    the segments that start in the first 60 s (insight-captions/1, window "hook")
// Caption text is data only: it is parsed into timed words and counted, never passed to a model or a tool.
import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const HOOK_WINDOW_MS = 60_000;
export const CAPTION_SCHEMA = "insight-captions/1";
/** A word without its own end time is assumed to last at most this long (rolling ASR captions). */
const WORD_MS = 500;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

export interface CaptionSegment {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface CaptionTrack {
  schema: typeof CAPTION_SCHEMA;
  youtube_video_id: string;
  language: string;
  source: "yt-dlp-auto" | "fixture";
  window: "full" | "hook";
  segments: CaptionSegment[];
}

export interface CaptionFiles {
  youtube_video_id: string;
  language: string;
  full: string;
  hook: string;
}

// ---------------------------------------------------------------------------------------------------------------
// WebVTT parsing

function ms(stamp: string): number {
  const parts = stamp.split(":");
  const sec = Number(parts.pop());
  const min = Number(parts.pop() ?? 0);
  const hour = Number(parts.pop() ?? 0);
  return Math.round(((hour * 60 + min) * 60 + sec) * 1000);
}

const CUE_TIMING = /^(\d{1,2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+((\d{1,2}:)?\d{2}:\d{2}\.\d{3})/;
const INLINE_STAMP = /<((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})>/g;

function clean(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses WebVTT into timed segments in time order. Two layouts:
 * - plain cues (one segment per cue, its own start and end);
 * - YouTube rolling ASR cues, where a line with inline `<hh:mm:ss.mmm>` stamps carries the new words (one segment
 *   per word, ending at the next word or after 500 ms) and the repeated previous line is dropped.
 */
export function parseVtt(vtt: string): CaptionSegment[] {
  const blocks = vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const out: CaptionSegment[] = [];
  let previousLines: string[] = [];
  let previousEnd = -1;
  for (const block of blocks) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => CUE_TIMING.test(l.trim()));
    if (at < 0) continue;
    const timing = lines[at]!.trim();
    const [startStamp, endPart] = timing.split("-->").map((s) => s.trim());
    const start = ms(startStamp!);
    const end = ms(endPart!.split(/\s+/)[0]!);
    const textLines = lines.slice(at + 1).filter((l) => clean(l).length > 0);
    const stamped = (l: string) => /<(?:\d{1,2}:)?\d{2}:\d{2}\.\d{3}>/.test(l);
    const rolling = textLines.some(stamped);
    for (const raw of textLines) {
      if (stamped(raw)) {
        // "w0<t1><c> w1</c><t2><c> w2</c>": w0 starts at the cue start, wN at its stamp.
        const pieces = raw.split(INLINE_STAMP);
        let t = start;
        for (let i = 0; i < pieces.length; i++) {
          if (i % 2 === 1) {
            t = ms(pieces[i]!);
            continue;
          }
          for (const word of clean(pieces[i]!).split(" ").filter(Boolean)) out.push({ start_ms: t, end_ms: t, text: word });
        }
        continue;
      }
      const text = clean(raw);
      // Rolling layout repeats the last line at the top of the next cue; drop that repeat.
      if ((rolling || start <= previousEnd + 50) && previousLines.includes(text)) continue;
      out.push({ start_ms: start, end_ms: Math.max(start, end), text });
    }
    if (textLines.length > 0) previousLines = textLines.map(clean);
    previousEnd = Math.max(previousEnd, end);
  }
  out.sort((a, b) => a.start_ms - b.start_ms);
  // Words from inline stamps end at the next segment's start (at most WORD_MS later).
  for (let i = 0; i < out.length; i++) {
    const seg = out[i]!;
    if (seg.end_ms > seg.start_ms) continue;
    const next = out[i + 1];
    seg.end_ms = next ? Math.min(seg.start_ms + WORD_MS, Math.max(seg.start_ms, next.start_ms)) : seg.start_ms + WORD_MS;
  }
  return out;
}

export function hookSegments(segments: CaptionSegment[]): CaptionSegment[] {
  return segments.filter((s) => s.start_ms < HOOK_WINDOW_MS).map((s) => ({ ...s, end_ms: Math.min(s.end_ms, HOOK_WINDOW_MS) }));
}

// ---------------------------------------------------------------------------------------------------------------
// Store

export function captionsDir(dataRoot: string): string {
  return join(dataRoot, "insight", "captions");
}

function assertVideoId(id: string): void {
  // The id becomes a file name and a yt-dlp argument: only real YouTube ids pass.
  if (!YOUTUBE_ID.test(id)) throw new Error(`not a YouTube video id: ${JSON.stringify(id)}`);
}

export function captionPaths(dataRoot: string, youtubeVideoId: string): { full: string; hook: string } {
  assertVideoId(youtubeVideoId);
  const dir = captionsDir(dataRoot);
  return { full: join(dir, `${youtubeVideoId}.full.json`), hook: join(dir, `${youtubeVideoId}.hook.json`) };
}

/** The stored track, or null when the video has no captions yet (or none exist: "자막 없음"). */
export async function readCaptions(dataRoot: string, youtubeVideoId: string, window: "full" | "hook"): Promise<CaptionTrack | null> {
  const path = captionPaths(dataRoot, youtubeVideoId)[window];
  try {
    const track = JSON.parse(await readFile(path, "utf8")) as CaptionTrack;
    return track.schema === CAPTION_SCHEMA && track.youtube_video_id === youtubeVideoId ? track : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Normalises a raw WebVTT file into the full and hook tracks next to it. */
export async function storeCaptions(dataRoot: string, youtubeVideoId: string, language: string, vtt: string, source: CaptionTrack["source"]): Promise<CaptionFiles> {
  const paths = captionPaths(dataRoot, youtubeVideoId);
  await mkdir(captionsDir(dataRoot), { recursive: true });
  const segments = parseVtt(vtt);
  const base = { schema: CAPTION_SCHEMA, youtube_video_id: youtubeVideoId, language, source } as const;
  await writeFile(join(captionsDir(dataRoot), `${youtubeVideoId}.${language}.vtt`), vtt);
  await writeFile(paths.full, `${JSON.stringify({ ...base, window: "full", segments } satisfies CaptionTrack, null, 1)}\n`);
  await writeFile(paths.hook, `${JSON.stringify({ ...base, window: "hook", segments: hookSegments(segments) } satisfies CaptionTrack, null, 1)}\n`);
  return { youtube_video_id: youtubeVideoId, language, ...paths };
}

// ---------------------------------------------------------------------------------------------------------------
// Sources

export interface DownloadedCaptions {
  language: string;
  vtt: string;
  source: CaptionTrack["source"];
}

/** Where raw captions come from. `null` = the video has no automatic captions in the wanted languages. */
export interface CaptionSource {
  download(youtubeVideoId: string, workDir: string): Promise<DownloadedCaptions | null>;
}

export type CommandRunner = (bin: string, args: string[]) => Promise<{ code: number; stderr: string }>;

const spawnRunner: CommandRunner = (bin, args) =>
  new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    child.on("error", (err) => resolve({ code: -1, stderr: String(err) }));
    child.on("close", (code) => resolve({ code: code ?? -1, stderr }));
  });

/**
 * yt-dlp arguments for automatic captions only: `--skip-download` (no video, no audio), `--write-auto-subs` without
 * uploaded subtitles, WebVTT only, the exact original-language codes (translations are `<to>-<from>` and do not
 * match), no playlist, no user config or cookies.
 */
export function ytDlpArgs(youtubeVideoId: string, outDir: string, languages: string[]): string[] {
  assertVideoId(youtubeVideoId);
  return [
    "--ignore-config",
    "--no-cookies",
    "--skip-download",
    "--write-auto-subs",
    "--no-write-subs",
    "--sub-langs",
    languages.join(","),
    "--sub-format",
    "vtt",
    "--no-playlist",
    "--no-progress",
    "-o",
    join(outDir, "%(id)s.%(ext)s"),
    "--",
    `https://www.youtube.com/watch?v=${youtubeVideoId}`,
  ];
}

export function ytDlpSource(opts: { bin?: string; languages?: string[]; run?: CommandRunner } = {}): CaptionSource {
  const bin = opts.bin ?? "yt-dlp";
  const languages = opts.languages ?? ["ko", "en"];
  const run = opts.run ?? spawnRunner;
  return {
    async download(youtubeVideoId, workDir) {
      const result = await run(bin, ytDlpArgs(youtubeVideoId, workDir, languages));
      if (result.code !== 0) return null; // R7: a failed fetch is "no captions", never a retry storm
      const files = (await readdir(workDir)).filter((f) => f.startsWith(`${youtubeVideoId}.`) && f.endsWith(".vtt"));
      for (const language of languages) {
        const file = files.find((f) => f === `${youtubeVideoId}.${language}.vtt`);
        if (file) return { language, vtt: await readFile(join(workDir, file), "utf8"), source: "yt-dlp-auto" };
      }
      return null;
    },
  };
}

/** Fixture mode for tests: `<dir>/<id>.<lang>.vtt`; no network. */
export function fixtureSource(dir: string, languages: string[] = ["ko", "en"]): CaptionSource {
  return {
    async download(youtubeVideoId, workDir) {
      assertVideoId(youtubeVideoId);
      for (const language of languages) {
        const file = `${youtubeVideoId}.${language}.vtt`;
        try {
          await copyFile(join(dir, file), join(workDir, file));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        return { language, vtt: await readFile(join(workDir, file), "utf8"), source: "fixture" };
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fetcher

export interface CaptionFetcher {
  /** Stored files for the video, fetching them first when missing. null = no automatic captions ("자막 없음"). */
  ensure(youtubeVideoId: string, channelKey: string): Promise<CaptionFiles | null>;
}

export interface CaptionFetcherOptions {
  dataRoot: string;
  source: CaptionSource;
  /** R7: minimum gap between two downloads for the same channel. Default 2 s. */
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

export function createCaptionFetcher(opts: CaptionFetcherOptions): CaptionFetcher {
  const minInterval = opts.minIntervalMs ?? 2000;
  const sleep = opts.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
  const clock = opts.clock ?? Date.now;
  const last = new Map<string, number>();
  return {
    async ensure(youtubeVideoId, channelKey) {
      const existing = await readCaptions(opts.dataRoot, youtubeVideoId, "full");
      if (existing) return { youtube_video_id: youtubeVideoId, language: existing.language, ...captionPaths(opts.dataRoot, youtubeVideoId) };
      const previous = last.get(channelKey);
      if (previous !== undefined && clock() - previous < minInterval) await sleep(minInterval - (clock() - previous));
      last.set(channelKey, clock());
      const work = join(captionsDir(opts.dataRoot), `.tmp-${youtubeVideoId}`);
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { recursive: true });
      try {
        const got = await opts.source.download(youtubeVideoId, work);
        return got ? await storeCaptions(opts.dataRoot, youtubeVideoId, got.language, got.vtt, got.source) : null;
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}
