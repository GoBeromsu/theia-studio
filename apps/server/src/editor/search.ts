/** Find any moment. Two scopes:
 *   said     what was SAID in the footage: a transcript index per library asset, built by an explicit job
 *            (POST /editor/search/index) with the local ASR path of assist-audio.ts, cached under
 *            <root>/transcripts/<assetId>.<lang>.json and invalidated by the media file's mtime/size.
 *   project  the text already in one project: captions, graphics, markers (sequence ms).
 * Searching only reads caches: it never starts a transcription. "shown" (visual search) is not built: 501. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { sequenceCaptions, sequenceMarkers } from '../../../../contracts/editor.ts';
import { sequenceGraphics } from '../../../../contracts/editor-motion.ts';
import { analyzeWindow, ffmpegBinary, findLocalAsr, transcribeWindow } from './assist-audio.ts';
import { AssistError } from './assist-edits.ts';
import { listEditorAssets, resolveEditorMedia, type LibraryAsset } from './media.ts';
import { safeId } from './media-tools.ts';
import { editorProjectStore } from './projects.ts';

export const SEARCH_LANGUAGES = ['ko', 'en'] as const;
export type SearchLanguage = (typeof SEARCH_LANGUAGES)[number];
export interface TranscriptSegment { startMs: number; endMs: number; text: string }
export interface TranscriptFile { assetId: string; language: SearchLanguage; engine: string; /** Media file identity the transcript was made from. */ mtimeMs: number; size: number; createdAt: string; segments: TranscriptSegment[] }
/** Injected so tests (and a server without a local model) use fakes. Must never download a model. */
export interface SearchServices {
  /** false = no local recogniser/model for this language. */
  available: (language: SearchLanguage) => Promise<boolean>;
  /** Transcribes one whole media file. Segment times are ms from the start of the file. Should stop early when signal aborts. */
  transcribe: (input: { path: string; durationMs: number; language: SearchLanguage; signal: AbortSignal }) => Promise<{ engine: string; segments: TranscriptSegment[] }>;
}

// --------------------------------------------------------------------------------------------- text matching (pure)
/** NFKC, lower case, punctuation and symbols to spaces, whitespace collapsed. */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
/** Spacing-insensitive form: Korean spacing is inconsistent in speech transcripts ("안녕 하세요" = "안녕하세요"). */
export const compactText = (text: string): string => normalizeText(text).replaceAll(' ', '');
export function bigrams(compact: string): string[] {
  const chars = [...compact];
  if (chars.length < 2) return [];
  return chars.slice(0, -1).map((c, i) => c + chars[i + 1]!);
}
export const FUZZY_MIN = 0.6;
/** 0 = no match. 1..1.5 = the query appears in the text ignoring spacing/punctuation/case (higher when it covers
 * more of the text). Below 1 = share of the query's 2-grams found in the text (at least FUZZY_MIN), scaled to 0.36..0.6. */
export function scoreText(query: string, text: string): number {
  const q = compactText(query), t = compactText(text);
  if (!q || !t) return 0;
  if (t.includes(q)) return Math.round((1 + 0.5 * Math.min(1, [...q].length / [...t].length)) * 1000) / 1000;
  const grams = bigrams(q);
  if (grams.length < 2) return 0;
  const have = new Set(bigrams(t));
  const share = grams.filter((g) => have.has(g)).length / grams.length;
  return share >= FUZZY_MIN ? Math.round(share * 0.6 * 1000) / 1000 : 0;
}
export const MERGE_GAP_MS = 1500, MERGE_MAX_SEGMENTS = 8;
export interface MomentSpan { startMs: number; endMs: number; text: string; score: number }
/** Matches in one transcript. A phrase split across two neighbouring segments (gap ≤ 1.5 s) still matches, and
 * matching segments that follow each other within 1.5 s are returned as ONE moment (text joined, best score). */
export function searchSegments(query: string, segments: readonly TranscriptSegment[]): MomentSpan[] {
  const q = compactText(query);
  if (!q) return [];
  const rows = [...segments].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const near = (i: number) => i + 1 < rows.length && rows[i + 1]!.startMs - rows[i]!.endMs <= MERGE_GAP_MS;
  const scores = rows.map((s) => scoreText(query, s.text));
  for (let i = 0; i < rows.length - 1; i++) {
    if (scores[i]! >= 1 || scores[i + 1]! >= 1 || !near(i)) continue;
    if ((compactText(rows[i]!.text) + compactText(rows[i + 1]!.text)).includes(q)) { scores[i] = Math.max(scores[i]!, 1); scores[i + 1] = Math.max(scores[i + 1]!, 1); }
  }
  const out: MomentSpan[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!scores[i]) continue;
    let to = i;
    while (to + 1 < rows.length && scores[to + 1] && near(to) && to + 1 - i < MERGE_MAX_SEGMENTS) to++;
    const part = rows.slice(i, to + 1);
    out.push({ startMs: part[0]!.startMs, endMs: Math.max(...part.map((s) => s.endMs)), text: part.map((s) => s.text.trim()).join(' '), score: Math.max(...scores.slice(i, to + 1)) });
    i = to;
  }
  return out;
}

// --------------------------------------------------------------------------------------------- transcript cache
const isLanguage = (v: unknown): v is SearchLanguage => (SEARCH_LANGUAGES as readonly unknown[]).includes(v);
const validSegments = (v: unknown): v is TranscriptSegment[] =>
  Array.isArray(v) && v.every((s) => s && typeof s === 'object' && Number.isSafeInteger((s as TranscriptSegment).startMs) && Number.isSafeInteger((s as TranscriptSegment).endMs) && (s as TranscriptSegment).endMs >= (s as TranscriptSegment).startMs && typeof (s as TranscriptSegment).text === 'string');
export function transcriptCache(root: string) {
  const dir = join(root, 'transcripts');
  const fileOf = (assetId: string, language: SearchLanguage) => join(dir, `${assetId}.${language}.json`);
  const identity = (path: string) => { const s = statSync(path); return { mtimeMs: Math.round(s.mtimeMs), size: s.size }; };
  /** The cached transcript, or null when there is none, it is unreadable, or the media file changed since. */
  const read = (assetId: string, language: SearchLanguage, path: string): TranscriptFile | null => {
    if (!safeId(assetId)) return null;
    const f = fileOf(assetId, language);
    if (!existsSync(f)) return null;
    try {
      const t = JSON.parse(readFileSync(f, 'utf8')) as TranscriptFile, now = identity(path);
      return t.assetId === assetId && t.language === language && t.mtimeMs === now.mtimeMs && t.size === now.size && validSegments(t.segments) ? t : null;
    } catch { return null; }
  };
  const write = (assetId: string, language: SearchLanguage, path: string, engine: string, segments: TranscriptSegment[], createdAt: string): TranscriptFile => {
    const t: TranscriptFile = { assetId, language, engine, ...identity(path), createdAt, segments };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = fileOf(assetId, language), tmp = `${f}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(t), { mode: 0o600 });
    renameSync(tmp, f);
    return t;
  };
  return { read, write, has: (assetId: string, language: SearchLanguage) => existsSync(fileOf(assetId, language)) };
}

// --------------------------------------------------------------------------------------------- default (real) ASR service
const WINDOW_MS = 5 * 60_000;
/** The local ASR path of the caption assistant, run over a whole file in 5-minute windows. No model download, no network. */
export const localSearchServices: SearchServices = {
  available: async (language) => (await findLocalAsr(language)) !== null,
  transcribe: async ({ path, durationMs, language, signal }) => {
    const engine = await findLocalAsr(language);
    if (!engine) throw new HttpError(503, 'asr_unavailable', '로컬 음성 인식기나 모델을 찾지 못했습니다. 모델을 자동으로 내려받지 않습니다.');
    const bin = await ffmpegBinary();
    const dir = await mkdtemp(join(tmpdir(), 'editor-search-'));
    try {
      const segments: TranscriptSegment[] = [];
      for (let at = 0, i = 0; at < durationMs && !signal.aborted; at += WINDOW_MS, i++) {
        const window = { id: 'w', assetId: 'w', inMs: at, outMs: Math.min(durationMs, at + WINDOW_MS) };
        const wav = join(dir, `w-${i}.wav`);
        const silences = await analyzeWindow(bin, path, window, dir, wav);
        for (const cue of await transcribeWindow(engine, wav, language, window.outMs - window.inMs, silences)) segments.push({ startMs: at + cue.startMs, endMs: at + cue.endMs, text: cue.text });
        await rm(wav, { force: true });
      }
      return { engine: `${engine.kind}/${engine.label}`, segments };
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
};

// --------------------------------------------------------------------------------------------- index job + search
export interface IndexSkip { assetId: string; reason: string }
export interface IndexJob {
  id: string; status: 'running' | 'done' | 'failed' | 'cancelled'; language: SearchLanguage;
  total: number; done: number;
  /** Asset being transcribed now. */
  current?: string;
  /** Newly transcribed asset ids. */
  indexed: string[];
  /** Already up to date (cache reused). */
  fresh: string[];
  skipped: IndexSkip[];
  error?: string;
}
export interface IndexedAsset { assetId: string; name: string; language: SearchLanguage; segments: number; createdAt: string }
export interface SearchStatus { job: IndexJob | null; indexed: IndexedAsset[]; /** Library items with sound that have no current transcript, per language. */ pending: Record<SearchLanguage, number> }
export interface SaidHit { assetId: string; name: string; language: SearchLanguage; startMs: number; endMs: number; text: string; score: number }
export interface ProjectHit { kind: 'caption' | 'graphic' | 'marker'; id: string; clipId: string; /** SEQUENCE ms. A marker has startMs === endMs. */ startMs: number; endMs: number; text: string; score: number }
export interface SaidSearchResponse { scope: 'said'; q: string; hits: SaidHit[]; /** Assets searched (with a current transcript). */ searched: number; /** Assets with sound that are not indexed for any searched language. */ unindexed: number }
export interface ProjectSearchResponse { scope: 'project'; q: string; projectId: string; hits: ProjectHit[] }

const bad = (code: string, message: string, status = 400) => new HttpError(status, code, message);
function cleanQuery(v: unknown): string {
  const q = typeof v === 'string' ? v.normalize('NFKC').trim() : '';
  if (!q || [...q].length > 100 || !compactText(q)) throw bad('invalid_query', '찾을 말을 1~100자로 입력하세요.');
  return q;
}
const byScore = <T extends { score: number; startMs: number }>(key: (h: T) => string) => (a: T, b: T) => b.score - a.score || key(a).localeCompare(key(b)) || a.startMs - b.startMs;

export function momentSearch(root: string, services: SearchServices = localSearchServices, opts: { now?: () => number } = {}) {
  const cache = transcriptCache(root), store = editorProjectStore(root);
  const iso = () => new Date((opts.now ?? Date.now)()).toISOString();
  const audible = () => listEditorAssets(root).filter((a) => a.hasAudio);
  const pathOf = (a: LibraryAsset) => resolveEditorMedia(root, a.id).path;
  const transcriptOf = (a: LibraryAsset, language: SearchLanguage) => { try { return cache.read(a.id, language, pathOf(a)); } catch { return null; } };

  const said = (query: unknown, o: { language?: unknown; limit?: number } = {}): SaidSearchResponse => {
    const q = cleanQuery(query);
    if (o.language !== undefined && !isLanguage(o.language)) throw bad('invalid_language', '언어는 ko 또는 en입니다.');
    const languages = o.language ? [o.language as SearchLanguage] : [...SEARCH_LANGUAGES];
    const hits: SaidHit[] = [];
    let searched = 0, unindexed = 0;
    for (const a of audible()) {
      let any = false;
      for (const language of languages) {
        const t = transcriptOf(a, language);
        if (!t) continue;
        any = true;
        for (const m of searchSegments(q, t.segments)) hits.push({ assetId: a.id, name: a.name, language, ...m });
      }
      if (any) searched++; else unindexed++;
    }
    return { scope: 'said', q, hits: hits.sort(byScore((h) => h.assetId)).slice(0, o.limit ?? 50), searched, unindexed };
  };
  const inProject = (query: unknown, projectId: unknown, limit = 50): ProjectSearchResponse => {
    const q = cleanQuery(query);
    if (typeof projectId !== 'string' || !projectId) throw bad('invalid_request', '프로젝트 범위 검색에는 projectId가 필요합니다.');
    const p = store.read(projectId).project;
    const hits: ProjectHit[] = [];
    const add = (kind: ProjectHit['kind'], id: string, clipId: string, startMs: number, endMs: number, text: string) => { const score = scoreText(q, text); if (score) hits.push({ kind, id, clipId, startMs, endMs, text, score }); };
    for (const c of sequenceCaptions(p)) add('caption', c.id, c.clipId, c.seqStartMs, c.seqEndMs, c.text);
    for (const g of sequenceGraphics(p)) add('graphic', g.id, g.clipId, g.seqStartMs, g.seqEndMs, g.text);
    for (const m of sequenceMarkers(p)) add('marker', m.id, m.clipId, m.seqMs, m.seqMs, m.label);
    return { scope: 'project', q, projectId, hits: hits.sort(byScore((h) => h.kind + h.id)).slice(0, limit) };
  };

  // Single-flight: one index job at a time for the whole server (ASR is heavy). Finished jobs are remembered briefly.
  const jobs = new Map<string, IndexJob>();
  let running: { job: IndexJob; stop: AbortController; promise: Promise<void> } | null = null;
  const start = async (input: { assetIds?: unknown; language?: unknown }): Promise<IndexJob> => {
    const language = input.language ?? 'ko';
    if (!isLanguage(language)) throw bad('invalid_language', '언어는 ko 또는 en입니다.');
    const ids = input.assetIds;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(safeId) || new Set(ids).size !== ids.length))
      throw bad('invalid_request', '색인할 미디어를 1~500개 고르세요.');
    if (running) throw bad('search_index_busy', '다른 색인 작업이 진행 중입니다. 끝나거나 취소한 뒤 다시 시도하세요.', 409);
    const all = listEditorAssets(root), wanted = ids ? (ids as string[]).map((id) => all.find((a) => a.id === id) ?? id) : all.filter((a) => a.hasAudio);
    const job: IndexJob = { id: randomUUID(), status: 'running', language, total: wanted.length, done: 0, indexed: [], fresh: [], skipped: [] };
    const todo: LibraryAsset[] = [];
    for (const a of wanted) {
      if (typeof a === 'string') job.skipped.push({ assetId: a, reason: '미디어를 찾을 수 없습니다.' });
      else if (!a.hasAudio) job.skipped.push({ assetId: a.id, reason: '오디오 트랙이 없습니다.' });
      else if (transcriptOf(a, language)) job.fresh.push(a.id);
      else { todo.push(a); continue; }
      job.done++;
    }
    if (todo.length && !(await services.available(language)))
      throw bad('asr_unavailable', '로컬 음성 인식기나 모델을 찾지 못했습니다. MLX Whisper와 캐시된 모델 또는 whisper-cli와 로컬 GGML 모델을 준비해 주세요. 모델을 자동으로 내려받지 않습니다.', 503);
    if (running) throw bad('search_index_busy', '다른 색인 작업이 진행 중입니다. 끝나거나 취소한 뒤 다시 시도하세요.', 409); // re-check after the await
    if (jobs.size >= 8) jobs.delete(jobs.keys().next().value!);
    jobs.set(job.id, job);
    const stop = new AbortController();
    const work = async () => {
      for (const a of todo) {
        if (stop.signal.aborted) break;
        job.current = a.id;
        try {
          const path = pathOf(a);
          const before = statSync(path);
          const r = await services.transcribe({ path, durationMs: a.durationMs, language, signal: stop.signal });
          if (stop.signal.aborted) break; // a cancelled run may be partial: never cache it
          const after = statSync(path);
          if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) job.skipped.push({ assetId: a.id, reason: '색인하는 동안 파일이 바뀌었습니다. 다시 색인하세요.' });
          else { cache.write(a.id, language, path, r.engine, r.segments.filter((s) => s.endMs > s.startMs && s.text.trim()).map((s) => ({ startMs: Math.round(s.startMs), endMs: Math.round(s.endMs), text: s.text.trim() })), iso()); job.indexed.push(a.id); }
        } catch (e) {
          job.skipped.push({ assetId: a.id, reason: e instanceof HttpError || e instanceof AssistError ? e.message : '음성 인식에 실패했습니다.' });
        }
        job.done++;
      }
      delete job.current;
      job.status = stop.signal.aborted ? 'cancelled' : 'done';
    };
    const promise = work().catch(() => { job.status = 'failed'; job.error = '색인 작업이 예기치 않게 중단됐습니다.'; delete job.current; }).finally(() => { if (running?.job === job) running = null; });
    running = { job, stop, promise };
    return job;
  };
  const cancel = (id: string): IndexJob => {
    const job = jobs.get(id);
    if (!job) throw bad('not_found', '색인 작업을 찾을 수 없습니다.', 404);
    if (running?.job === job) running.stop.abort();
    return job;
  };
  const jobOf = (id: string): IndexJob => { const job = jobs.get(id); if (!job) throw bad('not_found', '색인 작업을 찾을 수 없습니다.', 404); return job; };
  const status = (): SearchStatus => {
    const indexed: IndexedAsset[] = [], pending: Record<SearchLanguage, number> = { ko: 0, en: 0 };
    for (const a of audible()) for (const language of SEARCH_LANGUAGES) {
      const t = transcriptOf(a, language);
      if (t) indexed.push({ assetId: a.id, name: a.name, language, segments: t.segments.length, createdAt: t.createdAt }); else pending[language]++;
    }
    return { job: running?.job ?? [...jobs.values()].at(-1) ?? null, indexed, pending };
  };
  /** Stops the running job and waits for it. Used on server close and by tests. */
  const close = async () => { running?.stop.abort(); await running?.promise; };
  return { said, inProject, start, cancel, job: jobOf, status, close, idle: () => running?.promise ?? Promise.resolve() };
}

// --------------------------------------------------------------------------------------------- tool (see tmp/build/wiring3/store.md)
/** search_moments. The handler throws HttpError (code + Korean message), like the routes. */
export function searchTools(root: string, services: SearchServices = localSearchServices) {
  const search = momentSearch(root, services);
  return [{
    name: 'search_moments', title: '순간 찾기', readOnly: true, destructive: false,
    description: 'Find moments by text. scope "said" searches what was spoken in the imported footage (only media the owner has indexed; times are ORIGINAL media ms of the asset, usable as in_ms/out_ms for add_clip). scope "project" searches the captions, graphics and markers of one project (sequence ms). Matching ignores case, spacing and punctuation (Korean and English). Never starts a transcription: unindexed reports how many media items are not searchable yet.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 100, description: 'Words to find.' },
      scope: { enum: ['said', 'project'], description: 'Default said.' },
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Required for scope project.' },
      language: { enum: [...SEARCH_LANGUAGES], description: 'Limit scope said to transcripts of one language. Default: all.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Most hits to return, best first. Default 20.' },
    } } as Record<string, unknown>,
    handler: (a: Record<string, unknown>): Record<string, unknown> => {
      const limit = (a.limit as number | undefined) ?? 20;
      if (a.scope === 'project') {
        const r = search.inProject(a.query, a.project_id, limit);
        return { scope: 'project', project_id: r.projectId, hits: r.hits.map((h) => ({ kind: h.kind, id: h.id, clip_id: h.clipId, start_ms: h.startMs, end_ms: h.endMs, text: h.text, score: h.score })) };
      }
      const r = search.said(a.query, { language: a.language, limit });
      return { scope: 'said', searched_media: r.searched, unindexed_media: r.unindexed, hits: r.hits.map((h) => ({ asset_id: h.assetId, name: h.name, language: h.language, start_ms: h.startMs, end_ms: h.endMs, text: h.text, score: h.score })) };
    },
  }];
}

// --------------------------------------------------------------------------------------------- routes
export function registerEditorSearch(app: FastifyInstance, root: string, services: SearchServices = localSearchServices, opts: { now?: () => number } = {}) {
  const search = momentSearch(root, services, opts);
  app.addHook('onClose', async () => search.close());
  app.get<{ Querystring: { q?: string; scope?: string; lang?: string; projectId?: string; limit?: string } }>('/editor/search', async (req) => {
    const { q, scope = 'said', lang, projectId } = req.query;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw bad('invalid_request', 'limit은 1~200입니다.');
    if (scope === 'shown') throw bad('search_shown_unavailable', '화면에 보이는 것으로 찾기는 아직 지원하지 않습니다. 말한 내용이나 프로젝트의 글자로 찾으세요.', 501);
    if (scope === 'project') return search.inProject(q, projectId, limit);
    if (scope !== 'said') throw bad('invalid_request', 'scope는 said, project 중 하나여야 합니다.');
    return search.said(q, { language: lang, limit });
  });
  app.get('/editor/search/index', async () => search.status());
  app.post<{ Body?: { assetIds?: unknown; language?: unknown } }>('/editor/search/index', async (req, reply) => reply.code(202).send(await search.start(req.body ?? {})));
  app.get<{ Params: { id: string } }>('/editor/search/index/:id', async (req) => search.job(req.params.id));
  app.delete<{ Params: { id: string } }>('/editor/search/index/:id', async (req) => search.cancel(req.params.id));
  return search;
}
