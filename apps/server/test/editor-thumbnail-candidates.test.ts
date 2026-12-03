// Thumbnail candidates (real FFmpeg): distinct moments ranked without a model from sampled clean frames, one layout
// each, deterministic, and the sampled numbers cached per asset. The fixture is 75 s: dark, then sharp and well
// exposed, then blurred.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorAsset, EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import {
  CANDIDATE, clearThumbnailStats, frameScore, frameStats, pickMoments, registerEditorThumbnails, resolveThumbnail, sampleTimes, thumbnailStatsCounters, thumbnailTools,
  type ThumbnailCandidate,
} from '../src/editor/thumbnail.ts';
import type { AppDeps } from '../src/runtime.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
let root: string, app: FastifyInstance, asset: EditorAsset;
const DARK = [0, 25_000], SHARP = [25_000, 50_000], BLUR = [50_000, 75_000];
const within = (t: number, [a, b]: number[]) => t >= a! && t < b!;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cutroom-thumb-cand-'));
  app = Fastify();
  app.setErrorHandler((e, _r, reply) => e instanceof HttpError ? reply.code(e.status).send({ error: { code: e.code, message: e.message } }) : reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: { code: 'internal' } }));
  registerEditorMedia(app, root); registerEditorProjects(app, root);
  registerEditorThumbnails(app, root, { publishing: { guard: { ic3: false }, writer: { closed: false } }, editorPublishMode: 'disabled' } as unknown as AppDeps, async () => true);
  await app.ready();
  const file = join(root, 'three.mkv'), src = 'testsrc2=s=640x360:r=10:d=25';
  ff('-f', 'lavfi', '-i', `${src},lutyuv=y=val*0.1[a];${src}[b];${src},gblur=sigma=9[c];[a][b][c]concat=n=3:v=1:a=0,format=yuv420p`, '-f', 'lavfi', '-i', 'sine=f=330:d=75',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-g', '10', '-c:a', 'aac', file);
  const up = await app.inject({ method: 'POST', url: '/editor/assets?name=three.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
  expect(up.statusCode, up.body).toBe(201);
  asset = up.json<EditorAsset>();
}, 180_000);
afterAll(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
const project = (clips: EditorProject['clips']): EditorProject => ({ version: 1, title: '후보 시험', aspect: '16:9', muted: false, clips, captions: [] });
const whole = () => project([{ id: 'c1', assetId: asset.id, inMs: 0, outMs: 75_000 }]);
const ask = async (body: unknown) => { const r = await app.inject({ method: 'POST', url: '/editor/thumbnails/candidates', payload: body as object }); return { status: r.statusCode, body: r.json() }; };

describe('frame numbers and picking (pure)', () => {
  const frame = (w: number, h: number, at: (x: number, y: number) => [number, number, number]) => {
    const b = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set(at(x, y), (y * w + x) * 3);
    return b;
  };
  it('measures detail, exposure, colour and a centre-weighted skin-colour share', () => {
    const flat = frameStats(frame(64, 36, () => [128, 128, 128]), 64, 36);
    expect(flat).toEqual({ sharpness: 0, meanLuma: 128, clipped: 0, colour: 0, skin: 0 });
    const checks = frameStats(frame(64, 36, (x, y) => ((x + y) % 2 ? [200, 200, 200] : [60, 60, 60])), 64, 36);
    expect(checks.sharpness).toBeGreaterThan(10_000); expect(checks.meanLuma).toBe(130);
    const dark = frameStats(frame(64, 36, () => [5, 5, 5]), 64, 36);
    expect(dark.clipped).toBe(1);
    const skinMid = frameStats(frame(64, 36, (x, y) => (Math.abs(x - 32) < 10 && Math.abs(y - 18) < 8 ? [210, 150, 120] : [40, 60, 120])), 64, 36);
    const skinEdge = frameStats(frame(64, 36, (x, y) => (x < 20 && y < 16 ? [210, 150, 120] : [40, 60, 120])), 64, 36);
    expect(skinMid.skin).toBeGreaterThan(skinEdge.skin * 1.5); // the same area counts more in the middle
    expect(skinMid.colour).toBeGreaterThan(30);
    // Score: sharp and well exposed beats blurred, which beats dark.
    const s = (sharpness: number, meanLuma: number, clipped: number) => frameScore({ sharpness, meanLuma, clipped, colour: 50, skin: 0.1 }, 400).score;
    expect(s(400, 120, 0)).toBeGreaterThan(s(20, 120, 0)); expect(s(20, 120, 0)).toBeGreaterThan(s(5, 12, 0.9));
    expect(frameScore({ sharpness: 400, meanLuma: 120, clipped: 0, colour: 70, skin: 0.2 }, 400)).toEqual({ score: 100, parts: { sharpness: 1, exposure: 1, colour: 1, skin: 1 } });
    expect(Object.values(CANDIDATE.weights).reduce((a, b) => a + b, 0)).toBe(100);
  });
  it('never samples within 300 ms of a cut and aligns samples to source seconds', () => {
    const p = project([{ id: 'a', assetId: 'x', inMs: 900, outMs: 4200 }, { id: 'b', assetId: 'x', inMs: 10_000, outMs: 10_500 }, { id: 'c', assetId: 'y', inMs: 0, outMs: 2300 }]);
    expect(sampleTimes(p)).toEqual([
      { timeMs: 1100, assetId: 'x', sourceMs: 2000 }, { timeMs: 2100, assetId: 'x', sourceMs: 3000 }, // 1000 is 100 ms after the cut, 4000 is 200 ms before the next
      { timeMs: 3550, assetId: 'x', sourceMs: 10_250 },                                                // too short for an aligned sample: its middle
      { timeMs: 4800, assetId: 'y', sourceMs: 1000 }, { timeMs: 5800, assetId: 'y', sourceMs: 2000 },
    ]);
    const long = sampleTimes(project([{ id: 'a', assetId: 'x', inMs: 0, outMs: 600_000 }]));
    expect(long.length).toBeLessThanOrEqual(CANDIDATE.maxSamples); expect(long[1]!.sourceMs - long[0]!.sourceMs).toBe(7000);
  });
  it('keeps picks 20 s apart, or one per equal part on a short timeline', () => {
    const at = (timeMs: number, score: number) => ({ timeMs, score });
    const far = pickMoments([at(1000, 90), at(5000, 89), at(19_000, 88), at(30_000, 50), at(70_000, 40), at(52_000, 39)], 3, 80_000);
    expect(far).toEqual([at(1000, 90), at(30_000, 50), at(70_000, 40)]);
    // Footage that cannot give three moments 20 s apart: the gap is halved until three are found.
    expect(pickMoments([at(1000, 90), at(5000, 89), at(12_000, 70)], 3, 80_000).map((m) => m.timeMs)).toEqual([1000, 5000, 12_000]);
    const near = pickMoments([at(1000, 90), at(5000, 89), at(12_000, 60), at(25_000, 70), at(29_000, 10)], 3, 30_000);
    expect(near).toEqual([at(1000, 90), at(25_000, 70), at(12_000, 60)]);
    expect(pickMoments([at(1000, 5)], 3, 30_000)).toEqual([at(1000, 5)]);
  });
});

describe('POST /editor/thumbnails/candidates', () => {
  it('returns three distinct moments 20 s apart, the sharp well-exposed section first, one layout each, the same every time', async () => {
    const before = thumbnailStatsCounters.decoded;
    const one = await ask({ project: whole(), title: '세 가지 후보', kicker: '시험', count: 3 });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    const list = one.body.candidates as ThumbnailCandidate[];
    expect(list).toHaveLength(3);
    // Test pattern footage has no face: every pick keeps the whole frame visible (band, panel, top), one concept each.
    expect(list.map((c) => c.layout)).toEqual(['band', 'panel', 'top']); expect(list.every((c) => c.face.status === 'none' || c.face.status === 'unavailable')).toBe(true);
    expect(new Set(list.map((c) => c.thumbnailId)).size).toBe(3);
    for (const a of list) for (const b of list) if (a !== b) expect(Math.abs(a.timeMs - b.timeMs)).toBeGreaterThanOrEqual(20_000);
    expect(list.map((c) => c.score)).toEqual([...list.map((c) => c.score)].sort((a, b) => b - a));
    expect(within(list[0]!.timeMs, SHARP), JSON.stringify(list)).toBe(true);
    expect(list[0]!.parts.sharpness).toBeGreaterThan(0.8); expect(list[0]!.parts.exposure).toBeGreaterThan(0.8);
    // Every sharp-section pick outranks every blurred or dark one; a dark pick has almost no exposure points.
    for (const c of list) {
      if (!within(c.timeMs, SHARP)) expect(c.score).toBeLessThan(list[0]!.score - 10);
      if (within(c.timeMs, DARK)) expect(c.parts.exposure).toBeLessThan(0.3);
      if (within(c.timeMs, BLUR)) expect(c.parts.sharpness).toBeLessThan(0.5);
      expect(c.timeMs % 1000).toBe(0); expect(c.timeMs).toBeGreaterThanOrEqual(300); expect(c.timeMs).toBeLessThanOrEqual(74_700);
      expect(c.imageUrl).toBe(`/api/editor/thumbnails/${c.thumbnailId}/image`);
      const { path, meta } = resolveThumbnail(root, c.thumbnailId);
      expect(existsSync(path)).toBe(true); expect([meta.width, meta.height, meta.timeMs]).toEqual([1280, 720, c.timeMs]);
      expect(meta.compose?.concept).toBe(c.layout); expect(meta.compose?.fit).toBe('contain'); expect(meta.compose?.head).toBeNull(); expect(meta.title).toBe('세 가지 후보'); expect(meta.kicker).toBe('시험');
      const img = await app.inject(c.imageUrl.replace('/api', ''));
      expect(img.statusCode).toBe(200); expect(img.headers['content-type']).toBe('image/jpeg');
    }
    const decoded = thumbnailStatsCounters.decoded - before;
    expect(decoded).toBe(74); // one look per second from 1 s to 74 s
    // Again: identical answer, nothing decoded; and again after the memory copy is dropped (the file cache serves it).
    const stored = readdirSync(join(root, 'thumbnails')).length;
    const two = await ask({ project: whole(), title: '세 가지 후보', kicker: '시험', count: 3 });
    expect(JSON.stringify(two.body)).toBe(JSON.stringify(one.body));
    clearThumbnailStats();
    const three = await ask({ project: whole(), title: '세 가지 후보', kicker: '시험' }); // count defaults to 3
    expect(JSON.stringify(three.body)).toBe(JSON.stringify(one.body));
    expect(thumbnailStatsCounters.decoded - before).toBe(decoded);
    expect(readdirSync(join(root, 'thumbnails')).length).toBe(stored);
    expect(Object.keys(JSON.parse(readFileSync(join(root, 'thumbnail-stats', `${asset.id}.json`), 'utf8')).samples)).toHaveLength(74);
  }, 240_000);
  it('spreads the picks over a short project and still puts the sharp section first', async () => {
    // 30 s: 5 s of the dark section, then 25 s of the sharp one, as two clips with a cut at 12 s.
    const p = project([{ id: 'a', assetId: asset.id, inMs: 20_000, outMs: 32_000 }, { id: 'b', assetId: asset.id, inMs: 32_000, outMs: 50_000 }]);
    const r = await ask({ project: p, title: '짧은 편집' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const list = r.body.candidates as ThumbnailCandidate[];
    expect(list).toHaveLength(3);
    expect(list.map((c) => Math.floor(c.timeMs / 10_000)).sort()).toEqual([0, 1, 2]); // one per third
    expect(list[0]!.timeMs).toBeGreaterThanOrEqual(5000); // source 25 s and later = the sharp section
    for (const c of list) expect(Math.abs(c.timeMs - 12_000)).toBeGreaterThanOrEqual(300);
    const fewer = await ask({ project: p, title: '짧은 편집', count: 1 });
    expect(fewer.body.candidates).toHaveLength(1); expect(fewer.body.candidates[0].layout).toBe('band');
    expect(fewer.body.candidates[0].timeMs).toBeGreaterThanOrEqual(5000);
  }, 240_000);
  it('refuses malformed requests', async () => {
    const before = readdirSync(join(root, 'thumbnails')).length;
    for (const [body, code] of [
      [{ project: whole() }, 'invalid_title'], [{ project: whole(), title: 'x', count: 4 }, 'invalid_count'], [{ project: whole(), title: 'x', count: 0 }, 'invalid_count'],
      [{ project: whole(), title: 'x', timeMs: 5 }, 'invalid_request'], [{ project: { ...whole(), clips: [] }, title: 'x' }, 'editor_invalid_project'], [{ project: whole(), title: 'x', kicker: '가'.repeat(21) }, 'invalid_kicker'],
    ] as const) {
      const r = await ask(body);
      expect(r.status, code).toBe(400); expect(r.body.error.code).toBe(code);
    }
    const gone = await ask({ project: project([{ id: 'c1', assetId: 'missing-asset', inMs: 0, outMs: 5000 }]), title: 'x' });
    expect(gone.status).toBe(404);
    expect(readdirSync(join(root, 'thumbnails')).length).toBe(before);
  });
  it('thumbnail_candidates tool returns the same candidates with local paths', async () => {
    const saved = await app.inject({ method: 'POST', url: '/editor/projects', payload: { project: whole() } });
    expect(saved.statusCode, saved.body).toBe(201); const id = saved.json<ProjectFile>().id;
    const tool = thumbnailTools(root).find((t) => t.name === 'thumbnail_candidates')!;
    expect(tool).toMatchObject({ readOnly: false, destructive: false, inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'title'] } });
    const out = await tool.handler({ project_id: id, title: '세 가지 후보', kicker: '시험' }) as { candidates: { thumbnail_id: string; time_ms: number; layout: string; score: number; path: string }[] };
    const viaRoute = (await ask({ project: whole(), title: '세 가지 후보', kicker: '시험' })).body.candidates as ThumbnailCandidate[];
    expect(out.candidates.map((c) => [c.thumbnail_id, c.time_ms, c.layout, c.score])).toEqual(viaRoute.map((c) => [c.thumbnailId, c.timeMs, c.layout, c.score]));
    for (const c of out.candidates) expect(c.path).toBe(resolveThumbnail(root, c.thumbnail_id).path);
  }, 120_000);
});
