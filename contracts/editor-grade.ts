/** Cutroom colour v1: per-clip grade, named looks and video fades. ONE set of maths for the browser
 * preview (an SVG filter built from `gradeSvg`), the FFmpeg export (`gradeFilters`) and the tests
 * (`applyGradeToRgb`, the reference both emitters are pinned against).
 *
 * All maths runs on GAMMA-ENCODED R'G'B' values in 0..1 (what the decoder hands out and the screen
 * shows); nothing is converted to linear light. A grade is three stages, each clamped to 0..1 and, in
 * the reference and in FFmpeg, rounded to 8 bits:
 *
 *  1. GAIN, per channel:      C1 = C * gain[c]
 *       gain = E * WB[c]
 *       E      = 2 ^ (exposure / 2.2)                 exposure in stops, -2..2
 *                A stop doubles LINEAR light; on gamma-encoded values that is a gain of 2^(1/gamma).
 *                We use a pure power 2.2 for the transfer curve (an approximation of sRGB/Rec.709,
 *                which have a linear toe), so +1 stop = x1.3704, -1 stop = x0.7297.
 *       t      = temperature / 100 (-1 cool .. +1 warm), m = tint / 100 (-1 green .. +1 magenta)
 *       WB.r   = (1 + 0.15 t) (1 + 0.05 m)
 *       WB.g   = (1 - 0.10 m)
 *       WB.b   = (1 - 0.15 t) (1 + 0.05 m)
 *  2. MATRIX, saturation:     C2 = Y + (C1 - Y) * s,  Y = 0.2126 R + 0.7152 G + 0.0722 B (Rec.709)
 *       s      = clamp(1 + saturation / 100, 0, 2)    saturation -100 (grey) .. 100
 *  3. CURVE, per channel:     C3 = slope * C2 ^ gamma[c] + offset
 *       gamma  = the look's per-channel exponent (1 without a look; > 1 darkens that channel's mids)
 *       k      = 1 + contrast / 100                   contrast -50..50 around the pivot 0.435
 *       l      = lift / 200                           lift 0..50 raises black to at most 0.25 (white stays 1)
 *       slope  = k (1 - l)
 *       offset = 0.435 (1 - k) (1 - l) + l
 *     i.e. gamma, then contrast (v - 0.435) k + 0.435, then lift v (1 - l) + l.
 *
 * A look (LOOKS) is a fixed parameter set of the same six controls plus the gamma triple. The clip's
 * own grade is ADDED to the look's values control by control (temperature, tint and the saturation
 * factor are clamped after the sum), so a look and a grade never need a second pass.
 * The looks are ours: hand-picked numbers, no copied LUTs.
 *
 * Every coefficient is rounded to 6 decimals once, in `gradeMatrix`; both emitters print exactly
 * those numbers:
 *   SVG     <filter color-interpolation-filters="sRGB">   (sRGB = "do not linearise", required)
 *             feComponentTransfer  feFuncR/G/B type="linear" slope=gain intercept=0
 *             feColorMatrix        type="matrix" values=matrix (20 numbers, offsets column 0)
 *             feComponentTransfer  feFuncR/G/B type="gamma" amplitude=slope exponent=gamma offset=offset
 *   FFmpeg  format=rgb24, lutrgb (gain), colorchannelmixer (matrix), lutrgb (curve)
 * colorchannelmixer has no offset term and limits coefficients to -2..2, which is why exposure and
 * white balance are a gain stage of their own and the offsets live in the curve stage.
 * Identity stages are left out; an untouched clip gives [] / null.
 *
 * Video fades are to/from black, linear in the OUTPUT FRAME index of the clip (30 fps), symmetric:
 *   n_in  = round(inMs * 30 / 1000),  n_out = round(outMs * 30 / 1000), clamped so that
 *   n_in <= frames - 1 and n_out <= frames - 1 - n_in
 *   fade-in:  frame k is multiplied by k / n_in for k < n_in (frame 0 is black)
 *   fade-out: frame k is multiplied by (frames - 1 - k) / n_out for k > frames - 1 - n_out (the last frame is black)
 * FFmpeg: fade=t=in:s=0:n=n_in and fade=t=out:s=(frames-1-n_out):n=n_out. */
import type { EditorClip } from './editor.ts';

export interface EditorGrade {
  /** Stops, -2..2. Absent = 0. */
  exposure?: number;
  /** -50..50 around the pivot 0.435. Absent = 0. */
  contrast?: number;
  /** -100 (grey) .. 100. Absent = 0. */
  saturation?: number;
  /** -100 (cool) .. 100 (warm). Absent = 0. */
  temperature?: number;
  /** -100 (green) .. 100 (magenta). Absent = 0. */
  tint?: number;
  /** 0..50, faded blacks. Absent = 0. */
  lift?: number;
}
export interface EditorVideoFade {
  /** Fade from black at the clip start, integer ms, 0..min(5000, clip length). Absent = 0. */
  inMs?: number;
  /** Fade to black at the clip end, integer ms; inMs + outMs <= clip length. Absent = 0. */
  outMs?: number;
}
export const GRADE_KEYS = ['exposure', 'contrast', 'saturation', 'temperature', 'tint', 'lift'] as const;
export type GradeKey = (typeof GRADE_KEYS)[number];
export const GRADE_RANGE: Readonly<Record<GradeKey, readonly [min: number, max: number]>> = {
  exposure: [-2, 2], contrast: [-50, 50], saturation: [-100, 100], temperature: [-100, 100], tint: [-100, 100], lift: [0, 50],
};
export const GRADE_PIVOT = 0.435;
/** Assumed display gamma for the exposure approximation. */
export const GRADE_GAMMA = 2.2;
export const LUMA_709 = [0.2126, 0.7152, 0.0722] as const;
export const VIDEO_FADE_MAX_MS = 5000;
export const VIDEO_FADE_FPS = 30;

export interface Look {
  id: string;
  /** Korean name. */
  title: string;
  /** Korean one-line tooltip: what it does and when to reach for it. */
  tip: string;
  grade: Readonly<EditorGrade>;
  /** Per-channel exponent of the curve stage. */
  gamma: readonly [number, number, number];
}
/** Eight looks. Values are parameters of the maths above, nothing else. */
export const LOOKS: readonly Look[] = [
  { id: 'warm-film', title: '따뜻한 필름', tip: '살짝 바랜 검정에 따뜻한 톤. 브이로그나 인터뷰를 부드럽게 만들 때 씁니다.', grade: { temperature: 18, contrast: 8, saturation: -6, lift: 6 }, gamma: [0.98, 1, 1.04] },
  { id: 'cool-teal', title: '차가운 청록', tip: '그림자를 청록 쪽으로 식힙니다. 도시나 기술 영상에 차분한 인상을 줄 때 씁니다.', grade: { temperature: -16, tint: -6, contrast: 10, saturation: -4 }, gamma: [1.03, 1, 0.97] },
  { id: 'punch', title: '또렷하게', tip: '대비와 채도를 함께 올립니다. 밋밋한 화면을 한 번에 살릴 때 씁니다.', grade: { exposure: 0.1, contrast: 18, saturation: 16 }, gamma: [1, 1, 1] },
  { id: 'soft-fade', title: '부드러운 페이드', tip: '대비를 낮추고 검정을 띄웁니다. 잔잔한 분위기나 회상 장면에 씁니다.', grade: { contrast: -12, saturation: -10, lift: 14 }, gamma: [1, 1, 1] },
  { id: 'mono', title: '흑백', tip: '색을 모두 빼고 대비를 조금 올립니다. 시선을 형태와 표정에 모을 때 씁니다.', grade: { saturation: -100, contrast: 10 }, gamma: [1, 1, 1] },
  { id: 'golden', title: '골든 아워', tip: '해 질 녘처럼 노랗고 밝게 만듭니다. 야외 인물이나 풍경에 씁니다.', grade: { exposure: 0.15, temperature: 28, tint: 4, saturation: 8 }, gamma: [0.97, 1, 1.05] },
  { id: 'night', title: '밤', tip: '어둡고 푸르게 가라앉힙니다. 밤 장면이나 긴장감이 필요한 컷에 씁니다.', grade: { exposure: -0.35, temperature: -22, contrast: 12, saturation: -12 }, gamma: [1.05, 1.02, 0.95] },
  { id: 'vivid', title: '선명한 색', tip: '채도를 크게 올립니다. 음식, 제품, 여행 장면의 색을 강조할 때 씁니다.', grade: { contrast: 6, saturation: 28 }, gamma: [1, 1, 1] },
];
export const LOOK_IDS: readonly string[] = LOOKS.map((l) => l.id);
export const validLook = (v: unknown): v is string => typeof v === 'string' && LOOK_IDS.includes(v);

const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
/** Strict: a plain object with only the six optional keys, each a finite number in its range. */
export function validGrade(v: unknown): v is EditorGrade {
  if (!plain(v)) return false;
  return Object.keys(v).every((k) => {
    const range = (GRADE_RANGE as Record<string, readonly [number, number] | undefined>)[k];
    const n = v[k];
    return !!range && typeof n === 'number' && Number.isFinite(n) && n >= range[0] && n <= range[1];
  });
}
/** A grade with zero (default) controls dropped, or null when nothing is left (absent, invalid, all zero). */
export function activeGrade(v: unknown): EditorGrade | null {
  if (!validGrade(v)) return null;
  const out: EditorGrade = {};
  for (const k of GRADE_KEYS) if (v[k]) out[k] = v[k];
  return Object.keys(out).length ? out : null;
}
/** Clamp arbitrary UI values into a valid grade; zeros are dropped, so the result may be `{}`. */
export function clampGrade(g: Partial<EditorGrade> | null | undefined): EditorGrade {
  const o = (plain(g) ? g : {}) as Record<string, unknown>;
  const out: EditorGrade = {};
  for (const k of GRADE_KEYS) {
    const n = o[k], [lo, hi] = GRADE_RANGE[k];
    const v = typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0;
    if (v) out[k] = v;
  }
  return out;
}
/** Returns a copy of the clip with the grade set (clamped), or removed when it is all zeros. */
export function withGrade<C extends EditorClip>(clip: C, grade: Partial<EditorGrade> | null): C {
  const { grade: _old, ...rest } = clip;
  const g = grade ? clampGrade(grade) : {};
  return (Object.keys(g).length ? { ...rest, grade: g } : rest) as C;
}
/** Returns a copy of the clip with the look set, or removed for null / an unknown id. */
export function withLook<C extends EditorClip>(clip: C, look: string | null): C {
  const { look: _old, ...rest } = clip;
  return (validLook(look) ? { ...rest, look } : rest) as C;
}

const r6 = (n: number) => Number(n.toFixed(6)) || 0;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
type Triple = [number, number, number];
export interface GradeMatrix {
  /** Stage 1: per-channel gain (exposure and white balance). */
  gain: Triple;
  /** Stage 2: feColorMatrix values, row-major R G B A x (r g b a offset); the offsets are always 0. */
  matrix: number[];
  /** Stage 3: C' = slope * C ^ gamma + offset per channel. */
  gamma: Triple;
  slope: Triple;
  offset: Triple;
  /** True when every stage is the identity (nothing to draw). */
  identity: boolean;
}
const IDENTITY_MATRIX = [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0];
/** The grade as numbers, every coefficient rounded to 6 decimals. An unknown look id counts as no look. */
export function gradeMatrix(grade?: EditorGrade | null, look?: string | null): GradeMatrix {
  const g = activeGrade(grade) ?? {};
  const l = LOOKS.find((x) => x.id === look);
  const sum = (k: GradeKey) => (g[k] ?? 0) + (l?.grade[k] ?? 0);
  const t = clamp(sum('temperature'), -100, 100) / 100, m = clamp(sum('tint'), -100, 100) / 100;
  const e = 2 ** (sum('exposure') / GRADE_GAMMA);
  const gain: Triple = [r6(e * (1 + 0.15 * t) * (1 + 0.05 * m)), r6(e * (1 - 0.1 * m)), r6(e * (1 - 0.15 * t) * (1 + 0.05 * m))];
  const s = clamp(1 + sum('saturation') / 100, 0, 2);
  const matrix = [...IDENTITY_MATRIX];
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) matrix[row * 5 + col] = r6((1 - s) * LUMA_709[col]! + (row === col ? s : 0));
  const k = 1 + sum('contrast') / 100, lift = clamp(sum('lift'), 0, 100) / 200;
  const slope = r6(k * (1 - lift)), offset = r6(GRADE_PIVOT * (1 - k) * (1 - lift) + lift);
  const gamma = (l ? [...l.gamma] : [1, 1, 1]) as Triple;
  const identity = gain.every((v) => v === 1) && matrix.every((v, i) => v === IDENTITY_MATRIX[i]) && gamma.every((v) => v === 1) && slope === 1 && offset === 0;
  return { gain, matrix, gamma, slope: [slope, slope, slope], offset: [offset, offset, offset], identity };
}
const to8 = (v: number) => Math.min(255, Math.max(0, Math.round(v)));
/** Reference pixel maths on 8-bit R'G'B' (0..255 integers in, integers out), rounding to 8 bits
 * after each stage exactly like the FFmpeg chain (checked against FFmpeg 9.1: identical for the test
 * table). The SVG filter, which keeps fractions between stages, agrees within +-2 per channel. */
export function applyGradeToRgb(r: number, g: number, b: number, grade?: EditorGrade | null, look?: string | null): [number, number, number] {
  const x = gradeMatrix(grade, look);
  const a = [to8(r * x.gain[0]), to8(g * x.gain[1]), to8(b * x.gain[2])] as const;
  // colorchannelmixer rounds each product to an integer before summing; the reference does the same.
  const mix = (row: number) => to8(Math.round(x.matrix[row * 5]! * a[0]) + Math.round(x.matrix[row * 5 + 1]! * a[1]) + Math.round(x.matrix[row * 5 + 2]! * a[2]));
  const c = [mix(0), mix(1), mix(2)];
  return c.map((v, i) => to8(255 * (x.slope[i]! * (v / 255) ** x.gamma[i]! + x.offset[i]!))) as [number, number, number];
}
const sameGain = (x: GradeMatrix) => x.gain.every((v) => v === 1);
const sameMatrix = (x: GradeMatrix) => x.matrix.every((v, i) => v === IDENTITY_MATRIX[i]);
const sameCurve = (x: GradeMatrix) => x.gamma.every((v) => v === 1) && x.slope.every((v) => v === 1) && x.offset.every((v) => v === 0);
/** FFmpeg video filters for a clip's grade and look, in order; [] when untouched. The chain starts
 * with `format=rgb24`; the exporter converts back to its output pixel format afterwards. Put it
 * after framing and before captions/graphics. */
export function gradeFilters(clip: Pick<EditorClip, 'grade' | 'look'>): string[] {
  const x = gradeMatrix(clip.grade, clip.look);
  if (x.identity) return [];
  const out = ['format=rgb24'];
  const ch = ['r', 'g', 'b'];
  if (!sameGain(x)) out.push(`lutrgb=${ch.map((c, i) => `${c}='clip(round(val*${x.gain[i]}),0,255)'`).join(':')}`);
  if (!sameMatrix(x))
    out.push(`colorchannelmixer=${ch.flatMap((row, i) => ch.map((col, j) => `${row}${col}=${x.matrix[i * 5 + j]}`)).join(':')}`);
  if (!sameCurve(x))
    out.push(`lutrgb=${ch.map((c, i) => `${c}='clip(round(255*(${x.slope[i]}*pow(val/255,${x.gamma[i]})+${x.offset[i]})),0,255)'`).join(':')}`);
  return out;
}
export interface GradeSvg {
  /** feComponentTransfer type="linear" slope per channel (intercept 0), or null when the stage is the identity. */
  gain: Triple | null;
  /** feColorMatrix type="matrix" `values`, or null. */
  matrix: string | null;
  /** feComponentTransfer type="gamma" per channel, or null. */
  curve: { amplitude: number; exponent: number; offset: number }[] | null;
}
/** The same numbers for an SVG filter, or null for an untouched clip. The <filter> MUST carry
 * color-interpolation-filters="sRGB" and its primitives must be chained in this order. */
export function gradeSvg(clip: Pick<EditorClip, 'grade' | 'look'>): GradeSvg | null {
  const x = gradeMatrix(clip.grade, clip.look);
  if (x.identity) return null;
  return {
    gain: sameGain(x) ? null : [...x.gain],
    matrix: sameMatrix(x) ? null : x.matrix.join(' '),
    curve: sameCurve(x) ? null : x.gamma.map((exponent, i) => ({ amplitude: x.slope[i]!, exponent, offset: x.offset[i]! })),
  };
}
/** Inner markup of the <filter> element (primitives only), '' for an untouched clip. */
export function gradeSvgMarkup(clip: Pick<EditorClip, 'grade' | 'look'>): string {
  const s = gradeSvg(clip);
  if (!s) return '';
  const ch = ['R', 'G', 'B'];
  return [
    s.gain ? `<feComponentTransfer>${ch.map((c, i) => `<feFunc${c} type="linear" slope="${s.gain![i]}" intercept="0"/>`).join('')}</feComponentTransfer>` : '',
    s.matrix ? `<feColorMatrix type="matrix" values="${s.matrix}"/>` : '',
    s.curve ? `<feComponentTransfer>${ch.map((c, i) => `<feFunc${c} type="gamma" amplitude="${s.curve![i]!.amplitude}" exponent="${s.curve![i]!.exponent}" offset="${s.curve![i]!.offset}"/>`).join('')}</feComponentTransfer>` : '',
  ].join('');
}

// ---------------------------------------------------------------------------------------------
// Video fades.
const fadeOk = (v: unknown, max: number) => v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max);
/** Strict: a plain object with only inMs/outMs. With `clipLengthMs` the fades must fit the clip. */
export function validVideoFade(v: unknown, clipLengthMs?: number): v is EditorVideoFade {
  if (!plain(v) || !Object.keys(v).every((k) => k === 'inMs' || k === 'outMs')) return false;
  const length = clipLengthMs === undefined ? Infinity : clipLengthMs;
  const max = Math.min(VIDEO_FADE_MAX_MS, length);
  if (!fadeOk(v.inMs, max) || !fadeOk(v.outMs, max)) return false;
  return ((v.inMs as number | undefined) ?? 0) + ((v.outMs as number | undefined) ?? 0) <= length;
}
/** Clamp to a clip length: fade-in first, fade-out to what is left; zeros are dropped. */
export function clampVideoFade(f: Partial<EditorVideoFade> | null | undefined, clipLengthMs: number): EditorVideoFade {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  const length = Number.isFinite(clipLengthMs) ? Math.max(0, Math.floor(clipLengthMs)) : 0;
  const inMs = Math.min(VIDEO_FADE_MAX_MS, length, n(f?.inMs));
  const outMs = Math.min(VIDEO_FADE_MAX_MS, length - inMs, n(f?.outMs));
  return { ...(inMs > 0 ? { inMs } : {}), ...(outMs > 0 ? { outMs } : {}) };
}
/** Returns a copy of the clip with the video fade set (clamped to the clip), or removed when both are 0. */
export function withVideoFade<C extends EditorClip>(clip: C, fade: Partial<EditorVideoFade> | null): C {
  const { videoFade: _old, ...rest } = clip;
  const f = fade ? clampVideoFade(fade, clip.outMs - clip.inMs) : {};
  return (Object.keys(f).length ? { ...rest, videoFade: f } : rest) as C;
}
/** Fade lengths in output frames for a clip rendered as `frames` frames (see the header). */
export function videoFadeFrames(clip: Pick<EditorClip, 'videoFade'>, frames: number): { inFrames: number; outFrames: number } {
  const f = validVideoFade(clip.videoFade) ? clip.videoFade : {};
  const total = Number.isFinite(frames) ? Math.max(0, Math.floor(frames)) : 0;
  const room = Math.max(0, total - 1);
  const inFrames = Math.min(room, Math.round(((f.inMs ?? 0) * VIDEO_FADE_FPS) / 1000));
  const outFrames = Math.min(room - inFrames, Math.round(((f.outMs ?? 0) * VIDEO_FADE_FPS) / 1000));
  return { inFrames, outFrames };
}
/** Brightness factor 0..1 of the clip's output frame `k` (0-based) out of `frames`; 1 outside the fades. */
export function videoFadeGain(clip: Pick<EditorClip, 'videoFade'>, k: number, frames: number): number {
  const { inFrames, outFrames } = videoFadeFrames(clip, frames);
  const total = Math.max(0, Math.floor(frames));
  if (!Number.isFinite(k) || total < 1) return 1;
  const i = Math.min(total - 1, Math.max(0, Math.floor(k)));
  let g = 1;
  if (inFrames > 0 && i < inFrames) g *= i / inFrames;
  if (outFrames > 0 && i > total - 1 - outFrames) g *= (total - 1 - i) / outFrames;
  return g;
}
/** FFmpeg `fade` filters for a clip rendered as `frames` output frames; [] without a fade. Put them
 * after the grade and before captions/graphics are drawn only if those should fade too: Cutroom
 * fades the picture, so they go BEFORE captions and graphics. */
export function videoFadeFilters(clip: Pick<EditorClip, 'videoFade'>, frames: number): string[] {
  const { inFrames, outFrames } = videoFadeFrames(clip, frames);
  const total = Math.max(0, Math.floor(frames));
  return [
    ...(inFrames > 0 ? [`fade=t=in:s=0:n=${inFrames}`] : []),
    ...(outFrames > 0 ? [`fade=t=out:s=${total - 1 - outFrames}:n=${outFrames}`] : []),
  ];
}
