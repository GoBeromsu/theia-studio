import { describe, expect, it } from 'vitest';
import {
  LADDER_DB, PEAK_FALL_DB_PER_S, PEAK_HOLD_MS, blockLevels, collar, consoleScopes, dragEncoder, dragFader, encoderPos, encoderValue,
  faderDb, faderPos, litCount, meterStep, scopeOfCommand, silentBallistics, snapGain,
} from './consoleMath.ts';

describe('fader law (X32 4-segment)', () => {
  it('hits the printed scale points', () => {
    expect(faderDb(1)).toBe(10);
    expect(faderDb(0.75)).toBe(0);
    expect(faderDb(0.5)).toBe(-10);
    expect(faderDb(0.25)).toBe(-30);
    expect(faderDb(0.0625)).toBe(-60);
    expect(faderDb(0)).toBe(-Infinity);
  });
  it('round-trips value <-> position over the clip-gain range', () => {
    for (let db = -60; db <= 10; db += 0.5) expect(faderDb(faderPos(db))).toBeCloseTo(db, 9);
    expect(faderPos(12)).toBe(1);
    expect(faderPos(-Infinity)).toBe(0);
  });
  it('is monotonic', () => {
    let last = -Infinity;
    for (let f = 0; f <= 1.0001; f += 0.01) { const d = faderDb(f); expect(d).toBeGreaterThanOrEqual(last); last = d; }
  });
  it('snaps to what clip gain stores and stops at -60', () => {
    expect(snapGain(-0.26)).toBe(-0.5);
    expect(snapGain(99)).toBe(12);
    expect(snapGain(-Infinity)).toBe(-60);
    expect(dragFader(0, 1000, 100, false)).toBe(-60);
    expect(dragFader(0, -1000, 100, false)).toBe(10);
    // Fine (Shift) moves a tenth as far.
    const coarse = dragFader(0, 20, 200, false), fine = dragFader(0, 20, 200, true);
    expect(coarse).toBeLessThan(fine); expect(fine).toBeLessThan(0);
  });
});

describe('encoders', () => {
  const lin = { min: -12, max: 12, step: 0.5 }, log = { min: 20, max: 300, step: 1, log: true };
  it('maps linear and log ranges both ways', () => {
    expect(encoderPos(0, lin)).toBe(0.5);
    expect(encoderValue(0.5, lin)).toBe(0);
    expect(encoderValue(0, log)).toBe(20);
    expect(encoderValue(1, log)).toBe(300);
    expect(encoderValue(encoderPos(80, log), log)).toBe(80);
  });
  it('drags with a fine mode and clamps', () => {
    expect(dragEncoder(0, -100, lin, false)).toBe(12);
    expect(dragEncoder(0, -100, lin, true)).toBe(1); // 0.05 of 24 dB = 1.2 -> snapped 1
    expect(dragEncoder(0, 1e6, lin, false)).toBe(-12);
  });
  it('lights a bipolar collar from the centre', () => {
    expect(collar(0, lin, 11, true)).toEqual({ from: 5, to: 5 });
    expect(collar(12, lin, 11, true)).toEqual({ from: 5, to: 10 });
    expect(collar(-12, lin, 11, true)).toEqual({ from: 0, to: 5 });
    expect(collar(300, log, 11, false)).toEqual({ from: 0, to: 10 });
  });
});

describe('meter ballistics', () => {
  it('is dark for silence', () => {
    const b = meterStep(silentBallistics(0), -Infinity, 0, 33);
    expect(litCount(b.peak)).toBe(0); expect(litCount(b.rms)).toBe(0); expect(b.hold).toBe(-Infinity);
  });
  it('attacks instantly, holds, then falls at the release rate', () => {
    let b = meterStep(silentBallistics(0), -6, 0.1, 10);
    expect(b.peak).toBe(-6); expect(b.hold).toBe(-6);
    b = meterStep(b, -Infinity, 0, 510);
    expect(b.peak).toBeCloseTo(-6 - 0.5 * PEAK_FALL_DB_PER_S, 6);
    expect(b.hold).toBe(-6); // still holding
    b = meterStep(b, -Infinity, 0, 10 + PEAK_HOLD_MS + 500);
    expect(b.hold).toBeLessThan(-6);
  });
  it('integrates RMS with a 300 ms time constant (63 % after one tau)', () => {
    let b = silentBallistics(0);
    for (let t = 10; t <= 300; t += 10) b = meterStep(b, 0, 1, t);
    expect(10 ** (b.rms / 10)).toBeCloseTo(1 - Math.exp(-1), 1);
  });
  it('measures a block', () => {
    const { peakDb, meanSquare } = blockLevels([0.5, -0.5, 0.5, -0.5]);
    expect(peakDb).toBeCloseTo(-6.02, 2); expect(meanSquare).toBeCloseTo(0.25, 6);
  });
  it('counts lit segments on the ladder', () => {
    expect(litCount(0)).toBe(LADDER_DB.length);
    expect(litCount(-60)).toBe(1);
    expect(litCount(-61)).toBe(0);
  });
});

describe('scope mapping', () => {
  it('splits clip, tracks and programme', () => {
    const s = consoleScopes({ clips: [], music: [] } as never, { id: 'a' });
    expect(s.map((x) => x.id)).toEqual(['clip', 'a1', 'main']);
    expect(s[0]!.scope.en).toBe('This clip only');
    expect(s[1]!.scope.en).toBe('All of A1');
    expect(s.at(-1)!.scope.en).toBe('Whole video');
    // Tracks have no level in the model; their only controls are the track switches M and S.
    expect(s[1]!.controls).toEqual(['set_track.muted', 'set_track.solo']);
    expect(s[0]!.controls.every((c) => c.startsWith('set_audio'))).toBe(true);
    expect(s.at(-1)!.controls.every((c) => c.startsWith('set_master') || c.startsWith('set_sequence'))).toBe(true);
  });
  it('adds A2 only with music and empties the clip strip without a selection', () => {
    const s = consoleScopes({ clips: [], music: [{ id: 'm' }] } as never, null);
    expect(s.map((x) => x.id)).toEqual(['clip', 'a1', 'a2', 'main']);
    expect(s[0]!.controls).toEqual([]);
    expect(consoleScopes({ clips: [], music: [{ id: 'm', lane: 3 }] } as never, null).map((x) => x.id)).toEqual(['clip', 'a1', 'a3', 'main']);
    expect(consoleScopes({ clips: [], music: [{ id: 'm' }, { id: 'n', lane: 3 }] } as never, null).map((x) => x.id)).toEqual(['clip', 'a1', 'a2', 'a3', 'main']);
  });
  it('names the scope of a command', () => {
    expect(scopeOfCommand('set_audio')).toBe('clip');
    expect(scopeOfCommand('set_master')).toBe('programme');
    expect(scopeOfCommand('trim_clip')).toBeNull();
  });
});
