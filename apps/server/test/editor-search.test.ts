import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../contracts/editor.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import {
  bigrams, compactText, normalizeText, registerEditorSearch, scoreText, searchSegments, searchTools,
  type IndexJob, type ProjectSearchResponse, type SaidSearchResponse, type SearchServices, type SearchStatus, type TranscriptFile, type TranscriptSegment,
} from '../src/editor/search.ts';

const seg = (startMs: number, endMs: number, text: string): TranscriptSegment => ({ startMs, endMs, text });

describe('moment search: text matching', () => {
  it('normalises Korean and English: NFKC, case, punctuation, spacing', () => {
    expect(normalizeText('  Hello,   WORLD!!  ')).toBe('hello world');
    expect(normalizeText('ＡＢＣ　１２３')).toBe('abc 123'); // full-width forms
    expect(normalizeText('\u1112\u1161\u11ab\u1100\u1173\u11af')).toBe('한글'); // decomposed jamo composes
    expect(compactText('안녕 하세요, 여러분!')).toBe('안녕하세요여러분');
    expect(bigrams('가나다')).toEqual(['가나', '나다']);
    expect(bigrams('가')).toEqual([]);
  });
  it('scores substring matches above 2-gram overlap, and unrelated text at zero', () => {
    expect(scoreText('안녕하세요', '안녕 하세요 여러분')).toBeGreaterThanOrEqual(1); // spacing-insensitive
    expect(scoreText('안녕 하세요', '네, 안녕하세요.')).toBeGreaterThanOrEqual(1);
    expect(scoreText('OPEN source', 'we love open-source tools')).toBeGreaterThanOrEqual(1);
    expect(scoreText('가', '가나다')).toBeGreaterThanOrEqual(1); // one character: substring only
    expect(scoreText('가', '나다라')).toBe(0);
    const exact = scoreText('편집 속도', '편집 속도'), inside = scoreText('편집 속도', '오늘은 편집 속도를 올리는 방법을 이야기합니다');
    expect(exact).toBe(1.5);
    expect(inside).toBeGreaterThanOrEqual(1);
    expect(exact).toBeGreaterThan(inside);
    const fuzzy = scoreText('편집 속도를 올리는 법', '편집 속도를 빠르게 올리는 방법'); // not a substring, most 2-grams shared
    expect(fuzzy).toBeGreaterThan(0);
    expect(fuzzy).toBeLessThan(1);
    expect(scoreText('rendering speed', 'the speed of rendering')).toBeGreaterThan(0);
    expect(scoreText('편집 속도', '날씨가 좋네요')).toBe(0);
    expect(scoreText('!!!', 'anything')).toBe(0);
  });
  it('merges neighbouring matches within 1.5 s and finds a phrase split across two segments', () => {
    const rows = [
      seg(0, 1000, '오늘은 편집'), seg(1200, 2000, '속도를 올려 봅시다'), // phrase split across a 0.2 s gap
      seg(10_000, 11_000, '편집 속도 이야기'), seg(12_400, 13_000, '편집 속도 다시'), // 1.4 s gap: one moment
      seg(14_501, 15_000, '편집 속도 세 번째'), // 1.501 s gap: separate
      seg(30_000, 31_000, '다른 이야기'),
    ];
    const hits = searchSegments('편집 속도', rows);
    expect(hits.map((h) => [h.startMs, h.endMs, h.text])).toEqual([
      [0, 2000, '오늘은 편집 속도를 올려 봅시다'],
      [10_000, 13_000, '편집 속도 이야기 편집 속도 다시'],
      [14_501, 15_000, '편집 속도 세 번째'],
    ]);
    expect(hits.every((h) => h.score >= 1)).toBe(true);
    // A split phrase does not join across a long pause.
    expect(searchSegments('편집 속도', [seg(0, 1000, '오늘은 편집'), seg(2600, 3000, '속도를 올려 봅시다')])).toEqual([]);
    expect(searchSegments('', rows)).toEqual([]);
  });
});

describe('moment search: index job, cache, routes', () => {
  let root: string, calls: string[], gate: (() => void) | null, hold: boolean, fail: Set<string>, available: boolean;
  const scripts: Record<string, TranscriptSegment[]> = {
    talk: [seg(1000, 3000, '안녕하세요 여러분'), seg(3200, 6000, '오늘은 편집 속도를 올리는 방법을 이야기합니다'), seg(20_000, 22_000, 'Thanks for watching')],
    vlog: [seg(500, 2500, '바다에 왔습니다'), seg(9000, 9900, '편집은 나중에')],
  };
  const services: SearchServices = {
    available: async () => available,
    transcribe: async ({ path, signal }) => {
      const id = path.split('/').at(-2)!;
      calls.push(id);
      if (hold) await new Promise<void>((resolve) => { gate = resolve; signal.addEventListener('abort', () => resolve()); });
      if (fail.has(id)) throw new Error('secret /path leaked?');
      return { engine: 'fake/asr', segments: scripts[id] ?? [] };
    },
  };
  const asset = (id: string, over: object = {}) => {
    mkdirSync(join(root, 'assets', id), { recursive: true });
    writeFileSync(join(root, 'assets', id, 'asset.json'), JSON.stringify({ id, name: `${id}.mp4`, width: 1280, height: 720, durationMs: 30_000, hasAudio: true, mediaUrl: '', posterUrl: '', ...over }));
    writeFileSync(join(root, 'assets', id, 'media.mp4'), `media ${id}`);
  };
  function make() {
    const app = Fastify();
    app.setErrorHandler((err, _req, rep) => (err instanceof HttpError ? rep.status(err.status).send({ error: { code: err.code, message: err.message } }) : rep.status(500).send({})));
    registerEditorProjects(app, root);
    const search = registerEditorSearch(app, root, services, { now: () => Date.UTC(2026, 5, 1) });
    return Object.assign(app, { search });
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cutroom-search-')); calls = []; gate = null; hold = false; fail = new Set(); available = true;
    asset('talk'); asset('vlog'); asset('silent', { hasAudio: false });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const index = (app: ReturnType<typeof make>, payload: object) => app.inject({ method: 'POST', url: '/editor/search/index', payload });
  const said = async (app: ReturnType<typeof make>, q: string, extra = '') => (await app.inject(`/editor/search?q=${encodeURIComponent(q)}${extra}`)).json<SaidSearchResponse>();

  it('indexes on request only, reports progress, caches per asset and language, and finds what was said', async () => {
    const app = make();
    // Searching before anything is indexed: no hits, no transcription.
    const empty = await said(app, '편집');
    expect(empty.hits).toEqual([]);
    expect(empty.searched).toBe(0);
    expect(empty.unindexed).toBeGreaterThanOrEqual(2);
    expect(calls).toEqual([]);
    const started = await index(app, { assetIds: ['talk', 'vlog', 'silent', 'ghost'], language: 'ko' });
    expect(started.statusCode).toBe(202);
    const job = started.json<IndexJob>();
    expect(job).toMatchObject({ status: 'running', language: 'ko', total: 4, skipped: [{ assetId: 'silent' }, { assetId: 'ghost' }] });
    await app.search.idle();
    const done = (await app.inject(`/editor/search/index/${job.id}`)).json<IndexJob>();
    expect(done).toMatchObject({ status: 'done', total: 4, done: 4, indexed: ['talk', 'vlog'], fresh: [] });
    expect(done.current).toBeUndefined();
    expect(calls).toEqual(['talk', 'vlog']);
    const cached = JSON.parse(readFileSync(join(root, 'transcripts', 'talk.ko.json'), 'utf8')) as TranscriptFile;
    expect(cached).toMatchObject({ assetId: 'talk', language: 'ko', engine: 'fake/asr', createdAt: '2026-06-01T00:00:00.000Z', size: 10 });
    expect(cached.segments).toEqual(scripts.talk);

    const r = await said(app, '편집 속도');
    expect(r.searched).toBe(2);
    expect(r.hits[0]).toMatchObject({ assetId: 'talk', name: 'talk.mp4', language: 'ko', startMs: 3200, endMs: 6000 });
    expect(r.hits[0]!.score).toBeGreaterThanOrEqual(1);
    expect(r.hits.every((h, i, all) => i === 0 || all[i - 1]!.score >= h.score)).toBe(true);
    expect((await said(app, '편집')).hits.map((h) => h.assetId).sort()).toEqual(['talk', 'vlog']);
    expect((await said(app, 'THANKS for')).hits.map((h) => [h.assetId, h.startMs])).toEqual([['talk', 20_000]]);
    expect((await said(app, '안녕 하세요')).hits).toHaveLength(1); // spacing-insensitive; merged with the next segment only if it matches
    expect((await said(app, '편집', '&limit=1')).hits).toHaveLength(1);
    expect((await said(app, '편집', '&lang=en')).searched).toBe(0); // another language has its own cache
    expect(calls).toEqual(['talk', 'vlog']); // searching never transcribes

    // Second run: everything fresh, the recogniser is not called (and need not even exist).
    available = false;
    const again = (await index(app, { assetIds: ['talk', 'vlog'], language: 'ko' })).json<IndexJob>();
    await app.search.idle();
    expect((await app.inject(`/editor/search/index/${again.id}`)).json<IndexJob>()).toMatchObject({ status: 'done', done: 2, fresh: ['talk', 'vlog'], indexed: [] });
    expect(calls).toEqual(['talk', 'vlog']);
    const status = (await app.inject('/editor/search/index')).json<SearchStatus>();
    expect(status.job?.id).toBe(again.id);
    expect(status.indexed.filter((i) => ['talk', 'vlog'].includes(i.assetId))).toEqual([
      { assetId: 'talk', name: 'talk.mp4', language: 'ko', segments: 3, createdAt: '2026-06-01T00:00:00.000Z' },
      { assetId: 'vlog', name: 'vlog.mp4', language: 'ko', segments: 2, createdAt: '2026-06-01T00:00:00.000Z' },
    ]);
    expect(status.pending.en).toBeGreaterThanOrEqual(2);
    await app.close();
  });

  it('invalidates a transcript when the media file changes (mtime or size)', async () => {
    const app = make();
    await index(app, { assetIds: ['talk'] }); // language defaults to ko
    await app.search.idle();
    expect((await said(app, '안녕하세요')).hits).toHaveLength(1);
    const media = join(root, 'assets', 'talk', 'media.mp4');
    utimesSync(media, new Date(2_000_000_000_000), new Date(2_000_000_000_000)); // same bytes, new mtime
    expect((await said(app, '안녕하세요')).hits).toEqual([]);
    expect(calls).toEqual(['talk']); // stale, but searching still does not transcribe
    await index(app, { assetIds: ['talk'], language: 'ko' });
    await app.search.idle();
    expect(calls).toEqual(['talk', 'talk']);
    expect((await said(app, '안녕하세요')).hits).toHaveLength(1);
    writeFileSync(media, 'a different, longer file'); // new size
    utimesSync(media, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
    expect((await said(app, '안녕하세요')).hits).toEqual([]);
    // A damaged cache file reads as "not indexed".
    writeFileSync(join(root, 'transcripts', 'talk.ko.json'), '{broken');
    expect((await said(app, '안녕하세요')).hits).toEqual([]);
    await app.close();
  });

  it('runs one index job at a time, cancels it without caching partial work, and reports per-asset failures', async () => {
    const app = make();
    hold = true;
    const job = (await index(app, { assetIds: ['talk', 'vlog'], language: 'ko' })).json<IndexJob>();
    await new Promise((r) => setTimeout(r, 10));
    expect((await app.inject(`/editor/search/index/${job.id}`)).json<IndexJob>()).toMatchObject({ status: 'running', current: 'talk', done: 0 });
    const busy = await index(app, { assetIds: ['vlog'], language: 'ko' });
    expect([busy.statusCode, busy.json().error.code]).toEqual([409, 'search_index_busy']);
    const cancelled = await app.inject({ method: 'DELETE', url: `/editor/search/index/${job.id}` });
    expect(cancelled.statusCode).toBe(200);
    await app.search.idle();
    expect((await app.inject(`/editor/search/index/${job.id}`)).json<IndexJob>()).toMatchObject({ status: 'cancelled', indexed: [], done: 0 });
    expect(calls).toEqual(['talk']); // vlog never started
    expect(existsSync(join(root, 'transcripts', 'talk.ko.json'))).toBe(false);
    // The slot is free again; one asset fails with an opaque Korean reason, the other is indexed.
    hold = false; fail.add('talk');
    const next = (await index(app, { assetIds: ['talk', 'vlog'], language: 'ko' })).json<IndexJob>();
    await app.search.idle();
    const end = (await app.inject(`/editor/search/index/${next.id}`)).json<IndexJob>();
    expect(end).toMatchObject({ status: 'done', done: 2, indexed: ['vlog'], skipped: [{ assetId: 'talk', reason: '음성 인식에 실패했습니다.' }] });
    expect(JSON.stringify(end)).not.toContain('secret');
    // Closing the server stops a running job.
    hold = true; fail.clear();
    const last = (await index(app, { assetIds: ['talk'], language: 'ko' })).json<IndexJob>();
    await app.close();
    expect(app.search.job(last.id).status).toBe('cancelled');
  });

  it('refuses bad requests with Korean messages; scope=shown is 501; no recogniser is 503', async () => {
    const app = make();
    available = false;
    const cases: [Awaited<ReturnType<typeof index>>, number, string][] = [
      [await index(app, { assetIds: ['talk'], language: 'ko' }), 503, 'asr_unavailable'],
      [await index(app, { language: 'jp' }), 400, 'invalid_language'],
      [await index(app, { assetIds: [], language: 'ko' }), 400, 'invalid_request'],
      [await index(app, { assetIds: ['../x'], language: 'ko' }), 400, 'invalid_request'],
      [await app.inject('/editor/search?q=x&scope=shown'), 501, 'search_shown_unavailable'],
      [await app.inject('/editor/search?q=x&scope=everything'), 400, 'invalid_request'],
      [await app.inject('/editor/search'), 400, 'invalid_query'],
      [await app.inject('/editor/search?q=%20!!%20'), 400, 'invalid_query'],
      [await app.inject(`/editor/search?q=${'x'.repeat(101)}`), 400, 'invalid_query'],
      [await app.inject('/editor/search?q=x&limit=0'), 400, 'invalid_request'],
      [await app.inject('/editor/search?q=x&lang=jp'), 400, 'invalid_language'],
      [await app.inject('/editor/search?q=x&scope=project'), 400, 'invalid_request'],
      [await app.inject('/editor/search?q=x&scope=project&projectId=nope'), 404, 'not_found'],
      [await app.inject('/editor/search/index/nope'), 404, 'not_found'],
      [await app.inject({ method: 'DELETE', url: '/editor/search/index/nope' }), 404, 'not_found'],
    ];
    for (const [res, status, code] of cases) {
      expect([res.statusCode, res.json().error.code], res.body).toEqual([status, code]);
      expect(res.json().error.message).toMatch(/[가-힣]/);
    }
    expect(calls).toEqual([]);
    expect((await app.inject('/editor/search/index')).json<SearchStatus>().job).toBeNull();
    await app.close();
  });

  it('searches the captions, graphics and markers of one project in sequence time, and serves search_moments', async () => {
    const app = make();
    const project = {
      version: 1, title: 't', aspect: '16:9', muted: false,
      clips: [{ id: 'c1', assetId: 'talk', inMs: 1000, outMs: 5000 }, { id: 'c2', assetId: 'vlog', inMs: 0, outMs: 10_000 }],
      captions: [{ id: 'k1', clipId: 'c1', startMs: 1500, endMs: 2500, text: '편집 속도, 올리기' }, { id: 'k2', clipId: 'c2', startMs: 2000, endMs: 3000, text: '바다 이야기' }],
      graphics: [{ id: 'g1', clipId: 'c2', kind: 'title', text: '편집속도 3배', startMs: 0, endMs: 2000 }],
      markers: [{ id: 'm1', clipId: 'c2', atMs: 5000, label: 'B-roll: 편집 속도 데모' }],
    } as unknown as EditorProject;
    const made = await app.inject({ method: 'POST', url: '/editor/projects', payload: { project } });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json<{ id: string }>().id;
    const r = (await app.inject(`/editor/search?q=${encodeURIComponent('편집 속도')}&scope=project&projectId=${id}`)).json<ProjectSearchResponse>();
    expect(r.hits.map((h) => [h.kind, h.id, h.clipId, h.startMs, h.endMs])).toEqual([
      ['graphic', 'g1', 'c2', 4000, 6000],
      ['caption', 'k1', 'c1', 500, 1500],
      ['marker', 'm1', 'c2', 9000, 9000],
    ]);
    await index(app, { assetIds: ['talk'], language: 'ko' });
    await app.search.idle();
    const [tool] = searchTools(root, services);
    expect(tool!.name).toBe('search_moments');
    expect(tool!.readOnly).toBe(true);
    const saidHits = tool!.handler({ query: '편집 속도' }) as { scope: string; searched_media: number; hits: { asset_id: string; start_ms: number }[] };
    expect(saidHits).toMatchObject({ scope: 'said', searched_media: 1, hits: [{ asset_id: 'talk', start_ms: 3200 }] });
    const inProject = tool!.handler({ query: '바다', scope: 'project', project_id: id }) as { hits: { kind: string; id: string }[] };
    expect(inProject.hits).toEqual([expect.objectContaining({ kind: 'caption', id: 'k2', clip_id: 'c2', start_ms: 6000, end_ms: 7000 })]);
    expect(() => tool!.handler({ query: '바다', scope: 'project' })).toThrow(HttpError);
    await app.close();
  });
});
