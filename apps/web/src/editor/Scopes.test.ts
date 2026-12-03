import { describe, expect, it } from 'vitest';
import { applyGradeToRgb, LOOKS } from '../../../../contracts/editor-grade.ts';
import { chroma, gradePixels, histogramBins, SKIN_TONE_DEG, vectorBins, vectorCell, VECTOR_SIZE, waveformBins } from './Scopes.tsx';

/** w x h RGBA image from a per-pixel colour function. */
const image = (w: number, h: number, at: (x: number, y: number) => [number, number, number]) => {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set([...at(x, y), 255], (y * w + x) * 4);
  return d;
};
describe('scope binning on synthetic images', () => {
  it('waveform: a horizontal ramp puts every column at its own level; a split frame gives two levels', () => {
    const ramp = image(256, 4, (x) => [x, x, x]), bins = waveformBins(ramp, 256, 4, 'y');
    for (const x of [0, 17, 128, 255]) { expect(bins[x * 256 + x]).toBe(4); expect(bins.subarray(x * 256, x * 256 + 256).reduce((a, b) => a + b, 0)).toBe(4); }
    const split = image(8, 2, (x) => (x < 4 ? [0, 0, 0] : [255, 255, 255])), s = waveformBins(split, 8, 2, 'y', 2);
    expect(s[0 * 256 + 0]).toBe(8); expect(s[1 * 256 + 255]).toBe(8); expect(s.reduce((a, b) => a + b, 0)).toBe(16);
  });
  it('parade: channels are binned separately', () => {
    const d = image(4, 1, () => [200, 100, 50]);
    expect(waveformBins(d, 4, 1, 0, 1)[200]).toBe(4); expect(waveformBins(d, 4, 1, 1, 1)[100]).toBe(4); expect(waveformBins(d, 4, 1, 2, 1)[50]).toBe(4);
  });
  it('histogram: counts per level for R, G, B and Rec.709 luma', () => {
    const h = histogramBins(image(10, 10, (x) => (x < 3 ? [255, 0, 0] : [10, 10, 10])));
    expect(h.r[255]).toBe(30); expect(h.r[10]).toBe(70); expect(h.g[0]).toBe(30); expect(h.y[54]).toBe(30); expect(h.y[10]).toBe(70);
    expect(h.y.reduce((a, b) => a + b, 0)).toBe(100);
  });
  it('vectorscope: greys sit in the centre, primaries at their Rec.709 angles, skin on the skin-tone line', () => {
    const c = VECTOR_SIZE / 2, grey = vectorBins(image(6, 6, (x) => [x * 40, x * 40, x * 40]));
    expect(grey[c * VECTOR_SIZE + c]).toBe(36);
    const angle = (r: number, g: number, b: number) => { const [cb, cr] = chroma(r, g, b); return (Math.atan2(cr, cb) * 180) / Math.PI; };
    expect(angle(255, 0, 0)).toBeCloseTo(103, 0);
    expect((angle(0, 0, 255) + 360) % 360).toBeCloseTo(355, 0);
    expect(Math.abs(angle(224, 172, 150) - SKIN_TONE_DEG)).toBeLessThan(12);
    const [x, y] = vectorCell(...chroma(255, 0, 0));
    expect(x).toBeLessThan(c); expect(y).toBe(0); // red: left of centre, top edge (Cr = +0.5)
    const red = vectorBins(image(2, 2, () => [255, 0, 0]));
    expect(red[y * VECTOR_SIZE + x]).toBe(4);
  });
  it('grades pixels exactly like the contract reference for every look and a manual grade', () => {
    const colours: [number, number, number][] = [[0, 0, 0], [255, 255, 255], [128, 128, 128], [200, 40, 90], [12, 180, 240], [250, 220, 30], [64, 64, 200]];
    const grades = [undefined, { exposure: 0.6, contrast: 20, saturation: -30, temperature: 40, tint: -25, lift: 12 }, { exposure: -1.5, saturation: 80 }];
    for (const look of [undefined, ...LOOKS.map((l) => l.id)]) for (const grade of grades) {
      const d = image(colours.length, 1, (x) => colours[x]!);
      gradePixels(d, grade, look);
      colours.forEach((c, i) => expect([d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]]).toEqual([...applyGradeToRgb(...c, grade, look), 255]));
    }
  });
});
