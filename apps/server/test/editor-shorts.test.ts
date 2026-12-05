import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import { durationOf, validateEditorProjectShape, type EditorAsset, type EditorProject, type EditorRender, type ProjectFile } from '../../../contracts/editor.ts';
import { SHORT_SCORE_MAX, shortCandidates } from '../../../contracts/editor-shorts.ts';
import { registerEditorDirector, type DirectorServices } from '../src/editor/director.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';
import {
  ShortsPickError, parseShortsRole, provideShortsRunner, registerEditorShorts, shortRows, shortShifts, shortsRoleSpec, shortsTools, wireShortsRunner,
  type ShortsRankJob, type ShortsRunRequest, type ShortsServices,
} from '../src/editor/shorts.ts';

// The wired fixtures and the default OFF path must never load either model transport.
const unexpectedTransport = vi.hoisted(() => vi.fn((name: string): never => { throw Error(`Unexpected model transport: ${name}`); }));
vi.mock('../src/theia-agent/native-provider.ts', () => unexpectedTransport('local-http'));
vi.mock('../src/editor/director-provider.ts', () => unexpectedTransport('retired CLI'));

// 12 spoken sentences of 4.5 s every 5 s on a 60 s sequence (two clips of one asset). The words are unique markers so a leak is greppable.
const WORDS = ['비밀문장하나 왜 그럴까요?', '비밀문장둘 3배 빨라집니다.', '비밀문장셋 하지만 조심하세요.', '비밀문장넷 여러분 차례입니다.', '비밀문장다섯 끝.', '비밀문장여섯 다음.', '비밀문장일곱 계속.', '비밀문장여덟 거의.', '비밀문장아홉 마무리.', '비밀문장열 정리.', '비밀문장열하나 요약.', '비밀문장열둘 안녕.'];
const project = (assetId: string): EditorProject => ({
  version: 1, title: '원본제목표식', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId, inMs: 0, outMs: 30_000 }, { id: 'b', assetId, inMs: 30_000, outMs: 60_000 }],
  captions: WORDS.map((text, i) => ({ id: `k${i + 1}`, clipId: i < 6 ? 'a' : 'b', startMs: i * 5000, endMs: i * 5000 + 4500, text })),
});
const calls = { silence: 0, loudness: 0 };
const fakes: ShortsServices = {
  analyzeSilence: async (_root, p) => { calls.silence++; return p.clips.map((c, i) => ({ clipId: c.id, ranges: i === 0 ? [{ startMs: 4500, endMs: 5000 }, { startMs: 39_500, endMs: 40_000 }].filter((r) => r.endMs <= c.outMs - c.inMs) : [] })); },
  analyzeLoudness: async (_root, p) => { calls.loudness++; return p.clips.map((c, i) => ({ clipId: c.id, integratedLufs: i === 0 ? -16 : -22, truePeakDb: -2 })); },
};
const errors = (a: FastifyInstance) => a.setErrorHandler((err, _q, rep) => rep.status(err instanceof HttpError ? err.status : ((err as { statusCode?: number }).statusCode ?? 500)).send({ error: { code: (err as { code?: string }).code, message: (err as Error).message } }));

let root: string, app: FastifyInstance, asset: EditorAsset, base: EditorProject;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cutroom-shorts-'));
  app = Fastify(); errors(app);
  registerEditorMedia(app, root); registerEditorRender(app, root); registerEditorProjects(app, root);
  registerEditorShorts(app, root, fakes);
  await app.ready();
  const file = join(root, 'long.mkv');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=60', '-f', 'lavfi', '-i', 'sine=f=330:d=60', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  const up = await app.inject({ method: 'POST', url: '/editor/assets?name=long.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
  expect(up.statusCode, up.body).toBe(201);
  asset = up.json<EditorAsset>(); base = project(asset.id);
  expect(validateEditorProjectShape(base)).toBe(true);
}, 120_000);
afterAll(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
const post = async (url: string, payload: unknown, on: FastifyInstance = app) => { const r = await on.inject({ method: 'POST', url, payload: payload as object }); return { status: r.statusCode, body: r.json() }; };
const seed = async () => (await post('/editor/projects', { project: base })).body.id as string;
const fileOf = (id: string) => join(root, 'projects', `${id}.json`);
const evidence = async () => ({ silence: await fakes.analyzeSilence(root, base), loudness: await fakes.analyzeLoudness(root, base) });

describe('POST /editor/shorts/suggest', () => {
  it('returns ranked candidates with ids, scores and reasons, the same every time', async () => {
    const one = await post('/editor/shorts/suggest', { project: base, count: 3 });
    const two = await post('/editor/shorts/suggest', { project: base, count: 3 });
    expect(one.status).toBe(200);
    expect(JSON.stringify(two.body)).toBe(JSON.stringify(one.body));
    const list = one.body.candidates as { id: string; startMs: number; endMs: number; score: number; scoreMax: number; reasons: string[] }[];
    expect(list.length).toBeGreaterThanOrEqual(1);
    expect(list.map((c) => c.id)).toEqual(list.map((_, i) => `s${i + 1}`));
    for (const c of list) {
      expect(c.endMs - c.startMs).toBeGreaterThanOrEqual(15_000); expect(c.endMs - c.startMs).toBeLessThanOrEqual(60_000);
      expect(c.endMs).toBeLessThanOrEqual(60_000); expect(c.scoreMax).toBe(SHORT_SCORE_MAX); expect(c.score).toBeLessThanOrEqual(SHORT_SCORE_MAX);
      expect(Array.isArray(c.reasons)).toBe(true);
    }
    expect([...list].sort((a, b) => b.score - a.score).map((c) => c.id)).toEqual(list.map((c) => c.id));
    // Same list as the contract with the injected measurements: the route adds ids only.
    const want = shortCandidates(base, await evidence(), { count: 3 });
    expect(list.map(({ startMs, endMs, score, reasons }) => ({ startMs, endMs, score, reasons }))).toEqual(want);
    expect(one.body.measured).toEqual({ silence: true, loudness: true });
  });
  it('uses the measurements as evidence, and still answers when they cannot be made', async () => {
    const a = Fastify(); errors(a);
    registerEditorShorts(a, root, { analyzeSilence: async () => { throw new Error('no ffmpeg'); }, analyzeLoudness: async () => { throw new Error('no ffmpeg'); } });
    const bare = await post('/editor/shorts/suggest', { project: base }, a);
    await a.close();
    expect(bare.status).toBe(200);
    expect(bare.body.measured).toEqual({ silence: false, loudness: false });
    expect(bare.body.candidates.map((c: { startMs: number }) => c.startMs)).toEqual(shortCandidates(base, {}).map((c) => c.startMs));
    const full = await post('/editor/shorts/suggest', { project: base });
    expect(JSON.stringify(full.body.candidates)).not.toBe(JSON.stringify(bare.body.candidates)); // loudness moved the scores
  });
  it('rejects malformed requests', async () => {
    expect((await post('/editor/shorts/suggest', { project: base, count: 0 })).status).toBe(400);
    expect((await post('/editor/shorts/suggest', { project: base, extra: 1 })).status).toBe(400);
    expect((await post('/editor/shorts/suggest', { project: { ...base, clips: 'x' } })).status).toBe(400);
  });
});

describe('POST /editor/shorts/create', () => {
  it('saves a NEW 9:16 project, records it as a draft and leaves the source file byte-identical', async () => {
    const sourceId = await seed();
    const before = readFileSync(fileOf(sourceId)), mtime = statSync(fileOf(sourceId)).mtimeMs, count = readdirSync(join(root, 'projects')).length;
    await new Promise((r) => setTimeout(r, 20));
    const made = await post('/editor/shorts/create', { projectId: sourceId, project: base, startMs: 5000, endMs: 24_500, title: '첫 쇼츠' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const f = made.body as ProjectFile;
    expect(f.id).not.toBe(sourceId); expect(f.revision).toBe(1);
    expect(f.project.aspect).toBe('9:16'); expect(f.project.title).toBe('첫 쇼츠 · 쇼츠');
    expect(durationOf(f.project)).toBe(19_500);
    expect(validateEditorProjectShape(f.project)).toBe(true);
    expect(f.project.captions.map((c) => c.text)).toEqual(WORDS.slice(1, 5));
    expect(readFileSync(fileOf(sourceId)).equals(before)).toBe(true);
    expect(statSync(fileOf(sourceId)).mtimeMs).toBe(mtime);
    expect(readdirSync(join(root, 'projects')).length).toBe(count + 1);
    expect(JSON.parse(readFileSync(fileOf(f.id), 'utf8'))).toEqual(f);
    const drafts = JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8')).drafts as { draftId: string; sourceId: string; createdAt: string }[];
    expect(drafts.filter((d) => d.draftId === f.id)).toEqual([{ draftId: f.id, sourceId, createdAt: f.updatedAt }]);
  });
  it('applies an optional centre zoom and records a short of an unsaved project as a draft with no source', async () => {
    const rows = () => { try { return JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8')).drafts.length as number; } catch { return 0; } };
    const n = rows();
    const made = await post('/editor/shorts/create', { project: base, startMs: 0, endMs: 20_000, zoom: 1.5 });
    expect(made.status).toBe(201);
    expect(made.body.project.title).toBe('원본제목표식 · 쇼츠');
    expect(made.body.project.clips.every((c: { framing?: { zoom: number; x: number; y: number } }) => c.framing?.zoom === 1.5 && c.framing.x === 0.5 && c.framing.y === 0.5)).toBe(true);
    expect(rows()).toBe(n + 1);
    expect(JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8')).drafts.at(-1)).toEqual({ draftId: made.body.id, sourceId: '', createdAt: made.body.updatedAt });
  });
  it('refuses bad ranges, titles and unknown sources without writing anything', async () => {
    const count = readdirSync(join(root, 'projects')).length;
    expect((await post('/editor/shorts/create', { project: base, startMs: 5000, endMs: 61_000 })).status).toBe(422);
    expect((await post('/editor/shorts/create', { project: base, startMs: 9000, endMs: 9000 })).status).toBe(422);
    expect((await post('/editor/shorts/create', { project: base, startMs: 1.5, endMs: 9000 })).status).toBe(400);
    expect((await post('/editor/shorts/create', { project: base, startMs: 0, endMs: 20_000, title: '두\n줄' })).status).toBe(400);
    expect((await post('/editor/shorts/create', { project: base, startMs: 0, endMs: 20_000, zoom: 9 })).status).toBe(400);
    expect((await post('/editor/shorts/create', { projectId: '00000000-0000-4000-8000-000000000000', project: base, startMs: 0, endMs: 20_000 })).status).toBe(404);
    expect(readdirSync(join(root, 'projects')).length).toBe(count);
  });
  it('renders a short at 1080x1920 through the render queue (real FFmpeg)', async () => {
    const made = await post('/editor/shorts/create', { project: base, startMs: 4000, endMs: 5500 });
    expect(made.status).toBe(201);
    const res = await post('/editor/renders', made.body.project); expect(res.status, JSON.stringify(res.body)).toBe(202);
    let out: string | undefined;
    for (let i = 0; i < 2400 && !out; i++) {
      const s = (await app.inject(`/editor/renders/${res.body.id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error);
      if (s.status === 'ready') out = resolveEditorRender(root, res.body.id).path; else await new Promise((r) => setTimeout(r, 25));
    }
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', out!]).toString());
    expect([probe.streams[0].width, probe.streams[0].height]).toEqual([1080, 1920]);
    expect(Math.abs(Number(probe.format.duration) - 1.5)).toBeLessThan(0.25);
  }, 120_000);
});

describe('tools suggest_shorts / create_short', () => {
  it('have the registry shape and do the same work as the routes', async () => {
    const tools = shortsTools(root, fakes);
    expect(tools.map((t) => [t.name, t.readOnly, t.destructive])).toEqual([['suggest_shorts', true, false], ['create_short', false, false], ['create_shorts', false, false], ['list_short_templates', true, false]]);
    for (const t of tools) { expect(t.title).toBeTruthy(); expect(t.description.length).toBeGreaterThan(40); expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false }); }
    const sourceId = await seed(), before = readFileSync(fileOf(sourceId));
    const found = await tools[0]!.handler({ project_id: sourceId, count: 2 }) as { candidates: { id: string; start_ms: number; end_ms: number; score: number }[]; score_max: number };
    const viaRoute = (await post('/editor/shorts/suggest', { project: base, count: 2 })).body.candidates as { startMs: number; endMs: number; score: number }[];
    expect(found.candidates.map((c) => [c.start_ms, c.end_ms, c.score])).toEqual(viaRoute.map((c) => [c.startMs, c.endMs, c.score]));
    expect(found.score_max).toBe(SHORT_SCORE_MAX);
    const top = found.candidates[0]!;
    const made = await tools[1]!.handler({ project_id: sourceId, start_ms: top.start_ms, end_ms: top.end_ms }) as Record<string, unknown>;
    expect(made).toMatchObject({ source_id: sourceId, revision: 1, aspect: '9:16', title: '원본제목표식 · 쇼츠', duration_ms: top.end_ms - top.start_ms });
    expect(made.project_id).not.toBe(sourceId);
    expect(readFileSync(fileOf(sourceId)).equals(before)).toBe(true);
    expect(JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8')).drafts.some((d: { draftId: string; sourceId: string }) => d.draftId === made.project_id && d.sourceId === sourceId)).toBe(true);
    expect(() => tools[1]!.handler({ project_id: sourceId, start_ms: 0, end_ms: 99_000_000 })).toThrow(HttpError);
    await expect(async () => tools[0]!.handler({ project_id: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ status: 404 });
  });
});

describe('shorts role (pure)', () => {
  const rows = () => shortRows(base, {}, 4);
  it('role file parses with the shared format', () => {
    expect(shortsRoleSpec.title).toBe('쇼츠');
    expect(shortsRoleSpec.body).toContain('## Success criteria');
    expect(() => parseShortsRole('---\nname: shorts\n---\n## Role\n')).toThrow(/frontmatter keys/);
  });
  it('evidence carries no caption text, title or ids unless text is shared', () => {
    const r = rows();
    const closed = JSON.stringify(shortsRoleSpec.buildEvidence(base, r, false));
    const promptClosed = shortsRoleSpec.prompt(shortsRoleSpec.buildEvidence(base, r, false), { count: 2 });
    for (const secret of ['비밀문장', '원본제목표식', asset.id, 'k1', '조심하세요']) { expect(closed).not.toContain(secret); expect(promptClosed).not.toContain(secret); }
    expect(closed).not.toContain('"sentences"');
    const data = shortsRoleSpec.buildEvidence(base, r, false);
    expect(data.captionTextShared).toBe(false);
    expect(data.candidates.map((c) => c.id)).toEqual(r.map((c) => c.id));
    expect(data.candidates[0]).toMatchObject({ startMs: r[0]!.startMs, endMs: r[0]!.endMs, score: r[0]!.score, reasons: r[0]!.reasons });
    const open = JSON.stringify(shortsRoleSpec.buildEvidence(base, r, true));
    expect(open).toContain('비밀문장'); expect(open).not.toContain('원본제목표식'); expect(open).not.toContain(asset.id);
  });
  it('schema is strict: every key required, no extra keys', () => {
    const s = shortsRoleSpec.schema as { required: string[]; additionalProperties: boolean; properties: { picks: { items: { required: string[]; additionalProperties: boolean; properties: object } } } };
    expect(s.required).toEqual(['summary', 'picks']); expect(s.additionalProperties).toBe(false);
    expect(s.properties.picks.items.additionalProperties).toBe(false);
    expect(s.properties.picks.items.required).toEqual(Object.keys(s.properties.picks.items.properties));
  });
  it('applyPicks validation table', () => {
    const r = rows(); expect(r.length).toBeGreaterThanOrEqual(2);
    const [c1, c2] = r as [typeof r[0], typeof r[0]];
    const shifts = shortShifts(base, c1);
    const move = shifts.start.find((v) => v !== 0) ?? 0, moveEnd = shifts.end.find((v) => v !== 0) ?? 0;
    expect(move !== 0 || moveEnd !== 0).toBe(true);
    const pick = (o: Record<string, unknown> = {}) => ({ candidate: c1.id, title: '왜 다들 여기서 멈출까', shiftStartMs: 0, shiftEndMs: 0, ...o });
    const ok = shortsRoleSpec.applyPicks(base, r, { summary: ' 첫 후보가\n가장 강합니다 ', picks: [pick({ candidate: c2.id }), pick({ shiftStartMs: null })] }, { count: 2 });
    expect(ok.map((p) => [p.candidate, p.startMs, p.endMs, p.title, p.score])).toEqual([[c2.id, c2.startMs, c2.endMs, '왜 다들 여기서 멈출까', c2.score], [c1.id, c1.startMs, c1.endMs, '왜 다들 여기서 멈출까', c1.score]]);
    expect(shortsRoleSpec.summary({ summary: ' 첫 후보가\n가장 강합니다 ', picks: [] })).toBe('첫 후보가 가장 강합니다');
    const moved = shortsRoleSpec.applyPicks(base, r, { summary: 's', picks: [pick({ shiftStartMs: move, shiftEndMs: moveEnd })] })[0]!;
    expect([moved.startMs, moved.endMs, moved.shifted]).toEqual([c1.startMs + move, c1.endMs + moveEnd, true]);
    expect(moved.endMs - moved.startMs).toBeGreaterThanOrEqual(15_000); expect(moved.endMs - moved.startMs).toBeLessThanOrEqual(60_000);
    const table: [string, unknown, string, number?][] = [
      ['not an object', 'nope', 'invalid_reply'],
      ['extra top-level key', { summary: 's', picks: [pick()], more: 1 }, 'invalid_reply'],
      ['picks not an array', { summary: 's', picks: {} }, 'invalid_reply'],
      ['no picks', { summary: 's', picks: [] }, 'no_picks'],
      ['more than count', { summary: 's', picks: [pick(), pick({ candidate: c2.id })] }, 'too_many_picks', 1],
      ['pick with an extra key', { summary: 's', picks: [pick({ startMs: 0 })] }, 'invalid_pick'],
      ['unknown candidate', { summary: 's', picks: [pick({ candidate: 's99' })] }, 'unknown_candidate'],
      ['a raw range instead of an id', { summary: 's', picks: [pick({ candidate: '0-20000' })] }, 'unknown_candidate'],
      ['same candidate twice', { summary: 's', picks: [pick(), pick()] }, 'duplicate_candidate'],
      ['empty title', { summary: 's', picks: [pick({ title: '   ' })] }, 'invalid_title'],
      ['two-line title', { summary: 's', picks: [pick({ title: '첫 줄\n둘째 줄' })] }, 'invalid_title'],
      ['65-character title', { summary: 's', picks: [pick({ title: '가'.repeat(65) })] }, 'title_too_long'],
      ['emoji title', { summary: 's', picks: [pick({ title: '이건 꼭 보세요 🔥' })] }, 'title_emoji'],
      ['hashtag title', { summary: 's', picks: [pick({ title: '이건 꼭 보세요 #shorts' })] }, 'title_emoji'],
      ['fractional shift', { summary: 's', picks: [pick({ shiftStartMs: 0.5 })] }, 'invalid_shift'],
      ['string shift', { summary: 's', picks: [pick({ shiftEndMs: '0' })] }, 'invalid_shift'],
      ['shift off a sentence edge', { summary: 's', picks: [pick({ shiftStartMs: 1234 })] }, 'shift_not_allowed'],
      ['shift of two sentences', { summary: 's', picks: [pick({ shiftEndMs: 10_000 })] }, 'shift_not_allowed'],
      ['shift out of the sequence', { summary: 's', picks: [pick({ shiftStartMs: -600_000 })] }, 'shift_not_allowed'],
    ];
    for (const [name, raw, code, count] of table) {
      let thrown: unknown;
      try { shortsRoleSpec.applyPicks(base, r, raw, count ? { count } : {}); } catch (e) { thrown = e; }
      expect(thrown, name).toBeInstanceOf(ShortsPickError);
      expect((thrown as ShortsPickError).code, name).toBe(code);
      expect((thrown as ShortsPickError).message, name).toContain('쇼츠 에이전트');
    }
    expect([...'가'.repeat(64)].length).toBe(64);
    expect(shortsRoleSpec.applyPicks(base, r, { summary: 's', picks: [pick({ title: '가'.repeat(64) })] })[0]!.title).toHaveLength(64);
  });
  it('a shifted pick that would leave 15-60 s is refused, and offered shifts never do', () => {
    const tight: EditorProject = { ...base, captions: base.captions.slice(0, 4) }; // 0..19.5 s of speech: sentences end at 4.5, 9.5, 14.5, 19.5
    const r = shortRows(tight, {}, 3);
    expect(r.length).toBeGreaterThanOrEqual(1);
    for (const c of r) {
      const s = shortShifts(tight, c);
      for (const d of s.start) { expect(c.endMs - (c.startMs + d)).toBeGreaterThanOrEqual(15_000); expect(c.endMs - (c.startMs + d)).toBeLessThanOrEqual(60_000); }
      for (const d of s.end) { expect(c.endMs + d - c.startMs).toBeGreaterThanOrEqual(15_000); expect(c.endMs + d).toBeLessThanOrEqual(durationOf(tight)); }
    }
    const c = r[0]!;
    expect(() => shortsRoleSpec.applyPicks(tight, r, { summary: 's', picks: [{ candidate: c.id, title: '짧아지는 선택', shiftStartMs: 5000, shiftEndMs: 0 }] })).toThrow(ShortsPickError);
  });
});

describe('POST /editor/shorts/rank', () => {
  const wait = async (a: FastifyInstance, id: string) => {
    for (let i = 0; i < 400; i++) { const j = (await a.inject(`/editor/shorts/rank/${id}`)).json<ShortsRankJob>(); if (j.status !== 'analyzing' && j.status !== 'planning') return j; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('rank job did not finish');
  };
  const withRunner = async (run: (q: ShortsRunRequest) => Promise<{ plan: unknown; engine: string }>, viaProvide = false) => {
    const a = Fastify(); errors(a);
    registerEditorShorts(a, root, viaProvide ? fakes : { ...fakes, runRole: run });
    if (viaProvide) provideShortsRunner(a, run);
    await a.ready(); return a;
  };
  it('answers 501 in Korean while no runner is wired', async () => {
    const r = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true });
    expect(r.status).toBe(501);
    expect(r.body.error.code).toBe('shorts_agent_unwired');
    expect(r.body.error.message).toMatch(/쇼츠 에이전트가 아직 연결되지 않았습니다/);
  });
  it('needs consent, then sends evidence without caption text and returns validated picks', async () => {
    const seen: ShortsRunRequest[] = [];
    const a = await withRunner(async (q) => { seen.push(q); return { plan: { summary: '첫 후보가 질문으로 시작합니다.', picks: [{ candidate: 's2', title: '두 번째가 먼저', shiftStartMs: 0, shiftEndMs: 0 }, { candidate: 's1', title: '그다음 이것', shiftStartMs: 0, shiftEndMs: 0 }] }, engine: 'fake' }; }, true);
    expect((await post('/editor/shorts/rank', { project: base, shareText: false }, a)).status).toBe(409);
    expect(seen).toHaveLength(0);
    const start = await post('/editor/shorts/rank', { project: base, count: 2, shareText: false, consent: true, instruction: '숫자가 나오는 구간 먼저', model: 'some-model' }, a);
    expect(start.status).toBe(202);
    const job = await wait(a, start.body.id);
    expect(job.status, job.error).toBe('ready');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ role: 'shorts', images: [], model: 'some-model', schema: shortsRoleSpec.schema });
    expect(seen[0]!.provider).toBeUndefined();
    for (const secret of ['비밀문장', '원본제목표식', asset.id]) expect(seen[0]!.prompt).not.toContain(secret);
    expect(seen[0]!.prompt).toContain('숫자가 나오는 구간 먼저');
    const want = shortRows(base, await evidence(), 4);
    expect(job.result!.shorts.map((s) => [s.candidate, s.startMs, s.endMs, s.title])).toEqual([['s2', want[1]!.startMs, want[1]!.endMs, '두 번째가 먼저'], ['s1', want[0]!.startMs, want[0]!.endMs, '그다음 이것']]);
    expect(job.result!.summary).toBe('첫 후보가 질문으로 시작합니다.');
    expect(job.result!.engine).toBe('fake · 쇼츠');
    const shared = await post('/editor/shorts/rank', { project: base, count: 2, shareText: true, consent: true }, a);
    await wait(a, shared.body.id);
    expect(seen[1]!.prompt).toContain('비밀문장'); expect(seen[1]!.prompt).not.toContain('원본제목표식');
    await a.close();
  });
  it('fails the job, with nothing kept, when the reply is invalid or the runner fails', async () => {
    const a = await withRunner(async () => ({ plan: { summary: 's', picks: [{ candidate: 's9', title: '없는 후보', shiftStartMs: 0, shiftEndMs: 0 }] }, engine: 'fake' }));
    const j = await wait(a, (await post('/editor/shorts/rank', { project: base, count: 1, shareText: false, consent: true }, a)).body.id);
    expect(j.status).toBe('failed'); expect(j.result).toBeUndefined(); expect(j.error).toContain('unknown_candidate');
    await a.close();
    const b = await withRunner(async () => { throw new Error('/secret/path leaked'); });
    const k = await wait(b, (await post('/editor/shorts/rank', { project: base, shareText: false, consent: true }, b)).body.id);
    expect(k.status).toBe('failed'); expect(k.error).not.toContain('secret');
    await b.close();
  });
  it('is single-flight and cancellable', async () => {
    let aborted = false;
    const a = await withRunner((q) => new Promise((_ok, fail) => q.signal.addEventListener('abort', () => { aborted = true; fail(new Error('aborted')); })));
    const first = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true }, a);
    expect(first.status).toBe(202);
    expect((await post('/editor/shorts/rank', { project: base, shareText: false, consent: true }, a)).status).toBe(429);
    const gone = await a.inject({ method: 'DELETE', url: `/editor/shorts/rank/${first.body.id}` });
    expect(gone.json<ShortsRankJob>().status).toBe('cancelled'); expect(aborted).toBe(true);
    expect((await a.inject('/editor/shorts/rank/nope')).statusCode).toBe(404);
    await a.close();
  });
});

describe('POST /editor/shorts/rank wired to the director (fake provider, never a real one)', () => {
  type Run = Parameters<DirectorServices['run']>[0];
  const wait = async (a: FastifyInstance, id: string) => {
    for (let i = 0; i < 400; i++) { const j = (await a.inject(`/editor/shorts/rank/${id}`)).json<ShortsRankJob>(); if (j.status !== 'analyzing' && j.status !== 'planning') return j; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error('rank job did not finish');
  };
  const unavailable = '선택한 모델 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.';
  const good = { summary: '두 번째 후보가 숫자로 시작합니다.', picks: [{ candidate: 's2', title: '3배 빨라지는 이유', shiftStartMs: 0, shiftEndMs: 0 }, { candidate: 's1', title: '왜 다들 여기서 멈출까', shiftStartMs: 0, shiftEndMs: 0 }] };
  const wired = async (o: { run?: (q: Run) => Promise<{ plan: unknown; engine: string }>; services?: DirectorServices; providers?: { id: string; available: boolean }[]; mediaRoot?: boolean } = {}) => {
    // Settings live in their own folder unless a test needs the director to resolve the uploaded asset.
    const data = o.mediaRoot ? root : mkdtempSync(join(tmpdir(), 'cutroom-shorts-wired-'));
    const seen: Run[] = [];
    const list = o.providers ?? [{ id: 'gjc-openai-codex', available: true }, { id: 'claude-code', available: true }];
    const services: DirectorServices = o.services ?? {
      providers: async () => ({ providers: list.map((p) => ({ ...p, label: p.id, detail: p.available ? 'ok' : '로컬 모델이 준비되지 않았습니다.' })), recommended: list.find((p) => p.available)?.id ?? null }),
      run: async (q) => { seen.push(q); return o.run ? o.run(q) : { plan: structuredClone(good), engine: `fake/${q.provider}` }; },
      evidence: async () => ({ prompt: 'NO_ROLE', images: [] }),
    };
    const a = Fastify(); errors(a);
    // Same order as app.ts: director, then shorts, then the wiring.
    const director = registerEditorDirector(a, data, services);
    registerEditorShorts(a, root, fakes); wireShortsRunner(a, director);
    await a.ready();
    return { a, seen, data, close: async () => { await a.close(); if (data !== root) rmSync(data, { recursive: true, force: true }); } };
  };
  it('ranks with the provider and model mapped for role shorts and returns titled picks', async () => {
    const w = await wired();
    const put = await w.a.inject({ method: 'PUT', url: '/editor/agents/settings', payload: { roles: { shorts: { provider: 'claude-code', model: 'mapped-model', effort: 'high' }, cut: { provider: 'gjc-openai-codex', model: 'other-model' } }, showAgentsAtWork: true } });
    expect(put.statusCode, put.body).toBe(200);
    const start = await post('/editor/shorts/rank', { project: base, count: 2, shareText: false, consent: true }, w.a);
    expect(start.status, JSON.stringify(start.body)).toBe(202); // no longer 501
    const job = await wait(w.a, start.body.id);
    expect(job.status, job.error).toBe('ready');
    expect(w.seen).toHaveLength(1);
    expect(w.seen[0]).toMatchObject({ provider: 'claude-code', model: 'mapped-model', effort: 'high', images: [], schema: shortsRoleSpec.schema });
    expect(w.seen[0]!.prompt).toMatch(/^You are the shorts specialist/);
    for (const secret of ['비밀문장', '원본제목표식', asset.id]) expect(w.seen[0]!.prompt).not.toContain(secret);
    const want = shortRows(base, await evidence(), 4);
    expect(job.result!.shorts.map((s) => [s.candidate, s.startMs, s.endMs, s.title])).toEqual([['s2', want[1]!.startMs, want[1]!.endMs, '3배 빨라지는 이유'], ['s1', want[0]!.startMs, want[0]!.endMs, '왜 다들 여기서 멈출까']]);
    expect(job.result!.engine).toBe('fake/claude-code · 쇼츠');
    // A request override wins over the saved mapping; the saved model belongs to the mapped provider only.
    const over = await post('/editor/shorts/rank', { project: base, count: 2, shareText: false, consent: true, provider: 'gjc-openai-codex', effort: 'low' }, w.a);
    expect((await wait(w.a, over.body.id)).status).toBe('ready');
    expect(w.seen[1]).toMatchObject({ provider: 'gjc-openai-codex', effort: 'low' }); expect(w.seen[1]!.model).toBeUndefined();
    await w.close();
  });
  it('fails the job when the picks are invalid, and keeps nothing', async () => {
    const w = await wired({ run: async () => ({ plan: { summary: 's', picks: [{ candidate: 's9', title: '없는 후보', shiftStartMs: 0, shiftEndMs: 0 }] }, engine: 'fake' }) });
    const j = await wait(w.a, (await post('/editor/shorts/rank', { project: base, count: 1, shareText: false, consent: true }, w.a)).body.id);
    expect(j.status).toBe('failed'); expect(j.result).toBeUndefined(); expect(j.error).toContain('unknown_candidate');
    const k = await wait(w.a, (await post('/editor/shorts/rank', { project: base, count: 1, shareText: false, consent: true }, w.a)).body.id); // the flight was released
    expect(k.status).toBe('failed');
    await w.close();
  });
  it('shares the single flight with director and crew jobs', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const w = await wired({ mediaRoot: true, run: async () => { await gate; return { plan: structuredClone(good), engine: 'fake' }; } });
    const first = await post('/editor/shorts/rank', { project: base, count: 2, shareText: false, consent: true }, w.a);
    expect(first.status).toBe(202);
    for (let i = 0; i < 300 && !w.seen.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(w.seen).toHaveLength(1);
    const director = await post('/editor/director/jobs', { project: base, instruction: '정리', shareFrames: false, shareText: false, consent: true }, w.a);
    expect([director.status, director.body.error.code]).toEqual([429, 'director_busy']);
    const crew = await post('/editor/crew/jobs', { project: base, roles: ['audio'], instruction: '정리', shareFrames: false, shareText: false, consent: true }, w.a);
    expect(crew.status).toBe(429);
    release();
    expect((await wait(w.a, first.body.id)).status).toBe('ready');
    expect(w.seen).toHaveLength(1);
    await w.close();
  });
  it('cancelling a wired rank aborts the provider call and frees the shared flight', async () => {
    let aborted = 0;
    const w = await wired({ run: (q) => w.seen.length > 1 ? Promise.resolve({ plan: structuredClone(good), engine: 'fake' }) : new Promise((_ok, fail) => q.signal.addEventListener('abort', () => { aborted++; fail(new Error('aborted')); })) });
    const first = await post('/editor/shorts/rank', { project: base, count: 2, shareText: false, consent: true }, w.a);
    for (let i = 0; i < 300 && !w.seen.length; i++) await new Promise((r) => setTimeout(r, 10));
    // A second app-level rank is refused by the shorts guard itself.
    expect((await post('/editor/shorts/rank', { project: base, shareText: false, consent: true }, w.a)).status).toBe(429);
    const gone = await w.a.inject({ method: 'DELETE', url: `/editor/shorts/rank/${first.body.id}` });
    expect(gone.json<ShortsRankJob>().status).toBe('cancelled'); expect(aborted).toBe(1);
    // Cancelling released the shared flight: the next rank runs.
    const next = await post('/editor/shorts/rank', { project: base, count: 2, shareText: false, consent: true }, w.a);
    expect(next.status).toBe(202);
    expect((await wait(w.a, next.body.id)).status).toBe('ready');
    await w.close();
  });
  it('answers a clean 409 before any job when no connection can run, and 400 for bad overrides', async () => {
    const before = { ...calls };
    const off = await wired({ providers: [{ id: 'ollama-local', available: false }] });
    const r = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true }, off.a);
    expect([r.status, r.body.error.code, r.body.error.message]).toEqual([409, 'director_unavailable', unavailable]);
    const named = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true, provider: 'ollama-local' }, off.a);
    expect([named.status, named.body.error.code, named.body.error.message]).toEqual([409, 'director_unavailable', '로컬 모델이 준비되지 않았습니다.']);
    expect(off.seen).toHaveLength(0);
    await off.close();
    const w = await wired({ providers: [{ id: 'ollama-local', available: true }, { id: 'claude-code', available: true }] });
    expect((await post('/editor/shorts/rank', { project: base, shareText: false }, w.a)).body.error.code).toBe('shorts_consent');
    const bad = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true, model: 'bad model!' }, w.a);
    expect([bad.status, bad.body.error.code]).toEqual([400, 'shorts_invalid']);
    const ghost = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true, provider: 'nobody' }, w.a);
    expect([ghost.status, ghost.body.error.code]).toEqual([409, 'director_unavailable']);
    // Even an available legacy fixture must not run, or silently switch to the available local model.
    const legacy = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true, nativeOnly: true, provider: 'claude-code' }, w.a);
    expect([legacy.status, legacy.body.error.code]).toEqual([409, 'director_unavailable']);
    expect(calls).toEqual(before); // no local analysis, much less a model dispatch
    expect(w.seen).toHaveLength(0);
    await w.close();
  });
  it('CUTROOM_DIRECTOR_OFF=1 with the default services: 409, no provider lookup, no job', async () => {
    const prev = process.env.CUTROOM_DIRECTOR_OFF; process.env.CUTROOM_DIRECTOR_OFF = '1';
    const data = mkdtempSync(join(tmpdir(), 'cutroom-shorts-off-'));
    const a = Fastify(); errors(a);
    try {
      const director = registerEditorDirector(a, data); // default services: never reached while the switch is on
      registerEditorShorts(a, root, fakes); wireShortsRunner(a, director);
      await a.ready();
      const n = { ...calls };
      const r = await post('/editor/shorts/rank', { project: base, shareText: false, consent: true }, a);
      expect([r.status, r.body.error.code, r.body.error.message]).toEqual([409, 'director_unavailable', unavailable]);
      expect(unexpectedTransport).not.toHaveBeenCalled();
      expect(calls).toEqual(n); // not even the local analysis started
      expect((await post('/editor/shorts/suggest', { project: base }, a)).status).toBe(200); // the deterministic path is unaffected
    } finally {
      await a.close(); rmSync(data, { recursive: true, force: true });
      if (prev === undefined) delete process.env.CUTROOM_DIRECTOR_OFF; else process.env.CUTROOM_DIRECTOR_OFF = prev;
    }
  });
});
