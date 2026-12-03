import { describe, expect, it } from 'vitest';
import { CLUSTER_W, LOD_PX, RUN_GAP_MS, clusterChips, cutMarks, lodRuns } from './Timeline.tsx';

type Cap = { id: string; seqStartMs: number; seqEndMs: number };
const range = (c: Cap) => [c.seqStartMs, c.seqEndMs] as const;
/** `n` captions of `len` ms, `gap` ms apart, from `from`. */
const caps = (n: number, len: number, gap: number, from = 0, tag = 'c'): Cap[] => Array.from({ length: n }, (_, i) => ({ id: `${tag}${i}`, seqStartMs: from + i * (len + gap), seqEndMs: from + i * (len + gap) + len }));
const opt = { minPx: LOD_PX, gapMs: RUN_GAP_MS };

describe('timeline level of detail', () => {
  it('readable zoom: every caption stays its own clip', () => {
    const r = lodRuns(caps(20, 1000, 80), range, 0.05, opt); // 50 px each
    expect(r.clips).toHaveLength(20); expect(r.runs).toEqual([]);
  });
  it('zoomed out: adjacent captions are one run, a pause longer than 1.5 s starts a new one', () => {
    const items = [...caps(37, 1000, 80), ...caps(12, 1000, 80, 37 * 1080 + 2000, 'd')];
    const r = lodRuns(items, range, 0.01, opt); // 10 px each, 1.5 s = 15 px
    expect(r.clips).toEqual([]);
    expect(r.runs.map(x => x.items.length)).toEqual([37, 12]);
    expect(r.runs[0]).toMatchObject({ start: 0, end: 36 * 1080 + 1000 });
  });
  it('488 captions at fit zoom: the number of bars is bounded by pixels, not by captions', () => {
    // 24 minutes in 1300 px; a 2 s pause after every 9th caption is narrower than a visible gap, so it does not split a bar.
    const items: Cap[] = []; let t = 0;
    for (let i = 0; i < 488; i++) { items.push({ id: `c${i}`, seqStartMs: t, seqEndMs: t + 2400 }); t += 2400 + (i % 9 === 8 ? 2000 : 500); }
    const scale = 1300 / t, r = lodRuns(items, range, scale, opt);
    expect(r.clips).toEqual([]);
    expect(r.runs.length).toBeLessThanOrEqual(1300 / 6);
    expect(r.runs.length).toBeLessThan(10);
    expect(r.runs.reduce((n, x) => n + x.items.length, 0)).toBe(488);
  });
  it('a wide or kept item is a clip and ends the run on both sides', () => {
    const items = caps(6, 1000, 50); items[2] = { ...items[2]!, seqEndMs: items[2]!.seqStartMs + 1040 };
    const kept = lodRuns(items, range, 0.01, { ...opt, keep: c => c.id === 'c2' });
    expect(kept.clips.map(c => c.id)).toEqual(['c2']);
    expect(kept.runs.map(x => x.items.map(c => c.id))).toEqual([['c0', 'c1'], ['c3', 'c4', 'c5']]);
    const wide = [...caps(2, 1000, 50), { id: 'w', seqStartMs: 2100, seqEndMs: 9000 }, ...caps(2, 1000, 50, 9050, 'd')];
    expect(lodRuns(wide, range, 0.01, opt).clips.map(c => c.id)).toEqual(['w']);
  });
  it('overlapping marker chips become one counted chip; blocks and lone chips are untouched', () => {
    const g = (id: string, s: number, e: number, chip: boolean) => ({ id, seqStartMs: s, seqEndMs: e, chip });
    const scale = 0.01, reach = (CLUSTER_W + 2) / scale; // 3200 ms
    const out = clusterChips([g('a', 0, 500, true), g('b', 1000, 1500, true), g('c', 2000, 2600, true), g('block', 2500, 9000, false), g('d', reach + 10, reach + 400, true)], scale);
    expect(out.map(x => [x.id, x.cluster?.map(c => c.id)])).toEqual([['a', ['a', 'b', 'c']], ['block', undefined], ['d', undefined]]);
    expect(out[0]).toMatchObject({ seqStartMs: 0, seqEndMs: 2600 });
  });
  it('cut marks are one background image and skip cuts closer than 4 px', () => {
    expect(cutMarks([], 0, 1000, 0.1)).toBeUndefined();
    const img = cutMarks([100, 110, 500], 0, 1000, 0.1)!; // 110 is 1 px after 100
    expect(img.match(/var\(--tl-cut\) \d+%/g)).toEqual(['var(--tl-cut) 10%', 'var(--tl-cut) 50%']);
    expect(cutMarks([0, 1000], 0, 1000, 1)).toBeUndefined();
  });
});
