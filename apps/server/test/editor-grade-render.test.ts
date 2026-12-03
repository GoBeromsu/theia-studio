import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EditorAsset, EditorClip, EditorProject } from '../../../contracts/editor.ts';
import { applyGradeToRgb, gradeFilters, videoFadeFilters, videoFadeGain } from '../../../contracts/editor-grade.ts';
import { gradeAndFadeFilters } from '../src/editor/render-grade.ts';
import { avStudio, framesRgb, h264, rgbAt } from './editor-av-fixture.ts';

process.env.CUTROOM_ENCODER = 'x264'; // the reference encoder: pixels are compared
const W = 1920, H = 1080;
const PATCHES = ['0xC8C8C8', '0x808080', '0x303030', '0xC03020', '0x20A040', '0x2040C0', '0xD0C040', '0x40B0C0'];
type Colour = Pick<EditorClip, 'grade' | 'look'>;
const COMBOS: Colour[] = [
  { grade: { exposure: 0.5 } },
  { grade: { contrast: 20, saturation: -30 } },
  { grade: { temperature: 40, tint: -20, lift: 20 } },
  { look: 'warm-film' },
  { look: 'night', grade: { exposure: 0.3, saturation: 20 } },
  { look: 'mono' },
  { look: 'cool-teal', grade: { contrast: -20 } },
  { look: 'vivid', grade: { exposure: -0.4, tint: 30 } },
];

describe('grade, look and video fade in the export', () => {
  it('adds nothing for an untouched clip and orders grade before the fade', () => {
    expect(gradeAndFadeFilters({ clip: {}, frames: 30 })).toEqual([]);
    expect(gradeAndFadeFilters({ clip: { grade: { exposure: 0 } }, frames: 30 })).toEqual([]);
    const clip = { grade: { exposure: 1 }, videoFade: { inMs: 200, outMs: 100 } };
    expect(gradeAndFadeFilters({ clip, frames: 30 })).toEqual([...gradeFilters(clip), 'format=yuv420p', ...videoFadeFilters(clip, 30)]);
    expect(gradeFilters(clip)[0]).toBe('format=rgb24');
    expect(videoFadeFilters(clip, 30)).toEqual(['fade=t=in:s=0:n=6', 'fade=t=out:s=26:n=3']);
  });

  describe('real FFmpeg', () => {
    let s: Awaited<ReturnType<typeof avStudio>>, bars: EditorAsset;
    beforeAll(async () => {
      s = await avStudio('cutroom-grade-');
      // Eight flat colour patches side by side, 320x180, 3 s.
      bars = await s.make('bars.mp4', ...PATCHES.flatMap(c => ['-f', 'lavfi', '-i', `color=c=${c}:s=40x180:r=30:d=3`]), '-filter_complex', `hstack=inputs=${PATCHES.length}`, ...h264);
    }, 120_000);
    afterAll(async () => { await s?.close(); });
    const clip = (id: string, extra: Partial<EditorClip> = {}): EditorClip => ({ id, assetId: bars.id, inMs: 500, outMs: 900, ...extra });
    const project = (clips: EditorClip[]): EditorProject => ({ version: 1, title: 'grade', aspect: '16:9', muted: false, clips, captions: [] });
    const patches = (frame: Buffer) => PATCHES.map((_, j) => rgbAt(frame, W, Math.round((j + 0.5) * W / PATCHES.length), H / 2));

    it(`matches applyGradeToRgb within 2/255 for ${COMBOS.length} grade / look combinations, and re-renders only the regraded clip`, async () => {
      // Clip 0 is ungraded: its decoded patches are the reference input of the grade.
      const clips = [clip('c0'), ...COMBOS.map((c, i) => clip(`c${i + 1}`, c))];
      const first = await s.render(project(clips));
      expect(first.stats.video).toEqual({ encoded: clips.length, cached: 0 });
      const frames = framesRgb(first.path, 'eq(mod(n,12),6)', W, H); // 400 ms = 12 frames per clip: the middle frame of each
      expect(frames.length).toBe(clips.length);
      const source = patches(frames[0]!);
      for (const [i, combo] of COMBOS.entries()) {
        const got = patches(frames[i + 1]!); let worst = 0;
        for (const [j, rgb] of source.entries()) {
          const want = applyGradeToRgb(Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2]), combo.grade, combo.look);
          for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(got[j]![k]! - want[k]!));
        }
        console.log(`grade ${JSON.stringify(combo)}: worst channel error ${worst.toFixed(2)}/255`);
        expect(worst, JSON.stringify(combo)).toBeLessThanOrEqual(2);
        expect(got.flat().some((v, n) => Math.abs(v - source.flat()[n]!) > 4)).toBe(true); // the grade really changed the picture
      }
      // Segment cache: the same project is all hits; changing ONLY clip c3's grade re-encodes only its picture.
      const again = await s.render(project(clips));
      expect(again.stats.video).toEqual({ encoded: 0, cached: clips.length }); expect(again.stats.audio).toEqual({ encoded: 0, cached: clips.length });
      const regraded = await s.render(project(clips.map(c => c.id === 'c3' ? { ...c, grade: { ...c.grade, exposure: -0.5 } } : c)));
      expect(regraded.stats.video).toEqual({ encoded: 1, cached: clips.length - 1 }); expect(regraded.stats.audio).toEqual({ encoded: 0, cached: clips.length });
      const faded = await s.render(project(clips.map(c => c.id === 'c5' ? { ...c, videoFade: { inMs: 100 } } : c)));
      expect(faded.stats.video).toEqual({ encoded: 1, cached: clips.length - 1 });
      console.log(`grade renders: cold ${first.ms} ms, warm ${again.ms} ms, one clip regraded ${regraded.ms} ms`);
    }, 300_000);

    it('fades from and to black on the clip\'s own frames: first and last frame black, the midpoint at half', async () => {
      const fade = { videoFade: { inMs: 334, outMs: 334 } }; // 10 frames each on a 30-frame clip
      const plain = framesRgb((await s.render(project([clip('a', { outMs: 1500 })]))).path, 'eq(n,15)', W, H)[0]!;
      const out = await s.render(project([clip('a', { outMs: 1500, ...fade })]));
      const frames = framesRgb(out.path, 'gte(n,0)', W, H); expect(frames.length).toBe(30);
      const full = patches(plain);
      for (const k of [0, 2, 5, 10, 15, 19, 24, 27, 29]) {
        const gain = videoFadeGain(fade, k, 30), got = patches(frames[k]!); let worst = 0;
        for (const [j, rgb] of full.entries()) for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(got[j]![c]! - rgb[c]! * gain));
        console.log(`video fade frame ${k}: gain ${gain.toFixed(3)}, worst error ${worst.toFixed(2)}/255`);
        expect(worst, `frame ${k}`).toBeLessThanOrEqual(k === 0 || k === 29 ? 1 : 3);
      }
      expect(videoFadeGain(fade, 0, 30)).toBe(0); expect(videoFadeGain(fade, 29, 30)).toBe(0); expect(videoFadeGain(fade, 5, 30)).toBe(0.5); expect(videoFadeGain(fade, 24, 30)).toBe(0.5);
      // A fade sits UNDER a graded picture's captions and above nothing else: grade + fade together still end in black.
      const both = framesRgb((await s.render(project([clip('a', { outMs: 1500, ...fade, look: 'golden' })]))).path, 'eq(n,0)+eq(n,29)', W, H);
      for (const f of both) expect(Math.max(...patches(f).flat())).toBeLessThanOrEqual(1);
    }, 300_000);
  });
});
