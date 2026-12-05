// `pnpm ic3` source preparation on short synthetic inputs made here with ffmpeg: a CleanShot folder whose voice is in
// camera.mov (screen audio silent), one whose voice is in video.mov, a folder without a camera file, plain files
// (one whose voice is its second audio track), a recording with no voice at all, and a camera file that starts
// 700 ms after the screen.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  MAX_WIDTH,
  MIN_SPEECH_SHARE,
  audioExcerpt,
  chooseVoice,
  compositeArgs,
  crossCorrelate,
  decideOffset,
  parseVoice,
  pickVoice,
  prepareSource,
  probeRecording,
  sha256File,
  speechShare,
  type AudioStream,
} from "../ic3/source.ts";

const root = mkdtempSync(join(tmpdir(), "ic3-source-"));

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${r.stderr}`);
}

/** A 2 s .mov: test pattern of `size` with a silent or a sine (voice stand-in) AAC track. */
function clip(path: string, size: string, voice: boolean): void {
  ffmpeg([
    "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=25:duration=2`,
    "-f", "lavfi", "-i", voice ? "sine=frequency=220:sample_rate=48000:duration=2" : "anullsrc=r=48000:cl=mono",
    "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path,
  ]);
}

function cleanshot(name: string, voiceIn: "camera" | "screen", camera = true): string {
  const dir = join(root, `${name}.cleanshotvideo`);
  mkdirSync(join(dir, "files"), { recursive: true });
  clip(join(dir, "files", "video.mov"), "320x240", voiceIn === "screen");
  if (camera) clip(join(dir, "files", "camera.mov"), "160x120", voiceIn === "camera");
  return dir;
}

interface Probe {
  streams: { codec_type: string; width?: number; height?: number }[];
  format: { duration: string };
}
const probe = (path: string) => JSON.parse(spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path], { encoding: "utf8" }).stdout) as Probe;

/** Mean volume of the first audio stream. */
function meanDb(path: string): number {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", path, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  return Number(/mean_volume:\s*(-?[0-9.]+) dB/.exec(r.stderr)?.[1]);
}

/** Mean luma of a 16x12 crop at (x, y) of the frame at `t` s. */
function lumaAt(path: string, x: number, y: number, t = 1): number {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(t), "-i", path, "-frames:v", "1", "-vf", `crop=16:12:${x}:${y},format=gray,scale=1:1`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 20 });
  return r.stdout[0] ?? -1;
}

const work = () => mkdtempSync(join(tmpdir(), "ic3-work-"));

describe("source preparation", () => {
  let cameraVoice: string;
  beforeAll(() => {
    cameraVoice = cleanshot("camera-voice", "camera");
  });

  it("finds the voice in camera.mov and builds one MP4: screen size, camera overlay bottom-right, the voice track", () => {
    const w = work();
    const s = prepareSource(cameraVoice, w);
    expect(s.kind).toBe("cleanshot");
    expect(s.voice).toMatchObject({ file: "camera.mov", index: 1 });
    expect(s.voice_by).toBe("speech activity");
    expect(s.audio_streams.find((a) => a.file === "video.mov")!.speech_share).toBe(0);
    expect(s.voice.speech_share).toBe(1);
    expect(s.path).toBe(join(w, "source", "ic3-source.mp4"));
    expect(s.sha256).toBe(sha256File(s.path));
    expect(s.duration_ms).toBeGreaterThan(1800);
    expect(s.duration_ms).toBeLessThan(2300);
    expect(s.encode_ms).toBeGreaterThan(0);
    // Same durations, no clear audio match (the screen audio is silent): assumed in sync, and said so.
    expect(s.sync).toMatchObject({ offset_ms: 0, method: "assumed_zero" });
    expect(s.sync!.streams.join("\n")).toMatch(/video\.mov#0 video start_time 0\.000 s, creation_time/);
    const p = probe(s.path);
    expect(p.streams.filter((x) => x.codec_type === "video").map((x) => [x.width, x.height])).toEqual([[320, 240]]);
    expect(p.streams.filter((x) => x.codec_type === "audio")).toHaveLength(1);
    // The sine voice is in the output, not the silent screen track.
    expect(meanDb(s.path)).toBeGreaterThan(-30);
    // The camera (testsrc2 160x120, scaled to 22% of 320 = 70 px wide) sits in the bottom-right corner: the corner
    // differs from the plain screen there, the top-left does not.
    const screen = join(cameraVoice, "files", "video.mov");
    expect(Math.abs(lumaAt(s.path, 320 - 6 - 30, 240 - 6 - 20) - lumaAt(screen, 320 - 6 - 30, 240 - 6 - 20))).toBeGreaterThan(4);
    expect(Math.abs(lumaAt(s.path, 10, 10) - lumaAt(screen, 10, 10))).toBeLessThanOrEqual(4);
    // The recorded command uses placeholders, never the real folders.
    const cmd = s.ffmpeg_command!.join(" ");
    expect(cmd).toContain("-i <recording>/files/video.mov -i <recording>/files/camera.mov");
    expect(cmd).toContain("[1:1]aresample=48000:async=1:first_pts=0[a]");
    expect(cmd).toContain("-preset veryfast");
    expect(cmd).toContain("<work>/source/ic3-source.mp4");
    expect(cmd).not.toContain(root);
    expect(cmd).not.toContain(w);
    expect(s.inputs.map((i) => i.name)).toEqual(["video.mov", "camera.mov"]);
  });

  it("takes the voice from video.mov when the screen file carries it", () => {
    const dir = cleanshot("screen-voice", "screen");
    const s = prepareSource(dir, work());
    expect(s.voice.file).toBe("video.mov");
    expect(s.ffmpeg_command!.join(" ")).toContain("[0:1]aresample");
    expect(meanDb(s.path)).toBeGreaterThan(-30);
  });

  it("--voice overrides the choice", () => {
    const s = prepareSource(cameraVoice, work(), { voice: { file: "screen", index: 1 } });
    expect(s).toMatchObject({ voice: { file: "video.mov", index: 1 }, voice_by: "--voice" });
    expect(() => prepareSource(cameraVoice, work(), { voice: { file: "camera", index: 5 } })).toThrow(/camera\.mov has no audio stream 5 \(audio streams: video\.mov#1, camera\.mov#1\)/);
  });

  it("passes a plain video file through unchanged", () => {
    const file = join(root, "plain.mov");
    clip(file, "320x240", true);
    const s = prepareSource(file, work());
    expect(s).toMatchObject({ kind: "plain", path: file, sha256: sha256File(file), ffmpeg_command: null, encode_ms: null, sync: null });
    expect(s.voice.file).toBe("plain.mov");
  });

  it("remuxes a plain file whose voice is its second audio track to the video and that track, stream copy", () => {
    const file = join(root, "two-tracks.mov");
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
      "-map", "0", "-map", "1", "-map", "2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
    ]);
    const w = work();
    const s = prepareSource(file, w);
    expect(s.voice).toMatchObject({ file: "two-tracks.mov", index: 2 });
    expect(s.path).toBe(join(w, "source", "ic3-source.mov"));
    expect(s.ffmpeg_command).toEqual(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", "<recording>", "-map", "0:v", "-map", "0:2", "-c", "copy", "<work>/source/ic3-source.mov"]);
    const p = probe(s.path);
    expect(p.streams.map((x) => x.codec_type)).toEqual(["video", "audio"]);
    expect(meanDb(s.path)).toBeGreaterThan(-30);
  });

  it("passes video.mov through when the CleanShot folder has no camera file", () => {
    const dir = cleanshot("no-camera", "screen", false);
    const s = prepareSource(dir, work());
    expect(s).toMatchObject({ kind: "cleanshot", path: join(dir, "files", "video.mov"), ffmpeg_command: null });
  });

  it("refuses a recording without a voice track and names every candidate with its score", () => {
    const file = join(root, "silent.mov");
    clip(file, "320x240", false);
    expect(() => prepareSource(file, work())).toThrow(/no voice track: .*silent\.mov#1 aac 1 ch: speech in 0% of 2 s/);
  });

  it("refuses a folder that is not a CleanShot recording", () => {
    const dir = join(root, "empty.cleanshotvideo");
    mkdirSync(dir, { recursive: true });
    expect(() => probeRecording(dir)).toThrow(/without files\/video\.mov/);
  });

  it("says ffmpeg could not run when it cannot be spawned", () => {
    const bin = mkdtempSync(join(tmpdir(), "ic3-bin-"));
    symlinkSync(spawnSync("which", ["ffprobe"], { encoding: "utf8" }).stdout.trim(), join(bin, "ffprobe"));
    const before = process.env.PATH;
    process.env.PATH = bin;
    try {
      expect(() => prepareSource(cameraVoice, work())).toThrow(/^ffmpeg could not run: /);
    } finally {
      process.env.PATH = before;
    }
  });

  it("puts the recording and work folders in ffmpeg error text as placeholders", () => {
    const dir = cleanshot("broken", "screen");
    // A read-only work/source folder: ffmpeg cannot write the output there. The error names <work>, not the folder.
    const w = work();
    mkdirSync(join(w, "source"));
    chmodSync(join(w, "source"), 0o555);
    let message = "";
    try {
      prepareSource(dir, w);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^ffmpeg could not build the IC3 source: .*<work>\/source\/ic3-source\.mp4/);
    expect(message).not.toContain(w);
    expect(message).not.toContain(root);
  });
});

describe("voice by speech activity", () => {
  const s = (file: string, share: number, index = 1): AudioStream => ({ file, index, codec: "aac", channels: 1, speech_share: share, windows: 100 });

  it("picks the stream speaking in the most 1 s windows, not the loudest", () => {
    expect(pickVoice([s("video.mov", 0.02), s("camera.mov", 0.8), s("x", 0.3)]).file).toBe("camera.mov");
    expect(() => pickVoice([s("video.mov", 0), s("camera.mov", MIN_SPEECH_SHARE / 2)])).toThrow(/no voice track/);
    expect(() => pickVoice([])).toThrow(/no audio stream/);
  });

  it("scores a short loud burst lower than steady speech", () => {
    // 2 loud windows of 100 vs 60 moderate ones: the moderate stream is the voice although its peak is lower.
    const burst = [-3, -3, ...Array(98).fill(-70)];
    const talk = [...Array(60).fill(-28), ...Array(40).fill(-65)];
    expect(speechShare(burst)).toBe(0.02);
    expect(speechShare(talk)).toBe(0.6);
    expect(speechShare([])).toBe(0);
  });

  it("parses --voice and resolves it against the streams", () => {
    expect(parseVoice("camera:1")).toEqual({ file: "camera", index: 1 });
    expect(() => parseVoice("mic:1")).toThrow(/screen\|camera/);
    const streams = [s("video.mov", 0, 1), s("camera.mov", 0.9, 1)];
    expect(chooseVoice(streams, { file: "screen", index: 1 }, "cleanshot", [{ name: "video.mov" }])).toBe(streams[0]);
    expect(chooseVoice([s("plain.mov", 0.5, 2)], { file: "screen", index: 2 }, "plain", [{ name: "plain.mov" }]).index).toBe(2);
    expect(() => chooseVoice(streams, { file: "camera", index: 1 }, "plain", [{ name: "plain.mov" }])).toThrow(/no camera file/);
  });
});

describe("composite encode settings", () => {
  it("scales a wide screen to at most 2560 px wide (aspect kept, even) with -preset veryfast, the camera at 22% of that width", () => {
    const args = compositeArgs({ screen: "s.mov", camera: "c.mov", screenWidth: 3456, fps: 60, voiceInput: 1, voiceIndex: 1, cameraOffsetMs: 0, out: "o.mp4" });
    const filter = args[args.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain(`[0:v]scale=${MAX_WIDTH}:-2,fps=60`);
    expect(filter).toContain(`[1:v]scale=${Math.round((2560 * 0.22) / 2) * 2}:-2`);
    expect(args[args.indexOf("-preset") + 1]).toBe("veryfast");
    expect(compositeArgs({ screen: "s", camera: "c", screenWidth: 1921, fps: 30, voiceInput: 0, voiceIndex: 1, cameraOffsetMs: 0, out: "o" })[9]).toContain("[0:v]scale=1920:-2");
  });

  it.each([
    [1, 700, true], [1, 0, false], [1, -700, false],
    [0, 700, false], [0, 0, false], [0, -700, false],
  ] as const)("keeps the existing AAC options except for a late camera voice (input %i, offset %i ms)", (voiceInput, cameraOffsetMs, useFast) => {
    const args = compositeArgs({ screen: "s", camera: "c", screenWidth: 320, fps: 25, voiceInput, voiceIndex: 1, cameraOffsetMs, out: "o" });
    const prefix = ["-c:a", "aac"];
    const suffix = ["-b:a", "192k", "-ar", "48000"];
    expect(args.slice(args.indexOf("-c:a"), args.indexOf("-shortest"))).toEqual(useFast ? [...prefix, "-aac_coder", "fast", ...suffix] : [...prefix, ...suffix]);
  });

  it("delays a later camera with -itsoffset and trims an earlier one with -ss", () => {
    const later = compositeArgs({ screen: "s", camera: "c", screenWidth: 640, fps: 30, voiceInput: 1, voiceIndex: 1, cameraOffsetMs: 700, out: "o" });
    expect(later.slice(6, 10)).toEqual(["-itsoffset", "0.700", "-i", "c"]);
    const earlier = compositeArgs({ screen: "s", camera: "c", screenWidth: 640, fps: 30, voiceInput: 1, voiceIndex: 1, cameraOffsetMs: -250, out: "o" });
    expect(earlier.slice(6, 10)).toEqual(["-ss", "0.250", "-i", "c"]);
  });
});

describe("camera/screen sync", () => {
  /** A 6 s noise track (the shared room sound both microphones hear). */
  let noise: string;
  beforeAll(() => {
    noise = join(root, "noise.wav");
    ffmpeg(["-f", "lavfi", "-i", "anoisesrc=color=pink:seed=7:amplitude=0.5:sample_rate=48000:duration=6", noise]);
  });

  /**
   * A CleanShot folder whose camera started `lateMs` after the screen: the screen holds noise from 0 (quiet unless
   * `screenVoice`), the camera the same noise from lateMs on, loud, or no audio at all. Both files carry the same
   * whole-second creation_time, as QuickTime files do.
   */
  function shifted(name: string, lateMs: number, o: { cameraAudio: boolean; screenVoice: boolean }): string {
    const dir = join(root, `${name}.cleanshotvideo`);
    mkdirSync(join(dir, "files"), { recursive: true });
    const created = ["-metadata", "creation_time=2026-11-12T10:00:00Z"];
    ffmpeg([
      "-f", "lavfi", "-i", "color=c=black:size=320x240:rate=25:duration=5", "-i", noise,
      "-filter_complex", `[1:a]atrim=0:5,volume=${o.screenVoice ? 1 : 0.004}[a]`, "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", ...created, join(dir, "files", "video.mov"),
    ]);
    const camSeconds = 5 - lateMs / 1000;
    ffmpeg([
      "-f", "lavfi", "-i", `color=c=white:size=160x120:rate=25:duration=${camSeconds}`,
      ...(o.cameraAudio ? ["-i", noise, "-filter_complex", `[1:a]atrim=${lateMs / 1000}:5,asetpts=PTS-STARTPTS[a]`, "-map", "0:v", "-map", "[a]", "-c:a", "aac", "-b:a", "192k"] : []),
      "-c:v", "libx264", "-pix_fmt", "yuv420p", ...created, join(dir, "files", "camera.mov"),
    ]);
    return dir;
  }

  it("finds a 700 ms later camera by cross-correlating the audio, prints both estimates, and lines up screen, camera and voice", () => {
    const dir = shifted("late-camera", 700, { cameraAudio: true, screenVoice: false });
    const s = prepareSource(dir, work());
    expect(s.voice.file).toBe("camera.mov");
    expect(s.sync!.metadata_ms).toBe(0);
    expect(s.sync!.metadata_precision_ms).toBe(1000);
    expect(Math.abs(s.sync!.audio_ms! - 700)).toBeLessThanOrEqual(5);
    expect(s.sync!.method).toBe("audio");
    expect(Math.abs(s.sync!.offset_ms - 700)).toBeLessThanOrEqual(5);
    expect(s.sync!.text).toMatch(/metadata 0 ms \(whole-second creation times\); audio cross-correlation 70[0-9] ms \(score [0-9.]+\); durations differ by -[0-9]+ ms; applied 70[0-9] ms \(audio\)/);
    expect(s.ffmpeg_command!.join(" ")).toMatch(/-itsoffset 0\.70[0-9] -i <recording>\/files\/camera\.mov/);
    // The voice (from the camera) lines up with the screen's own audio: no lag left between them.
    const screenAudio = audioExcerpt(join(dir, "files", "video.mov"), 1, 5);
    const outAudio = audioExcerpt(s.path, 1, 5);
    const left = crossCorrelate(screenAudio, outAudio)!;
    expect(Math.abs(left.lag_ms)).toBeLessThanOrEqual(30);
    // The camera picture appears only once the camera started: bottom-right is the black screen at 0.3 s, white at 2 s.
    expect(lumaAt(s.path, 320 - 6 - 40, 240 - 6 - 20, 0.3)).toBeLessThan(40);
    expect(lumaAt(s.path, 320 - 6 - 40, 240 - 6 - 20, 2)).toBeGreaterThan(200);
  });

  it("stops with a plain message when the offset cannot be determined and is likely above 100 ms, unless --offset-ms is given", () => {
    const dir = shifted("late-camera-no-audio", 700, { cameraAudio: false, screenVoice: true });
    expect(() => prepareSource(dir, work())).toThrow(/camera\/screen start offset cannot be determined .* likely above 100 ms .*--offset-ms <n>/);
    const s = prepareSource(dir, work(), { offsetMs: 700 });
    expect(s.sync).toMatchObject({ offset_ms: 700, method: "flag", audio_ms: null });
    expect(s.sync!.text).toContain("--offset-ms 700");
    expect(s.ffmpeg_command!.join(" ")).toContain("-itsoffset 0.700 -i <recording>/files/camera.mov");
  });

  it("decideOffset prefers the audio estimate only when it disagrees with precise metadata by more than 100 ms", () => {
    const e = { metadata_precision_ms: 1, duration_diff_ms: 0 };
    expect(decideOffset({ ...e, metadata_ms: 650, audio_ms: 700 })).toEqual({ offset_ms: 650, method: "metadata" });
    expect(decideOffset({ ...e, metadata_ms: 0, audio_ms: 700 })).toEqual({ offset_ms: 700, method: "audio" });
    expect(decideOffset({ ...e, metadata_ms: 700, audio_ms: null })).toEqual({ offset_ms: 700, method: "metadata" });
    expect(decideOffset({ metadata_ms: 0, metadata_precision_ms: 1000, audio_ms: null, duration_diff_ms: 40 })).toEqual({ offset_ms: 0, method: "assumed_zero" });
    expect(() => decideOffset({ metadata_ms: 1000, metadata_precision_ms: 1000, audio_ms: null, duration_diff_ms: 0 })).toThrow(/likely above 100 ms/);
    expect(decideOffset({ metadata_ms: null, metadata_precision_ms: null, audio_ms: null, duration_diff_ms: 900 }, -300)).toEqual({ offset_ms: -300, method: "flag" });
  });

  it("crossCorrelate finds a known lag in both directions and refuses silence", () => {
    const rate = 8000;
    let x = 2463534242;
    const rnd = () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 2 ** 32 - 0.5;
    };
    const base = Float64Array.from({ length: rate * 4 }, rnd);
    const later = base.slice(Math.round(0.7 * rate));
    expect(crossCorrelate(base, later, rate)!.lag_ms).toBe(700);
    expect(crossCorrelate(later, base, rate)!.lag_ms).toBe(-700);
    expect(crossCorrelate(base, new Float64Array(rate), rate)).toBeNull();
  });
});
