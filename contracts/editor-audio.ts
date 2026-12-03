/** Cutroom per-clip audio v1: gain, mute and linear fades. One set of maths for the browser preview
 * (gainLinear / fadeGainAt / clipGainAt) and the FFmpeg export (audioFilters), so they agree.
 * Fades are measured from the clip's own edges in ORIGINAL media milliseconds: fade-in starts at
 * clip.inMs, fade-out ends at clip.outMs. Every field is optional and omitted at its default
 * (0 dB, not muted, no fade); a clip without `audio` plays untouched.
 *
 * Audio FX (`audio.fx`, stage 4). Every stage is optional; an absent or zero control adds no filter.
 * The export chain is `fxFilters(clip)` in this FIXED order, before gain and fades (audioFilters):
 *
 *  1. gate      agate=threshold=<10^(gateDb/20)>:range=0.063096:ratio=4:attack=5:release=150:knee=2.818383
 *               gateDb -80..-20 dBFS; below it the signal is lowered by up to 24 dB (range 0.063096),
 *               ratio 4:1, attack 5 ms, release 150 ms, knee 9 dB (2.818383).
 *  2. hpf       highpass=f=<hpfHz>:t=q:w=0.707:p=2        20..300 Hz, 12 dB/octave (2 poles), Q 0.707
 *  3. denoise   afftdn=nr=<6+18d>:nf=<-50+25d>:tn=1       d = denoise 0..1: reduction 6..24 dB, noise
 *               floor -50..-25 dB, noise tracking on. d = 0 adds nothing.
 *  4. de-ess    deesser=i=<deEss>:m=0.5:f=0.5:s=o         intensity 0..1, at most half the level is
 *               removed, half of the original high band is kept. It works on the sibilance band,
 *               about 5..9 kHz; the preview stands in a 6.5 kHz bell (Q 2) cut by 8 dB x deEss.
 *  5. EQ        lowshelf=f=120:t=s:w=1:g=<lowShelfDb>     shelf slope S = 1 (12 dB/octave at most)
 *               equalizer=f=3500:t=q:w=1:g=<presenceDb>   bell, Q 1
 *               highshelf=f=10000:t=s:w=1:g=<airDb>       shelf slope S = 1
 *               each -12..12 dB; these are the RBJ biquads Web Audio uses, so preview = export.
 *  6. comp      acompressor=threshold=<10^(thresholdDb/20)>:ratio=<ratio>:attack=<attackMs>:release=<releaseMs>:makeup=<10^(makeupDb/20)>:knee=1.995262:detection=rms
 *               knee 6 dB (1.995262), RMS detection.
 *
 * Master (`project.master`) on the mix. Chain order: width -> loudness normalisation -> limiter. Width
 * runs before the loudness measurement; the limiter runs LAST as a true-peak safety only (the export's
 * loudness pass normalises to the limiter's ceiling, so the loudness target still holds within 1 LU):
 *     extrastereo=m=<widthPct/100>:c=0                   0 = mono, 100 = untouched (omitted), 200 = double side
 *     alimiter=limit=<10^(limiterDb/20)>:attack=5:release=50:level=disabled:latency=1
 *               ceiling -6..0 dBFS, attack 5 ms, release 50 ms, no auto level.
 *
 * `fxNodes(fx)` describes the same EQ and compressor for a Web Audio preview. Gate and denoise have
 * no Web Audio counterpart and are export-only (listed in `exportOnly`). The legacy `audio.clean`
 * keeps its exact chains (CLEAN_CHAINS, cleanFilters) so old exports do not change; CLEAN_FX gives the
 * closest fx values for showing it on the new controls. A clip may carry both: clean runs first. */
import type { EditorClip, EditorMusicClip, EditorProject } from './editor.ts';
import { withVideoFade } from './editor-grade.ts';
import { clampGeq, geqFilters, validGeq, type EditorMasterEq } from './editor-master-eq.ts';

export interface EditorAudio {
  /** Gain in dB, -60..12 in steps of 0.5. Absent = 0 dB. */
  gainDb?: number;
  /** True = this clip is silent. Absent = false. */
  muted?: boolean;
  /** Linear fade-in from the clip start, integer ms, 0..min(10000, clip length). Absent = 0. */
  fadeInMs?: number;
  /** Linear fade-out to the clip end, integer ms. fadeInMs + fadeOutMs <= clip length. Absent = 0. */
  fadeOutMs?: number;
  /** Voice clean-up applied at export only (CLEAN_CHAINS). Absent = off. */
  clean?: EditorAudioClean;
  /** Channel-strip effects (see the file header). Absent = none. */
  fx?: EditorAudioFx;
}
export interface EditorAudioComp {
  /** -60..0 dBFS. */
  thresholdDb: number;
  /** 1..20 (n:1). */
  ratio: number;
  /** 0.1..200 ms. */
  attackMs: number;
  /** 10..2000 ms. */
  releaseMs: number;
  /** 0..24 dB. */
  makeupDb: number;
}
export interface EditorAudioFx {
  /** High-pass corner, 20..300 Hz. Absent = off. */
  hpfHz?: number;
  /** Low shelf at 120 Hz, -12..12 dB. Absent = 0. */
  lowShelfDb?: number;
  /** Bell at 3.5 kHz (Q 1), -12..12 dB. Absent = 0. */
  presenceDb?: number;
  /** High shelf at 10 kHz, -12..12 dB. Absent = 0. */
  airDb?: number;
  /** De-esser intensity 0..1. Absent = 0. */
  deEss?: number;
  /** Noise reduction 0..1. Absent = 0. */
  denoise?: number;
  /** Gate threshold, -80..-20 dBFS. Absent = off. */
  gateDb?: number;
  /** Compressor. Absent = off. */
  comp?: EditorAudioComp;
}
export interface EditorMaster {
  /** Limiter ceiling, -6..0 dBFS. Absent = no limiter. */
  limiterDb?: number;
  /** Stereo width in percent, 0 (mono) .. 200. Absent = 100 (untouched). */
  widthPct?: number;
  /** Optional 32-band graphic EQ (contracts/editor-master-eq.ts), after width, before loudness. Absent = off. */
  geq?: EditorMasterEq;
}
export type EditorAudioClean = 'light' | 'strong';
export const AUDIO_CLEAN: readonly EditorAudioClean[] = ['light', 'strong'];
/** How far music with `duck: true` is lowered under speech, in dB. */
export const DUCK_DB = 12;
export const AUDIO_MIN_DB = -60;
export const AUDIO_MAX_DB = 12;
export const AUDIO_STEP_DB = 0.5;
export const AUDIO_MAX_FADE_MS = 10_000;
/** Export sample rate; fade positions are exact sample counts at this rate (48 samples per ms). */
export const AUDIO_SAMPLE_RATE = 48_000;
export const LOUDNESS_TARGETS = [-14, -16, -23] as const;
export type LoudnessTarget = (typeof LOUDNESS_TARGETS)[number];

const KEYS = ['gainDb', 'muted', 'fadeInMs', 'fadeOutMs', 'clean', 'fx'];
const fadeOk = (v: unknown, max: number) => v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max);
/** Strict: a plain object with only the six optional keys, each in range. When `clipLengthMs` is
 * given the fades must also fit the clip (each <= length, sum <= length). Default values are accepted
 * here but writers (clampAudio / withAudio) always omit them. */
export function validAudio(v: unknown, clipLengthMs?: number): v is EditorAudio {
  if (typeof v !== 'object' || v === null || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return false;
  if (!Object.keys(v).every((k) => KEYS.includes(k))) return false;
  const o = v as Record<string, unknown>;
  if (o.gainDb !== undefined &&
    (typeof o.gainDb !== 'number' || !Number.isFinite(o.gainDb) || o.gainDb < AUDIO_MIN_DB || o.gainDb > AUDIO_MAX_DB || !Number.isInteger(o.gainDb / AUDIO_STEP_DB)))
    return false;
  if (o.muted !== undefined && typeof o.muted !== 'boolean') return false;
  if (o.clean !== undefined && !AUDIO_CLEAN.includes(o.clean as EditorAudioClean)) return false;
  if (o.fx !== undefined && !validFx(o.fx)) return false;
  const length = clipLengthMs === undefined ? Infinity : clipLengthMs;
  const max = Math.min(AUDIO_MAX_FADE_MS, length);
  if (!fadeOk(o.fadeInMs, max) || !fadeOk(o.fadeOutMs, max)) return false;
  return ((o.fadeInMs as number | undefined) ?? 0) + ((o.fadeOutMs as number | undefined) ?? 0) <= length;
}
const drop = (a: Required<Omit<EditorAudio, 'clean' | 'fx'>> & { clean?: EditorAudioClean; fx?: EditorAudioFx | null }): EditorAudio => ({
  ...(a.gainDb !== 0 ? { gainDb: a.gainDb } : {}),
  ...(a.muted ? { muted: true } : {}),
  ...(a.fadeInMs > 0 ? { fadeInMs: a.fadeInMs } : {}),
  ...(a.fadeOutMs > 0 ? { fadeOutMs: a.fadeOutMs } : {}),
  ...(a.clean ? { clean: a.clean } : {}),
  ...(a.fx ? { fx: a.fx } : {}),
});
type ClipAudio = Pick<EditorClip, 'audio'> & Partial<Pick<EditorClip, 'inMs' | 'outMs'>>;
/** A clip's audio with defaults dropped, or null when it plays untouched (absent, invalid or all defaults). */
export function activeAudio(clip: ClipAudio | null | undefined): EditorAudio | null {
  const a = clip?.audio;
  const length = clip && typeof clip.inMs === 'number' && typeof clip.outMs === 'number' ? clip.outMs - clip.inMs : undefined;
  if (!validAudio(a, length)) return null;
  const out = drop({ gainDb: a.gainDb ?? 0, muted: a.muted ?? false, fadeInMs: a.fadeInMs ?? 0, fadeOutMs: a.fadeOutMs ?? 0, clean: a.clean, fx: activeFx(a.fx) });
  return Object.keys(out).length ? out : null;
}
/** Clamp arbitrary UI values into valid audio for a clip of `clipLengthMs`: gain snapped to 0.5 dB,
 * fades rounded to integer ms, fade-in clamped first and fade-out to what is left. Defaults are
 * dropped, so the result may be `{}` (= untouched). Non-finite parts fall back to the default. */
export function clampAudio(a: Partial<EditorAudio> | null | undefined, clipLengthMs: number): EditorAudio {
  const o = (typeof a === 'object' && a !== null ? a : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const length = Math.max(0, Math.floor(n(clipLengthMs)));
  const gainDb = Math.min(AUDIO_MAX_DB, Math.max(AUDIO_MIN_DB, Math.round(n(o.gainDb) / AUDIO_STEP_DB) * AUDIO_STEP_DB)) || 0;
  const fadeInMs = Math.min(AUDIO_MAX_FADE_MS, length, Math.max(0, Math.round(n(o.fadeInMs))));
  const fadeOutMs = Math.min(AUDIO_MAX_FADE_MS, length - fadeInMs, Math.max(0, Math.round(n(o.fadeOutMs))));
  return drop({ gainDb, muted: o.muted === true, fadeInMs, fadeOutMs, clean: AUDIO_CLEAN.includes(o.clean as EditorAudioClean) ? (o.clean as EditorAudioClean) : undefined, fx: activeFx(o.fx) });
}
/** Returns a copy of the clip with the audio set (clamped to the clip), or removed when it is all defaults. */
export function withAudio<C extends EditorClip>(clip: C, audio: Partial<EditorAudio> | null): C {
  const { audio: _old, ...rest } = clip;
  const a = audio ? clampAudio(audio, clip.outMs - clip.inMs) : {};
  return (Object.keys(a).length ? { ...rest, audio: a } : rest) as C;
}
/** One kept source window of a clip under a new identity (split, range cut, trim, plan segment).
 * Everything else on the clip (framing, grade, look, asset) is carried over. Audio keeps gain, mute,
 * clean-up and fx; the fade-in survives only when `keepFadeIn` (this piece owns the original start
 * edge) and the fade-out only when `keepFadeOut`; surviving fades are clamped to the new length. The
 * video fade follows the same rule (in with the head, out with the tail). A clip without `audio` or
 * `videoFade` comes back without it. */
export function clipPiece<C extends EditorClip>(clip: C, id: string, inMs: number, outMs: number, keepFadeIn = true, keepFadeOut = true): C {
  let piece = { ...clip, id, inMs, outMs };
  if (clip.videoFade !== undefined) {
    const f = clip.videoFade as { inMs?: number; outMs?: number } | null;
    piece = withVideoFade(piece, { inMs: keepFadeIn ? f?.inMs : 0, outMs: keepFadeOut ? f?.outMs : 0 });
  }
  if (clip.audio === undefined) return piece;
  const a = clip.audio as EditorAudio | null;
  return withAudio(piece, { ...a, fadeInMs: keepFadeIn ? a?.fadeInMs : 0, fadeOutMs: keepFadeOut ? a?.fadeOutMs : 0 } as Partial<EditorAudio>);
}

/** dB -> linear amplitude factor (0 dB = 1, +6.02 dB ~ 2, -60 dB = 0.001). */
export const gainLinear = (db: number) => (Number.isFinite(db) ? 10 ** (db / 20) : 1);
type TimedClip = Pick<EditorClip, 'audio' | 'inMs' | 'outMs'>;
/** Fade factor 0..1 at ORIGINAL media time `sourceMs` (linear ramps; 1 outside the fades). Gain and
 * mute are not included. Times outside the clip are clamped to its edges. */
export function fadeGainAt(clip: TimedClip, sourceMs: number): number {
  const a = activeAudio(clip);
  if (!a || !Number.isFinite(sourceMs)) return 1;
  const t = Math.min(clip.outMs, Math.max(clip.inMs, sourceMs));
  const fadeIn = a.fadeInMs ?? 0, fadeOut = a.fadeOutMs ?? 0;
  let g = 1;
  if (fadeIn > 0 && t - clip.inMs < fadeIn) g *= (t - clip.inMs) / fadeIn;
  if (fadeOut > 0 && clip.outMs - t < fadeOut) g *= (clip.outMs - t) / fadeOut;
  return g;
}
/** Full preview gain at `sourceMs`: 0 when muted, else gainLinear(gainDb) x fade. */
export function clipGainAt(clip: TimedClip, sourceMs: number): number {
  const a = activeAudio(clip);
  if (!a) return 1;
  return a.muted ? 0 : gainLinear(a.gainDb ?? 0) * fadeGainAt(clip, sourceMs);
}
/** FFmpeg audio filters for one clip whose rendered audio lasts `durationMs` (48 kHz), in order;
 * [] for an untouched clip. Muted => ['volume=0']. Fades are linear (curve=tri) at exact sample
 * positions: fade-in over samples [0, in*48), fade-out over [(duration-out)*48, duration*48). Fades
 * are clamped to `durationMs` the same way clampAudio clamps them to the clip. */
export function audioFilters(clip: Pick<EditorClip, 'audio'>, durationMs: number): string[] {
  const a = activeAudio({ audio: clip.audio });
  if (!a) return [];
  if (a.muted) return ['volume=0'];
  const total = Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;
  const fadeIn = Math.min(a.fadeInMs ?? 0, total), fadeOut = Math.min(a.fadeOutMs ?? 0, total - fadeIn);
  const per = AUDIO_SAMPLE_RATE / 1000;
  return [
    ...(a.gainDb ? [`volume=${a.gainDb}dB`] : []),
    ...(fadeIn > 0 ? [`afade=t=in:ss=0:ns=${fadeIn * per}:curve=tri`] : []),
    ...(fadeOut > 0 ? [`afade=t=out:ss=${(total - fadeOut) * per}:ns=${fadeOut * per}:curve=tri`] : []),
  ];
}

/** Voice clean-up chains (FFmpeg audio filters, in order). `strong` is `light` plus a second
 * de-esser, a harder compressor and a -1 dBFS limiter. From ffmpeg-skill's VOICE_CHAIN (MIT). */
const CLEAN_LIGHT = ['highpass=f=80', 'deesser=i=0.4', 'afftdn=nf=-25:tn=1', 'acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2'];
export const CLEAN_CHAINS: Readonly<Record<EditorAudioClean, readonly string[]>> = {
  light: CLEAN_LIGHT,
  strong: [...CLEAN_LIGHT, 'deesser=i=0.6', 'acompressor=threshold=-24dB:ratio=4:attack=5:release=120:makeup=3', 'alimiter=limit=0.891251:level=disabled:latency=1'],
};
/** Clean-up filters for one clip, to run BEFORE audioFilters (gain and fades come after the
 * compressor); [] when clean-up is off or the clip is muted. The preview does not apply them. */
export function cleanFilters(clip: Pick<EditorClip, 'audio'>): string[] {
  const a = activeAudio({ audio: clip.audio });
  return a?.clean && !a.muted ? [...CLEAN_CHAINS[a.clean]] : [];
}

// ---------------------------------------------------------------------------------------------
// Music. Same gain and fade maths as clips, measured from the music clip's own edges.
const fadeInt = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
/** Fades clamped to a length: fade-in first, fade-out to what is left; zero fades are omitted. */
export function clampFades(fadeInMs: unknown, fadeOutMs: unknown, lengthMs: number): { fadeInMs?: number; fadeOutMs?: number } {
  const length = Number.isFinite(lengthMs) ? Math.max(0, Math.floor(lengthMs)) : 0;
  const a = Math.min(AUDIO_MAX_FADE_MS, length, fadeInt(fadeInMs));
  const b = Math.min(AUDIO_MAX_FADE_MS, length - a, fadeInt(fadeOutMs));
  return { ...(a > 0 ? { fadeInMs: a } : {}), ...(b > 0 ? { fadeOutMs: b } : {}) };
}
/** The optional level fields of a music clip (gainDb, fadeInMs, fadeOutMs, duck) for a clip of `lengthMs`. */
export function validMusicLevels(m: { gainDb?: unknown; fadeInMs?: unknown; fadeOutMs?: unknown; duck?: unknown }, lengthMs: number): boolean {
  if (m.duck !== undefined && typeof m.duck !== 'boolean') return false;
  return validAudio({ ...(m.gainDb !== undefined ? { gainDb: m.gainDb } : {}), ...(m.fadeInMs !== undefined ? { fadeInMs: m.fadeInMs } : {}), ...(m.fadeOutMs !== undefined ? { fadeOutMs: m.fadeOutMs } : {}) }, lengthMs);
}
type MusicLevels = Pick<EditorMusicClip, 'inMs' | 'outMs' | 'gainDb' | 'fadeInMs' | 'fadeOutMs'>;
const asClip = (m: MusicLevels) => ({
  inMs: m.inMs, outMs: m.outMs,
  audio: { ...(m.gainDb !== undefined ? { gainDb: m.gainDb } : {}), ...clampFades(m.fadeInMs, m.fadeOutMs, m.outMs - m.inMs) },
});
/** Preview gain of a music clip at ORIGINAL media time `sourceMs` of the music asset:
 * gainLinear(gainDb) x linear fades. Ducking is not included (multiply by gainLinear(-DUCK_DB) under
 * speech). Pass an item from sequenceMusic so the fades match what is exported. */
export function musicGainAt(m: MusicLevels, sourceMs: number): number {
  return clipGainAt(asClip(m), sourceMs);
}
/** FFmpeg filters for one music clip whose rendered audio lasts `durationMs` (default: its length),
 * in order: `volume=<n>dB`, then linear `afade` in/out at exact 48 kHz sample positions. [] when the
 * music plays untouched. Ducking is a separate graph keyed on the dialogue. */
export function musicFilters(m: MusicLevels, durationMs: number = m.outMs - m.inMs): string[] {
  return audioFilters(asClip(m), durationMs);
}

// ---------------------------------------------------------------------------------------------
// Audio FX (channel strip) and master. Numbers are documented in the file header.
export const FX_RANGE = {
  hpfHz: [20, 300], lowShelfDb: [-12, 12], presenceDb: [-12, 12], airDb: [-12, 12], deEss: [0, 1], denoise: [0, 1], gateDb: [-80, -20],
} as const satisfies Record<string, readonly [number, number]>;
export const COMP_RANGE = {
  thresholdDb: [-60, 0], ratio: [1, 20], attackMs: [0.1, 200], releaseMs: [10, 2000], makeupDb: [0, 24],
} as const satisfies Record<keyof EditorAudioComp, readonly [number, number]>;
/** What a compressor starts from when a command turns it on without giving every value. */
export const COMP_DEFAULT: Readonly<EditorAudioComp> = Object.freeze({ thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 0 });
export const FX_LOW_SHELF_HZ = 120;
export const FX_PRESENCE_HZ = 3500;
export const FX_PRESENCE_Q = 1;
export const FX_AIR_HZ = 10_000;
export const FX_HPF_Q = 0.707;
export const FX_DEESS_HZ = 6500;
export const FX_DEESS_Q = 2;
export const FX_DEESS_MAX_CUT_DB = 8;
export const FX_COMP_KNEE_DB = 6;
export const FX_GATE = { rangeDb: -24, ratio: 4, attackMs: 5, releaseMs: 150, kneeDb: 9 } as const;
export const MASTER_LIMITER = { attackMs: 5, releaseMs: 50 } as const;
export const MASTER_RANGE = { limiterDb: [-6, 0], widthPct: [0, 200] } as const;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const within = (v: unknown, r: readonly [number, number]) => typeof v === 'number' && Number.isFinite(v) && v >= r[0] && v <= r[1];
const FX_NUM = Object.keys(FX_RANGE) as (keyof typeof FX_RANGE)[];
const COMP_KEYS = Object.keys(COMP_RANGE) as (keyof EditorAudioComp)[];
/** Strict: a plain object with exactly the five compressor keys, each in range. */
export function validComp(v: unknown): v is EditorAudioComp {
  return isPlain(v) && Object.keys(v).length === COMP_KEYS.length && COMP_KEYS.every((k) => within(v[k], COMP_RANGE[k]));
}
/** Strict: a plain object with only the eight optional fx keys, each in range. */
export function validFx(v: unknown): v is EditorAudioFx {
  if (!isPlain(v)) return false;
  return Object.keys(v).every((k) => (k === 'comp' ? validComp(v.comp) : Object.hasOwn(FX_RANGE, k) && within(v[k], FX_RANGE[k as keyof typeof FX_RANGE])));
}
/** Fx with zero controls dropped (EQ gains, de-ess and denoise at 0), in a fixed key order; null when
 * nothing is left or the value is not valid fx. */
export function activeFx(v: unknown): EditorAudioFx | null {
  if (!validFx(v)) return null;
  const out: EditorAudioFx = {};
  for (const k of FX_NUM) {
    const n = v[k];
    if (n !== undefined && (n !== 0 || k === 'hpfHz' || k === 'gateDb')) out[k] = n;
  }
  if (v.comp) out.comp = { thresholdDb: v.comp.thresholdDb, ratio: v.comp.ratio, attackMs: v.comp.attackMs, releaseMs: v.comp.releaseMs, makeupDb: v.comp.makeupDb };
  return Object.keys(out).length ? out : null;
}
/** Clamp arbitrary UI values into valid fx (out-of-range values go to the nearest bound; a partial
 * compressor is completed from COMP_DEFAULT); zeros are dropped, so the result may be `{}`. */
export function clampFx(v: unknown): EditorAudioFx {
  const o = isPlain(v) ? v : {};
  const fit = (n: unknown, r: readonly [number, number]) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(r[1], Math.max(r[0], n)) : undefined);
  const raw: Record<string, unknown> = {};
  for (const k of FX_NUM) {
    const n = fit(o[k], FX_RANGE[k]);
    if (n !== undefined) raw[k] = n;
  }
  if (isPlain(o.comp)) raw.comp = Object.fromEntries(COMP_KEYS.map((k) => [k, fit((o.comp as Record<string, unknown>)[k], COMP_RANGE[k]) ?? COMP_DEFAULT[k]]));
  return activeFx(raw) ?? {};
}
const num = (n: number) => String(Number(n.toFixed(6)) || 0);
const lin = (db: number) => num(10 ** (db / 20));
/** How `denoise` 0..1 maps onto afftdn: noise reduction and noise floor, both in dB. */
export const denoiseParams = (d: number) => ({ nr: Number((6 + 18 * d).toFixed(6)), nf: Number((-50 + 25 * d).toFixed(6)) });
/** FFmpeg audio filters for a clip's fx in the fixed order gate, hpf, denoise, de-ess, EQ, comp; [] when
 * the clip has no fx or is muted. Run them after cleanFilters and BEFORE audioFilters. */
export function fxFilters(clip: Pick<EditorClip, 'audio'>): string[] {
  const a = activeAudio({ audio: clip.audio });
  const fx = a && !a.muted ? a.fx : undefined;
  if (!fx) return [];
  const out: string[] = [];
  if (fx.gateDb !== undefined)
    out.push(`agate=threshold=${lin(fx.gateDb)}:range=${lin(FX_GATE.rangeDb)}:ratio=${FX_GATE.ratio}:attack=${FX_GATE.attackMs}:release=${FX_GATE.releaseMs}:knee=${lin(FX_GATE.kneeDb)}`);
  if (fx.hpfHz !== undefined) out.push(`highpass=f=${num(fx.hpfHz)}:t=q:w=${FX_HPF_Q}:p=2`);
  if (fx.denoise) {
    const d = denoiseParams(fx.denoise);
    out.push(`afftdn=nr=${num(d.nr)}:nf=${num(d.nf)}:tn=1`);
  }
  if (fx.deEss) out.push(`deesser=i=${num(fx.deEss)}:m=0.5:f=0.5:s=o`);
  if (fx.lowShelfDb) out.push(`lowshelf=f=${FX_LOW_SHELF_HZ}:t=s:w=1:g=${num(fx.lowShelfDb)}`);
  if (fx.presenceDb) out.push(`equalizer=f=${FX_PRESENCE_HZ}:t=q:w=${FX_PRESENCE_Q}:g=${num(fx.presenceDb)}`);
  if (fx.airDb) out.push(`highshelf=f=${FX_AIR_HZ}:t=s:w=1:g=${num(fx.airDb)}`);
  if (fx.comp) {
    const c = fx.comp;
    out.push(`acompressor=threshold=${lin(c.thresholdDb)}:ratio=${num(c.ratio)}:attack=${num(c.attackMs)}:release=${num(c.releaseMs)}:makeup=${lin(c.makeupDb)}:knee=${lin(FX_COMP_KNEE_DB)}:detection=rms`);
  }
  return out;
}
export type FxNode =
  | { type: 'biquad'; id: 'hpf' | 'deEss' | 'lowShelf' | 'presence' | 'air'; filter: 'highpass' | 'peaking' | 'lowshelf' | 'highshelf'; frequency: number; q: number; gainDb: number }
  /** DynamicsCompressorNode values: attack and release in SECONDS, clamped to its 0..1 range. */
  | { type: 'compressor'; id: 'comp'; thresholdDb: number; ratio: number; kneeDb: number; attackS: number; releaseS: number }
  | { type: 'gain'; id: 'makeup'; gainDb: number };
/** The previewable part of an fx chain as Web Audio nodes to connect in order (hpf, de-ess stand-in,
 * low shelf, presence, air, compressor, make-up gain). `exportOnly` names the stages that only the
 * export applies. Invalid or empty fx gives no nodes. */
export function fxNodes(fx: unknown): { nodes: FxNode[]; exportOnly: ('gate' | 'denoise')[] } {
  const f = activeFx(fx);
  const nodes: FxNode[] = [];
  if (!f) return { nodes, exportOnly: [] };
  if (f.hpfHz !== undefined) nodes.push({ type: 'biquad', id: 'hpf', filter: 'highpass', frequency: f.hpfHz, q: FX_HPF_Q, gainDb: 0 });
  if (f.deEss) nodes.push({ type: 'biquad', id: 'deEss', filter: 'peaking', frequency: FX_DEESS_HZ, q: FX_DEESS_Q, gainDb: Number((-FX_DEESS_MAX_CUT_DB * f.deEss).toFixed(6)) });
  if (f.lowShelfDb) nodes.push({ type: 'biquad', id: 'lowShelf', filter: 'lowshelf', frequency: FX_LOW_SHELF_HZ, q: 1, gainDb: f.lowShelfDb });
  if (f.presenceDb) nodes.push({ type: 'biquad', id: 'presence', filter: 'peaking', frequency: FX_PRESENCE_HZ, q: FX_PRESENCE_Q, gainDb: f.presenceDb });
  if (f.airDb) nodes.push({ type: 'biquad', id: 'air', filter: 'highshelf', frequency: FX_AIR_HZ, q: 1, gainDb: f.airDb });
  if (f.comp) {
    nodes.push({ type: 'compressor', id: 'comp', thresholdDb: f.comp.thresholdDb, ratio: f.comp.ratio, kneeDb: FX_COMP_KNEE_DB, attackS: Math.min(1, f.comp.attackMs / 1000), releaseS: Math.min(1, f.comp.releaseMs / 1000) });
    if (f.comp.makeupDb) nodes.push({ type: 'gain', id: 'makeup', gainDb: f.comp.makeupDb });
  }
  return { nodes, exportOnly: [...(f.gateDb !== undefined ? (['gate'] as const) : []), ...(f.denoise ? (['denoise'] as const) : [])] };
}
export interface AudioFxPreset {
  id: string;
  /** Korean name. */
  title: string;
  /** Korean one-line tooltip: what it does and when an engineer reaches for it. */
  tip: string;
  fx: Readonly<EditorAudioFx>;
}
export const AUDIO_FX_PRESETS: readonly AudioFxPreset[] = [
  { id: 'voice-outdoor', title: '야외 목소리', tip: '바람과 주변 소음을 걷어내고 말소리를 앞으로 당깁니다. 밖에서 찍은 브이로그에 씁니다.',
    fx: { hpfHz: 120, presenceDb: 3, deEss: 0.3, denoise: 0.6, gateDb: -50, comp: { thresholdDb: -20, ratio: 3, attackMs: 5, releaseMs: 100, makeupDb: 3 } } },
  { id: 'voice-room', title: '실내 목소리', tip: '방 울림의 웅웅거림을 줄이고 또렷하게 만듭니다. 책상 앞에서 녹음한 해설에 씁니다.',
    fx: { hpfHz: 80, lowShelfDb: -2, presenceDb: 2, airDb: 1.5, deEss: 0.4, denoise: 0.3, comp: { thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 2 } } },
  { id: 'voice-podcast', title: '팟캐스트', tip: '가깝고 두툼한 라디오 톤으로 고르게 눌러 줍니다. 대화나 인터뷰를 오래 듣기 편하게 할 때 씁니다.',
    fx: { hpfHz: 70, lowShelfDb: 2, presenceDb: 2.5, airDb: 2, deEss: 0.5, denoise: 0.2, gateDb: -55, comp: { thresholdDb: -22, ratio: 4, attackMs: 3, releaseMs: 120, makeupDb: 4 } } },
  { id: 'music-bed', title: '배경 음악', tip: '말소리가 차지하는 중역을 비워 음악을 뒤로 보냅니다. 내레이션 밑에 까는 음악에 씁니다.',
    fx: { hpfHz: 40, presenceDb: -4, airDb: -1, comp: { thresholdDb: -16, ratio: 2, attackMs: 20, releaseMs: 200, makeupDb: 0 } } },
  { id: 'raw', title: '원본', tip: '모든 효과를 끄고 녹음된 소리 그대로 둡니다. 비교하거나 처음부터 다시 잡을 때 씁니다.', fx: {} },
];
/** The closest fx values to the legacy clean-up chains, for showing `audio.clean` on the fx controls.
 * The export still runs CLEAN_CHAINS for `clean`, so old projects sound exactly as before. */
export const CLEAN_FX: Readonly<Record<EditorAudioClean, Readonly<EditorAudioFx>>> = {
  light: { hpfHz: 80, deEss: 0.4, denoise: 0.35, comp: { thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 6 } },
  strong: { hpfHz: 80, deEss: 0.6, denoise: 0.35, comp: { thresholdDb: -24, ratio: 4, attackMs: 5, releaseMs: 120, makeupDb: 9.5 } },
};

const MASTER_KEYS = ['limiterDb', 'widthPct', 'geq'];
/** Strict: a plain object with only limiterDb (-6..0) and widthPct (integer 0..200). */
export function validMaster(v: unknown): v is EditorMaster {
  if (!isPlain(v) || !Object.keys(v).every((k) => MASTER_KEYS.includes(k))) return false;
  if (v.limiterDb !== undefined && !within(v.limiterDb, MASTER_RANGE.limiterDb)) return false;
  if (v.geq !== undefined && !validGeq(v.geq)) return false;
  return v.widthPct === undefined || (within(v.widthPct, MASTER_RANGE.widthPct) && Number.isInteger(v.widthPct));
}
/** Master with the default width (100) dropped, or null when nothing is left. */
export function activeMaster(p: Pick<EditorProject, 'master'> | null | undefined): EditorMaster | null {
  const m = p?.master;
  if (!validMaster(m)) return null;
  const out: EditorMaster = { ...(m.limiterDb !== undefined ? { limiterDb: m.limiterDb } : {}), ...(m.widthPct !== undefined && m.widthPct !== 100 ? { widthPct: m.widthPct } : {}) };
  const geq = m.geq ? clampGeq(m.geq) : null;
  if (geq) out.geq = geq;
  return Object.keys(out).length ? out : null;
}
/** Replace the master settings; the key is omitted when nothing is set. An existing key keeps its position. */
export function withMaster<P extends EditorProject>(p: P, master: EditorMaster | null | undefined): P {
  const m = activeMaster({ master: master ?? undefined });
  if (m) return { ...p, master: m };
  const { master: _old, ...rest } = p;
  return rest as P;
}
/** FFmpeg filters of the master bus: stereo width (runs BEFORE loudness normalisation) and the limiter
 * (runs AFTER it, always last, as a true-peak safety); [] without master settings. The exporter splits
 * them around the loudness pass (apps/server/src/editor/render-fx.ts masterChain). */
export function masterFilters(p: Pick<EditorProject, 'master'>): string[] {
  const m = activeMaster(p);
  if (!m) return [];
  return [
    ...(m.widthPct !== undefined ? [`extrastereo=m=${num(m.widthPct / 100)}:c=0`] : []),
    ...geqFilters(m.geq),
    ...(m.limiterDb !== undefined ? [`alimiter=limit=${lin(m.limiterDb)}:attack=${MASTER_LIMITER.attackMs}:release=${MASTER_LIMITER.releaseMs}:level=disabled:latency=1`] : []),
  ];
}
