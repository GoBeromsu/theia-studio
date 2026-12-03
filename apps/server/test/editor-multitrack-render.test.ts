import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { renderedProject, type EditorAsset, type EditorOverlay, type EditorProject, type EditorTracks } from '../../../contracts/editor.ts';
import { avStudio, framesRgb, h264, rgbAt } from './editor-av-fixture.ts';
import { db, decode, ff, tone } from './editor-render-audio-fixture.ts';

process.env.CUTROOM_ENCODER = 'x264'; // the reference encoder: pixels are compared
const W = 1920, H = 1080, aac = ['-c:a', 'aac', '-b:a', '192k'];
const sine = (hz: number, amp: number, d: number) => ['-f', 'lavfi', '-i', `aevalsrc=${amp}*sin(2*PI*${hz}*t)|${amp}*sin(2*PI*${hz}*t):s=48000:d=${d}`];
/** Frame g of the export as the colour at the frame centre. */
const centre = (path: string, frames: number[]) => framesRgb(path, frames.map(n => `eq(n,${n})`).join('+'), W, H).map(f => rgbAt(f, W, W / 2, H / 2, 4));
const near = (rgb: [number, number, number], want: [number, number, number], tol = 24) => rgb.every((v, i) => Math.abs(v - want[i]!) <= tol);
const RED: [number, number, number] = [200, 30, 30], GREEN: [number, number, number] = [30, 200, 30], BLUE: [number, number, number] = [30, 30, 200], BLACK: [number, number, number] = [0, 0, 0];
const hex = (c: [number, number, number]) => '0x' + c.map(v => v.toString(16).padStart(2, '0')).join('');

describe('multi-track export: tracks compose bottom-up, switches leave tracks out', () => {
  let s: Awaited<ReturnType<typeof avStudio>>, red: EditorAsset, green: EditorAsset, blue: EditorAsset, a2: EditorAsset, a3: EditorAsset;
  beforeAll(async () => {
    s = await avStudio('cutroom-multitrack-');
    // V1: red with a 300 Hz tone. V2: green with 1 kHz. V3: blue with 2 kHz. A2: 440 Hz. A3: 660 Hz. All 16:9, so `contain` fills the frame.
    red = await s.make('red.mp4', '-f', 'lavfi', '-i', `color=c=${hex(RED)}:s=320x180:r=30:d=4`, ...sine(300, 0.05, 4), ...h264, ...aac);
    green = await s.make('green.mp4', '-f', 'lavfi', '-i', `color=c=${hex(GREEN)}:s=320x180:r=30:d=4`, ...sine(1000, 0.1, 4), ...h264, ...aac);
    blue = await s.make('blue.mp4', '-f', 'lavfi', '-i', `color=c=${hex(BLUE)}:s=320x180:r=30:d=4`, ...sine(2000, 0.1, 4), ...h264, ...aac);
    a2 = await s.make('a2.wav', ...sine(440, 0.1, 4), '-c:a', 'pcm_s16le');
    a3 = await s.make('a3.wav', ...sine(660, 0.1, 4), '-c:a', 'pcm_s16le');
  }, 120_000);
  afterAll(async () => { await s?.close(); });
  // Sequence 0..3000 ms (one V1 clip). V2 green 500..1500, V3 blue 1000..2000 (a gap on both after 2000), A2 0..3000, A3 0..3000.
  const full = (id: string, assetId: string, lane: 2 | 3 | 4, startMs: number, ms: number): EditorOverlay => ({ id, assetId, lane, startMs, inMs: 0, outMs: ms, x: 0.5, y: 0.5, scale: 1, fit: 'contain' });
  const project = (tracks?: EditorTracks): EditorProject => ({
    version: 1, title: 'tracks', aspect: '16:9', muted: false, clips: [{ id: 'v1', assetId: red.id, inMs: 0, outMs: 3000 }], captions: [],
    music: [{ id: 'mA2', assetId: a2.id, startMs: 0, inMs: 0, outMs: 3000 }, { id: 'mA3', assetId: a3.id, startMs: 0, inMs: 0, outMs: 3000, lane: 3 }],
    overlays: [full('g', green.id, 2, 500, 1000), full('b', blue.id, 3, 1000, 1000)],
    ...(tracks ? { tracks } : {}),
  });
  // Frames: 7 (233 ms, V1 only), 22 (733 ms, V2), 37 (1233 ms, V2 + V3), 52 (1733 ms, V3), 75 (2500 ms, gap -> V1).
  const FRAMES = [7, 22, 37, 52, 75];

  it('the upper track covers the lower one for its range and V1 shows in the gaps; every track is heard', async () => {
    const out = await s.render(project());
    const c = centre(out.path, FRAMES);
    console.log(`multitrack pixels at frames ${FRAMES.join(',')}: ${JSON.stringify(c)}`);
    expect([near(c[0]!, RED), near(c[1]!, GREEN), near(c[2]!, BLUE), near(c[3]!, BLUE), near(c[4]!, RED)]).toEqual([true, true, true, true, true]);
    // Corners too: full frame, not a picture-in-picture box.
    const f = framesRgb(out.path, 'eq(n,22)', W, H)[0]!;
    for (const [x, y] of [[8, 8], [W - 8, 8], [8, H - 8], [W - 8, H - 8]] as const) expect(near(rgbAt(f, W, x, y, 2), GREEN), `corner ${x},${y}`).toBe(true);
    const x = decode(out.path);
    const lv = { v1: tone(x, 300, 100, 2900), v2: tone(x, 1000, 600, 1400), v3: tone(x, 2000, 1100, 1900), v3gap: tone(x, 2000, 2200, 2900), a2: tone(x, 440, 100, 2900), a3: tone(x, 660, 100, 2900) };
    console.log(`multitrack levels (dB re source): ${Object.entries(lv).map(([k, v]) => `${k} ${db(v / (k === 'v1' ? 0.05 : 0.1)).toFixed(2)}`).join(', ')}`);
    expect(Math.abs(db(lv.v1 / 0.05))).toBeLessThan(0.6); expect(Math.abs(db(lv.v2 / 0.1))).toBeLessThan(0.6); expect(Math.abs(db(lv.v3 / 0.1))).toBeLessThan(0.6);
    expect(db(lv.v3gap / 0.1)).toBeLessThan(-40);
    expect(Math.abs(db(lv.a2 / 0.1))).toBeLessThan(0.6); expect(Math.abs(db(lv.a3 / 0.1))).toBeLessThan(0.6);
    expect(out.job.loudness).toBeUndefined(); // no target: the loudness report keeps its shape (absent when off)
  }, 300_000);

  it('a hidden video track is absent (picture and its own sound); a muted audio track is silent; solo is ignored by the export', async () => {
    const out = await s.render(project({ V3: { hidden: true }, A2: { muted: true }, A3: { solo: true } }));
    const c = centre(out.path, FRAMES);
    expect([near(c[0]!, RED), near(c[1]!, GREEN), near(c[2]!, GREEN), near(c[3]!, RED), near(c[4]!, RED)]).toEqual([true, true, true, true, true]);
    const x = decode(out.path);
    console.log(`hidden V3 / muted A2: 2 kHz ${db(tone(x, 2000, 1100, 1900) / 0.1).toFixed(1)} dB, 440 Hz ${db(tone(x, 440, 100, 2900) / 0.1).toFixed(1)} dB, 660 Hz ${db(tone(x, 660, 100, 2900) / 0.1).toFixed(2)} dB, 300 Hz ${db(tone(x, 300, 100, 2900) / 0.05).toFixed(2)} dB`);
    expect(db(tone(x, 2000, 1100, 1900) / 0.1)).toBeLessThan(-40); // V3's own sound left out with it
    expect(db(tone(x, 440, 100, 2900) / 0.1)).toBeLessThan(-40); // A2 muted
    expect(Math.abs(db(tone(x, 660, 100, 2900) / 0.1))).toBeLessThan(0.6); // A3 still there (solo is preview-only)
    expect(Math.abs(db(tone(x, 300, 100, 2900) / 0.05))).toBeLessThan(0.6); // dialogue too
  }, 300_000);

  it('V1 eye off draws black under the upper tracks; A1 mute silences the V1 sound only', async () => {
    const out = await s.render(project({ V1: { hidden: true }, A1: { muted: true } }));
    const c = centre(out.path, FRAMES);
    expect([near(c[0]!, BLACK, 12), near(c[1]!, GREEN), near(c[2]!, BLUE), near(c[4]!, BLACK, 12)]).toEqual([true, true, true, true]);
    const x = decode(out.path);
    expect(db(tone(x, 300, 100, 2900) / 0.05)).toBeLessThan(-40);
    expect(Math.abs(db(tone(x, 1000, 600, 1400) / 0.1))).toBeLessThan(0.6);
  }, 300_000);

  it('a project without track switches exports exactly what it did before (decoded frames and samples hash; same as the pre-multitrack build)', async () => {
    // The old shape: a picture-in-picture overlay on V2 and V3, A2 music, no `fit`, no `tracks`, no music `lane`.
    const old: EditorProject = {
      version: 1, title: 'old', aspect: '16:9', muted: false, clips: [{ id: 'v1', assetId: red.id, inMs: 0, outMs: 2000 }], captions: [],
      music: [{ id: 'm', assetId: a2.id, startMs: 200, inMs: 0, outMs: 1500, gainDb: -6, fadeInMs: 300 }],
      overlays: [{ id: 'o2', assetId: green.id, lane: 2, startMs: 300, inMs: 0, outMs: 1000, x: 0.8, y: 0.8, scale: 0.3 }, { id: 'o3', assetId: blue.id, lane: 3, startMs: 800, inMs: 0, outMs: 900, x: 0.2, y: 0.2, scale: 0.25, opacity: 0.5 }],
    };
    expect(renderedProject(old)).toBe(old);
    const out = await s.render(old);
    const pix = ff('-i', out.path, '-map', '0:v', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'), pcm = ff('-i', out.path, '-map', '0:a', '-f', 's16le', 'pipe:1');
    const hash = createHash('sha256').update(pix).update(pcm).digest('hex');
    console.log(`old-project export hash ${hash} (${pix.length} video bytes, ${pcm.length} audio bytes)`);
    // Recorded by running this very test against 7ddc0a1 (before multitrack): see the commit message.
    expect(hash).toBe(process.env.MULTITRACK_GOLDEN ?? OLD_PROJECT_HASH);
  }, 300_000);
});
const OLD_PROJECT_HASH = 'd305f2c4d924771d4ad7263647a9a3428b382741525c55377a0a7c7d96ad7ce5'; // 7ddc0a1, same FFmpeg
