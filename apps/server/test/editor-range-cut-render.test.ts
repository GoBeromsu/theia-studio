import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { frameAt } from '../../../contracts/editor-clock.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
const probeFrames = (path: string) =>
  Number(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'json', path], { encoding: 'utf8' })).streams[0].nb_read_frames);
/** Every decoded output frame as the mean luma of its centre (overlays never reach the centre). */
function centreLuma(path: string): number[] {
  const S = 32, raw = ff('-i', path, '-vf', `scale=${S}:${S}`, '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1');
  const out: number[] = [];
  for (let f = 0; f * S * S < raw.length; f++) {
    let sum = 0;
    for (let y = 12; y < 20; y++) for (let x = 12; x < 20; x++) sum += raw[f * S * S + y * S + x]!;
    out.push(sum / 64);
  }
  return out;
}
/** Decoded output frame n at full resolution (rgb24). */
const frameRgb = (path: string, n: number) => ff('-i', path, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
const W = 1080;
const count = (img: Buffer, y0: number, y1: number, hit: (r: number, g: number, b: number) => boolean) => {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 3; if (hit(img[i]!, img[i + 1]!, img[i + 2]!)) n++; }
  return n;
};
const captionInk = (img: Buffer) => count(img, W - 140, W, (r, g, b) => r > 220 && g > 220 && b > 220);
const accentPlate = (img: Buffer) => count(img, 0, 300, (r, g, b) => r > 120 && r < 215 && g < 85 && b > 35 && b < 115); // brand crimson plate (#A32142), not the pure red of the test picture

describe('range cut export on the shared integer 30fps clock (real FFmpeg frames)', () => {
  const api = Fastify(); let root: string, src: EditorAsset;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-rangecut-'));
    registerEditorMedia(api, root); registerEditorRender(api, root);
    // 30 source frames at exactly 30fps; frame N is flat grey 16 + 6N (distinct, never caption-bright).
    const file = join(root, 'ramp.mkv');
    ff('-f', 'lavfi', '-i', 'nullsrc=s=64x64:r=30:d=1', '-vf', "geq=lum='16+6*N':cb=128:cr=128,format=yuv420p", '-c:v', 'ffv1', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=ramp.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>();
    expect(src.durationMs).toBe(1000);
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function render(p: EditorProject) {
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 2400; i++) {
      const s = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error); if (s.status === 'ready') return resolveEditorRender(root, id).path;
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  const project = (clips: EditorProject['clips'], extra: Partial<EditorProject> = {}): EditorProject =>
    ({ version: 1, title: 'ramp', aspect: '1:1', muted: true, clips, captions: [], ...extra });

  it('removing [34,67) drops exactly source frame 1: output is source 0, 2, 3, ... with one frame fewer', async () => {
    const baselinePath = await render(project([{ id: 'v', assetId: src.id, inMs: 0, outMs: 1000 }]));
    // Exactly what cutRange(baseline, 34, 67) returns (see apps/web/src/editor/rangeCut.test.ts).
    const cut: EditorProject['clips'] = [
      { id: 'v', assetId: src.id, inMs: 0, outMs: 34 },
      { id: 'v_c67', assetId: src.id, inMs: 67, outMs: 1000 },
    ];
    const editedPath = await render(project(cut));
    const base = centreLuma(baselinePath), edited = centreLuma(editedPath);
    expect(probeFrames(baselinePath)).toBe(30);
    expect(base).toHaveLength(30);
    // Baseline frames are the distinct source ramp, in order.
    for (let k = 1; k < 30; k++) expect(base[k]! - base[k - 1]!).toBeGreaterThan(3);
    // frameAt(967) = 29 frames; the legacy float clock produced 30 (frame 1 was never removed).
    expect(frameAt(967)).toBe(29);
    expect(probeFrames(editedPath)).toBe(29);
    expect(edited).toHaveLength(29);
    const nearest = (v: number) => base.reduce((best, b, i) => (Math.abs(b - v) < Math.abs(base[best]! - v) ? i : best), 0);
    const mapped = edited.map(nearest);
    expect(mapped.slice(0, 3)).toEqual([0, 2, 3]);
    expect(mapped).toEqual([0, ...Array.from({ length: 28 }, (_, i) => i + 2)]);
    for (const [i, v] of edited.entries()) expect(Math.abs(v - base[mapped[i]!]!)).toBeLessThan(1.5);
  });

  it('captions and graphics anchored at the cut start on the same output frame as the tail clip', async () => {
    const path = await render(project(
      [
        { id: 'v', assetId: src.id, inMs: 0, outMs: 34 },
        { id: 'v_c67', assetId: src.id, inMs: 67, outMs: 1000 },
      ],
      {
        // Source [67,200) on the tail = sequence [34,167) = output frames 1..4 (frameAt 1 -> 5).
        captions: [{ id: 'cap', clipId: 'v_c67', startMs: 67, endMs: 200, text: 'CUT' }],
        graphics: [{ id: 'g', clipId: 'v_c67', kind: 'callout', text: 'CUT', startMs: 67, endMs: 200 }],
      },
    ));
    const ink = [0, 1, 4, 5].map(n => captionInk(frameRgb(path, n)));
    const plate = [0, 1, 4, 5].map(n => accentPlate(frameRgb(path, n)));
    expect(ink[0]).toBe(0); expect(ink[1]).toBeGreaterThan(50); expect(ink[2]).toBeGreaterThan(50); expect(ink[3]).toBe(0);
    expect(plate[0]).toBe(0); expect(plate[1]).toBeGreaterThan(500); expect(plate[2]).toBeGreaterThan(500); expect(plate[3]).toBe(0);
  });
});
