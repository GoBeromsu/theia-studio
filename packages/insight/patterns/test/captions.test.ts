// Caption fetcher (deliverable 3): yt-dlp automatic captions only, never a video; fixture mode; files under the
// git-ignored media/ data root; per-channel request spacing (R7); WebVTT parsing (plain and rolling ASR layouts).
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ytVideoId } from "../../test/helpers.ts";
import { scratchRoot, vtt } from "../../suggest/test/world.ts";
import { captionPaths, createCaptionFetcher, fixtureSource, hookSegments, parseVtt, readCaptions, ytDlpArgs, ytDlpSource, type CommandRunner } from "../captions.ts";
import { captionCoverage, firstQuestionAtMs, hookLengthMs, speechRateWpm } from "../speech.ts";

const FIXTURES = new URL("./fixtures/", import.meta.url);
const ID = ytVideoId("cap");

let disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of disposers) await d();
  disposers = [];
});
async function scratch(): Promise<string> {
  const s = await scratchRoot();
  disposers.push(s.dispose);
  return s.root;
}

describe("WebVTT parsing", () => {
  it("turns rolling ASR cues into timed words and drops the repeated lines", async () => {
    const segments = parseVtt(await readFile(new URL("rolling-asr.en.vtt", FIXTURES), "utf8"));
    expect(segments.map((s) => s.text).join(" ")).toBe("why does your phone look so bad today we fix it");
    expect(segments.map((s) => s.start_ms)).toEqual([160, 480, 800, 1200, 2879, 3200, 3520, 8000, 8400, 8800, 9200]);
    expect(segments[3]).toEqual({ start_ms: 1200, end_ms: 1700, text: "phone" }); // no own end: +500 ms
    expect(hookLengthMs(segments)).toBe(4020); // pause 4.0 s -> 8.0 s
    expect(firstQuestionAtMs(segments)).toBe(160);
  });

  it("keeps plain cues with their own times and cuts the hook window at 60 s", () => {
    const text = vtt({ hookMs: 6000, wordsPerCue: 5, speechMs: 120_000, opening: "what if your iphone" });
    const segments = parseVtt(text);
    expect(segments[0]).toEqual({ start_ms: 0, end_ms: 2000, text: "what if your iphone w0x0" });
    expect(segments[3]).toMatchObject({ start_ms: 8000, end_ms: 10_000 });
    expect(speechRateWpm(segments)).toBe(150);
    expect(captionCoverage(segments, 600_000)).toBe(0.2);
    const hook = hookSegments(segments);
    expect(Math.max(...hook.map((s) => s.end_ms))).toBe(60_000);
    expect(hook.every((s) => s.start_ms < 60_000)).toBe(true);
  });
});

describe("yt-dlp caption fetcher", () => {
  it("requests automatic captions only: no video, no audio, no uploaded subtitles, no cookies", () => {
    const args = ytDlpArgs(ID, "/out", ["ko", "en"]);
    for (const flag of ["--skip-download", "--write-auto-subs", "--no-write-subs", "--ignore-config", "--no-cookies", "--no-playlist"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--sub-format") + 1]).toBe("vtt");
    expect(args[args.indexOf("--sub-langs") + 1]).toBe("ko,en");
    for (const bad of ["-f", "--format", "-x", "--extract-audio", "--write-subs", "--all-subs", "--download-sections", "--cookies", "--cookies-from-browser", "--keep-video"]) {
      expect(args).not.toContain(bad);
    }
    expect(args.filter((a) => a.startsWith("https://"))).toEqual([`https://www.youtube.com/watch?v=${ID}`]);
  });

  it("stores the raw VTT and the full and hook tracks under the data root", async () => {
    const root = await scratch();
    const calls: { bin: string; args: string[] }[] = [];
    const run: CommandRunner = async (bin, args) => {
      calls.push({ bin, args });
      const out = args[args.indexOf("-o") + 1]!.replace("%(id)s.%(ext)s", `${ID}.en.vtt`);
      await writeFile(out, vtt({ hookMs: 6000, wordsPerCue: 5, speechMs: 120_000, opening: "what if your iphone" }));
      return { code: 0, stderr: "" };
    };
    const fetcher = createCaptionFetcher({ dataRoot: root, source: ytDlpSource({ run }), minIntervalMs: 0 });
    const files = await fetcher.ensure(ID, "ch_a");
    expect(files).toEqual({ youtube_video_id: ID, language: "en", ...captionPaths(root, ID) });
    expect(files!.full.startsWith(join(root, "insight", "captions"))).toBe(true);
    expect((await readdir(join(root, "insight", "captions"))).sort()).toEqual([`${ID}.en.vtt`, `${ID}.full.json`, `${ID}.hook.json`]);
    expect((await readCaptions(root, ID, "hook"))?.segments.at(-1)?.end_ms).toBe(60_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bin).toBe("yt-dlp");

    // Stored captions are reused: no second request.
    await fetcher.ensure(ID, "ch_a");
    expect(calls).toHaveLength(1);
  });

  it("treats a failed or empty fetch as 'no captions'", async () => {
    const root = await scratch();
    const failing = createCaptionFetcher({ dataRoot: root, source: ytDlpSource({ run: async () => ({ code: 1, stderr: "HTTP Error 429" }) }), minIntervalMs: 0 });
    expect(await failing.ensure(ID, "ch_a")).toBeNull();
    const empty = createCaptionFetcher({ dataRoot: root, source: ytDlpSource({ run: async () => ({ code: 0, stderr: "" }) }), minIntervalMs: 0 });
    expect(await empty.ensure(ID, "ch_a")).toBeNull();
    expect(await readdir(join(root, "insight", "captions"))).toEqual([]);
  });

  it("spaces requests to the same channel (R7) but not across channels", async () => {
    const root = await scratch();
    let clock = 1000;
    const sleeps: number[] = [];
    const fetcher = createCaptionFetcher({
      dataRoot: root,
      source: { download: async () => null },
      minIntervalMs: 2000,
      clock: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await fetcher.ensure(ytVideoId("r1"), "ch_a");
    clock += 500;
    await fetcher.ensure(ytVideoId("r2"), "ch_a");
    await fetcher.ensure(ytVideoId("r3"), "ch_b");
    expect(sleeps).toEqual([1500]);
  });

  it("rejects anything that is not a YouTube video id before touching files or yt-dlp", async () => {
    const root = await scratch();
    expect(() => ytDlpArgs("../../etc/pw", "/out", ["en"])).toThrow(/not a YouTube video id/);
    const fetcher = createCaptionFetcher({ dataRoot: root, source: fixtureSource(root), minIntervalMs: 0 });
    await expect(fetcher.ensure("--exec=rm -rf", "ch_a")).rejects.toThrow(/not a YouTube video id/);
  });

  it("fixture mode copies <id>.<lang>.vtt and returns null for videos without a fixture", async () => {
    const root = await scratch();
    const dir = join(root, "fixtures");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dir);
    await writeFile(join(dir, `${ID}.ko.vtt`), vtt({ hookMs: 4000, wordsPerCue: 3, speechMs: 20_000, opening: "안녕하세요 오늘은 아이폰" }));
    const fetcher = createCaptionFetcher({ dataRoot: join(root, "data"), source: fixtureSource(dir), minIntervalMs: 0 });
    expect((await fetcher.ensure(ID, "ch_a"))?.language).toBe("ko");
    expect((await readCaptions(join(root, "data"), ID, "full"))?.source).toBe("fixture");
    expect(await fetcher.ensure(ytVideoId("none"), "ch_a")).toBeNull();
  });
});
