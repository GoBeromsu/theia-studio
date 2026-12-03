import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { frameCrop } from '../../../contracts/editor-framing.ts';
import { registerEditorMedia, resolveEditorAsset } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
type Img = { data: Buffer; w: number; h: number };
const frame = (path: string, n: number, w: number, h: number): Img =>
  ({ data: ff('-i', path, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'), w, h });
type Px = [number, number, number];
const px = (img: Img, x: number, y: number): Px => { const i = (y * img.w + x) * 3; return [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!]; };
/** Bounding box of pixels matching `hit` inside [x0,x1)×[y0,y1). */
function bbox(img: Img, hit: (p: Px) => boolean, x0 = 0, y0 = 0, x1 = img.w, y1 = img.h) {
  let n = 0, minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (hit(px(img, x, y))) {
    n++; minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  return { n, minX, minY, maxX: maxX + 1, maxY: maxY + 1 };
}
const red = ([r, g, b]: Px) => r > 180 && g < 70 && b < 70;
const green = ([r, g, b]: Px) => g > 160 && r < 80 && b < 80;
const blue = ([r, g, b]: Px) => b > 180 && r < 70 && g < 90;
const white = ([r, g, b]: Px) => r > 215 && g > 215 && b > 215;
const black = ([r, g, b]: Px) => r < 20 && g < 20 && b < 20;
const meanDiff = (a: Img, b: Img) => { let s = 0; for (let i = 0; i < a.data.length; i++) s += Math.abs(a.data[i]! - b.data[i]!); return s / a.data.length; };
const sha = async (p: string) => createHash('sha256').update(await readFile(p)).digest('hex');
const near = (a: number, b: number, tol = 8) => expect(Math.abs(a - b), `${a} vs ${b}`).toBeLessThanOrEqual(tol);

describe('static per-clip framing (real FFmpeg frames)', () => {
  const api = Fastify(); let root: string, src: EditorAsset, srcHash: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-framing-'));
    registerEditorMedia(api, root); registerEditorRender(api, root);
    // 320x180 grey slate: red "toolbar" top-left, green marker top-centre-left, blue marker bottom-right.
    const file = join(root, 'slate.mkv');
    ff('-f', 'lavfi', '-i', 'color=0x606060:s=320x180:r=30:d=3,drawbox=x=0:y=0:w=40:h=40:color=0xff0000:t=fill,drawbox=x=60:y=0:w=20:h=20:color=0x00ff00:t=fill,drawbox=x=280:y=140:w=40:h=40:color=0x0000ff:t=fill',
      '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=slate.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>(); srcHash = await sha(resolveEditorAsset(root, src.id).path);
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function render(p: EditorProject) {
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 2400; i++) {
      const s = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error); if (s.status === 'ready') return resolveEditorRender(root, id);
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  const base = (aspect: EditorProject['aspect'], framing?: EditorProject['clips'][0]['framing']): EditorProject => ({
    version: 1, title: 'framing', aspect, muted: false,
    clips: [
      { id: 'c1', assetId: src.id, inMs: 0, outMs: 1000, ...(framing ? { framing } : {}) },
      { id: 'c2', assetId: src.id, inMs: 1000, outMs: 2000 },
    ],
    captions: [{ id: 'k1', clipId: 'c1', startMs: 0, endMs: 1000, text: 'TOOLBAR' }],
    graphics: [{ id: 'g1', clipId: 'c1', kind: 'callout', text: 'Zoom', startMs: 0, endMs: 1000 }],
  });

  it('rejects invalid framing before rendering and keeps the original untouched', async () => {
    const bad = base('16:9'); (bad.clips[0] as unknown as { framing: unknown }).framing = { zoom: 3, x: 0, y: 0 };
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: bad });
    expect(res.statusCode).toBe(400); expect(res.json().error.code).toBe('editor_invalid_project');
    expect(await sha(resolveEditorAsset(root, src.id).path)).toBe(srcHash);
  });

  it('16:9 top-left 200% punch-in: toolbar doubles, orientation holds, captions/graphics and other clips unchanged', async () => {
    const plain = await render(base('16:9'));
    const framed = await render(base('16:9', { zoom: 2, x: 0, y: 0 }));
    expect(framed.project.clips[0]!.framing).toEqual({ zoom: 2, x: 0, y: 0 });
    expect(framed.project.clips[1]).not.toHaveProperty('framing');
    const W = 1920, H = 1080; const a = frame(plain.path, 15, W, H), b = frame(framed.path, 15, W, H);
    // Source x6 to 1920: red 0..240, green 360..480; at 2x from the top-left corner: red 0..480, green 720..960.
    const ra = bbox(a, red, 0, 0, 900, 500), rb = bbox(b, red, 0, 0, 900, 700);
    near(ra.maxX, 240); near(ra.maxY, 240); near(rb.minX, 0); near(rb.minY, 0); near(rb.maxX, 480); near(rb.maxY, 480);
    const ga = bbox(a, green, 0, 0, W, 300), gb = bbox(b, green, 0, 0, W, 300);
    near(ga.minX, 360); near(ga.maxX, 480); near(gb.minX, 720); near(gb.maxX, 960); near(gb.maxY, 240);
    expect(bbox(a, blue).n).toBeGreaterThan(40_000); expect(bbox(b, blue).n).toBe(0); // bottom-right cropped out, not mirrored in
    // Overlays are drawn after the crop at normal scale: caption glyph box is the same size in both renders.
    const ca = bbox(a, white, 0, 800, W, H), cb = bbox(b, white, 0, 800, W, H);
    expect(ca.n).toBeGreaterThan(200); near(cb.maxX - cb.minX, ca.maxX - ca.minX, 4); near(cb.maxY - cb.minY, ca.maxY - ca.minY, 4); near(cb.minX, ca.minX, 4);
    // Unframed clip 2 is pixel-equivalent between renders.
    expect(meanDiff(frame(plain.path, 45, W, H), frame(framed.path, 45, W, H))).toBeLessThan(0.5);
    expect(await sha(resolveEditorAsset(root, src.id).path)).toBe(srcHash);
  }, 180_000);

  it('9:16 centre 200%: letterbox bars zoom with the composition and output size is unchanged', async () => {
    const framed = await render(base('9:16', { zoom: 2, x: 0.5, y: 0.5 }));
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', framed.path]).toString());
    expect(probe.streams[0]).toMatchObject({ width: 1080, height: 1920 });
    const W = 1080, H = 1920, img = frame(framed.path, 15, W, H);
    // Contain: 1080x608 picture at y=656..1264. Crop 540x960 at (270,480) scaled x2 → picture y=352..1568, x from -540.
    const r = frameCrop({ zoom: 2, x: 0.5, y: 0.5 }, W, H); expect(r).toEqual({ width: 540, height: 960, left: 270, top: 480 });
    for (let y = 0; y < 340; y += 37) expect(black(px(img, 540, y)), `y=${y}`).toBe(true);
    for (let y = 1580; y < 1700; y += 23) expect(black(px(img, 540, y)), `y=${y}`).toBe(true);
    const g = bbox(img, ([r, gg, b]) => Math.abs(r - 0x60) < 20 && Math.abs(gg - 0x60) < 20 && Math.abs(b - 0x60) < 20, 500, 0, 580, 1500); // centre column only (graphics live elsewhere)
    near(g.minY, 352, 6);
    // Red toolbar (source x 0..40) sits left of the crop window; green (60..80 → 202..270 contain px) is off-frame too.
    expect(bbox(img, red).n).toBe(0);
  }, 180_000);
});
