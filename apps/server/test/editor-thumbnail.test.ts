// Real FFmpeg: the thumbnail is 1280x720, small enough for YouTube, drawn from the clean source frame (no caption
// burn-in), text on the chosen side only, byte-identical for the same input.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorAsset, EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { THUMB_MAX_BYTES, balance, makeThumbnail, resolveThumbnail, thumbnailInput, thumbnailTools, type ThumbnailInput } from '../src/editor/thumbnail.ts';
import { registerEditorTools } from '../src/editor/tools.ts';
import type { AppDeps } from '../src/runtime.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
type Px = [number, number, number];
const W = 1280, H = 720, EDGE = Math.floor(W * 0.55);
const pixels = (file: string) => ff('-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
function box(img: Buffer, hit: (p: Px) => boolean, x0 = 0, y0 = 0, x1 = W, y1 = H) {
  let n = 0, minX = Infinity, maxX = -1, minY = Infinity, maxY = -1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 3;
    if (hit([img[i]!, img[i + 1]!, img[i + 2]!])) { n++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  }
  return { n, minX, maxX, minY, maxY };
}
const white = ([r, g, b]: Px) => r > 215 && g > 215 && b > 215;
const red = ([r, g, b]: Px) => r > 170 && g < 80 && b < 80;
const keep = process.env.THUMB_KEEP; // optional folder for looking at the pictures

async function studio() {
  const root = await mkdtemp(join(tmpdir(), 'cutroom-thumb-'));
  const app = Fastify();
  app.setErrorHandler((e, _r, reply) => e instanceof HttpError ? reply.code(e.status).send({ error: { code: e.code, message: e.message } }) : reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: { code: 'internal' } }));
  registerEditorMedia(app, root); registerEditorProjects(app, root); registerEditorTools(app, root);
  const { registerEditorThumbnails } = await import('../src/editor/thumbnail.ts');
  // Publishing is never reached by these routes' tests; the publish route has its own test file.
  registerEditorThumbnails(app, root, { publishing: { guard: { ic3: false }, writer: { closed: false } }, editorPublishMode: 'disabled' } as unknown as AppDeps, async () => true);
  await app.ready();
  // 640x360 dark slate with one red marker on the right half; 3 s.
  const file = join(root, 'slate.mkv');
  ff('-f', 'lavfi', '-i', 'color=0x303030:s=640x360:r=30:d=3,drawbox=x=520:y=160:w=40:h=40:color=0xff0000:t=fill', '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
  const up = await app.inject({ method: 'POST', url: '/editor/assets?name=slate.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
  expect(up.statusCode, up.body).toBe(201);
  return { root, app, asset: up.json<EditorAsset>() };
}

describe('thumbnail maker (real FFmpeg)', () => {
  let a: Awaited<ReturnType<typeof studio>>, b: Awaited<ReturnType<typeof studio>>;
  const project = (s: { asset: EditorAsset }, extra: Partial<EditorProject> = {}, framing?: EditorProject['clips'][0]['framing']): EditorProject => ({
    version: 1, title: '바다 브이로그', aspect: '16:9', muted: false,
    clips: [{ id: 'c1', assetId: s.asset.id, inMs: 0, outMs: 2000, ...(framing ? { framing } : {}) }],
    // A caption that covers the whole clip: the export burns it in, the thumbnail must not.
    captions: [{ id: 'cap', clipId: 'c1', startMs: 0, endMs: 2000, text: '자막은 썸네일에 없다' }], ...extra,
  });
  const make = async (s: typeof a, body: Record<string, unknown>) => {
    const r = await s.app.inject({ method: 'POST', url: '/editor/thumbnails', payload: body });
    expect(r.statusCode, r.body).toBe(201);
    const j = r.json<{ id: string; width: number; height: number; bytes: number; imageUrl: string }>();
    const file = resolveThumbnail(s.root, j.id).path;
    if (keep) { mkdirSync(keep, { recursive: true }); copyFileSync(file, join(keep, `${String(body.style ?? 'clean')}-${String(body.side ?? 'left')}-${j.id.slice(0, 6)}.jpg`)); }
    return { ...j, file, img: pixels(file) };
  };
  beforeAll(async () => { a = await studio(); b = await studio(); }, 120_000);
  afterAll(async () => { for (const s of [a, b]) { await s?.app.close(); if (s?.root) await rm(s.root, { recursive: true, force: true }); } });

  it('makes a 1280x720 JPEG under 2 MB with white text on the chosen side only and no caption burn-in', async () => {
    const left = await make(a, { project: project(a), timeMs: 1000, title: '제주 한 달 살기\n진짜 비용', kicker: 'VLOG 12', side: 'left', style: 'clean' });
    expect([left.width, left.height]).toEqual([1280, 720]);
    expect(left.bytes).toBeLessThanOrEqual(THUMB_MAX_BYTES); expect(left.bytes).toBe(readFileSync(left.file).length);
    expect(left.img.length).toBe(W * H * 3);
    expect(readFileSync(left.file).subarray(0, 3).toString('hex')).toBe('ffd8ff');
    const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'csv=p=0', left.file]).toString().trim();
    expect(probe).toBe('mjpeg,1280,720');
    const ink = box(left.img, white);
    expect(ink.n).toBeGreaterThan(4000); expect(ink.minX).toBeGreaterThanOrEqual(56); expect(ink.maxX).toBeLessThan(EDGE);
    expect(box(left.img, white, EDGE).n).toBe(0);
    // The export draws captions as white text on a black plate at the bottom centre: nothing bright there.
    expect(box(left.img, white, 0, 560).n).toBe(0);
    // The scrim darkens the text side, the far side keeps the source grey.
    const at = (x: number) => left.img[(40 * W + x) * 3]!;
    expect(at(8)).toBeLessThan(16); expect(Math.abs(at(1200) - 0x30)).toBeLessThanOrEqual(6);
    // Same picture without the caption (captions are not part of the thumbnail at all).
    const bare = await make(a, { project: project(a, { captions: [] }), timeMs: 1000, title: '제주 한 달 살기\n진짜 비용', kicker: 'VLOG 12', side: 'left', style: 'clean' });
    expect(bare.id).toBe(left.id);
    const right = await make(a, { project: project(a), timeMs: 1000, title: '제주 한 달 살기\n진짜 비용', side: 'right', style: 'bold' });
    const rink = box(right.img, white);
    expect(rink.n).toBeGreaterThan(4000); expect(rink.minX).toBeGreaterThanOrEqual(W - EDGE); expect(rink.maxX).toBeLessThanOrEqual(W - 56);
    expect(box(right.img, white, 0, 0, W - EDGE).n).toBe(0);
    const image = await a.app.inject(left.imageUrl.replace('/api', ''));
    expect([image.statusCode, image.headers['content-type']]).toEqual([200, 'image/jpeg']);
    expect(image.rawPayload.equals(readFileSync(left.file))).toBe(true);
    expect((await a.app.inject('/editor/thumbnails/nope/image')).json().error.code).toBe('thumbnail_missing');
    expect(readdirSync(join(a.root, 'thumbnails')).filter((n) => n.startsWith('.'))).toEqual([]);
  }, 120_000);

  it('keeps text inside 55% of the width for every style, shrinking and splitting a long line', async () => {
    const long = '가나다라마바사아자차 카타파하가나다라마바 사아자차카타파하가나다라마바사'; // 38 characters, one line
    for (const style of ['clean', 'bold', 'box'] as const) for (const side of ['left', 'right'] as const) {
      const t = await make(a, { project: project(a), timeMs: 500, title: long, kicker: '스무 글자짜리 작은 문구 스무 글자', side, style });
      const meta = resolveThumbnail(a.root, t.id).meta;
      expect(meta.fontSize).toBeLessThan(80); expect(meta.fontSize).toBeGreaterThanOrEqual(24);
      const ink = box(t.img, style === 'box' ? (p) => white(p) || (red(p) && false) : white);
      expect(ink.n, `${style} ${side}`).toBeGreaterThan(1500);
      if (side === 'left') expect(ink.maxX, `${style} left`).toBeLessThan(EDGE); else expect(ink.minX, `${style} right`).toBeGreaterThanOrEqual(W - EDGE);
      if (style === 'box') {
        // The red box itself also stays on the text side (the source marker is red too, so look left/right of it only).
        const plate = side === 'left' ? box(t.img, red, 0, 0, 1000) : box(t.img, red, 1140);
        if (side === 'left') { expect(plate.n).toBeGreaterThan(20000); expect(plate.maxX).toBeLessThan(EDGE); expect(plate.minX).toBeGreaterThanOrEqual(56); }
        else expect(box(t.img, red, 0, 0, W - EDGE).n).toBe(0);
      }
      // Two rows of text: taller than one line of that size.
      expect(ink.maxY - ink.minY).toBeGreaterThan(meta.fontSize * 1.5);
    }
    expect(balance('가나다라 마바사아')).toEqual(['가나다라', '마바사아']); expect(balance('가나다라마')).toEqual(['가나다', '라마']); expect(balance('가')).toEqual(['가']);
    const short = await make(a, { project: project(a), timeMs: 500, title: '끝', side: 'left', style: 'clean' });
    expect(resolveThumbnail(a.root, short.id).meta.fontSize).toBe(116);
  }, 240_000);

  it('applies the clip framing and reads the frame at the sequence time', async () => {
    const plain = await make(a, { project: project(a), timeMs: 1000, title: '프레이밍', side: 'left', style: 'clean' });
    const mark = box(plain.img, red, EDGE);
    expect([mark.minX, mark.maxX + 1, mark.minY, mark.maxY + 1].map((v, i) => Math.abs(v - [1040, 1120, 320, 400][i]!) <= 4)).toEqual([true, true, true, true]);
    const zoomed = await make(a, { project: project(a, {}, { zoom: 2, x: 1, y: 0.5 }), timeMs: 1000, title: '프레이밍', side: 'left', style: 'clean' });
    const big = box(zoomed.img, red, EDGE);
    expect(zoomed.id).not.toBe(plain.id);
    expect([big.minX, big.maxX + 1, big.minY, big.maxY + 1].map((v, i) => Math.abs(v - [800, 960, 280, 440][i]!) <= 6)).toEqual([true, true, true, true]);
    // A vertical edit sits whole on a blurred fill: still 1280x720 with the text on its side.
    const tall = await make(a, { project: project(a, { aspect: '9:16' }), timeMs: 1000, title: '세로 영상', side: 'left', style: 'bold' });
    expect(tall.img.length).toBe(W * H * 3); expect(box(tall.img, white).maxX).toBeLessThan(EDGE);
  }, 120_000);

  it('is deterministic: the same input gives the same bytes, in another data folder too', async () => {
    const input = (s: typeof a) => ({ project: project(s), timeMs: 1234, title: 'Same bytes 같은 바이트', kicker: '결정적', side: 'right', style: 'box' });
    const one = await make(a, input(a)), again = await make(a, input(a)), other = await make(b, input(b));
    expect(again.id).toBe(one.id); expect(other.id).not.toBe(one.id); // asset ids differ per import
    expect(readFileSync(other.file).equals(readFileSync(one.file))).toBe(true);
    await rm(join(a.root, 'thumbnails', one.id), { recursive: true });
    const rebuilt = await make(a, input(a));
    expect(rebuilt.id).toBe(one.id); expect(readFileSync(rebuilt.file).equals(readFileSync(other.file))).toBe(true);
    expect(resolveThumbnail(a.root, one.id).meta).toMatchObject({ id: one.id, side: 'right', style: 'box', timeMs: 1234, sourceMs: 1234, title: 'Same bytes 같은 바이트', kicker: '결정적' });
  }, 120_000);

  it('validates strictly with Korean messages and never writes on a refusal', async () => {
    const ok = { project: project(a), timeMs: 0, title: '제목', side: 'left', style: 'clean' };
    const before = existsSync(join(a.root, 'thumbnails')) ? readdirSync(join(a.root, 'thumbnails')).length : 0;
    const table: [Record<string, unknown>, string][] = [
      [{ ...ok, path: '/tmp/x.jpg' }, 'invalid_request'], [{ ...ok, project: {} }, 'editor_invalid_project'], [{ ...ok, project: { ...ok.project, clips: [] } }, 'editor_invalid_project'],
      [{ ...ok, timeMs: -1 }, 'invalid_time'], [{ ...ok, timeMs: 2000 }, 'invalid_time'], [{ ...ok, timeMs: 1.5 }, 'invalid_time'], [{ ...ok, timeMs: '0' }, 'invalid_time'],
      [{ ...ok, title: '' }, 'invalid_title'], [{ ...ok, title: '  \n ' }, 'invalid_title'], [{ ...ok, title: '가'.repeat(41) }, 'invalid_title'], [{ ...ok, title: 'a\nb\nc' }, 'invalid_title'],
      [{ ...ok, title: 'a\n\nb' }, 'invalid_title'], [{ ...ok, title: 'tab\there' }, 'invalid_title'], [{ ...ok, title: 7 }, 'invalid_title'],
      [{ ...ok, kicker: '가'.repeat(21) }, 'invalid_kicker'], [{ ...ok, kicker: 'a\nb' }, 'invalid_kicker'], [{ ...ok, kicker: 1 }, 'invalid_kicker'],
      [{ ...ok, side: 'center' }, 'invalid_side'], [{ ...ok, style: 'neon' }, 'invalid_style'],
    ];
    for (const [body, code] of table) {
      const r = await a.app.inject({ method: 'POST', url: '/editor/thumbnails', payload: body });
      expect([r.statusCode, r.json().error.code], JSON.stringify(body).slice(0, 80)).toEqual([400, code]);
      expect(r.json().error.message).toMatch(/[가-힣]/);
    }
    const raw = await a.app.inject({ method: 'POST', url: '/editor/thumbnails', headers: { 'content-type': 'application/json' }, payload: 'not json, never echoed' });
    expect(raw.statusCode).toBe(400); expect(raw.body).not.toContain('never echoed');
    const gone = await a.app.inject({ method: 'POST', url: '/editor/thumbnails', payload: { ...ok, project: { ...ok.project, clips: [{ id: 'c1', assetId: 'missing-asset', inMs: 0, outMs: 2000 }] } } });
    expect(gone.statusCode).toBe(404);
    expect(existsSync(join(a.root, 'thumbnails')) ? readdirSync(join(a.root, 'thumbnails')).length : 0).toBe(before);
    // Defaults, trimming, a 40 character title and an empty kicker are accepted.
    const input: ThumbnailInput = thumbnailInput({ project: ok.project, timeMs: 1999, title: ` ${'가'.repeat(20)} \r\n${'나'.repeat(20)}`, kicker: '  ' });
    expect(input).toMatchObject({ side: 'left', style: 'clean', title: `${'가'.repeat(20)}\n${'나'.repeat(20)}` }); expect('kicker' in input).toBe(false);
  }, 60_000);

  it('make_thumbnail tool returns the id and the stored file, the same as the route', async () => {
    const saved = await a.app.inject({ method: 'POST', url: '/editor/projects', payload: { project: project(a) } });
    expect(saved.statusCode, saved.body).toBe(201); const id = saved.json<ProjectFile>().id;
    const call = (args: unknown) => a.app.inject({ method: 'POST', url: '/editor/tools/make_thumbnail', payload: args as object });
    const r = await call({ project_id: id, time_ms: 1000, title: '도구로 만든 썸네일' });
    expect(r.statusCode, r.body).toBe(200);
    const out = r.json<{ thumbnail_id: string; path: string; image_url: string; bytes: number }>();
    expect(out.path).toBe(resolveThumbnail(a.root, out.thumbnail_id).path); expect(readFileSync(out.path).length).toBe(out.bytes);
    const viaRoute = await make(a, { project: project(a), timeMs: 1000, title: '도구로 만든 썸네일' });
    expect(viaRoute.id).toBe(out.thumbnail_id);
    expect((await call({ project_id: id, time_ms: 1000 })).json().error).toMatchObject({ code: 'invalid_arguments', path: 'title' });
    expect((await call({ project_id: id, time_ms: 99_999, title: 'x' })).json().error.code).toBe('invalid_time');
    expect((await call({ project_id: id, time_ms: 0, title: 'x', style: 'neon' })).json().error).toMatchObject({ code: 'invalid_arguments', path: 'style' });
    expect((await call({ project_id: '00000000-0000-4000-8000-000000000000', time_ms: 0, title: 'x' })).statusCode).toBe(404);
    expect(thumbnailTools(a.root).map((t) => [t.name, t.readOnly, t.destructive])).toEqual([['make_thumbnail', false, false], ['thumbnail_candidates', false, false]]);
  }, 120_000);
});
