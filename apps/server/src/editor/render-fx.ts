import { cleanFilters, fxFilters, masterFilters } from '../../../../contracts/editor-audio.ts';
import type { EditorClip, EditorProject } from '../../../../contracts/editor.ts';

/** Holds a processed clip to its exact length again, whatever the denoiser, limiter or gate buffered. */
const hold = (durationMs: number) => ['aformat=sample_fmts=s16:channel_layouts=stereo', 'asetpts=N/SR/TB', 'apad', `atrim=end_sample=${durationMs * 48}`];
/** Effects run in 32-bit float so an EQ boost ahead of the compressor cannot clip between stages. */
export const FX_FORMAT = 'aformat=sample_fmts=flt:channel_layouts=stereo';

/** Latency of afftdn at 48 kHz, in samples (measured by cross-correlation; asserted in editor-fx-render.test.ts). */
export const DENOISE_DELAY = 1200;

/** The per-clip processing block between the sample-exact trim and gain/fades (audioFilters):
 * legacy voice clean-up (cleanFilters, unchanged chains), then the channel strip (fxFilters, fixed order:
 * gate, high-pass, denoise, de-ess, EQ, compressor), then the hold to exactly durationMs*48 samples.
 * [] when the clip has neither, and exactly the old clean-only block when it only has `audio.clean`. */
export function clipFxChain(clip: Pick<EditorClip, 'audio'>, durationMs: number): string[] {
  const clean = cleanFilters(clip), fx = fxFilters(clip);
  if (!clean.length && !fx.length) return [];
  // afftdn outputs its input DENOISE_DELAY samples late: feed that many extra samples and cut them off the front,
  // so a denoised clip keeps its sample positions. (The legacy clean chains keep their historical 25 ms delay.)
  const late = fx.some(f => f.startsWith('afftdn='));
  return [...clean, ...(fx.length ? [FX_FORMAT, ...(late ? [`apad=pad_len=${DENOISE_DELAY}`] : []), ...fx, ...(late ? [`atrim=start_sample=${DENOISE_DELAY}`] : [])] : []), ...hold(durationMs)];
}

/** Master bus of the final mix, split around the loudness pass: width -> loudness normalisation -> limiter.
 * Stereo width runs BEFORE the loudness measurement and normalisation (so the integrated target still holds
 * after widening); the limiter runs LAST as a true-peak safety only: the loudness pass already aims at the
 * same ceiling (see `loudnessCeilingDb`), so the limiter catches stray inter-sample overs instead of pulling
 * the programme below its loudness target. The limiter is the contract's alimiter
 * (5 ms look-ahead, delay compensated) run at 4x the sample rate, which makes its ceiling hold for
 * inter-sample (true) peaks, then resampled to 48 kHz and held to the exact sample count.
 * A muted project and a project without `master` get nothing. */
export function masterChain(p: Partial<Pick<EditorProject, 'master' | 'muted'>>, totalMs: number): { pre: string[]; post: string[] } {
  const all = p.muted ? [] : masterFilters(p);
  const rest = all.filter(f => !f.startsWith('alimiter=')), limiter = all.filter(f => f.startsWith('alimiter=')).map(codecGuardLimiter);
  // The graphic EQ (equalizer=...) runs in 32-bit float so a boost cannot clip before loudness/limiter.
  const pre = rest.some(f => f.startsWith('equalizer=')) ? [FX_FORMAT, ...rest] : rest;
  return { pre, post: limiter.length ? ['aresample=192000', ...limiter, 'aresample=48000', 'aformat=sample_fmts=s16:channel_layouts=stereo', 'apad', `atrim=end_sample=${totalMs * 48}`] : [] };
}
/** The `-af` text of the final AAC encode: width, the loudness pass's filter (if any), limiter. null = no filter. */
export function finalAudioFilter(p: Partial<Pick<EditorProject, 'master' | 'muted'>>, totalMs: number, loudness: string | null): string | null {
  const m = masterChain(p, totalMs);
  return [...m.pre, ...(loudness ? [loudness] : []), ...m.post].join(',') || null;
}

/** True-peak ceiling the loudness pass normalises to: the master limiter's ceiling when it is lower than
 * the default -1 dBTP, else -1 dBTP. Keeping both at the same value means the limiter does not bite. */
export function loudnessCeilingDb(p: Partial<Pick<EditorProject, 'master' | 'muted'>>): number {
  return Number((requestedCeilingDb(p) - AAC_TP_HEADROOM_DB).toFixed(2));
}
/** The ceiling the user asked for (dBTP): the master limiter's when lower than -1, else -1. */
export function requestedCeilingDb(p: Partial<Pick<EditorProject, 'master' | 'muted'>>): number {
  const lim = p.muted ? undefined : p.master?.limiterDb;
  return lim !== undefined && lim < -1 ? lim : -1;
}
/** AAC 192k re-introduces inter-sample overs after the PCM ceiling: on media/fixture-60s.mp4 at -14 LUFS a
 * -1.0 dBTP PCM master measured -0.9 dBTP as AAC (the v4 export measured -0.7); 0.5 dB margin measured -1.5
 * dBTP (≤ -1 held) for ~0.1 LU loss. Applied to the loudness target and the master limiter, no extra encode. */
export const AAC_TP_HEADROOM_DB = 0.5;
const codecGuardLimiter = (f: string) => f.replace(/limit=([0-9.]+)/, (_, v) => `limit=${(Number(v) * 10 ** (-AAC_TP_HEADROOM_DB / 20)).toFixed(6)}`);
/** True peak (dBTP) of a finished file's first audio stream from `ebur128=peak=true` stderr; null if absent. */
export function parseTruePeak(log: string): number | null {
  const m = /True peak:\s*\n\s*Peak:\s*(-?[0-9.]+|-inf)/.exec(log);
  return m && m[1] !== '-inf' ? Number(m[1]) : null;
}
