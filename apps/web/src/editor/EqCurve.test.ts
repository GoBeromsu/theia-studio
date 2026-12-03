import { describe, expect, it } from 'vitest';
import { AUDIO_FX_PRESETS, FX_AIR_HZ, FX_LOW_SHELF_HZ, FX_PRESENCE_HZ, fxNodes } from '../../../../contracts/editor-audio.ts';
import { biquad, curve, CURVE_POINTS, logPos, magnitudeDb, posHz, responseDb, type BiquadNode } from './EqCurve.tsx';

const FS = 48_000;
const only = (fx: object) => fxNodes(fx).nodes.filter((n): n is BiquadNode => n.type === 'biquad');
/** Independent check: evaluate H(z) = B(z)/A(z) with complex arithmetic at z = e^jw. */
function direct(n: BiquadNode, hz: number): number {
  const c = biquad(n, FS), w = (2 * Math.PI * hz) / FS;
  const poly = (k0: number, k1: number, k2: number) => [k0 + k1 * Math.cos(-w) + k2 * Math.cos(-2 * w), k1 * Math.sin(-w) + k2 * Math.sin(-2 * w)] as const;
  const [br, bi] = poly(c.b0, c.b1, c.b2), [ar, ai] = poly(c.a0, c.a1, c.a2);
  return 20 * Math.log10(Math.hypot(br, bi) / Math.hypot(ar, ai));
}
describe('EQ curve maths against fxNodes', () => {
  it('matches a direct evaluation of each biquad transfer function for every preset', () => {
    for (const p of AUDIO_FX_PRESETS) for (const n of only(p.fx)) for (const hz of [25, 80, 120, 500, 1000, 3500, 6500, 10_000, 18_000])
      expect(magnitudeDb(biquad(n, FS), hz, FS)).toBeCloseTo(direct(n, hz), 3);
  });
  it('gives the band gains the contract names: bell peak, shelf half-gain at the corner, -3 dB at the high-pass corner', () => {
    const [bell] = only({ presenceDb: 6 });
    expect(responseDb([bell!], FX_PRESENCE_HZ)).toBeCloseTo(6, 3);
    expect(Math.abs(responseDb([bell!], 100))).toBeLessThan(0.1);
    const [low] = only({ lowShelfDb: -8 });
    expect(responseDb([low!], FX_LOW_SHELF_HZ)).toBeCloseTo(-4, 2);
    expect(responseDb([low!], 20)).toBeLessThan(-7.3);
    expect(Math.abs(responseDb([low!], 5000))).toBeLessThan(0.05);
    const [air] = only({ airDb: 4 });
    expect(responseDb([air!], FX_AIR_HZ)).toBeCloseTo(2, 2);
    const [hpf] = only({ hpfHz: 100 });
    expect(responseDb([hpf!], 100)).toBeCloseTo(-3.01, 1);
    expect(responseDb([hpf!], 25)).toBeCloseTo(-24.1, 0); // 12 dB per octave, two octaves down
    const [ess] = only({ deEss: 0.5 });
    expect(responseDb([ess!], ess!.frequency)).toBeCloseTo(-4, 3);
  });
  it('sums the chain, is flat for no fx and ignores the compressor', () => {
    const fx = { hpfHz: 80, presenceDb: 3, airDb: 2, comp: { thresholdDb: -20, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 6 } };
    const nodes = fxNodes(fx).nodes;
    expect(responseDb(nodes, 3500)).toBeCloseTo(only(fx).reduce((s, n) => s + direct(n, 3500), 0), 6);
    expect(curve({}).every(([, db]) => db === 0)).toBe(true);
    expect(curve(fx)).toHaveLength(CURVE_POINTS);
  });
  it('maps 20 Hz..20 kHz logarithmically', () => {
    expect(logPos(20)).toBe(0); expect(logPos(20_000)).toBeCloseTo(1, 9); expect(logPos(632.45)).toBeCloseTo(0.5, 3);
    expect(posHz(logPos(1000))).toBeCloseTo(1000, 6);
  });
});
