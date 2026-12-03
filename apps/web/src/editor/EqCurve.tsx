import { useMemo } from 'react';
import { fxNodes, type EditorAudioFx, type FxNode } from '../../../../contracts/editor-audio.ts';

/** Frequency response of the fx chain's filters, from the node list `fxNodes` hands the preview. The coefficients are
 * the RBJ cookbook biquads the contract names (FFmpeg highpass/lowshelf/equalizer/highshelf use the same ones):
 * Q is linear, shelves have slope S = 1. The compressor and make-up gain are not part of the curve. */
export type BiquadNode = Extract<FxNode, { type: 'biquad' }>;
export interface Coeffs { b0: number; b1: number; b2: number; a0: number; a1: number; a2: number }
export const EQ_SAMPLE_RATE = 48_000;
export const FREQ_MIN = 20, FREQ_MAX = 20_000;
export const FREQ_GRID = [100, 1000, 10_000] as const;
/** 0..1 along a logarithmic 20 Hz..20 kHz axis. */
export const logPos = (hz: number): number => Math.log(Math.min(FREQ_MAX, Math.max(FREQ_MIN, hz)) / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN);
export const posHz = (t: number): number => FREQ_MIN * (FREQ_MAX / FREQ_MIN) ** t;

export function biquad(n: BiquadNode, fs = EQ_SAMPLE_RATE): Coeffs {
  const w = (2 * Math.PI * n.frequency) / fs, cos = Math.cos(w), sin = Math.sin(w), A = 10 ** (n.gainDb / 40);
  if (n.filter === 'highpass') {
    const alpha = sin / (2 * n.q);
    return { b0: (1 + cos) / 2, b1: -(1 + cos), b2: (1 + cos) / 2, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
  }
  if (n.filter === 'peaking') {
    const alpha = sin / (2 * n.q);
    return { b0: 1 + alpha * A, b1: -2 * cos, b2: 1 - alpha * A, a0: 1 + alpha / A, a1: -2 * cos, a2: 1 - alpha / A };
  }
  const k = 2 * Math.sqrt(A) * (sin / 2) * Math.SQRT2; // 2 sqrt(A) alpha with S = 1
  if (n.filter === 'lowshelf') return {
    b0: A * (A + 1 - (A - 1) * cos + k), b1: 2 * A * (A - 1 - (A + 1) * cos), b2: A * (A + 1 - (A - 1) * cos - k),
    a0: A + 1 + (A - 1) * cos + k, a1: -2 * (A - 1 + (A + 1) * cos), a2: A + 1 + (A - 1) * cos - k,
  };
  return {
    b0: A * (A + 1 + (A - 1) * cos + k), b1: -2 * A * (A - 1 + (A + 1) * cos), b2: A * (A + 1 + (A - 1) * cos - k),
    a0: A + 1 - (A - 1) * cos + k, a1: 2 * (A - 1 - (A + 1) * cos), a2: A + 1 - (A - 1) * cos - k,
  };
}
/** |H(e^jw)| in dB at `hz`. */
export function magnitudeDb(c: Coeffs, hz: number, fs = EQ_SAMPLE_RATE): number {
  const w = (2 * Math.PI * hz) / fs, c1 = Math.cos(w), c2 = Math.cos(2 * w);
  const num = c.b0 * c.b0 + c.b1 * c.b1 + c.b2 * c.b2 + 2 * (c.b0 * c.b1 + c.b1 * c.b2) * c1 + 2 * c.b0 * c.b2 * c2;
  const den = c.a0 * c.a0 + c.a1 * c.a1 + c.a2 * c.a2 + 2 * (c.a0 * c.a1 + c.a1 * c.a2) * c1 + 2 * c.a0 * c.a2 * c2;
  return 10 * Math.log10(Math.max(1e-12, num) / Math.max(1e-12, den));
}
/** Sum of every biquad of the chain at `hz`, in dB (0 for an empty chain). */
export function responseDb(nodes: readonly FxNode[], hz: number, fs = EQ_SAMPLE_RATE): number {
  let db = 0;
  for (const n of nodes) if (n.type === 'biquad') db += magnitudeDb(biquad(n, fs), hz, fs);
  return db;
}
export const CURVE_POINTS = 96, CURVE_RANGE_DB = 18;
/** The curve as [x 0..1, dB] pairs along the log axis. */
export function curve(fx: EditorAudioFx | null | undefined, points = CURVE_POINTS): [number, number][] {
  const { nodes } = fxNodes(fx ?? {});
  return Array.from({ length: points }, (_, i) => { const t = i / (points - 1); return [t, responseDb(nodes, posHz(t))] as [number, number]; });
}

const W = 240, H = 64;
const y = (db: number) => H / 2 - (Math.max(-CURVE_RANGE_DB, Math.min(CURVE_RANGE_DB, db)) / CURVE_RANGE_DB) * (H / 2 - 2);
/** Live response curve of the strip (high-pass, de-esser stand-in and the three EQ bands). */
export function EqCurve({ fx }: { fx: EditorAudioFx | null | undefined }) {
  const d = useMemo(() => curve(fx).map(([t, db], i) => `${i ? 'L' : 'M'}${(t * W).toFixed(1)} ${y(db).toFixed(1)}`).join(''), [fx]);
  return <svg className="ed-eq" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="EQ 응답 곡선" data-testid="eq-curve">
    {FREQ_GRID.map((hz) => <line key={hz} className="ed-eq-grid" x1={logPos(hz) * W} x2={logPos(hz) * W} y1={0} y2={H}/>)}
    <line className="ed-eq-grid" x1={0} x2={W} y1={H / 2} y2={H / 2}/>
    <path className="ed-eq-fill" d={`${d}L${W} ${H / 2}L0 ${H / 2}Z`}/>
    <path className="ed-eq-line" d={d}/>
  </svg>;
}
/** 100 · 1k · 10k under a log-frequency plot. */
export function FreqAxis() {
  return <div className="ed-freq-axis" aria-hidden="true">
    {FREQ_GRID.map((hz) => <span key={hz} style={{ left: `${logPos(hz) * 100}%` }}>{hz >= 1000 ? `${hz / 1000}k` : hz}</span>)}
  </div>;
}
