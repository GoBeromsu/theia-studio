// IC3 source preparation (docs/briefs/ic3-prep.md step 2, docs/briefs/ic3-review-fixes.md points 4, 5, 11-13). The
// input is a CleanShot `.cleanshotvideo` folder (files/video.mov = screen, files/camera.mov = camera) or a plain
// video file. ffprobe lists every audio stream of every input and each is scored by speech activity (the share of
// 1 s windows whose RMS level is above SPEECH_DB), so the voice is the stream that is speaking most of the time, not
// the loudest one; `voice` overrides the choice. A CleanShot folder becomes one MP4 under the work dir: the screen
// (at most MAX_WIDTH wide), the camera as a small bottom-right overlay and the voice track, with the camera input
// shifted by the measured camera/screen start offset (container metadata and audio cross-correlation). A plain file
// passes through, or is remuxed (stream copy) to keep only the video and the voice when the voice is not its first
// audio track. The ffmpeg command and every ffmpeg error are recorded with <recording> and <work> in place of the
// real folders, so no absolute home path is written.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

export interface ProbedFile {
  name: string;
  path: string;
  sha256: string;
  duration_ms: number;
}

export interface RecordingProbe {
  kind: "cleanshot" | "plain";
  files: ProbedFile[];
}

export interface AudioStream {
  /** File name inside the recording (video.mov, camera.mov) or the plain file's name. */
  file: string;
  /** Absolute stream index in that file (ffmpeg -map <input>:<index>). */
  index: number;
  codec: string;
  channels: number;
  /** Share (0..1) of the measured 1 s windows whose RMS level is above SPEECH_DB. */
  speech_share: number;
  /** 1 s windows measured. */
  windows: number;
}

/** `--voice <screen|camera>:<audio index>`: screen is video.mov (or the plain file), camera is camera.mov. */
export interface VoiceChoice {
  file: "screen" | "camera";
  index: number;
}

/** The camera/screen start offset: both estimates and what was applied. Positive: the camera started later. */
export interface SyncResult {
  /** Per stream of both files: start_time and creation_time as ffprobe reports them. */
  streams: string[];
  metadata_ms: number | null;
  /** 1 when both creation times carry fractions of a second, 1000 when either is whole seconds only. */
  metadata_precision_ms: number | null;
  audio_ms: number | null;
  /** Normalized cross-correlation peak (0..1), null when not measured. */
  audio_score: number | null;
  duration_diff_ms: number;
  offset_ms: number;
  method: "flag" | "audio" | "metadata" | "assumed_zero";
  /** One line for the console and the report. */
  text: string;
}

export interface PreparedSource {
  kind: "cleanshot" | "plain";
  /** The file the order uses. */
  path: string;
  sha256: string;
  duration_ms: number;
  inputs: ProbedFile[];
  audio_streams: AudioStream[];
  voice: AudioStream;
  /** How the voice was chosen. */
  voice_by: "speech activity" | "--voice";
  /** The camera/screen offset (CleanShot composite only). */
  sync: SyncResult | null;
  /** The ffmpeg argv that built or remuxed the file (null when it passes through), with <recording> and <work> placeholders. */
  ffmpeg_command: string[] | null;
  /** Wall time of that ffmpeg run. */
  encode_ms: number | null;
}

export interface PrepareOptions {
  voice?: VoiceChoice;
  /** `--offset-ms <n>`: the camera started n ms after the screen (negative: before); overrides both estimates. */
  offsetMs?: number;
}

/** A 1 s window whose RMS level is above this counts as speech. */
export const SPEECH_DB = -45;
/** A voice track speaks in at least this share of its windows. */
export const MIN_SPEECH_SHARE = 0.05;
/** Speech activity looks at this much of each stream; a voice track is speaking well before then. */
const MEASURE_SECONDS = 300;
/** The composite is at most this wide (aspect kept), so a Retina screen recording encodes in reasonable time. */
export const MAX_WIDTH = 2560;
/** Offsets the two estimates may differ by, and the alignment error the composite accepts. */
export const SYNC_TOLERANCE_MS = 100;
/** Cross-correlation excerpt: this much of each file's audio, mono at XCORR_RATE. */
const XCORR_SECONDS = 60;
const XCORR_RATE = 8000;
/** Offsets searched by the cross-correlation. */
const XCORR_MAX_LAG_S = 15;
/** A cross-correlation peak counts when its normalized score is at least this and twice the best peak elsewhere. */
const XCORR_MIN_SCORE = 0.1;

export function sha256File(path: string): string {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

interface FfprobeStream {
  index: number;
  codec_type: string;
  codec_name?: string;
  channels?: number;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  start_time?: string;
  tags?: { creation_time?: string };
}

interface Ffprobe {
  streams: FfprobeStream[];
  format: { duration?: string; start_time?: string; tags?: { creation_time?: string } };
}

function ffprobe(path: string): Ffprobe {
  const r = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path], { encoding: "utf8", maxBuffer: 16 << 20 });
  if (r.error) throw new Error(`ffprobe could not run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`ffprobe could not read ${basename(path)}: ${r.stderr.trim().split("\n").at(-1) ?? `exit ${r.status}`}`);
  return JSON.parse(r.stdout) as Ffprobe;
}

/** Text with the recording and work folders replaced by <recording> and <work> (longest first). */
function placeholders(text: string, folders: { recording: string; work: string }): string {
  const pairs = ([[folders.recording, "<recording>"], [folders.work, "<work>"]] as const).filter(([p]) => p.length > 1).sort((a, b) => b[0].length - a[0].length);
  let t = text;
  for (const [p, name] of pairs) t = t.split(p).join(name);
  return t;
}

/** Runs ffmpeg; throws "ffmpeg could not run" when it cannot be spawned and `<what>: <last stderr lines>` on a non-zero exit, both with placeholders. */
function runFfmpeg(args: string[], what: string, folders: { recording: string; work: string }): { stdout: Buffer; stderr: string } {
  const r = spawnSync("ffmpeg", args, { maxBuffer: 256 << 20 });
  if (r.error) throw new Error(placeholders(`ffmpeg could not run: ${r.error.message}`, folders));
  const stderr = r.stderr.toString("utf8");
  if (r.status !== 0) throw new Error(placeholders(`${what}: ${stderr.trim().split("\n").slice(-3).join(" ") || `exit ${r.status}`}`, folders));
  return { stdout: r.stdout, stderr };
}

const durationMs = (p: Ffprobe) => Math.round(Number(p.format.duration ?? "0") * 1000);

/** The files of a recording: files/video.mov and files/camera.mov of a CleanShot folder, or the plain file. */
export function recordingFiles(path: string): { kind: "cleanshot" | "plain"; files: { name: string; path: string }[] } {
  if (!existsSync(path)) throw new Error(`recording ${basename(path)} does not exist`);
  if (!statSync(path).isDirectory()) return { kind: "plain", files: [{ name: basename(path), path }] };
  const screen = join(path, "files", "video.mov");
  const camera = join(path, "files", "camera.mov");
  if (!existsSync(screen)) throw new Error(`${basename(path)} is a folder without files/video.mov, so it is not a CleanShot recording`);
  return { kind: "cleanshot", files: [{ name: "video.mov", path: screen }, ...(existsSync(camera) ? [{ name: "camera.mov", path: camera }] : [])] };
}

/** Preflight: the recording exists; each file's sha256 and duration. */
export function probeRecording(path: string): RecordingProbe {
  const { kind, files } = recordingFiles(path);
  return {
    kind,
    files: files.map((f) => {
      const p = ffprobe(f.path);
      if (!p.streams.some((s) => s.codec_type === "video")) throw new Error(`${f.name} has no video stream`);
      return { name: f.name, path: f.path, sha256: sha256File(f.path), duration_ms: durationMs(p) };
    }),
  };
}

/** RMS level (dBFS) of every 1 s window of one audio stream over the first MEASURE_SECONDS. */
function windowLevels(path: string, index: number, folders: { recording: string; work: string }): number[] {
  const { stderr } = runFfmpeg(
    [
      "-hide_banner", "-nostats", "-t", String(MEASURE_SECONDS), "-i", path, "-map", `0:${index}`,
      "-af", `aresample=${XCORR_RATE},aformat=channel_layouts=mono,asetnsamples=n=${XCORR_RATE}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level`,
      "-f", "null", "-",
    ],
    `ffmpeg speech measurement failed on ${basename(path)} stream ${index}`,
    folders,
  );
  return [...stderr.matchAll(/lavfi\.astats\.Overall\.RMS_level=(-?[0-9.]+|-?inf|nan)/g)].map((m) => (m[1] === "nan" || m[1]!.endsWith("inf") ? -Infinity : Number(m[1])));
}

/** Share of windows above SPEECH_DB. */
export function speechShare(levels: number[]): number {
  return levels.length === 0 ? 0 : levels.filter((l) => l > SPEECH_DB).length / levels.length;
}

/** Every audio stream of the files, scored by speech activity. */
export function audioStreams(files: { name: string; path: string }[], folders: { recording: string; work: string } = { recording: "", work: "" }): AudioStream[] {
  const out: AudioStream[] = [];
  for (const f of files) {
    for (const s of ffprobe(f.path).streams.filter((x) => x.codec_type === "audio")) {
      const levels = windowLevels(f.path, s.index, folders);
      out.push({ file: f.name, index: s.index, codec: s.codec_name ?? "?", channels: s.channels ?? 0, speech_share: speechShare(levels), windows: levels.length });
    }
  }
  return out;
}

export const describeStream = (s: AudioStream) => `${s.file}#${s.index} ${s.codec} ${s.channels} ch: speech in ${Math.round(s.speech_share * 100)}% of ${s.windows} s`;

/** The stream with the most speech activity, at least MIN_SPEECH_SHARE; throws naming every candidate when none speaks. */
export function pickVoice(streams: AudioStream[]): AudioStream {
  const speaking = streams.filter((s) => s.speech_share >= MIN_SPEECH_SHARE).sort((a, b) => b.speech_share - a.speech_share);
  if (speaking.length === 0) {
    const seen = streams.map(describeStream).join(", ") || "no audio stream";
    throw new Error(`no voice track: no audio stream with speech (RMS above ${SPEECH_DB} dB) in at least ${MIN_SPEECH_SHARE * 100}% of its 1 s windows (${seen}); choose one with --voice <screen|camera>:<audio index>`);
  }
  return speaking[0]!;
}

/** Parses `--voice <screen|camera>:<audio index>`. */
export function parseVoice(text: string): VoiceChoice {
  const m = /^(screen|camera):([0-9]+)$/.exec(text);
  if (!m) throw new Error(`--voice ${text} is not <screen|camera>:<audio stream index>, for example camera:1`);
  return { file: m[1] as VoiceChoice["file"], index: Number(m[2]) };
}

/** The stream `--voice` names; throws listing the audio streams when there is no such stream. */
export function chooseVoice(streams: AudioStream[], choice: VoiceChoice, kind: "cleanshot" | "plain", files: { name: string }[]): AudioStream {
  const file = choice.file === "camera" ? (kind === "cleanshot" ? "camera.mov" : null) : kind === "cleanshot" ? "video.mov" : files[0]!.name;
  const s = file ? streams.find((x) => x.file === file && x.index === choice.index) : undefined;
  if (!s) throw new Error(`--voice ${choice.file}:${choice.index}: ${file ?? "a plain file has no camera file, so"} has no audio stream ${choice.index} (audio streams: ${streams.map((x) => `${x.file}#${x.index}`).join(", ") || "none"})`);
  return s;
}

// ------------------------------------------------------------------------------------------------ camera/screen sync

interface FileTiming {
  name: string;
  streams: string[];
  /** Earliest stream start on the wall clock (creation_time + start_time), ms since the epoch; null without creation_time. */
  origin_ms: number | null;
  /** creation_time has a non-zero fraction of a second. */
  precise: boolean;
  duration_ms: number;
}

function timing(name: string, p: Ffprobe): FileTiming {
  const streams: string[] = [];
  let origin: number | null = null;
  let precise = true;
  let seenCreation = false;
  for (const s of p.streams.filter((x) => x.codec_type === "video" || x.codec_type === "audio")) {
    const created = s.tags?.creation_time ?? p.format.tags?.creation_time ?? null;
    const start = Number(s.start_time ?? p.format.start_time ?? "0");
    streams.push(`${name}#${s.index} ${s.codec_type} start_time ${Number.isFinite(start) ? start.toFixed(3) : "?"} s, creation_time ${created ?? "none"}`);
    const at = created ? Date.parse(created) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    seenCreation = true;
    if (!/\.[0-9]*[1-9]/.test(created!)) precise = false;
    const t = at + (Number.isFinite(start) ? start * 1000 : 0);
    origin = origin === null ? t : Math.min(origin, t);
  }
  return { name, streams, origin_ms: origin, precise: seenCreation && precise, duration_ms: durationMs(p) };
}

/** Mono XCORR_RATE samples of one audio stream from the file's time zero (a late-starting stream is padded). */
export function audioExcerpt(path: string, index: number, seconds = XCORR_SECONDS, folders: { recording: string; work: string } = { recording: "", work: "" }): Float64Array {
  const { stdout } = runFfmpeg(
    ["-v", "error", "-t", String(seconds), "-i", path, "-map", `0:${index}`, "-af", `aresample=${XCORR_RATE}:async=1:first_pts=0,aformat=channel_layouts=mono`, "-f", "s16le", "-acodec", "pcm_s16le", "-"],
    `ffmpeg could not read the audio of ${basename(path)} stream ${index}`,
    folders,
  );
  const n = Math.floor(stdout.length / 2);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = stdout.readInt16LE(i * 2) / 32768;
  return out;
}

function fft(re: Float64Array, im: Float64Array, invert: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((invert ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b]! * cr - im[b]! * ci;
        const xi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] = re[a]! + xr;
        im[a] = im[a]! + xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
  if (invert) for (let i = 0; i < n; i++) (re[i]! /= n), (im[i]! /= n);
}

/**
 * The lag (ms) at which `later` best matches `earlier`: positive when `later`'s recording started that much after
 * `earlier`'s (an event at t in `earlier` is at t - lag in `later`). `score` is the normalized peak (1 = identical
 * content); null when either signal is silent or the peak is not clear (score below XCORR_MIN_SCORE or less than
 * twice the best peak more than SYNC_TOLERANCE_MS away).
 */
export function crossCorrelate(earlier: Float64Array, later: Float64Array, rate = XCORR_RATE, maxLagS = XCORR_MAX_LAG_S): { lag_ms: number; score: number } | null {
  const center = (x: Float64Array) => {
    let m = 0;
    for (const v of x) m += v;
    m /= x.length || 1;
    return x.map((v) => v - m);
  };
  const a = center(earlier);
  const b = center(later);
  const energy = (x: Float64Array) => x.reduce((s, v) => s + v * v, 0);
  const norm = Math.sqrt(energy(a) * energy(b));
  if (!(norm > 1e-9)) return null;
  let size = 1;
  while (size < a.length + b.length) size <<= 1;
  const ar = new Float64Array(size);
  const ai = new Float64Array(size);
  const br = new Float64Array(size);
  const bi = new Float64Array(size);
  ar.set(a);
  br.set(b);
  fft(ar, ai, false);
  fft(br, bi, false);
  // R = A * conj(B): r[k] = sum_n a[n + k] b[n].
  for (let i = 0; i < size; i++) {
    const r = ar[i]! * br[i]! + ai[i]! * bi[i]!;
    const im = ai[i]! * br[i]! - ar[i]! * bi[i]!;
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  const maxLag = Math.min(Math.round(maxLagS * rate), size / 2 - 1);
  const at = (k: number) => ar[k >= 0 ? k : size + k]!;
  let best = 0;
  let bestValue = -Infinity;
  for (let k = -maxLag; k <= maxLag; k++) {
    const v = at(k);
    if (v > bestValue) {
      bestValue = v;
      best = k;
    }
  }
  const guard = Math.round((SYNC_TOLERANCE_MS / 1000) * rate);
  let second = 0;
  for (let k = -maxLag; k <= maxLag; k++) if (Math.abs(k - best) > guard) second = Math.max(second, Math.abs(at(k)));
  const score = bestValue / norm;
  if (score < XCORR_MIN_SCORE || bestValue < 2 * second) return null;
  return { lag_ms: Math.round((best / rate) * 1000), score };
}

/** The offset to apply from the two estimates; throws a plain message when it cannot be determined and is likely above SYNC_TOLERANCE_MS. */
export function decideOffset(e: { metadata_ms: number | null; metadata_precision_ms: number | null; audio_ms: number | null; duration_diff_ms: number }, flagMs?: number): { offset_ms: number; method: SyncResult["method"] } {
  if (flagMs !== undefined) return { offset_ms: flagMs, method: "flag" };
  const metadataPrecise = e.metadata_ms !== null && e.metadata_precision_ms !== null && e.metadata_precision_ms <= SYNC_TOLERANCE_MS;
  if (e.audio_ms !== null) {
    if (metadataPrecise && Math.abs(e.audio_ms - e.metadata_ms!) <= SYNC_TOLERANCE_MS) return { offset_ms: e.metadata_ms!, method: "metadata" };
    return { offset_ms: e.audio_ms, method: "audio" };
  }
  if (metadataPrecise) return { offset_ms: e.metadata_ms!, method: "metadata" };
  // Neither estimate is usable. CleanShot stops both files together, so a duration difference is a start difference;
  // whole-second creation times that differ say the same.
  const coarse = e.metadata_ms !== null ? Math.abs(e.metadata_ms) : 0;
  if (Math.abs(e.duration_diff_ms) > SYNC_TOLERANCE_MS || coarse >= 1000) {
    throw new Error(
      `the camera/screen start offset cannot be determined (no clear audio match; creation times ${e.metadata_ms === null ? "missing" : `whole seconds only, ${e.metadata_ms} ms apart`}) and is likely above ${SYNC_TOLERANCE_MS} ms (the files' durations differ by ${e.duration_diff_ms} ms). Measure it and run again with --offset-ms <n> (positive: the camera started n ms after the screen)`,
    );
  }
  return { offset_ms: 0, method: "assumed_zero" };
}

/** Both offset estimates for a screen and a camera file, the decision, and one line describing them. */
export function measureSync(
  screen: { name: string; path: string },
  camera: { name: string; path: string },
  streams: AudioStream[],
  flagMs: number | undefined,
  folders: { recording: string; work: string },
): SyncResult {
  const ts = timing(screen.name, ffprobe(screen.path));
  const tc = timing(camera.name, ffprobe(camera.path));
  const metadataMs = ts.origin_ms !== null && tc.origin_ms !== null ? Math.round(tc.origin_ms - ts.origin_ms) : null;
  const precision = metadataMs === null ? null : ts.precise && tc.precise ? 1 : 1000;
  // The cross-correlation uses each file's most speaking audio stream.
  const best = (file: string) => streams.filter((s) => s.file === file).sort((a, b) => b.speech_share - a.speech_share)[0];
  const sa = best(screen.name);
  const ca = best(camera.name);
  let audio: { lag_ms: number; score: number } | null = null;
  if (sa && ca) audio = crossCorrelate(audioExcerpt(screen.path, sa.index, XCORR_SECONDS, folders), audioExcerpt(camera.path, ca.index, XCORR_SECONDS, folders));
  const durationDiff = tc.duration_ms - ts.duration_ms;
  const estimates = { metadata_ms: metadataMs, metadata_precision_ms: precision, audio_ms: audio?.lag_ms ?? null, duration_diff_ms: durationDiff };
  const describe = (d: { offset_ms: number; method: SyncResult["method"] } | null) =>
    `metadata ${metadataMs === null ? "none (no creation_time)" : `${metadataMs} ms${precision === 1000 ? " (whole-second creation times)" : ""}`}; audio cross-correlation ${audio ? `${audio.lag_ms} ms (score ${audio.score.toFixed(2)})` : sa && ca ? "no clear match" : "not measured (a file has no audio)"}${flagMs !== undefined ? `; --offset-ms ${flagMs}` : ""}; durations differ by ${durationDiff} ms${d ? `; applied ${d.offset_ms} ms (${d.method === "assumed_zero" ? "assumed 0: no usable estimate and the durations agree within 100 ms" : d.method === "flag" ? "--offset-ms" : d.method === "audio" ? "audio" : "metadata"}), positive = camera started later` : ""}`;
  let decision: { offset_ms: number; method: SyncResult["method"] };
  try {
    decision = decideOffset(estimates, flagMs);
  } catch (err) {
    throw new Error(`${(err as Error).message}. Estimates: ${describe(null)}`);
  }
  return {
    streams: [...ts.streams, ...tc.streams],
    ...estimates,
    audio_score: audio?.score ?? null,
    ...decision,
    text: describe(decision),
  };
}

// ------------------------------------------------------------------------------------------------ composite

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

function frameRate(s: FfprobeStream | undefined): number {
  const [a, b] = (s?.avg_frame_rate ?? "30/1").split("/").map(Number);
  const fps = a && b ? a / b : 30;
  return Math.min(60, Math.max(1, Math.round(fps)));
}

/**
 * The ffmpeg argv for the CleanShot composite: the screen at most MAX_WIDTH wide, the camera bottom-right at 22% of
 * that width, the voice audio. `cameraOffsetMs` aligns the camera input to the screen's timeline: positive (the
 * camera started later) delays it with -itsoffset; negative (it started earlier) skips its first part with -ss, so
 * the screen's first frame stays the composite's first frame. The voice is padded from 0 (aresample first_pts=0).
 */
export function compositeArgs(o: { screen: string; camera: string; screenWidth: number; fps: number; voiceInput: 0 | 1; voiceIndex: number; cameraOffsetMs: number; out: string }): string[] {
  const width = Math.min(MAX_WIDTH, Math.floor(o.screenWidth / 2) * 2);
  const camWidth = even(width * 0.22);
  const margin = even(width * 0.02);
  const filter = [
    `[0:v]scale=${width}:-2,fps=${o.fps},setsar=1[screen]`,
    `[1:v]scale=${camWidth}:-2,fps=${o.fps},setsar=1[cam]`,
    `[screen][cam]overlay=main_w-overlay_w-${margin}:main_h-overlay_h-${margin}:eof_action=pass[v]`,
    `[${o.voiceInput}:${o.voiceIndex}]aresample=48000:async=1:first_pts=0[a]`,
  ].join(";");
  const shift = o.cameraOffsetMs > 0 ? ["-itsoffset", (o.cameraOffsetMs / 1000).toFixed(3)] : o.cameraOffsetMs < 0 ? ["-ss", (-o.cameraOffsetMs / 1000).toFixed(3)] : [];
  return [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", o.screen,
    ...shift, "-i", o.camera,
    "-filter_complex", filter,
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    // FFmpeg 9.1's default AAC coder can stall on the leading silence of a late camera voice.
    ...(o.voiceInput === 1 && o.cameraOffsetMs > 0 ? ["-aac_coder", "fast"] : []),
    "-b:a", "192k", "-ar", "48000",
    "-shortest", "-movflags", "+faststart", "-map_metadata", "-1",
    o.out,
  ];
}

/** The ffmpeg argv that keeps the video and only the voice of a plain file, stream copy. */
export function remuxArgs(o: { input: string; voiceIndex: number; out: string }): string[] {
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", o.input, "-map", "0:v", "-map", `0:${o.voiceIndex}`, "-c", "copy", o.out];
}

/** Builds (CleanShot), remuxes or passes through (plain) the order's source under workDir/source/. */
export function prepareSource(input: string, workDir: string, opts: PrepareOptions = {}): PreparedSource {
  const folders = { recording: input, work: workDir };
  const { kind, files } = recordingFiles(input);
  const inputs = probeRecording(input).files;
  const streams = audioStreams(files, folders);
  const voice = opts.voice ? chooseVoice(streams, opts.voice, kind, files) : pickVoice(streams);
  const voiceBy = opts.voice ? "--voice" : "speech activity";
  const camera = files.find((f) => f.name === "camera.mov");
  const outDir = join(workDir, "source");
  const recorded = (args: string[]) => ["ffmpeg", ...args.map((a) => placeholders(a, folders))];
  const timed = (args: string[], what: string) => {
    const t = Date.now();
    runFfmpeg(args, what, folders);
    return Date.now() - t;
  };
  if (kind === "plain" || !camera) {
    // A plain file, or a CleanShot folder without a camera file: the screen file itself is the source, remuxed to
    // video + voice when the voice is not its first audio track.
    const only = inputs[0]!;
    const firstAudio = streams.filter((s) => s.file === only.name).sort((a, b) => a.index - b.index)[0];
    if (!firstAudio || firstAudio.index === voice.index) {
      return { kind, path: only.path, sha256: only.sha256, duration_ms: only.duration_ms, inputs, audio_streams: streams, voice, voice_by: voiceBy, sync: null, ffmpeg_command: null, encode_ms: null };
    }
    mkdirSync(outDir, { recursive: true });
    const out = join(outDir, `ic3-source${extname(only.path) || ".mov"}`);
    const args = remuxArgs({ input: only.path, voiceIndex: voice.index, out });
    const ms = timed(args, "ffmpeg could not remux the IC3 source");
    return { kind, path: out, sha256: sha256File(out), duration_ms: durationMs(ffprobe(out)), inputs, audio_streams: streams, voice, voice_by: voiceBy, sync: null, ffmpeg_command: recorded(args), encode_ms: ms };
  }
  const screen = files.find((f) => f.name === "video.mov")!;
  const screenVideo = ffprobe(screen.path).streams.find((s) => s.codec_type === "video");
  if (!screenVideo?.width) throw new Error("video.mov has no video stream with a width");
  const sync = measureSync(screen, camera, streams, opts.offsetMs, folders);
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, "ic3-source.mp4");
  const args = compositeArgs({ screen: screen.path, camera: camera.path, screenWidth: screenVideo.width, fps: frameRate(screenVideo), voiceInput: voice.file === "camera.mov" ? 1 : 0, voiceIndex: voice.index, cameraOffsetMs: sync.offset_ms, out });
  const ms = timed(args, "ffmpeg could not build the IC3 source");
  return { kind, path: out, sha256: sha256File(out), duration_ms: durationMs(ffprobe(out)), inputs, audio_streams: streams, voice, voice_by: voiceBy, sync, ffmpeg_command: recorded(args), encode_ms: ms };
}
