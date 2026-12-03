// Recommendations: shorts segments (pure score parts) and three thumbnail concepts (real FFmpeg on a synthetic clip),
// the chosen thumbnail per project, and the tools. No model, no network.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorAsset, EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import {
  RECOMMEND_SHORT_MAX, keywordText, markOverlaps, nudgeEdge, questionText, faceText, recommendShorts, scoreShortRange, whiteContrast,
} from '../../../contracts/editor-recommend.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { conceptRank, pickConceptFrames, recommendTerms, recommendTools, registerEditorRecommend, type ThumbsRecommendResult } from '../src/editor/recommend.ts';
import { registerEditorThumbnails } from '../src/editor/thumbnail.ts';
import type { FaceVerdict } from '../src/editor/thumbnail-face.ts';
import type { AppDeps } from '../src/runtime.ts';

const cap = (id: string, startMs: number, endMs: number, text: string) => ({ id, clipId: 'c1', startMs, endMs, text });
const talk = (assetId = 'a'): EditorProject => ({
  version: 1, title: 'RAG 검색을 제대로 쓰는 법', aspect: '16:9', muted: false,
  clips: [{ id: 'c1', assetId, inMs: 0, outMs: 75_000 }],
  captions: [
    cap('k0', 0, 3000, '안녕하세요 여러분 구독 부탁드려요.'),
    cap('k1', 4000, 7000, '그리고 오늘은 이야기를 합니다.'),
    cap('k2', 20_000, 23_000, '왜 RAG 검색이 틀릴까요?'),
    cap('k3', 23_000, 27_000, '사실은 임베딩 3개가 문제입니다.'),
    cap('k4', 27_000, 31_000, '여러분 노트에서 바로 확인해 보세요.'),
    cap('k5', 31_000, 36_000, 'RAG 결과가 금방 좋아집니다.'),
    cap('k6', 40_000, 44_000, '이제 정리하겠습니다.'),
    cap('k7', 44_000, 70_000, '그게 전부 그래서 끝 그리고 마무리'),
  ],
});
const verdict = (h: number, eyes: number, conf = 0.95): FaceVerdict => ({ status: 'one', face: { x: 0.4, y: 0.2, w: h * 0.56, h, conf, rot: 0, eyes }, reason: 'one face' });

describe('shorts recommendation score (pure)', () => {
  const terms = recommendTerms();
  it('splits the score into hook, boundary, density and terms with named maxima', () => {
    const r = scoreShortRange(talk(), { startMs: 20_000, endMs: 36_000 }, terms);
    expect(r.parts.hook).toBeGreaterThanOrEqual(10 + 6 + 6 + 4); // question, number (3), contrast (사실은), viewer (여러분) in the first 8 s
    expect(r.parts.boundary).toBe(30);                            // sentence start, clean opener, terminal end
    expect(r.parts.terms).toBe(16 + 4);                           // RAG + Embedding, RAG in the hook line
    expect(r.parts.density).toBeGreaterThan(0); expect(r.parts.density).toBeLessThanOrEqual(RECOMMEND_SHORT_MAX.density);
    expect(r.score).toBeCloseTo(r.parts.hook + r.parts.boundary + r.parts.density + r.parts.terms, 5);
    expect(r.hookLine).toBe('왜 RAG 검색이 틀릴까요?');
    expect(r.excerpt).toContain('임베딩');
    expect(r.warnings).toEqual([]);
    expect(r.why.ko).toMatch(/골랐습니다/); expect(r.why.en).toMatch(/^It /);
  });
  it('warns about a greeting, a conjunction opener, mid-sentence edges and length', () => {
    const g = scoreShortRange(talk(), { startMs: 0, endMs: 16_000 }, terms);
    expect(g.parts.hook).toBe(0); expect(g.warnings).toContain('greeting');
    const mid = scoreShortRange(talk(), { startMs: 21_000, endMs: 30_000 }, terms);
    expect(mid.warnings).toEqual(expect.arrayContaining(['mid_sentence_start', 'mid_sentence_end', 'under_15s']));
    const long = scoreShortRange(talk(), { startMs: 4000, endMs: 70_000 }, terms);
    expect(long.warnings).toContain('over_60s');
    expect(scoreShortRange({ ...talk(), captions: [] }, { startMs: 0, endMs: 20_000 }).warnings).toEqual(['no_captions']);
  });
  it('ranks deterministically, best first, and marks overlaps both ways', () => {
    const ranges = [{ startMs: 4000, endMs: 31_000 }, { startMs: 20_000, endMs: 36_000 }, { startMs: 40_000, endMs: 70_000 }];
    const a = recommendShorts(talk(), ranges, terms, 5), b = recommendShorts(talk(), [...ranges].reverse(), terms, 5);
    expect(a).toEqual(b);
    expect(a[0]).toMatchObject({ startMs: 20_000, endMs: 36_000 });
    expect(a.every((r, i) => i === 0 || r.score <= a[i - 1]!.score)).toBe(true);
    const first = a.findIndex((r) => r.startMs === 4000), second = a.findIndex((r) => r.startMs === 20_000);
    expect(a[first]!.overlapsWith).toEqual([second]); expect(a[second]!.warnings).toContain('overlaps');
    expect(markOverlaps([{ startMs: 0, endMs: 10, warnings: [] }, { startMs: 10, endMs: 20, warnings: [] }]).every((r) => !r.overlapsWith.length)).toBe(true);
  });
  it('nudges an edge to the neighbouring sentence boundary', () => {
    expect(nudgeEdge(talk(), 23_000, 'start', -1)).toBe(20_000);
    expect(nudgeEdge(talk(), 20_000, 'start', 1)).toBe(23_000);
    expect(nudgeEdge(talk(), 36_000, 'end', 1)).toBe(44_000);
    expect(nudgeEdge(talk(), 0, 'start', -1)).toBeNull();
  });
});

describe('thumbnail concept text and frame ranking (pure)', () => {
  it('face = three title words; question = the shortest caption question; keyword = the most spoken glossary term', () => {
    expect(faceText(talk()).text).toBe('RAG 검색을 제대로');
    expect(questionText(talk())).toMatchObject({ text: '왜 RAG 검색이 틀릴까요?', atMs: 20_000, source: 'caption' });
    expect(keywordText(talk(), recommendTerms())).toMatchObject({ text: 'RAG', atMs: 20_000, source: 'glossary' });
    expect(questionText({ ...talk(), captions: [] })).toMatchObject({ source: 'fallback', note: 'no_question' });
    expect(keywordText({ ...talk(), captions: [] }, [])).toMatchObject({ note: 'no_term' });
  });
  it('a closed-eye or blurred face ranks below a sharp open-eye face', () => {
    const open = conceptRank('face', 80, verdict(0.4, 0.45), false);
    expect(conceptRank('face', 80, verdict(0.4, 0.15), false)).toBeLessThan(open);      // eyes closed
    expect(conceptRank('face', 30, verdict(0.4, 0.45), false)).toBeLessThan(open);      // motion blur = low plain score
    expect(conceptRank('face', 95, undefined, false)).toBeLessThan(open);               // no face at all
    expect(conceptRank('question', 50, undefined, true)).toBeGreaterThan(conceptRank('question', 70, undefined, false)); // near the question
  });
  it('picks one distinct frame per concept, and alt walks to the next best', () => {
    const frames = [{ timeMs: 1000, s: 90 }, { timeMs: 2000, s: 85 }, { timeMs: 9000, s: 80 }, { timeMs: 20_000, s: 70 }];
    const rank = (_c: unknown, f: { s: number }) => f.s;
    const p = pickConceptFrames(['face', 'question', 'keyword'], frames, rank);
    expect([...p.values()].map((f) => f!.timeMs)).toEqual([1000, 9000, 20_000]); // 2000 is within 3 s of 1000
    const q = pickConceptFrames(['face', 'question', 'keyword'], frames, rank, { face: 1 });
    expect(q.get('face')!.timeMs).toBe(2000);
  });
  it('contrast of white text: dark background high, light background low', () => {
    expect(whiteContrast(0)).toBe(21); expect(whiteContrast(255)).toBe(1);
    expect(whiteContrast(40)).toBeGreaterThan(10);
  });
});

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
let root: string, app: FastifyInstance, asset: EditorAsset, saved: ProjectFile;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'theia-recommend-'));
  app = Fastify();
  app.setErrorHandler((e, _r, reply) => e instanceof HttpError ? reply.code(e.status).send({ error: { code: e.code, message: e.message } }) : reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: { code: 'internal', message: String(e) } }));
  registerEditorMedia(app, root); registerEditorProjects(app, root);
  registerEditorThumbnails(app, root, { publishing: { guard: { ic3: false }, writer: { closed: false } }, editorPublishMode: 'disabled' } as unknown as AppDeps, async () => true);
  registerEditorRecommend(app, root);
  await app.ready();
  const file = join(root, 'talk.mkv'), src = 'testsrc2=s=640x360:r=10:d=25';
  ff('-f', 'lavfi', '-i', `${src},lutyuv=y=val*0.2[a];${src}[b];${src},gblur=sigma=9[c];[a][b][c]concat=n=3:v=1:a=0,format=yuv420p`, '-f', 'lavfi', '-i', 'sine=f=330:d=75',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-g', '10', '-c:a', 'aac', file);
  const up = await app.inject({ method: 'POST', url: '/editor/assets?name=talk.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
  expect(up.statusCode, up.body).toBe(201);
  asset = up.json<EditorAsset>();
  const made = await app.inject({ method: 'POST', url: '/editor/projects', payload: { project: talk(asset.id) } });
  expect(made.statusCode, made.body).toBeLessThan(300);
  saved = made.json<ProjectFile>();
}, 240_000);
afterAll(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });

describe('routes and tools (real FFmpeg, synthetic media)', () => {
  let first: ThumbsRecommendResult;
  it('three cards, three different concepts, rendered without any generate step, cached by content', async () => {
    const r = await app.inject({ method: 'POST', url: '/editor/recommend/thumbnails', payload: { project: talk(asset.id) } });
    expect(r.statusCode, r.body).toBe(200);
    first = r.json<ThumbsRecommendResult>();
    expect(first.cards.map((c) => c.concept)).toEqual(['face', 'question', 'keyword']);
    for (const c of first.cards) {
      expect(c.status, c.error).toBe('ok');
      expect(c.imageUrl).toMatch(/^\/api\/editor\/thumbnails\/[0-9a-f]+\/image$/);
      expect(c.signals.sharpness).toBeGreaterThan(0); expect(c.signals.contrast).toBeGreaterThanOrEqual(1);
      expect(c.reason.ko.length).toBeGreaterThan(3);
      // Synthetic bars have no face: the card says so instead of failing.
      expect(c.face.status === 'unavailable' ? c.warnings.includes('no_face_detector') : c.face.status !== 'one').toBe(true);
    }
    expect(first.cards[1]!.text).toBe('왜 RAG 검색이 틀릴까요?'); expect(first.cards[2]!.text).toBe('RAG');
    const times = first.cards.map((c) => c.timeMs!);
    expect(new Set(times).size).toBe(3);
    // The blurred third (50-75 s) never wins over the sharp middle for the face concept.
    expect(times[0]! < 50_000).toBe(true);
    const again = await app.inject({ method: 'POST', url: '/editor/recommend/thumbnails', payload: { project: talk(asset.id) } });
    expect(again.json()).toEqual(first);
  }, 240_000);
  it('own text re-renders that card only; alt gives another frame of the same concept', async () => {
    const r = await app.inject({ method: 'POST', url: '/editor/recommend/thumbnails', payload: { project: talk(asset.id), texts: { question: '진짜 틀릴까?' }, alts: { keyword: 1 } } });
    const b = r.json<ThumbsRecommendResult>();
    expect(b.cards[0]!.thumbnailId).toBe(first.cards[0]!.thumbnailId);
    expect(b.cards[1]).toMatchObject({ concept: 'question', text: '진짜 틀릴까?' }); expect(b.cards[1]!.thumbnailId).not.toBe(first.cards[1]!.thumbnailId);
    expect(b.cards[2]!.concept).toBe('keyword'); expect(b.cards[2]!.timeMs).not.toBe(first.cards[2]!.timeMs);
    const bad = await app.inject({ method: 'POST', url: '/editor/recommend/thumbnails', payload: { project: talk(asset.id), texts: { face: '' } } });
    expect(bad.statusCode).toBe(400);
  }, 240_000);
  it('Use this stores the choice on the saved project; a missing thumbnail is refused', async () => {
    const id = first.cards[0]!.thumbnailId!;
    expect((await app.inject({ method: 'GET', url: `/editor/projects/${saved.id}/thumbnail-choice` })).json()).toEqual({ choice: null });
    const put = await app.inject({ method: 'PUT', url: `/editor/projects/${saved.id}/thumbnail-choice`, payload: { thumbnailId: id, concept: 'face' } });
    expect(put.statusCode, put.body).toBe(200);
    const got = (await app.inject({ method: 'GET', url: `/editor/projects/${saved.id}/thumbnail-choice` })).json();
    expect(got.choice).toMatchObject({ thumbnailId: id, concept: 'face', imageUrl: `/api/editor/thumbnails/${id}/image` });
    expect((await app.inject({ method: 'PUT', url: `/editor/projects/${saved.id}/thumbnail-choice`, payload: { thumbnailId: 'ffffffffffffffffffffffffffffffff' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: '/editor/projects/nope/thumbnail-choice', payload: { thumbnailId: id } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/editor/projects/${saved.id}/thumbnail-choice` })).json()).toEqual({ choice: null });
  });
  it('recommend_shorts / recommend_thumbnails / use_thumbnail tools', async () => {
    const tools = new Map(recommendTools(root).map((t) => [t.name, t]));
    expect(tools.get('recommend_shorts')!.readOnly).toBe(true);
    const s = await tools.get('recommend_shorts')!.handler({ project_id: saved.id }) as { rows: { n: number; parts: Record<string, number>; warnings: string[]; hook_line: string }[] };
    expect(s.rows.length).toBeGreaterThan(0);
    expect(Object.keys(s.rows[0]!.parts)).toEqual(['hook', 'boundary', 'density', 'terms']);
    const t = await tools.get('recommend_thumbnails')!.handler({ project_id: saved.id }) as { cards: { concept: string; thumbnail_id: string }[]; chosen: unknown };
    expect(t.cards).toHaveLength(3); expect(t.chosen).toBeNull();
    const u = await tools.get('use_thumbnail')!.handler({ project_id: saved.id, thumbnail_id: t.cards[2]!.thumbnail_id }) as { chosen: { thumbnailId: string } };
    expect(u.chosen.thumbnailId).toBe(t.cards[2]!.thumbnail_id);
    const shorts = await app.inject({ method: 'POST', url: '/editor/recommend/shorts', payload: { projectId: saved.id } });
    expect(shorts.statusCode, shorts.body).toBe(200);
    expect(shorts.json().scoreMax).toBe(100);
  }, 240_000);
});
