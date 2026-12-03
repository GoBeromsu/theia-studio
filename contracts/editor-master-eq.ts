/** Optional 32-band graphic master EQ (X32-style GEQ). One maths for Web Audio preview and FFmpeg export.
 * Bands: ISO 266 nominal 1/3-octave centres 16 Hz .. 20 kHz (GEQ_BANDS_HZ, 32 values).
 * Each band is a constant-Q RBJ peaking biquad, Q = GEQ_Q (1/3 octave bandwidth = 4.318), gain
 * GEQ_RANGE_DB (-12..+12 dB) in 0.5 dB steps. FFmpeg: `equalizer=f=<hz>:t=q:w=4.318:g=<db>`; Web Audio:
 * BiquadFilterNode type 'peaking' with the same f/Q/gain (both RBJ cookbook), so preview = export.
 * Zero-gain bands emit nothing; a flat or bypassed EQ emits no filter at all (zero overhead).
 * Boosts can exceed 0 dBFS between stages: the export runs it in 32-bit float BEFORE loudness
 * normalisation and the true-peak limiter, so the final ceiling still holds (no hard clip). */
export const GEQ_BANDS_HZ = [16, 20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800,
  1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000] as const;
export const GEQ_BAND_COUNT = 32;
export const GEQ_Q = 4.318;
export const GEQ_RANGE_DB = [-12, 12] as const;
export const GEQ_STEP_DB = 0.5;
export interface EditorMasterEq {
  /** Exactly 32 gains in dB, one per GEQ_BANDS_HZ entry. */
  bands: number[];
  /** True = EQ kept but not applied (A/B). Absent = false. */
  bypass?: boolean;
}
export const flatGeq = (): number[] => Array(GEQ_BAND_COUNT).fill(0);
export const snapGeqDb = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.min(GEQ_RANGE_DB[1], Math.max(GEQ_RANGE_DB[0], Math.round(n / GEQ_STEP_DB) * GEQ_STEP_DB)) || 0;
};
export function validGeq(v: unknown): v is EditorMasterEq {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (!Object.keys(o).every((k) => k === 'bands' || k === 'bypass')) return false;
  if (o.bypass !== undefined && typeof o.bypass !== 'boolean') return false;
  return Array.isArray(o.bands) && o.bands.length === GEQ_BAND_COUNT &&
    o.bands.every((g) => typeof g === 'number' && Number.isFinite(g) && g >= GEQ_RANGE_DB[0] && g <= GEQ_RANGE_DB[1] && Number.isInteger(g / GEQ_STEP_DB));
}
/** Clamp UI input; null when flat and not bypassed (= omit the field). */
export function clampGeq(v: unknown): EditorMasterEq | null {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const src = Array.isArray(o.bands) ? o.bands : [];
  const bands = GEQ_BANDS_HZ.map((_, i) => snapGeqDb(src[i]));
  if (bands.every((g) => g === 0)) return null;
  return { bands, ...(o.bypass === true ? { bypass: true } : {}) };
}
/** Bands that actually filter: [] when absent, invalid, bypassed or flat. */
export function activeGeqBands(v: unknown): { hz: number; gainDb: number }[] {
  if (!validGeq(v) || v.bypass) return [];
  return v.bands.flatMap((g, i) => (g ? [{ hz: GEQ_BANDS_HZ[i]!, gainDb: g }] : []));
}
export function geqFilters(v: unknown): string[] {
  return activeGeqBands(v).map((b) => `equalizer=f=${b.hz}:t=q:w=${GEQ_Q}:g=${b.gainDb}`);
}
export function geqNodes(v: unknown): { type: 'biquad'; filter: 'peaking'; frequency: number; q: number; gainDb: number }[] {
  return activeGeqBands(v).map((b) => ({ type: 'biquad', filter: 'peaking', frequency: b.hz, q: GEQ_Q, gainDb: b.gainDb }));
}
const shape = (f: (hz: number) => number) => GEQ_BANDS_HZ.map((hz) => snapGeqDb(f(hz)));
export interface GeqPreset { id: string; ko: string; en: string; bands: number[] }
export const GEQ_PRESETS: readonly GeqPreset[] = [
  { id: 'flat', ko: '평탄', en: 'Flat', bands: flatGeq() },
  { id: 'rumble-cut', ko: '저역 잡음 제거', en: 'Rumble cut', bands: shape((hz) => (hz <= 25 ? -12 : hz <= 40 ? -6 : hz <= 50 ? -3 : 0)) },
  { id: 'voice-clarity', ko: '목소리 선명', en: 'Voice clarity', bands: shape((hz) => (hz < 63 ? -4 : hz >= 200 && hz <= 400 ? -2 : hz >= 2000 && hz <= 5000 ? 2.5 : 0)) },
  { id: 'warm', ko: '따뜻하게', en: 'Warm', bands: shape((hz) => (hz >= 80 && hz <= 250 ? 2 : hz >= 8000 ? -2 : 0)) },
  { id: 'bright', ko: '밝게', en: 'Bright', bands: shape((hz) => (hz >= 6300 && hz <= 16000 ? 3 : 0)) },
  { id: 'phone-safe', ko: '휴대폰 스피커', en: 'Phone speaker', bands: shape((hz) => (hz < 100 ? -6 : hz >= 1000 && hz <= 4000 ? 2 : 0)) },
];
/** Expected flat-sum magnitude (dB) of the active EQ at `hz` (RBJ peaking, 48 kHz), for a truthful
 * response curve — not a meter. */
export function geqResponseDb(v: unknown, hz: number, sampleRate = 48000): number {
  let db = 0;
  for (const b of activeGeqBands(v)) {
    const A = 10 ** (b.gainDb / 40), w0 = (2 * Math.PI * b.hz) / sampleRate, al = Math.sin(w0) / (2 * GEQ_Q), c = Math.cos(w0);
    const [b0, b1, b2, a0, a1, a2] = [1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A];
    const w = (2 * Math.PI * hz) / sampleRate, cr = Math.cos(w), ci = -Math.sin(w), c2r = Math.cos(2 * w), c2i = -Math.sin(2 * w);
    const nr = b0 + b1 * cr + b2 * c2r, ni = b1 * ci + b2 * c2i, dr = a0 + a1 * cr + a2 * c2r, di = a1 * ci + a2 * c2i;
    db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  return db;
}
