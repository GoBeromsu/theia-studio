/** Read-only audio analysis for Cutroom tools and role agents. Numbers only: nothing here writes to
 * a project. Results are cached in memory by asset id + source range (+ options), so repeated calls
 * for an unchanged clip cost nothing. Analysis reads the SOURCE audio of each clip: project mute and
 * clip.audio (gain/mute/fades) are deliberately ignored, they are edit decisions, not measurements. */
import { spawn } from 'node:child_process';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { resolveEditorAsset } from './media.ts';
import { ffBase, localInput, mediaTool } from './media-tools.ts';
import { mediaFailure } from './media-errors.ts';
import { silenceRanges } from './assist-audio.ts';

export type ClipLoudness = { clipId: string; integratedLufs: number | null /* null = silent/no audio */; truePeakDb: number | null };
export type ClipSilence = { clipId: string; ranges: { startMs: number; endMs: number }[] /* SEQUENCE ms, sorted, inside the clip */ };

/** Run FFmpeg for its diagnostics: resolves with stderr (filters print their measurements there). */
export function ffmpegLog(args: string[], opts: { cwd?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((ok, fail) => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LC_ALL: 'C', SYSTEMROOT: process.env.SYSTEMROOT };
    const proc = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', ...args], { cwd: opts.cwd, env, stdio: ['ignore', 'ignore', 'pipe'], signal: opts.signal });
    let log = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, opts.timeoutMs ?? 120_000);
    timer.unref();
    // Keep the tail (loudnorm prints its JSON last) and enough of the body for silencedetect rows.
    proc.stderr.on('data', (chunk: Buffer) => { log = (log + chunk.toString()).slice(-2_000_000); });
    proc.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      fail(mediaFailure(opts.signal?.aborted ? 'editor_render_interrupted' : e.code === 'ENOENT' ? 'editor_tool_missing' : 'editor_tool_start_failed'));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) ok(log);
      else fail(mediaFailure(timedOut ? 'editor_tool_timeout' : 'editor_media_internal'));
    });
  });
}

export type LoudnormMeasure = { input_i: number; input_tp: number; input_lra: number; input_thresh: number; target_offset: number };
/** The JSON block loudnorm prints with print_format=json. null when it is missing, malformed, or
 * any value is not finite (digital silence measures "-inf"). */
export function parseLoudnorm(log: string): LoudnormMeasure | null {
  const at = log.lastIndexOf('[Parsed_loudnorm');
  const open = log.indexOf('{', Math.max(0, at)), close = log.indexOf('}', open);
  if (open < 0 || close < 0) return null;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(log.slice(open, close + 1)) as Record<string, unknown>; } catch { return null; }
  const out = {} as LoudnormMeasure;
  for (const k of ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'] as const) {
    const v = typeof raw[k] === 'string' && /^-?\d+(\.\d+)?$/.test(raw[k] as string) ? Number(raw[k]) : NaN;
    if (!Number.isFinite(v)) return null;
    out[k] = v;
  }
  return out;
}

const MAX_CACHE = 2000;
function cached<T>(store: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const hit = store.get(key);
  if (hit) return hit;
  const p = make();
  if (store.size >= MAX_CACHE) store.delete(store.keys().next().value!);
  store.set(key, p);
  p.catch(() => { if (store.get(key) === p) store.delete(key); }); // failures (incl. aborts) are never cached
  return p;
}
const loudnessCache = new Map<string, Promise<Omit<ClipLoudness, 'clipId'>>>();
const silenceCache = new Map<string, Promise<[number, number][]>>();
/** Test hook: forget cached measurements. */
export function clearAnalysisCache() { loudnessCache.clear(); silenceCache.clear(); spectrumCache.clear(); colorCache.clear(); }

const window = (path: string, inMs: number, outMs: number) =>
  [...localInput, '-threads', '2', '-ss', (inMs / 1000).toFixed(3), '-t', ((outMs - inMs) / 1000).toFixed(3), '-i', path, '-map', '0:a:0', '-vn', '-sn', '-dn'];

/** Integrated loudness (LUFS, EBU R128) and true peak (dBTP) of each clip's source range, in clip
 * order. Both are null for a clip with no audio track or with digital silence. */
export async function analyzeLoudness(root: string, project: EditorProject, signal?: AbortSignal): Promise<ClipLoudness[]> {
  const out: ClipLoudness[] = [];
  for (const c of project.clips) {
    signal?.throwIfAborted();
    const { asset, path } = resolveEditorAsset(root, c.assetId);
    const m = !asset.hasAudio ? { integratedLufs: null, truePeakDb: null } : await cached(loudnessCache, `${path}|${c.assetId}|${c.inMs}|${c.outMs}`, async () => {
      const log = await ffmpegLog([...window(path, c.inMs, c.outMs), '-af', 'aresample=48000:async=1:first_pts=0,loudnorm=print_format=json', '-f', 'null', '-'], { signal, timeoutMs: 10 * 60_000 });
      const r = parseLoudnorm(log);
      return r ? { integratedLufs: r.input_i, truePeakDb: r.input_tp } : { integratedLufs: null, truePeakDb: null };
    });
    out.push({ clipId: c.id, ...m });
  }
  return out;
}

/** Silent stretches of each clip's source range, reported in SEQUENCE ms. Defaults: at least 500 ms
 * below -48 dB. A clip without an audio track reports no ranges (nothing was measured). */
export async function analyzeSilence(root: string, project: EditorProject, opts?: { minMs?: number; thresholdDb?: number }, signal?: AbortSignal): Promise<ClipSilence[]> {
  const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const minMs = Math.round(num(opts?.minMs, 500, 50, 60_000)), thresholdDb = Math.round(num(opts?.thresholdDb, -48, -90, -10) * 10) / 10;
  const out: ClipSilence[] = [];
  let offset = 0;
  for (const c of project.clips) {
    signal?.throwIfAborted();
    const duration = c.outMs - c.inMs;
    const { asset, path } = resolveEditorAsset(root, c.assetId);
    const found = !asset.hasAudio ? [] : await cached(silenceCache, `${path}|${c.assetId}|${c.inMs}|${c.outMs}|${minMs}|${thresholdDb}`, async () => {
      const filter = `aresample=16000:async=1:first_pts=0,atrim=duration=${(duration / 1000).toFixed(3)},silencedetect=noise=${thresholdDb}dB:d=${(minMs / 1000).toFixed(3)}`;
      const log = await ffmpegLog([...window(path, c.inMs, c.outMs), '-af', filter, '-f', 'null', '-'], { signal, timeoutMs: 10 * 60_000 });
      return silenceRanges(log, duration).map(([a, b]) => [a, b] as [number, number]);
    });
    const at = offset;
    out.push({ clipId: c.id, ranges: found.map(([a, b]) => ({ startMs: at + a, endMs: at + b })).sort((x, y) => x.startMs - y.startMs) });
    offset += duration;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Spectrum and picture statistics for the audio and colour role agents. Numbers only, cached like the rest.
/** Band levels of a clip's source audio, all in dB. Ratios are band RMS minus full-band RMS (0 = the band
 * carries everything, -30 = almost nothing). All null for a clip with no audio track or digital silence. */
export type ClipSpectrum = {
  clipId: string;
  /** Lowest short-term RMS in dBFS (astats RMS trough, 50 ms exponential average): an estimate of the noise floor between phrases. */
  noiseFloorDb: number | null;
  /** Full-band RMS in dBFS. */
  rmsDb: number | null;
  /** Energy below 100 Hz relative to the whole (wind, handling, traffic rumble). */
  rumbleRatioDb: number | null;
  /** Energy between 5 and 9 kHz relative to the whole (sharp s and sh sounds). */
  sibilanceRatioDb: number | null;
  /** RMS above 4 kHz minus RMS below 1 kHz: more negative = duller, closer to 0 = brighter or hissier. */
  spectralTiltDb: number | null;
};
const spectrumCache = new Map<string, Promise<Omit<ClipSpectrum, 'clipId'>>>();
const NO_SPECTRUM: Omit<ClipSpectrum, 'clipId'> = { noiseFloorDb: null, rmsDb: null, rumbleRatioDb: null, sibilanceRatioDb: null, spectralTiltDb: null };
/** One FFmpeg run: mono mix split into full band, <100 Hz, <1 kHz, 5-9 kHz and >4 kHz, each measured by astats. */
export const SPECTRUM_FILTER = [
  '[0:a:0]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=mono,asplit=5[f][r][b][s][h]',
  '[f]astats=length=0.05:measure_perchannel=none:measure_overall=RMS_level+RMS_trough[o]',
  '[r]lowpass=f=100:p=2,lowpass=f=100:p=2,astats=measure_perchannel=none:measure_overall=RMS_level,anullsink',
  '[b]lowpass=f=1000:p=2,lowpass=f=1000:p=2,astats=measure_perchannel=none:measure_overall=RMS_level,anullsink',
  '[s]highpass=f=5000:p=2,highpass=f=5000:p=2,lowpass=f=9000:p=2,lowpass=f=9000:p=2,astats=measure_perchannel=none:measure_overall=RMS_level,anullsink',
  '[h]highpass=f=4000:p=2,highpass=f=4000:p=2,astats=measure_perchannel=none:measure_overall=RMS_level,anullsink',
].join(';');
/** astats blocks in filter-graph order (full, rumble, body, sibilance, high). null when a block is missing or silent. */
export function parseSpectrum(log: string): Omit<ClipSpectrum, 'clipId'> {
  const blocks = new Map<number, { rms?: number; trough?: number }>();
  for (const line of log.split('\n')) {
    const m = /\[Parsed_astats_(\d+) @ [^\]]+\] RMS (level|trough|through) dB: (-?\d+(?:\.\d+)?|-?inf|nan)/.exec(line);
    if (!m) continue;
    const row = blocks.get(Number(m[1])) ?? {}; const v = Number(m[3]);
    if (Number.isFinite(v)) { if (m[2] === 'level') row.rms = v; else row.trough = v; }
    blocks.set(Number(m[1]), row);
  }
  const rows = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const full = rows[0]?.rms;
  if (rows.length !== 5 || full === undefined || full < -90) return NO_SPECTRUM;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const rel = (v: number | undefined) => (v === undefined ? null : r1(Math.max(-60, v - full)));
  const body = rows[2]!.rms, high = rows[4]!.rms;
  return {
    noiseFloorDb: rows[0]!.trough === undefined ? null : r1(Math.max(-90, rows[0]!.trough)), rmsDb: r1(full),
    rumbleRatioDb: rel(rows[1]!.rms), sibilanceRatioDb: rel(rows[3]!.rms),
    spectralTiltDb: body === undefined || high === undefined ? null : r1(Math.max(-60, Math.min(60, high - body))),
  };
}
/** Noise floor, rumble, sibilance and tilt of each clip's source range, in clip order. */
export async function analyzeSpectrum(root: string, project: EditorProject, signal?: AbortSignal): Promise<ClipSpectrum[]> {
  const out: ClipSpectrum[] = [];
  for (const c of project.clips) {
    signal?.throwIfAborted();
    const { asset, path } = resolveEditorAsset(root, c.assetId);
    const m = !asset.hasAudio ? NO_SPECTRUM : await cached(spectrumCache, `${path}|${c.assetId}|${c.inMs}|${c.outMs}`, async () =>
      parseSpectrum(await ffmpegLog([...localInput, '-threads', '2', '-ss', (c.inMs / 1000).toFixed(3), '-t', ((c.outMs - c.inMs) / 1000).toFixed(3), '-i', path, '-vn', '-sn', '-dn', '-filter_complex', SPECTRUM_FILTER, '-map', '[o]', '-f', 'null', '-'], { signal, timeoutMs: 10 * 60_000 })));
    out.push({ clipId: c.id, ...m });
  }
  return out;
}

/** Picture statistics of a clip from up to three evenly spaced 32x18 RGB samples of its source range. Values are
 * on the gamma-encoded picture, 0..1 unless noted. null when no frame could be read. */
export type ClipColor = {
  clipId: string;
  /** Mean Rec.709 luma. Around 0.4 to 0.5 reads as a normal exposure. */
  lumaMean: number | null;
  /** Standard deviation of luma: below about 0.12 is flat, above about 0.28 is contrasty. */
  lumaContrast: number | null;
  /** 5th and 95th percentile of luma: where the shadows and highlights sit. */
  lumaLow: number | null; lumaHigh: number | null;
  /** Share of samples at or near pure black (<0.02) and pure white (>0.98). */
  clippedBlack: number | null; clippedWhite: number | null;
  /** Mean red minus mean blue: positive = warm (orange) cast, negative = cool (blue). */
  castWarm: number | null;
  /** Mean green minus the mean of red and blue: positive = green cast, negative = magenta. */
  castGreen: number | null;
  /** Mean and 95th percentile of HSV saturation. */
  saturationMean: number | null; saturationHigh: number | null;
};
const colorCache = new Map<string, Promise<Omit<ClipColor, 'clipId'>>>();
const NO_COLOR: Omit<ClipColor, 'clipId'> = { lumaMean: null, lumaContrast: null, lumaLow: null, lumaHigh: null, clippedBlack: null, clippedWhite: null, castWarm: null, castGreen: null, saturationMean: null, saturationHigh: null };
export const COLOR_SAMPLE = { w: 32, h: 18, frames: 3 } as const;
/** Statistics of packed RGB24 samples (any number of whole pixels). Pure: the test feeds it flat patches. */
export function colorStats(rgb: Uint8Array): Omit<ClipColor, 'clipId'> {
  const n = Math.floor(rgb.length / 3);
  if (!n) return NO_COLOR;
  const luma = new Float64Array(n), sat = new Float64Array(n); let sr = 0, sg = 0, sb = 0, sl = 0, ss = 0, black = 0, white = 0;
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3]! / 255, g = rgb[i * 3 + 1]! / 255, b = rgb[i * 3 + 2]! / 255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b, hi = Math.max(r, g, b), lo = Math.min(r, g, b), s = hi > 0 ? (hi - lo) / hi : 0;
    luma[i] = y; sat[i] = s; sr += r; sg += g; sb += b; sl += y; ss += s;
    if (y < 0.02) black++; if (y > 0.98) white++;
  }
  const mean = sl / n; let dev = 0; for (let i = 0; i < n; i++) dev += (luma[i]! - mean) ** 2;
  const sortedL = Float64Array.from(luma).sort(), sortedS = Float64Array.from(sat).sort();
  const pct = (a: Float64Array, q: number) => a[Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))))]!;
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    lumaMean: r3(mean), lumaContrast: r3(Math.sqrt(dev / n)), lumaLow: r3(pct(sortedL, 0.05)), lumaHigh: r3(pct(sortedL, 0.95)),
    clippedBlack: r3(black / n), clippedWhite: r3(white / n),
    castWarm: r3((sr - sb) / n), castGreen: r3((sg - (sr + sb) / 2) / n), saturationMean: r3(ss / n), saturationHigh: r3(pct(sortedS, 0.95)),
  };
}
/** Luma, contrast, colour cast and saturation of each clip's source range, in clip order. Reads the SOURCE
 * picture: clip.grade, look and framing are edit decisions and are ignored. */
export async function analyzeColor(root: string, project: EditorProject, signal?: AbortSignal): Promise<ClipColor[]> {
  const out: ClipColor[] = [];
  for (const c of project.clips) {
    signal?.throwIfAborted();
    const { path } = resolveEditorAsset(root, c.assetId);
    const m = await cached(colorCache, `${path}|${c.assetId}|${c.inMs}|${c.outMs}`, async () => {
      const length = c.outMs - c.inMs, frames = Math.max(1, Math.min(COLOR_SAMPLE.frames, Math.floor(length / 1000)));
      const parts: Buffer[] = [];
      for (let j = 0; j < frames; j++) {
        signal?.throwIfAborted();
        const at = Math.max(0, Math.min(c.inMs + Math.floor((j + 0.5) / frames * length), c.outMs - 1));
        let px: Buffer;
        try {
          px = await mediaTool('ffmpeg', [...ffBase, '-threads', '2', ...localInput, '-ss', (at / 1000).toFixed(3), '-i', path, '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn',
            '-vf', `scale=${COLOR_SAMPLE.w}:${COLOR_SAMPLE.h}:flags=area,format=rgb24`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { signal, timeoutMs: 20_000 });
        } catch (e) { if (signal?.aborted) throw e; continue; } // one unreadable frame: measure from the others
        if (px.length === COLOR_SAMPLE.w * COLOR_SAMPLE.h * 3) parts.push(px);
      }
      return colorStats(Buffer.concat(parts));
    });
    out.push({ clipId: c.id, ...m });
  }
  return out;
}
