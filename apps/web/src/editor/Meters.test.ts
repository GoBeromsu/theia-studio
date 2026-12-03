import { describe, expect, it } from 'vitest';
import { holdPeak, HOLD_MS, Loudness, meterPos, peakDb, spectrumColumns, SPECTRUM_MAX_DB } from './Meters.tsx';
import { logPos } from './EqCurve.tsx';

const sine = (hz: number, amp: number, n: number, fs = 48_000, from = 0) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * (i + from)) / fs));
describe('meter maths', () => {
  it('peak in dBFS, with hold then fall', () => {
    expect(peakDb(sine(1000, 0.5, 4800))).toBeCloseTo(-6.02, 1);
    expect(peakDb(new Float32Array(64))).toBe(-Infinity);
    let h = holdPeak({ db: -Infinity, at: 0 }, -6, 100);
    expect(h).toEqual({ db: -6, at: 100 });
    h = holdPeak(h, -30, 100 + HOLD_MS - 1); expect(h.db).toBe(-6);
    h = holdPeak(h, -30, 100 + HOLD_MS + 500); expect(h.db).toBeCloseTo(-16, 5);
    h = holdPeak(h, -30, 100 + HOLD_MS + 5000); expect(h.db).toBe(-30);
    expect(meterPos(0)).toBe(1); expect(meterPos(-60)).toBe(0); expect(meterPos(-30)).toBe(0.5); expect(meterPos(-Infinity)).toBe(0);
  });
  it('short-term loudness: a stereo 997 Hz sine at -23 dBFS reads about -23 LUFS; +6 dB reads 6 LU more; silence is -inf', () => {
    const run = (amp: number) => {
      const l = new Loudness(48_000);
      for (let b = 0; b < 100; b++) { const x = sine(997, amp, 1600, 48_000, b * 1600); l.push(x, x, b * 33.3, 33.3); }
      return l.shortTerm()!;
    };
    const a = run(10 ** (-23 / 20));
    expect(a).toBeGreaterThan(-23.4); expect(a).toBeLessThan(-22.6);
    expect(run(10 ** (-17 / 20)) - a).toBeCloseTo(6, 1);
    const quiet = new Loudness(48_000);
    expect(quiet.shortTerm()).toBeNull();
    for (let b = 0; b < 20; b++) quiet.push(new Float32Array(1600), new Float32Array(1600), b * 33.3, 33.3);
    expect(quiet.shortTerm()).toBe(-Infinity);
  });
  it('K-weighting lifts highs and drops rumble', () => {
    const at = (hz: number) => { const l = new Loudness(48_000); for (let b = 0; b < 60; b++) { const x = sine(hz, 0.1, 1600, 48_000, b * 1600); l.push(x, x, b * 33.3, 33.3); } return l.shortTerm()!; };
    expect(at(8000) - at(997)).toBeGreaterThan(3); expect(at(30) - at(997)).toBeLessThan(-4);
  });
  it('spectrum: a 1 kHz bin lands on the 1 kHz column of the log axis', () => {
    const bins = new Float32Array(1024).fill(-120), hzPerBin = 24_000 / 1024;
    bins[Math.round(1000 / hzPerBin)] = SPECTRUM_MAX_DB;
    const cols = spectrumColumns(bins, 48_000, 200), peak = cols.indexOf(Math.max(...cols));
    expect(Math.abs(peak - logPos(1000) * 200)).toBeLessThanOrEqual(2);
    expect(cols[peak]).toBe(1); expect(cols[0]).toBe(0);
  });
});
