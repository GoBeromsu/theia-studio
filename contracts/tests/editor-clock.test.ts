import { describe, expect, it } from 'vitest';
import { clipFirstSourceMs, EDIT_FPS, frameAt, frameMs, frameShownAt } from '../editor-clock.ts';
import { frameAt as motionFrameAt, frameShownAt as motionShownAt } from '../editor-motion.ts';

describe('shared 30fps integer edit clock', () => {
  it('stamps every frame at ceil(k*100/3) integer ms without drift', () => {
    expect(EDIT_FPS).toBe(30);
    expect([0, 1, 2, 3, 4, 5, 6, 30, 108000].map(frameMs)).toEqual([0, 34, 67, 100, 134, 167, 200, 1000, 3_600_000]);
    for (let k = 0; k < 108_000; k++) {
      const ms = frameMs(k);
      expect(Number.isInteger(ms) && ms >= (k * 1000) / 30 && ms - (k * 1000) / 30 < 1).toBe(true);
    }
  });
  it('frameShownAt / frameAt are the inverse pair of the stamp table (brute force)', () => {
    let k = 0;
    for (let ms = 0; ms <= 20_000; ms++) {
      while (frameMs(k + 1) <= ms) k++;
      expect(frameShownAt(ms)).toBe(k); // largest stamp <= ms
      expect(frameAt(ms)).toBe(frameMs(k) === ms ? k : k + 1); // smallest stamp >= ms
      // Integer inputs: frameShownAt is identical to the legacy float rule.
      expect(frameShownAt(ms)).toBe(Math.floor((ms * 3) / 100));
    }
    expect(motionFrameAt).toBe(frameAt);
    expect(motionShownAt).toBe(frameShownAt);
  });
  it('documents the only differences from the legacy float clock', () => {
    // frameAt differs exactly at canonical stamps that are not whole 100ms multiples.
    const legacy = (ms: number) => Math.ceil((ms * 30) / 1000);
    const changed: number[] = [];
    for (let ms = 0; ms <= 1000; ms++) if (frameAt(ms) !== legacy(ms)) changed.push(ms);
    expect(changed).toEqual(Array.from({ length: 30 }, (_, k) => frameMs(k)).filter((ms) => ms % 100 !== 0));
    expect([frameAt(34), legacy(34), frameAt(67), legacy(67)]).toEqual([1, 2, 2, 3]);
    // Fractional input: only the sub-millisecond gap before a stamp differs (33.5ms is still frame 0).
    expect([frameShownAt(33.5), frameShownAt(33.99), frameShownAt(34), frameShownAt(34.7)]).toEqual([0, 0, 1, 1]);
    expect([frameAt(33.2), frameAt(34.2), frameAt(-5), frameShownAt(-5), frameAt(NaN)]).toEqual([1, 2, 0, 0, 0]);
  });
  it('picks the clip first source time from the canonical stamp of its first global frame', () => {
    expect(clipFirstSourceMs(67, 34)).toBe(67); // [34,67) removed: output frame 1 shows source 67ms => frame 2
    expect(frameShownAt(clipFirstSourceMs(67, 34))).toBe(2);
    expect(clipFirstSourceMs(1000, 10)).toBe(1024); // first frame at 34ms: 24ms into the clip
    expect(clipFirstSourceMs(500, 0)).toBe(500);
    // No accumulation: a far offset resolves exactly as from scratch.
    expect(clipFirstSourceMs(0, 3_600_001)).toBe(frameMs(frameAt(3_600_001)) - 3_600_001);
  });
});
