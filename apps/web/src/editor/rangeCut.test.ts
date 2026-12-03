import { describe, expect, it } from 'vitest';
import {
  durationOf,
  sequenceCaptions,
  validateEditorProjectShape,
  type EditorProject,
} from '../../../../contracts/editor.ts';
import { frameShownAt, sequenceGraphics, type EditorGraphic } from '../../../../contracts/editor-motion.ts';
import { frameAt } from '../../../../contracts/editor-clock.ts';
import { cutRange, frameMs, snapFrame, stepFrame, usableRange } from './rangeCut.ts';

const base = (): EditorProject => ({
  version: 1,
  title: 'film',
  aspect: '16:9',
  muted: false,
  // a: seq [0,3000)  b: seq [3000,5000)  c (same asset as a): seq [5000,7000)
  clips: [
    { id: 'a', assetId: 'aa', inMs: 1000, outMs: 4000 },
    { id: 'b', assetId: 'bb', inMs: 7000, outMs: 9000 },
    { id: 'c', assetId: 'aa', inMs: 1000, outMs: 3000 },
  ],
  captions: [
    { id: 'cap1', clipId: 'a', startMs: 1500, endMs: 3500, text: 'spans middle of a' },
    { id: 'cap2', clipId: 'a', startMs: 3600, endMs: 4000, text: 'tail of a' },
    { id: 'cap3', clipId: 'b', startMs: 7000, endMs: 7400, text: 'head of b' },
    { id: 'cap4', clipId: 'c', startMs: 1500, endMs: 2500, text: 'repeat instance' },
  ],
  graphics: [
    { id: 'g1', clipId: 'a', kind: 'title', text: 'Title', startMs: 1200, endMs: 3900 },
    { id: 'g2', clipId: 'c', kind: 'callout', text: 'Same asset', startMs: 1500, endMs: 2500 },
  ],
});
const freeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
const seq = (p: EditorProject) => sequenceCaptions(p).map((c) => [c.id, c.seqStartMs, c.seqEndMs]);
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe('30fps frame clock', () => {
  it('frame boundaries are exact integer ms consistent with the motion clock', () => {
    for (let k = 0; k < 10000; k++) {
      const ms = frameMs(k);
      expect(Number.isInteger(ms)).toBe(true);
      expect(ms).toBe(k === 0 ? 0 : Math.ceil((k * 1000) / 30 - 1e-9));
      expect(frameShownAt(ms)).toBe(k);
      expect(frameShownAt(ms - 1)).toBe(k === 0 ? 0 : k - 1);
    }
    expect([0, 1, 2, 3, 30, 1800].map(frameMs)).toEqual([0, 34, 67, 100, 1000, 60000]);
  });
  it('stepping and snapping use the same stamps as the motion/caption frameAt rule', () => {
    for (let k = 0; k < 300; k++) {
      expect(stepFrame(frameMs(k), 1, 100_000)).toBe(frameMs(k + 1));
      expect(frameAt(stepFrame(frameMs(k), 1, 100_000))).toBe(k + 1);
      expect(snapFrame(frameMs(k) + 0.5, 100_000)).toBe(frameMs(k));
    }
    // Fractional input inside the sub-ms gap before a stamp stays on the earlier frame.
    expect(snapFrame(33.5, 1000)).toBe(0);
    expect(stepFrame(33.5, 1, 1000)).toBe(34);
  });
  it('adjacent steps are reversible and never drift over long runs', () => {
    const total = 600_000;
    let t = 0;
    for (let k = 1; k <= 18000; k++) {
      t = stepFrame(t, 1, total);
      expect(t).toBe(frameMs(k));
    }
    expect(t).toBe(600_000);
    for (let k = 17999; k >= 0; k--) {
      t = stepFrame(t, -1, total);
      expect(t).toBe(frameMs(k));
    }
    expect(stepFrame(frameMs(7), 1, total, 10)).toBe(frameMs(17));
    expect(stepFrame(frameMs(17), -1, total, 10)).toBe(frameMs(7));
    expect(stepFrame(0, -1, total)).toBe(0);
  });
  it('from inside a frame, steps land on the adjacent boundaries', () => {
    expect(stepFrame(50, 1, 1000)).toBe(67);
    expect(stepFrame(50, -1, 1000)).toBe(34);
    expect(stepFrame(33.9, -1, 1000)).toBe(0);
    expect(stepFrame(33.9, 1, 1000)).toBe(34);
  });
  it('respects a non-frame total end as its own stop', () => {
    const total = 1010; // last boundary is frame 30 at 1000ms
    expect(stepFrame(1000, 1, total)).toBe(1010);
    expect(stepFrame(1010, 1, total)).toBe(1010);
    expect(stepFrame(1010, -1, total)).toBe(1000);
    expect(stepFrame(1005, -1, total)).toBe(1000);
    expect(stepFrame(5000, -1, total)).toBe(1000);
    expect(stepFrame(967, 1, total, 5)).toBe(1010);
    expect(snapFrame(1005, total)).toBe(1000);
    expect(snapFrame(1010, total)).toBe(1010);
    expect(snapFrame(99999, total)).toBe(1010);
  });
  it('snaps to the start of the displayed frame and guards bad input', () => {
    expect(snapFrame(66, 1000)).toBe(34);
    expect(snapFrame(67, 1000)).toBe(67);
    expect(snapFrame(-5, 1000)).toBe(0);
    expect(snapFrame(NaN, 1000)).toBe(0);
    expect(snapFrame(500, 0)).toBe(0);
    expect(stepFrame(NaN, 1, 1000)).toBe(34);
    expect(stepFrame(0, 1, NaN)).toBe(0);
    expect(stepFrame(0, 1, 1000, 0)).toBe(34);
    expect(stepFrame(0, 1, 1000, 2.5)).toBe(34);
  });
});

describe('usableRange', () => {
  it('keeps exact selected marks, including non-grid caption/clip edges, without re-snapping', () => {
    expect(usableRange({ inMs: 550, outMs: 4750 }, 7000)).toEqual({ startMs: 550, endMs: 4750 });
    expect(usableRange({ inMs: 1010, outMs: 2020 }, 7000)).toEqual({ startMs: 1010, endMs: 2020 });
    expect(usableRange({ inMs: 34, outMs: 67 }, 7000)).toEqual({ startMs: 34, endMs: 67 });
    expect(usableRange({ inMs: 0, outMs: 7000 }, 7010)).toEqual({ startMs: 0, endMs: 7000 });
    expect(usableRange({ inMs: 100, outMs: 7010 }, 7010)).toEqual({ startMs: 100, endMs: 7010 });
    expect(usableRange({ inMs: 1000, outMs: 1001 }, 7000)).toEqual({ startMs: 1000, endMs: 1001 });
    // Only sub-millisecond fractions (e.g. from video.currentTime) are normalized to integer ms.
    expect(usableRange({ inMs: 549.6, outMs: 4750.4 }, 7000)).toEqual({ startMs: 550, endMs: 4750 });
  });
  it('a non-grid caption range cuts exactly that caption, not a neighbouring sliver', () => {
    const p: EditorProject = {
      ...base(),
      clips: [{ id: 'v', assetId: 'aa', inMs: 0, outMs: 6000 }],
      captions: [
        { id: 'before', clipId: 'v', startMs: 0, endMs: 550, text: 'before' },
        { id: 'line', clipId: 'v', startMs: 550, endMs: 4750, text: 'line' },
        { id: 'after', clipId: 'v', startMs: 4750, endMs: 6000, text: 'after' },
      ],
      graphics: [],
    };
    const r = usableRange({ inMs: 550, outMs: 4750 }, durationOf(p))!;
    const next = cutRange(p, r.startMs, r.endMs);
    expect(next.clips.map((c) => [c.id, c.inMs, c.outMs])).toEqual([
      ['v', 0, 550],
      ['v_c4750', 4750, 6000],
    ]);
    expect(next.captions).toEqual([
      p.captions[0],
      { ...p.captions[2], clipId: 'v_c4750' },
    ]);
    expect(seq(next)).toEqual([
      ['before', 0, 550],
      ['after', 550, 1800],
    ]);
  });
  it('rejects missing, outside, inverted, zero-length and whole-timeline marks without clamping', () => {
    expect(usableRange({ inMs: null, outMs: 2000 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 1000, outMs: null }, 7000)).toBeNull();
    expect(usableRange({ inMs: 1000, outMs: 1000 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 1000, outMs: 1000.4 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 2000, outMs: 1000 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 0, outMs: 7000 }, 7000)).toBeNull();
    expect(usableRange({ inMs: -50, outMs: 1000 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 100, outMs: 7001 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 100, outMs: 1e9 }, 7000)).toBeNull();
    expect(usableRange({ inMs: NaN, outMs: 10 }, 7000)).toBeNull();
    expect(usableRange({ inMs: 0, outMs: 10 }, 0)).toBeNull();
    expect(usableRange({ inMs: 0, outMs: 10 }, 7000.5)).toBeNull();
  });
});

describe('cutRange', () => {
  it('splits one clip, copies spanning overlays with stable derived ids, ripples later cues', () => {
    const p = freeze(base());
    const next = cutRange(p, 1000, 2000); // source 2000..3000 of clip a
    expect(next.clips).toEqual([
      { id: 'a', assetId: 'aa', inMs: 1000, outMs: 2000 },
      { id: 'a_c3000', assetId: 'aa', inMs: 3000, outMs: 4000 },
      p.clips[1],
      p.clips[2],
    ]);
    expect(next.captions.slice(0, 3)).toEqual([
      { id: 'cap1', clipId: 'a', startMs: 1500, endMs: 2000, text: 'spans middle of a' },
      { id: 'cap1_c3000', clipId: 'a_c3000', startMs: 3000, endMs: 3500, text: 'spans middle of a' },
      { id: 'cap2', clipId: 'a_c3000', startMs: 3600, endMs: 4000, text: 'tail of a' },
    ]);
    expect(next.graphics?.map((g) => [g.id, g.clipId, g.startMs, g.endMs])).toEqual([
      ['g1', 'a', 1200, 2000],
      ['g1_c3000', 'a_c3000', 3000, 3900],
      ['g2', 'c', 1500, 2500],
    ]);
    expect(seq(next)).toEqual([
      ['cap1', 500, 1000],
      ['cap1_c3000', 1000, 1500],
      ['cap2', 1600, 2000],
      ['cap3', 2000, 2400],
      ['cap4', 4500, 5500],
    ]);
    expect(durationOf(next)).toBe(6000);
    expect(validateEditorProjectShape(next)).toBe(true);
    expect(cutRange(p, 1000, 2000)).toEqual(next); // deterministic
    expect(p).toEqual(base()); // input untouched (and frozen)
  });
  it('cuts across clips: tail-trims, drops covered clips and head-trims with ripple', () => {
    const p = freeze(base());
    const next = cutRange(p, 2000, 5500); // tail of a, all of b, head of c
    expect(next.clips).toEqual([
      { id: 'a', assetId: 'aa', inMs: 1000, outMs: 3000 },
      { id: 'c', assetId: 'aa', inMs: 1500, outMs: 3000 },
    ]);
    expect(ids(next.captions)).toEqual(['cap1', 'cap4']); // cap2 (tail of a) and cap3 (clip b) dropped
    expect(next.captions[0]).toMatchObject({ startMs: 1500, endMs: 3000 });
    expect(next.captions[1]).toBe(p.captions[3]); // untouched cue kept by identity
    expect(next.graphics?.map((g) => [g.id, g.clipId, g.startMs, g.endMs])).toEqual([
      ['g1', 'a', 1200, 3000],
      ['g2', 'c', 1500, 2500],
    ]);
    expect(seq(next)).toEqual([
      ['cap1', 500, 2000],
      ['cap4', 2000, 3000],
    ]);
    expect(durationOf(next)).toBe(3500);
    expect(validateEditorProjectShape(next)).toBe(true);
  });
  it('affects only the marked instance of a repeated asset', () => {
    const p = base();
    const next = cutRange(p, 5000, 5800); // head of c only (same asset/source as a)
    expect(next.clips[0]).toBe(p.clips[0]);
    expect(next.clips[2]).toEqual({ id: 'c', assetId: 'aa', inMs: 1800, outMs: 3000 });
    expect(next.captions.find((c) => c.id === 'cap1')).toBe(p.captions[0]);
    expect(next.captions.find((c) => c.id === 'cap4')).toMatchObject({ clipId: 'c', startMs: 1800, endMs: 2500 });
    expect(next.graphics?.find((g) => g.id === 'g1')).toBe(p.graphics![0]);
  });
  it('drops overlay fragments shorter than one frame but keeps clip slivers exactly', () => {
    const p = base();
    const next = cutRange(p, 520, 3000); // keeps source 1000..1520 of a; cap1 would be 1500..1520 (20ms)
    expect(next.clips[0]).toEqual({ id: 'a', assetId: 'aa', inMs: 1000, outMs: 1520 });
    expect(next.captions.some((c) => c.id.startsWith('cap1'))).toBe(false);
    expect(next.graphics?.[0]).toMatchObject({ id: 'g1', startMs: 1200, endMs: 1520 });
    const sliver = cutRange(p, 5, 3000);
    expect(sliver.clips[0]).toEqual({ id: 'a', assetId: 'aa', inMs: 1000, outMs: 1005 });
    expect(durationOf(sliver)).toBe(4005);
  });
  it('cutting [34,67) (output frame 1) gives the clips the FFmpeg export test renders', () => {
    const p: EditorProject = { ...base(), clips: [{ id: 'v', assetId: 'aa', inMs: 0, outMs: 1000 }], captions: [], graphics: [] };
    const r = usableRange({ inMs: stepFrame(0, 1, 1000), outMs: stepFrame(0, 1, 1000, 2) }, 1000)!;
    expect(r).toEqual({ startMs: 34, endMs: 67 });
    expect(cutRange(p, r.startMs, r.endMs).clips).toEqual([
      { id: 'v', assetId: 'aa', inMs: 0, outMs: 34 },
      { id: 'v_c67', assetId: 'aa', inMs: 67, outMs: 1000 },
    ]);
  });
  it('removes exactly the frames between adjacent frame marks', () => {
    const p = base();
    const r = usableRange({ inMs: stepFrame(1000, 1, 7000), outMs: stepFrame(1000, 1, 7000, 2) }, 7000)!;
    expect(r).toEqual({ startMs: 1034, endMs: 1067 });
    const next = cutRange(p, r.startMs, r.endMs);
    expect(durationOf(next)).toBe(7000 - 33);
    expect(next.clips.slice(0, 2).map((c) => [c.id, c.inMs, c.outMs])).toEqual([
      ['a', 1000, 2034],
      ['a_c2067', 2067, 4000],
    ]);
    expect(validateEditorProjectShape(next)).toBe(true);
  });
  it('avoids derived-id collisions and keeps ids within the contract length', () => {
    const p = base();
    p.clips.push({ id: 'a_c3000', assetId: 'zz', inMs: 0, outMs: 1000 });
    p.captions.push({ id: 'cap1_c3000', clipId: 'a_c3000', startMs: 0, endMs: 500, text: 'x' });
    const next = cutRange(p, 1000, 2000);
    expect(ids(next.clips)).toEqual(['a', 'a_c3000_2', 'b', 'c', 'a_c3000']);
    expect(next.captions[1]).toMatchObject({ id: 'cap1_c3000_2', clipId: 'a_c3000_2' });
    expect(new Set(ids(next.captions)).size).toBe(next.captions.length);
    const long = 'x'.repeat(96);
    const q: EditorProject = { ...base(), clips: [{ id: long, assetId: 'aa', inMs: 0, outMs: 3000 }], captions: [], graphics: [] };
    const cut = cutRange(q, 1000, 2000);
    expect(cut.clips[1]!.id).toHaveLength(96);
    expect(cut.clips[1]!.id.endsWith('_c2000')).toBe(true);
    expect(validateEditorProjectShape(cut)).toBe(true);
  });
  it('rejects invalid, empty, whole-timeline and overflowing cuts by returning the same object', () => {
    const p = base();
    for (const [a, b] of [
      [1000, 1000],
      [2000, 1000],
      [-1, 500],
      [0, 7001],
      [0, 7000],
      [1.5, 2000],
      [NaN, 2000],
      [0, Infinity],
    ] as const)
      expect(cutRange(p, a, b)).toBe(p);
    const bad = { ...p, captions: [{ ...p.captions[0]!, endMs: 4100 }] };
    expect(cutRange(bad, 0, 100)).toBe(bad);
    const empty: EditorProject = { ...p, clips: [], captions: [], graphics: [] };
    expect(cutRange(empty, 0, 1)).toBe(empty);
    // 32 graphics all spanning the cut: splitting would make 64 > MAX_GRAPHICS.
    const full: EditorProject = {
      ...p,
      graphics: Array.from({ length: 32 }, (_, i): EditorGraphic => ({
        id: `g${i}`, clipId: 'a', kind: 'title', text: `T${i}`, startMs: 1100, endMs: 3900,
      })),
    };
    expect(cutRange(full, 1000, 2000)).toBe(full);
    expect(full.graphics).toHaveLength(32);
    expect(cutRange(full, 0, 2000).graphics).toHaveLength(32); // trimming (no split) is fine
  });
  it('keeps graphics absent when absent and graphic frames line up after ripple', () => {
    const { graphics: _g, ...noG } = base();
    const next = cutRange(noG, 1000, 2000);
    expect('graphics' in next).toBe(false);
    const withG = cutRange(base(), 1000, 2000);
    expect(sequenceGraphics(withG).map((g) => [g.id, g.seqStartMs, g.seqEndMs, g.startFrame])).toEqual([
      ['g1', 200, 1000, 6],
      ['g1_c3000', 1000, 1900, 30],
      ['g2', 4500, 5500, 135],
    ]);
  });
});
