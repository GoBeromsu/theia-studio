import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorClip, type EditorProject } from '../editor.ts';
import {
  GRADE_PIVOT, LOOKS, LOOK_IDS, activeGrade, applyGradeToRgb, clampGrade, clampVideoFade, gradeFilters, gradeMatrix, gradeSvg, gradeSvgMarkup, validGrade, validLook,
  validVideoFade, videoFadeFilters, videoFadeFrames, videoFadeGain, withGrade, withLook, withVideoFade, type EditorGrade,
} from '../editor-grade.ts';
import { applyCommands } from '../editor-commands.ts';
import { splitAt, trimClip } from '../editor-edit.ts';
import { cutRange } from '../editor-range.ts';
import { ctx, freeze, pro, rng } from './editor-pro-fixture.ts';

type Rgb = [number, number, number];
const COLOURS: Rgb[] = [[0, 0, 0], [255, 255, 255], [128, 128, 128], [111, 111, 111], [200, 50, 30], [20, 180, 90], [10, 40, 220], [250, 240, 60], [90, 90, 160], [255, 0, 0], [0, 255, 0], [0, 0, 255], [16, 16, 16], [235, 235, 235]];
const GRADES: { grade?: EditorGrade; look?: string }[] = [
  { grade: { exposure: 1 } }, { grade: { exposure: -2, lift: 50 } }, { grade: { contrast: 50, saturation: 100, temperature: 100, tint: -100 } },
  { grade: { contrast: -50, saturation: -100 } }, { grade: { temperature: -100, tint: 100, lift: 20 } }, { grade: { saturation: 37.5, exposure: 0.33 } },
  ...LOOKS.map((l) => ({ look: l.id })), ...LOOKS.map((l) => ({ look: l.id, grade: { exposure: 0.4, contrast: -15, saturation: 20, temperature: 10, tint: -10, lift: 5 } })),
  { grade: { exposure: 2, temperature: 100, tint: 100, saturation: 100 }, look: 'golden' },
];
const clip8 = (v: number) => Math.min(255, Math.max(0, Math.round(v)));
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
/** A tiny FFmpeg stand-in: evaluates exactly the filter strings gradeFilters prints. */
function runFfmpeg(filters: string[], rgb: Rgb): Rgb {
  let c = [...rgb] as Rgb;
  for (const f of filters) {
    if (f === 'format=rgb24') continue;
    const [name, args] = [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)];
    if (name === 'colorchannelmixer') {
      const k = Object.fromEntries(args.split(':').map((x) => x.split('=') as [string, string]).map(([a, b]) => [a, Number(b)]));
      expect(Object.values(k).every((v) => Number.isFinite(v) && v >= -2 && v <= 2), f).toBe(true);
      const row = (r: string) => clip8(Math.round(k[`${r}r`]! * c[0]) + Math.round(k[`${r}g`]! * c[1]) + Math.round(k[`${r}b`]! * c[2]));
      c = [row('r'), row('g'), row('b')];
    } else if (name === 'lutrgb') {
      const parts = [...args.matchAll(/([rgb])='([^']*)'/g)];
      expect(parts.map((m) => m[1])).toEqual(['r', 'g', 'b']);
      c = parts.map((m, i) => {
        const gain = /^clip\(round\(val\*([-\d.e]+)\),0,255\)$/.exec(m[2]!);
        if (gain) return clip8(c[i]! * Number(gain[1]));
        const curve = /^clip\(round\(255\*\(([-\d.e]+)\*pow\(val\/255,([-\d.e]+)\)\+([-\d.e]+)\)\),0,255\)$/.exec(m[2]!);
        if (!curve) throw new Error(`unexpected lutrgb expression ${m[2]}`);
        return clip8(255 * (Number(curve[1]) * (c[i]! / 255) ** Number(curve[2]) + Number(curve[3])));
      }) as Rgb;
    } else throw new Error(`unexpected filter ${f}`);
  }
  return c;
}
/** An SVG filter stand-in with sRGB interpolation: float values, clamped to 0..1 after each primitive. */
function runSvg(svg: ReturnType<typeof gradeSvg>, rgb: Rgb): Rgb {
  let c = rgb.map((v) => v / 255);
  if (!svg) return rgb;
  if (svg.gain) c = c.map((v, i) => clamp01(v * svg.gain![i]!));
  if (svg.matrix) {
    const m = svg.matrix.split(' ').map(Number);
    expect(m).toHaveLength(20);
    c = [0, 1, 2].map((r) => clamp01(m[r * 5]! * c[0]! + m[r * 5 + 1]! * c[1]! + m[r * 5 + 2]! * c[2]! + m[r * 5 + 3]! + m[r * 5 + 4]!));
  }
  if (svg.curve) c = c.map((v, i) => clamp01(svg.curve![i]!.amplitude * v ** svg.curve![i]!.exponent + svg.curve![i]!.offset));
  return c.map((v) => Math.round(v * 255)) as Rgb;
}

describe('grade maths', () => {
  it('no grade and no look is the identity and emits nothing', () => {
    for (const g of [undefined, null, {}, { exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, lift: 0 }]) {
      const x = gradeMatrix(g);
      expect(x.identity).toBe(true);
      expect(x.gain).toEqual([1, 1, 1]);
      expect(x.matrix).toEqual([1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]);
      expect([x.gamma, x.slope, x.offset]).toEqual([[1, 1, 1], [1, 1, 1], [0, 0, 0]]);
      expect(gradeFilters({ grade: g ?? undefined })).toEqual([]);
      expect(gradeSvg({ grade: g ?? undefined })).toBeNull();
      expect(gradeSvgMarkup({ grade: g ?? undefined })).toBe('');
      for (const c of COLOURS) expect(applyGradeToRgb(...c, g)).toEqual(c);
    }
    expect(gradeMatrix({ exposure: 1 }, 'nope')).toEqual(gradeMatrix({ exposure: 1 }));
  });
  it('exposure is a gain of 2^(stops/2.2) on gamma-encoded values', () => {
    expect(gradeMatrix({ exposure: 1 }).gain).toEqual([1.370351, 1.370351, 1.370351]);
    expect(gradeMatrix({ exposure: -1 }).gain).toEqual([0.72974, 0.72974, 0.72974]);
    expect(applyGradeToRgb(100, 100, 100, { exposure: 1 })).toEqual([137, 137, 137]);
    expect(applyGradeToRgb(200, 200, 200, { exposure: 2 })).toEqual([255, 255, 255]);
    // One stop doubles linear light: (v * 2^(1/2.2)) ^ 2.2 = 2 * v ^ 2.2.
    expect((100 / 255 * 2 ** (1 / 2.2)) ** 2.2 / (100 / 255) ** 2.2).toBeCloseTo(2, 10);
  });
  it('temperature and tint are channel gains with the documented mapping', () => {
    expect(gradeMatrix({ temperature: 100 }).gain).toEqual([1.15, 1, 0.85]);
    expect(gradeMatrix({ temperature: -100 }).gain).toEqual([0.85, 1, 1.15]);
    expect(gradeMatrix({ tint: 100 }).gain).toEqual([1.05, 0.9, 1.05]);
    expect(gradeMatrix({ tint: -100 }).gain).toEqual([0.95, 1.1, 0.95]);
    expect(gradeMatrix({ temperature: 100, tint: 100 }).gain).toEqual([1.2075, 0.9, 0.8925]);
  });
  it('saturation mixes towards Rec.709 luma; -100 is grey and greys never move', () => {
    const m = gradeMatrix({ saturation: -100 }).matrix;
    expect([m[0], m[1], m[2], m[5], m[6], m[7]]).toEqual([0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722]);
    const [r, g, b] = applyGradeToRgb(200, 50, 30, { saturation: -100 });
    expect(r === g && g === b).toBe(true);
    expect(Math.abs(r - (0.2126 * 200 + 0.7152 * 50 + 0.0722 * 30))).toBeLessThanOrEqual(1);
    for (const s of [-100, -40, 40, 100]) for (const v of [0, 64, 128, 255]) expect(Math.abs(applyGradeToRgb(v, v, v, { saturation: s })[0] - v)).toBeLessThanOrEqual(1);
    expect(gradeMatrix({ saturation: 100 }).matrix.slice(0, 3)).toEqual([1.7874, -0.7152, -0.0722]);
    expect(gradeMatrix({ saturation: 100 }, 'vivid').matrix).toEqual(gradeMatrix({ saturation: 100 }).matrix); // the factor is clamped to 2
  });
  it('contrast pivots on 0.435 and lift raises black while white stays white', () => {
    const pivot = Math.round(GRADE_PIVOT * 255);
    for (const k of [-50, -20, 20, 50]) expect(applyGradeToRgb(pivot, pivot, pivot, { contrast: k })[0]).toBe(pivot);
    expect(gradeMatrix({ contrast: 50 })).toMatchObject({ slope: [1.5, 1.5, 1.5], offset: [-0.2175, -0.2175, -0.2175] });
    expect(applyGradeToRgb(200, 200, 200, { contrast: 50 })[0]).toBeGreaterThan(200);
    expect(applyGradeToRgb(50, 50, 50, { contrast: 50 })[0]).toBeLessThan(50);
    expect(gradeMatrix({ lift: 50 })).toMatchObject({ slope: [0.75, 0.75, 0.75], offset: [0.25, 0.25, 0.25] });
    expect(applyGradeToRgb(0, 0, 0, { lift: 50 })).toEqual([64, 64, 64]);
    expect(applyGradeToRgb(255, 255, 255, { lift: 50 })).toEqual([255, 255, 255]);
  });
  it('a look is a fixed parameter set and the clip grade is added to it', () => {
    expect(LOOK_IDS).toEqual(['warm-film', 'cool-teal', 'punch', 'soft-fade', 'mono', 'golden', 'night', 'vivid']);
    for (const l of LOOKS) {
      expect(validGrade(l.grade), l.id).toBe(true);
      expect(l.gamma.every((g) => g > 0.9 && g < 1.1)).toBe(true);
      expect(/[가-힣]/.test(l.title) && /[가-힣]/.test(l.tip)).toBe(true);
      expect(gradeMatrix(null, l.id).identity).toBe(false);
      expect(gradeMatrix(null, l.id).gamma).toEqual(l.gamma);
    }
    const mono = applyGradeToRgb(200, 50, 30, null, 'mono');
    expect(mono[0] === mono[1] && mono[1] === mono[2]).toBe(true);
    expect(gradeMatrix({ contrast: 10 }, 'punch').slope).toEqual(gradeMatrix({ contrast: 28 }).slope);
    expect(gradeMatrix({ saturation: 100 }, 'mono').matrix).toEqual(gradeMatrix({}).matrix);
  });
  it('pins the reference for a table of colours', () => {
    expect(applyGradeToRgb(200, 50, 30, { contrast: 50, saturation: 100, temperature: 100, tint: -100 })).toEqual([255, 0, 0]);
    expect(applyGradeToRgb(128, 128, 128, null, 'warm-film')).toEqual([138, 134, 126]);
    expect(applyGradeToRgb(20, 180, 90, null, 'cool-teal')).toEqual([12, 186, 95]);
    expect(applyGradeToRgb(250, 240, 60, null, 'night')).toEqual([224, 226, 75]);
    expect(applyGradeToRgb(90, 90, 160, { exposure: 2, temperature: 100, tint: 100, saturation: 100 }, 'golden')).toEqual([251, 141, 255]);
  });
});

describe('emitters are pinned to the reference', () => {
  it('the FFmpeg chain gives exactly the reference pixels; the SVG filter is within 2/255', () => {
    let worst = 0;
    for (const g of GRADES) {
      const filters = gradeFilters(g);
      expect(filters[0]).toBe('format=rgb24');
      const svg = gradeSvg(g);
      for (const c of COLOURS) {
        const want = applyGradeToRgb(...c, g.grade, g.look);
        expect(runFfmpeg(filters, c), `${JSON.stringify(g)} ${c}`).toEqual(want);
        const drawn = runSvg(svg, c);
        const d = Math.max(...want.map((v, i) => Math.abs(v - drawn[i]!)));
        worst = Math.max(worst, d);
        expect(d, `${JSON.stringify(g)} ${c} svg ${drawn} ref ${want}`).toBeLessThanOrEqual(2);
      }
    }
    expect(worst).toBeGreaterThan(0); // the stand-ins really differ in rounding, so the bound means something
  });
  it('random grades stay pinned too (property)', () => {
    const next = rng(11);
    const pick = (lo: number, hi: number) => Number((lo + next() * (hi - lo)).toFixed(2));
    for (let i = 0; i < 300; i++) {
      const grade: EditorGrade = { exposure: pick(-2, 2), contrast: pick(-50, 50), saturation: pick(-100, 100), temperature: pick(-100, 100), tint: pick(-100, 100), lift: pick(0, 50) };
      const look = next() < 0.5 ? LOOK_IDS[Math.floor(next() * LOOK_IDS.length)] : undefined;
      const c = [0, 1, 2].map(() => Math.floor(next() * 256)) as Rgb;
      const want = applyGradeToRgb(...c, grade, look);
      expect(want.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)).toBe(true);
      expect(runFfmpeg(gradeFilters({ grade, look }), c)).toEqual(want);
      const drawn = runSvg(gradeSvg({ grade, look }), c);
      expect(Math.max(...want.map((v, k) => Math.abs(v - drawn[k]!))), JSON.stringify({ grade, look, c })).toBeLessThanOrEqual(2);
    }
  });
  it('prints the documented filter strings and leaves identity stages out', () => {
    expect(gradeFilters({ grade: { exposure: 1 } })).toEqual(['format=rgb24', "lutrgb=r='clip(round(val*1.370351),0,255)':g='clip(round(val*1.370351),0,255)':b='clip(round(val*1.370351),0,255)'"]);
    expect(gradeFilters({ grade: { saturation: -100 } })).toEqual(['format=rgb24', 'colorchannelmixer=rr=0.2126:rg=0.7152:rb=0.0722:gr=0.2126:gg=0.7152:gb=0.0722:br=0.2126:bg=0.7152:bb=0.0722']);
    expect(gradeFilters({ grade: { contrast: 50 } })).toEqual(['format=rgb24',
      "lutrgb=r='clip(round(255*(1.5*pow(val/255,1)+-0.2175)),0,255)':g='clip(round(255*(1.5*pow(val/255,1)+-0.2175)),0,255)':b='clip(round(255*(1.5*pow(val/255,1)+-0.2175)),0,255)'"]);
    expect(gradeFilters({ look: 'warm-film' })).toHaveLength(4);
    expect(gradeSvg({ grade: { exposure: 1 } })).toEqual({ gain: [1.370351, 1.370351, 1.370351], matrix: null, curve: null });
    expect(gradeSvg({ grade: { lift: 50 } })).toEqual({ gain: null, matrix: null, curve: [0, 1, 2].map(() => ({ amplitude: 0.75, exponent: 1, offset: 0.25 })) });
    expect(gradeSvgMarkup({ grade: { saturation: -100, lift: 50 } })).toBe(
      '<feColorMatrix type="matrix" values="0.2126 0.7152 0.0722 0 0 0.2126 0.7152 0.0722 0 0 0.2126 0.7152 0.0722 0 0 0 0 0 1 0"/>' +
      '<feComponentTransfer><feFuncR type="gamma" amplitude="0.75" exponent="1" offset="0.25"/><feFuncG type="gamma" amplitude="0.75" exponent="1" offset="0.25"/><feFuncB type="gamma" amplitude="0.75" exponent="1" offset="0.25"/></feComponentTransfer>');
  });
});

describe('grade, look and video fade on a clip', () => {
  const clip: EditorClip = { id: 'c', assetId: 'a', inMs: 0, outMs: 1000 };
  const project = (extra: Record<string, unknown>): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false, captions: [], clips: [{ ...clip, ...extra } as EditorClip] });
  it('validates ranges strictly; writers drop zeros and omit empty values', () => {
    for (const g of [{}, { exposure: -2 }, { exposure: 2, contrast: -50, saturation: 100, temperature: -100, tint: 100, lift: 50 }, { lift: 0 }]) {
      expect(validGrade(g), JSON.stringify(g)).toBe(true);
      expect(validateEditorProjectShape(project({ grade: g }))).toBe(true);
    }
    for (const g of [null, 1, [], { exposure: 2.1 }, { contrast: 51 }, { saturation: -101 }, { temperature: 101 }, { tint: NaN }, { lift: -1 }, { lift: 51 }, { exposure: '1' }, { gamma: 1 }]) {
      expect(validGrade(g), JSON.stringify(g)).toBe(false);
      expect(validateEditorProjectShape(project({ grade: g }))).toBe(false);
    }
    expect(activeGrade({ exposure: 0, contrast: 5 })).toEqual({ contrast: 5 });
    expect(activeGrade({ exposure: 0 })).toBeNull();
    expect(clampGrade({ exposure: 9, lift: -4, tint: NaN, contrast: 0 })).toEqual({ exposure: 2 });
    expect(withGrade(clip, { exposure: 0 })).toEqual(clip);
    expect(withGrade({ ...clip, grade: { lift: 3 } }, null)).toEqual(clip);
    expect(validLook('mono') && !validLook('sepia') && !validLook(1)).toBe(true);
    expect(validateEditorProjectShape(project({ look: 'mono' }))).toBe(true);
    expect(validateEditorProjectShape(project({ look: 'sepia' }))).toBe(false);
    expect(withLook(clip, 'mono')).toEqual({ ...clip, look: 'mono' });
    expect(withLook({ ...clip, look: 'mono' }, null)).toEqual(clip);
    expect(withLook(clip, 'sepia')).toEqual(clip);
  });
  it('video fades fit the clip: each at most 5 s and the clip length, together at most the length', () => {
    for (const f of [{}, { inMs: 0 }, { inMs: 1000 }, { inMs: 400, outMs: 600 }]) expect(validateEditorProjectShape(project({ videoFade: f })), JSON.stringify(f)).toBe(true);
    for (const f of [null, [], { inMs: 1001 }, { inMs: 600, outMs: 401 }, { inMs: -1 }, { inMs: 1.5 }, { fadeInMs: 1 }]) expect(validateEditorProjectShape(project({ videoFade: f })), JSON.stringify(f)).toBe(false);
    expect(validVideoFade({ inMs: 5000, outMs: 5000 })).toBe(true);
    expect(validVideoFade({ inMs: 5001 })).toBe(false);
    expect(clampVideoFade({ inMs: 9000, outMs: 9000 }, 7000)).toEqual({ inMs: 5000, outMs: 2000 });
    expect(clampVideoFade({ inMs: 0, outMs: 0 }, 7000)).toEqual({});
    expect(withVideoFade(clip, { inMs: 0 })).toEqual(clip);
    expect(withVideoFade(clip, { inMs: 800, outMs: 800 })).toEqual({ ...clip, videoFade: { inMs: 800, outMs: 200 } });
  });
  it('fades are linear in the frame index, black on the first and last frame, and match the FFmpeg filters', () => {
    const c = { videoFade: { inMs: 100, outMs: 133 } };
    expect(videoFadeFrames(c, 12)).toEqual({ inFrames: 3, outFrames: 4 });
    expect(videoFadeFilters(c, 12)).toEqual(['fade=t=in:s=0:n=3', 'fade=t=out:s=7:n=4']);
    expect(Array.from({ length: 12 }, (_, k) => Number(videoFadeGain(c, k, 12).toFixed(4)))).toEqual([0, 0.3333, 0.6667, 1, 1, 1, 1, 1, 0.75, 0.5, 0.25, 0]);
    expect(videoFadeFilters({}, 12)).toEqual([]);
    expect(videoFadeGain({}, 0, 12)).toBe(1);
    expect(videoFadeFrames({ videoFade: { inMs: 5000, outMs: 5000 } }, 10)).toEqual({ inFrames: 9, outFrames: 0 });
    expect(videoFadeFrames({ videoFade: { inMs: 100 } }, 1)).toEqual({ inFrames: 0, outFrames: 0 });
    const next = rng(3);
    for (let i = 0; i < 200; i++) {
      const frames = 1 + Math.floor(next() * 120);
      const f = { videoFade: clampVideoFade({ inMs: next() * 3000, outMs: next() * 3000 }, 4000) };
      const { inFrames, outFrames } = videoFadeFrames(f, frames);
      expect(inFrames + outFrames).toBeLessThanOrEqual(frames - 1 < 0 ? 0 : frames - 1);
      for (let k = 0; k < frames; k++) {
        const g = videoFadeGain(f, k, frames);
        expect(g >= 0 && g <= 1).toBe(true);
      }
      if (inFrames) expect(videoFadeGain(f, 0, frames)).toBe(0);
      if (outFrames) expect(videoFadeGain(f, frames - 1, frames)).toBe(0);
    }
  });
});

describe('commands: set_grade, set_look, set_video_fade', () => {
  const P = freeze(pro());
  const run = (commands: unknown[], project = P) => applyCommands(project, commands, ctx);
  const clipOf = (commands: unknown[], id = 'a') => {
    const r = run(commands);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.project.clips.find((c) => c.id === id)!;
  };
  it('set_grade patches, 0 resets a control, all zeros remove the key', () => {
    expect(clipOf([{ op: 'set_grade', clip_id: 'a', tint: 12, contrast: 0 }]).grade).toEqual({ exposure: 0.5, saturation: -20, tint: 12 });
    expect('grade' in clipOf([{ op: 'set_grade', clip_id: 'a', exposure: 0, contrast: 0, saturation: 0 }])).toBe(false);
    expect(clipOf([{ op: 'set_grade', clip_id: 'b', lift: 10 }], 'b').grade).toEqual({ lift: 10 });
    const r = run([{ op: 'set_grade', clip_id: 'a', exposure: -0.5, temperature: 8 }]);
    expect(r.ok && r.summary).toEqual(['색 보정: 노출 -0.5 · 색온도 +8']);
  });
  it('set_look sets and removes; set_video_fade patches and checks the clip length', () => {
    expect(clipOf([{ op: 'set_look', clip_id: 'b', look: 'night' }], 'b').look).toBe('night');
    expect('look' in clipOf([{ op: 'set_look', clip_id: 'a', look: 'none' }])).toBe(false);
    expect(clipOf([{ op: 'set_video_fade', clip_id: 'a', fade_out_ms: 0 }]).videoFade).toEqual({ inMs: 500 });
    expect('videoFade' in clipOf([{ op: 'set_video_fade', clip_id: 'a', fade_in_ms: 0, fade_out_ms: 0 }])).toBe(false);
    expect(clipOf([{ op: 'set_video_fade', clip_id: 'b', fade_in_ms: 1000, fade_out_ms: 1000 }], 'b').videoFade).toEqual({ inMs: 1000, outMs: 1000 });
  });
  it('rejects bad values with a code, a path and a hint', () => {
    const e = (c: unknown) => {
      const r = run([c]);
      return r.ok ? null : [r.error.code, r.error.path, r.error.hint];
    };
    expect(e({ op: 'set_grade', clip_id: 'a' })!.slice(0, 2)).toEqual(['empty_patch', '']);
    expect(e({ op: 'set_grade', clip_id: 'a', exposure: 3 })).toEqual(['out_of_range', 'exposure', 'exposure must be between -2 and 2']);
    expect(e({ op: 'set_grade', clip_id: 'q', lift: 1 })!.slice(0, 2)).toEqual(['unknown_clip', 'clip_id']);
    expect(e({ op: 'set_look', clip_id: 'a', look: 'sepia' })!.slice(0, 2)).toEqual(['out_of_range', 'look']);
    expect(e({ op: 'set_look', clip_id: 'a', look: 'sepia' })![2]).toContain('"warm-film"');
    expect(e({ op: 'set_look', clip_id: 'a' })!.slice(0, 2)).toEqual(['missing_key', 'look']);
    expect(e({ op: 'set_video_fade', clip_id: 'a', fade_in_ms: 5001 })!.slice(0, 2)).toEqual(['out_of_range', 'fade_in_ms']);
    expect(e({ op: 'set_video_fade', clip_id: 'b', fade_out_ms: 1700, fade_in_ms: 400 })).toEqual(['invalid_fades', 'fade_out_ms', 'fade-in (400) plus fade-out (1700) must fit the clip length 2000 ms; shorten one of them']);
    expect(e({ op: 'set_video_fade', clip_id: 'a', fade_in_ms: 2700 })!.slice(0, 2)).toEqual(['invalid_fades', 'fade_in_ms']);
  });
  it('the colour domain is its own allow-list', () => {
    const allow = ['set_grade', 'set_look', 'set_video_fade'] as const;
    expect(applyCommands(P, [{ op: 'set_look', clip_id: 'a', look: 'mono' }], { ...ctx, allow }).ok).toBe(true);
    const r = applyCommands(P, [{ op: 'set_audio', clip_id: 'a', muted: true }], { ...ctx, allow });
    expect(!r.ok && r.error.code).toBe('op_not_allowed');
  });
});

describe('carry rules: colour stays on every piece, fades stay on their edge', () => {
  it('split, range cut, trim and duplicate (property)', () => {
    const next = rng(8);
    const P = freeze(pro());
    const a = P.clips[0]!;
    for (let i = 0; i < 200; i++) {
      const at = 34 + Math.floor(next() * 2900);
      const split = splitAt(P, at, (_k, base, ms) => `${base}_c${ms}`);
      expect(validateEditorProjectShape(split)).toBe(true);
      const [head, tail] = split.clips;
      for (const c of [head!, tail!]) expect([c.grade, c.look]).toEqual([a.grade, a.look]);
      expect(head!.videoFade).toEqual(clampVideoFade({ inMs: 500 }, at));
      expect(tail!.videoFade).toEqual(clampVideoFade({ outMs: 400 }, 3000 - at));
      expect(head!.videoFade?.outMs).toBeUndefined();
      expect(tail!.videoFade?.inMs).toBeUndefined();

      const from = Math.floor(next() * 2900), to = from + 1 + Math.floor(next() * (2999 - from));
      const cut = cutRange(P, from, to);
      expect(validateEditorProjectShape(cut)).toBe(true);
      const pieces = cut.clips.filter((c) => c.id !== 'b');
      for (const c of pieces) expect([c.grade, c.look]).toEqual([a.grade, a.look]);
      if (pieces.length === 2) {
        expect(pieces[0]!.videoFade).toEqual(clampVideoFade({ inMs: 500 }, from));
        expect(pieces[1]!.videoFade).toEqual(clampVideoFade({ outMs: 400 }, 3000 - to));
      } else expect(pieces[0]!.videoFade).toEqual(clampVideoFade({ inMs: 500, outMs: 400 }, 3000 - (to - from)));
      expect(cut.clips.find((c) => c.id === 'b')).toEqual(P.clips[1]);
    }
    const trimmed = trimClip(P, 'a', 1000, 1600, 10_000).clips[0]!;
    expect([trimmed.grade, trimmed.look, trimmed.videoFade]).toEqual([a.grade, a.look, { inMs: 500, outMs: 100 }]);
    const dup = applyCommands(P, [{ op: 'duplicate_clip', clip_id: 'a' }], ctx);
    expect(dup.ok && dup.project.clips[1]).toEqual({ ...a, id: 'a_d0' });
    const plain = splitAt(P, 4000, (_k, base, ms) => `${base}_c${ms}`);
    expect(plain.clips.slice(1).every((c) => !('grade' in c) && !('look' in c) && !('videoFade' in c))).toBe(true);
  });
});
