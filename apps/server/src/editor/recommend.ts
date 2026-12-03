/** Theia recommendations: three thumbnail concepts and ranked shorts segments, computed locally without any model.
 *
 * Shorts (recommend_shorts, POST /editor/recommend/shorts): the deterministic candidate windows of
 * contracts/editor-shorts.ts (silence / loudness / sentence evidence, 12 of them) re-scored and explained by
 * contracts/editor-recommend.ts (hook 30, boundary 30, density 20, terms 20), top 5, overlaps marked. Read-only.
 *
 * Thumbnails (recommend_thumbnails, POST /editor/recommend/thumbnails): exactly three cards, one per concept
 *   face      얼굴 클로즈업 + 3단어   three title words, the frame with the best clear, large, open-eyed face
 *   question  질문형                the strongest caption question, a frame inside or next to that sentence
 *   keyword   대비 · 키워드 카드      the most spoken glossary term (else the most repeated word), a frame at its first mention
 * Frames: the clean sampled frames of thumbnail.ts (sharpness, exposure, colour, skin; cached per asset), the best 18
 * (spread out) plus the best 3 near each concept's caption get rendered at 1280x720 and an Apple Vision face check
 * (thumbnail-face.ts). Rank per concept (higher first):
 *   face       0.4 x plain + 60 x faceUnit        (faceUnit already drops closed/squinting eyes to 0.2 and small faces)
 *   question   0.7 x plain + 20 x faceUnit + 30 when the frame lies within 3 s of the question sentence
 *   keyword    0.7 x plain + 20 x faceUnit + 30 when the frame lies within 3 s of the term's first mention
 * Without a detector faceUnit is 0 (and the card says so). Concepts pick in the order face, question, keyword, each at
 * least 3 s from frames already taken; `alt` = n skips the n best eligible frames ("another frame").
 * Text side: away from the face; with no face, the side whose background is darker (white text contrasts more).
 * Signals per card: sharpness (0..1 against the sharpest sample), face height share, eye openness, word and character
 * count, and the WCAG contrast of white text against the mean luminance of the text zone BEFORE the scrim.
 * Results are cached in memory by a hash of the project and the options (so per revision); thumbnails themselves are
 * content-addressed files (thumbnail.ts).
 *
 * The chosen thumbnail of a saved project (GET/PUT/DELETE /editor/projects/:id/thumbnail-choice, tool use_thumbnail)
 * lives in <root>/thumbnail-choices.json; the export dialog offers it and uploads it. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { clipAt, durationOf, validateEditorProjectShape, type EditorProject } from '../../../../contracts/editor.ts';
import { frameShownAt } from '../../../../contracts/editor-clock.ts';
import { shortCandidates } from '../../../../contracts/editor-shorts.ts';
import {
  CONCEPT_LABEL, THUMB_CONCEPTS, conceptText, recommendShorts, whiteContrast, type ConceptText, type RecommendTerm, type ShortRecommendation, type ThumbConcept,
} from '../../../../contracts/editor-recommend.ts';
import type { JsonSchema } from '../../../../contracts/editor-commands.ts';
import { analyzeLoudness, analyzeSilence } from './analysis.ts';
import { lintProject } from './edit-lint.ts';
import { EXPLAINER_CATALOG } from './glossary-cards.ts';
import { resolveEditorAsset } from './media.ts';
import { ffBase, localInput, mediaTool } from './media-tools.ts';
import { editorProjectStore } from './projects.ts';
import { seekSeconds } from './render.ts';
import { shortEvidence } from './shorts.ts';
import { assetStats, faceUnit, frameGraph, frameScore, makeThumbnail, pickMoments, resolveThumbnail, sampleTimes, thumbnailInput, type FrameStats, type ThumbSide, type ThumbStyle } from './thumbnail.ts';
import { detectFaces, judgeFaces, type FaceVerdict } from './thumbnail-face.ts';
import type { EditorTool } from './tools.ts';

export const RECOMMEND = { shorts: 5, shortPool: 12, framePool: 18, nearPool: 3, nearMs: 3000, minApartMs: 3000, maxAlt: 8 } as const;
const VERSION = 1;
export const recommendTerms = (): RecommendTerm[] => EXPLAINER_CATALOG.map((t) => ({ term: t.term, aliases: t.aliases }));
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
const bad = (message: string) => new HttpError(400, 'invalid_arguments', message);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------
// Shorts
type Services = { analyzeSilence: typeof analyzeSilence; analyzeLoudness: typeof analyzeLoudness };
export interface ShortsRecommendResult { key: string; rows: ShortRecommendation[]; terms: RecommendTerm[]; measured: { silence: boolean; loudness: boolean }; scoreMax: 100 }
const shortsCache = new Map<string, ShortsRecommendResult>();
export async function recommendShortsFor(root: string, project: EditorProject, services: Services = { analyzeSilence, analyzeLoudness }): Promise<ShortsRecommendResult> {
  const key = sha(['shorts', VERSION, project]);
  const hit = shortsCache.get(key);
  if (hit) return hit;
  const { evidence, measured } = await shortEvidence(root, project, services);
  const terms = recommendTerms();
  const ranges = shortCandidates(project, evidence, { count: RECOMMEND.shortPool });
  const result: ShortsRecommendResult = { key, rows: recommendShorts(project, ranges, terms, RECOMMEND.shorts), terms, measured, scoreMax: 100 };
  remember(shortsCache, key, result);
  return result;
}
function remember<T>(map: Map<string, T>, key: string, value: T) { map.set(key, value); while (map.size > 32) map.delete(map.keys().next().value!); }

// ---------------------------------------------------------------------------------------------
// Thumbnails
export interface ThumbSignals {
  sharpness: number | null; exposure: number | null;
  /** face box height / frame height, null when no single clear face (or no detector). */ faceHeight: number | null;
  /** smaller eye outline height/width; < 0.22 closed. null = unknown. */ eyes: number | null; eyesOpen: boolean | null;
  words: number; chars: number;
  /** WCAG ratio of white text on the text zone's mean luminance before the scrim; zoneLuma 0..255. */ contrast: number | null; zoneLuma: number | null;
}
export type CardWarning = 'eyes_closed' | 'face_small' | 'no_face' | 'no_face_detector' | 'low_contrast' | 'long_text' | 'no_question' | 'no_term' | 'thumbnail_too_many_words' | 'thumbnail_repeats_title';
export interface ThumbCard {
  concept: ThumbConcept; label: { ko: string; en: string }; status: 'ok' | 'no_frames' | 'failed';
  text: string; textSource: ConceptText['source']; alt: number;
  reason: { ko: string; en: string };
  timeMs: number | null; thumbnailId: string | null; imageUrl: string | null; side: ThumbSide | null; style: ThumbStyle | null;
  face: { status: FaceVerdict['status'] | 'unavailable'; reason: string };
  signals: ThumbSignals; warnings: CardWarning[]; error?: string;
}
export interface ThumbsRecommendResult { key: string; detector: boolean; cards: ThumbCard[] }
export interface ThumbsOptions { texts?: Partial<Record<ThumbConcept, string>>; alts?: Partial<Record<ThumbConcept, number>> }
const STYLE: Record<ThumbConcept, ThumbStyle> = { face: 'bold', question: 'box', keyword: 'clean' };

/** Per-concept rank of a frame (header formula). Pure; exported for tests. */
export function conceptRank(concept: ThumbConcept, plainScore: number, verdict: FaceVerdict | undefined, near: boolean): number {
  const f = verdict ? faceUnit(verdict) : 0;
  if (concept === 'face') return Math.round((0.4 * plainScore + 60 * f) * 10) / 10;
  return Math.round((0.7 * plainScore + 20 * f + (near ? 30 : 0)) * 10) / 10;
}
type Frame = { timeMs: number; score: number; parts: ReturnType<typeof frameScore>['parts']; stats: FrameStats };
/** Pick one frame per concept in order, each `apart` from frames already taken, skipping `alt` eligible ones. Pure. */
export function pickConceptFrames<T extends { timeMs: number }>(concepts: readonly ThumbConcept[], frames: readonly T[], rank: (c: ThumbConcept, f: T) => number, alts: Partial<Record<ThumbConcept, number>> = {}, apart: number = RECOMMEND.minApartMs): Map<ThumbConcept, T | null> {
  const taken: T[] = [], out = new Map<ThumbConcept, T | null>();
  for (const c of concepts) {
    const order = [...frames].sort((a, b) => rank(c, b) - rank(c, a) || a.timeMs - b.timeMs).filter((f) => taken.every((t) => Math.abs(t.timeMs - f.timeMs) >= apart));
    const pick = order.length ? order[Math.min(order.length - 1, Math.max(0, alts[c] ?? 0))]! : null;
    out.set(c, pick);
    if (pick) taken.push(pick);
  }
  return out;
}

const thumbsCache = new Map<string, ThumbsRecommendResult>();
const flights = new Map<string, Promise<ThumbsRecommendResult>>();
export function recommendThumbnails(root: string, project: EditorProject, opts: ThumbsOptions = {}): Promise<ThumbsRecommendResult> {
  const key = sha(['thumbs', VERSION, project, opts.texts ?? {}, opts.alts ?? {}]);
  const hit = thumbsCache.get(key);
  if (hit) return Promise.resolve(hit);
  const running = flights.get(key);
  if (running) return running;
  const job = buildThumbs(root, project, opts, key).then((r) => { remember(thumbsCache, key, r); return r; }).finally(() => flights.delete(key));
  flights.set(key, job);
  return job;
}

async function zoneLumas(file: string): Promise<{ left: number; right: number } | null> {
  const w = 160, h = 90;
  const raw = await mediaTool('ffmpeg', [...ffBase, '-i', file, '-vf', `scale=${w}:${h},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'], { timeoutMs: 30_000 }).catch(() => null);
  if (!raw || raw.length !== w * h * 3) return null;
  // Text zone of the legacy layout: 55 % of the width from the chosen edge, the middle 60 % of the height.
  const zone = (x0: number, x1: number) => {
    let s = 0, n = 0;
    for (let y = Math.floor(h * 0.2); y < Math.ceil(h * 0.8); y++) for (let x = x0; x < x1; x++) { const i = (y * w + x) * 3; s += 0.2126 * raw[i]! + 0.7152 * raw[i + 1]! + 0.0722 * raw[i + 2]!; n++; }
    return Math.round((s / Math.max(1, n)) * 10) / 10;
  };
  return { left: zone(0, Math.floor(w * 0.55)), right: zone(Math.ceil(w * 0.45), w) };
}

async function buildThumbs(root: string, project: EditorProject, opts: ThumbsOptions, key: string): Promise<ThumbsRecommendResult> {
  const terms = recommendTerms();
  const texts = new Map(THUMB_CONCEPTS.map((c) => {
    const auto = conceptText(c, project, terms), own = opts.texts?.[c]?.trim();
    return [c, own ? { ...auto, text: own, source: auto.source, note: undefined } as ConceptText : auto];
  }));
  const empty = (c: ThumbConcept, status: ThumbCard['status'], why: { ko: string; en: string }, error?: string): ThumbCard => ({
    concept: c, label: CONCEPT_LABEL[c], status, text: texts.get(c)!.text, textSource: texts.get(c)!.source, alt: opts.alts?.[c] ?? 0, reason: why,
    timeMs: null, thumbnailId: null, imageUrl: null, side: null, style: null, face: { status: 'unavailable', reason: 'not checked' },
    signals: { sharpness: null, exposure: null, faceHeight: null, eyes: null, eyesOpen: null, words: words(texts.get(c)!.text), chars: [...texts.get(c)!.text].length, contrast: null, zoneLuma: null },
    warnings: [], ...(error ? { error } : {}),
  });
  if (!project.clips.length) return { key, detector: false, cards: THUMB_CONCEPTS.map((c) => empty(c, 'no_frames', { ko: '클립이 없습니다.', en: 'No clips.' })) };
  const auto = new Map(THUMB_CONCEPTS.map((c) => [c, conceptText(c, project, terms)]));
  const near = (c: ThumbConcept, t: number) => { const sp = auto.get(c)!.spanMs; return !!sp && t >= sp[0] - RECOMMEND.nearMs && t <= sp[1] + RECOMMEND.nearMs; };
  const a = await analyze(root, project, near);
  if (!a) return { key, detector: false, cards: THUMB_CONCEPTS.map((c) => empty(c, 'no_frames', { ko: '이 서버에서 장면을 읽지 못했습니다 (FFmpeg 또는 원본 파일 없음).', en: 'This server could not read any frame (no FFmpeg or source file).' })) };
  const { frames, verdicts, lumas, detector } = a;
  {
    // 4. One frame per concept.
    const picks = pickConceptFrames(THUMB_CONCEPTS, frames, (c, f) => conceptRank(c, f.score, verdicts.get(f.timeMs), near(c, f.timeMs)), clampAlts(opts.alts));
    // 5. Render each card.
    const cards: ThumbCard[] = [];
    for (const c of THUMB_CONCEPTS) {
      const f = picks.get(c), ct = texts.get(c)!;
      if (!f) { cards.push(empty(c, 'no_frames', { ko: '쓸 수 있는 장면이 없습니다.', en: 'No usable frame.' })); continue; }
      const v = verdicts.get(f.timeMs), z = lumas.get(f.timeMs);
      const centre = v?.status === 'one' ? v.face.x + v.face.w / 2 : null;
      const side: ThumbSide = centre !== null ? (centre < 0.5 ? 'right' : 'left') : z ? (z.right < z.left ? 'right' : 'left') : 'left';
      const zoneLuma = z ? z[side] : null;
      const signals: ThumbSignals = {
        sharpness: f.parts.sharpness, exposure: f.parts.exposure,
        faceHeight: v?.status === 'one' ? Math.round(v.face.h * 100) / 100 : null,
        eyes: v?.status === 'one' && v.face.eyes !== undefined ? Math.round(v.face.eyes * 100) / 100 : null,
        eyesOpen: v?.status === 'one' && v.face.eyes !== undefined ? v.face.eyes >= 0.22 : null,
        words: words(ct.text), chars: [...ct.text].length,
        contrast: zoneLuma === null ? null : whiteContrast(zoneLuma), zoneLuma,
      };
      const warnings = cardWarnings(project, c, ct, signals, detector, v);
      try {
        const meta = await makeThumbnail(root, thumbnailInput({ project, timeMs: f.timeMs, title: ct.text, side, style: STYLE[c] }));
        cards.push({
          concept: c, label: CONCEPT_LABEL[c], status: 'ok', text: ct.text, textSource: ct.source, alt: clampAlts(opts.alts)[c] ?? 0,
          reason: reasonOf(c, ct, signals, f.timeMs), timeMs: f.timeMs, thumbnailId: meta.id, imageUrl: `/api/editor/thumbnails/${meta.id}/image`, side, style: STYLE[c],
          face: v ? { status: v.status, reason: v.reason } : { status: 'unavailable', reason: detector ? 'frame not read' : 'no face detector on this server' },
          signals, warnings,
        });
      } catch (e) {
        cards.push({ ...empty(c, 'failed', { ko: '이 카드를 그리지 못했습니다.', en: 'Could not draw this card.' }, e instanceof Error ? e.message : String(e)), timeMs: f.timeMs, signals, warnings });
      }
    }
    return { key, detector, cards };
  }
}

type Analysis = { frames: Frame[]; verdicts: Map<number, FaceVerdict>; lumas: Map<number, { left: number; right: number }>; detector: boolean };
const analyses = new Map<string, Promise<Analysis | null>>();
/** Steps 1-3 of the header, cached by project content: frame numbers, the rendered pool, face verdicts and zone luminance.
 * Text edits and "another frame" reuse it, so they only draw one more JPEG. null = no frame could be read. */
function analyze(root: string, project: EditorProject, near: (c: ThumbConcept, t: number) => boolean): Promise<Analysis | null> {
  const key = sha(['analysis', VERSION, project]);
  if (!analyses.has(key)) {
    const job = analyzeNow(root, project, near);
    job.catch(() => analyses.delete(key));
    remember(analyses, key, job);
  }
  return analyses.get(key)!;
}
async function analyzeNow(root: string, project: EditorProject, near: (c: ThumbConcept, t: number) => boolean): Promise<Analysis | null> {
  // 1. Sampled frame numbers (cached per asset).
  const samples = sampleTimes(project);
  const byAsset = new Map<string, number[]>();
  for (const s of samples) byAsset.set(s.assetId, [...(byAsset.get(s.assetId) ?? []), s.sourceMs]);
  const stats = new Map<string, Map<number, FrameStats>>();
  for (const [assetId, times] of byAsset) {
    try { stats.set(assetId, await assetStats(root, assetId, resolveEditorAsset(root, assetId).path, times)); } catch { /* unreadable asset: its frames are simply missing */ }
  }
  const measured = samples.flatMap((s) => { const st = stats.get(s.assetId)?.get(s.sourceMs); return st ? [{ ...s, stats: st }] : []; });
  if (!measured.length) return null;
  const sharpest = Math.max(...measured.map((m) => m.stats.sharpness)), total = durationOf(project);
  const scored: Frame[] = measured.map((m) => ({ timeMs: m.timeMs, stats: m.stats, ...frameScore(m.stats, sharpest) }));
  // 2. Pool: spread best frames plus the best few near each concept's caption.
  const pool = new Map<number, Frame>();
  for (const f of pickMoments(scored, Math.min(scored.length, RECOMMEND.framePool), total)) pool.set(f.timeMs, f);
  for (const c of THUMB_CONCEPTS) {
    for (const f of scored.filter((f) => near(c, f.timeMs)).sort((a, b) => b.score - a.score).slice(0, RECOMMEND.nearPool)) pool.set(f.timeMs, f);
  }
  const frames = [...pool.values()];
  // 3. Render the pool clean at 1280x720, face check and zone luminance.
  const work = join(resolve(root, 'thumbnails'), `.recommend-${randomUUID()}`);
  try {
    await mkdir(work, { recursive: true, mode: 0o700 });
    const files = new Map<number, string>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, frames.length) }, async () => {
      while (next < frames.length) {
        const f = frames[next++]!, at = clipAt(project, f.timeMs);
        if (!at) continue;
        const seek = seekSeconds(at.sourceMs), frame = frameShownAt(at.sourceMs - seek * 1000), out = join(work, `f${f.timeMs}.jpg`), g = join(work, `g${f.timeMs}.txt`);
        try {
          writeFileSync(g, frameGraph(project, at.clip, frame, 1280, 720, ['scale=in_range=tv:out_range=pc:in_color_matrix=bt709:out_color_matrix=bt601', 'format=yuvj444p']));
          await mediaTool('ffmpeg', [...ffBase, ...localInput, '-threads', '1', '-ss', String(seek), '-t', String(at.sourceMs / 1000 - seek + 2), '-i', resolveEditorAsset(root, at.clip.assetId).path,
            '-/filter_complex', `g${f.timeMs}.txt`, '-map', '[v]', '-an', '-frames:v', '1', '-q:v', '3', '-f', 'image2', '-update', '1', out], { cwd: work, render: true, timeoutMs: 60_000 });
          files.set(f.timeMs, out);
        } catch { /* no frame: no face check, no contrast */ }
      }
    }));
    const scans = await detectFaces(root, [...files.values()]).catch(() => null);
    const verdicts = new Map<number, FaceVerdict>();
    if (scans) for (const [t, file] of files) verdicts.set(t, judgeFaces(scans.get(file)));
    const lumas = new Map<number, { left: number; right: number }>();
    for (const [t, file] of files) { const z = await zoneLumas(file); if (z) lumas.set(t, z); }
    const usable = frames.filter((f) => files.has(f.timeMs));
    return { frames: usable.length ? usable : frames, verdicts, lumas, detector: scans !== null };
  } finally { await rm(work, { recursive: true, force: true }); }
}

const clampAlts = (a: ThumbsOptions['alts'] = {}) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Math.max(0, Math.min(RECOMMEND.maxAlt, Math.floor(Number(v) || 0)))])) as Partial<Record<ThumbConcept, number>>;
const words = (s: string) => s.trim().split(/\s+/u).filter(Boolean).length;
const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
/** Warnings of one card: the existing thumbnail checks of review_edit plus measured ones. Pure. */
export function cardWarnings(project: EditorProject, c: ThumbConcept, ct: ConceptText, s: ThumbSignals, detector: boolean, v: FaceVerdict | undefined): CardWarning[] {
  const out: CardWarning[] = [];
  for (const f of lintProject(project, { thumbnailText: ct.text })) if (f.rule === 'thumbnail_too_many_words' || f.rule === 'thumbnail_repeats_title') out.push(f.rule);
  if (!detector) out.push('no_face_detector');
  else if (c === 'face' && v?.status !== 'one') out.push('no_face');
  if (s.eyesOpen === false) out.push('eyes_closed');
  if (c === 'face' && s.faceHeight !== null && s.faceHeight < 0.2) out.push('face_small');
  if (s.contrast !== null && s.contrast < 3) out.push('low_contrast');
  if (s.words > 5 && !out.includes('thumbnail_too_many_words')) out.push('long_text');
  if (ct.note) out.push(ct.note);
  return out;
}
const pct = (n: number) => `${Math.round(n * 100)}%`;
/** One line built only from measured facts. Pure. */
export function reasonOf(c: ThumbConcept, ct: ConceptText, s: ThumbSignals, timeMs: number): { ko: string; en: string } {
  const sharp = s.sharpness === null ? null : s.sharpness.toFixed(2);
  const ko: string[] = [], en: string[] = [];
  if (c === 'face') {
    if (s.faceHeight !== null) { ko.push(`얼굴 높이 ${pct(s.faceHeight)}`); en.push(`face ${pct(s.faceHeight)} of height`); }
    else { ko.push('얼굴 미확인'); en.push('face not confirmed'); }
    if (s.eyesOpen !== null) { ko.push(s.eyesOpen ? '눈 뜸' : '눈 감김'); en.push(s.eyesOpen ? 'eyes open' : 'eyes closed'); }
    ko.push(`${s.words}단어`); en.push(`${s.words} word${s.words === 1 ? '' : 's'}`);
  } else if (c === 'question') {
    if (ct.atMs !== null) { ko.push(`${clock(ct.atMs)} 자막 질문`); en.push(`caption question at ${clock(ct.atMs)}`); }
    else { ko.push('자막에 질문 없음, 제목으로 만든 질문'); en.push('no question in captions, built from the title'); }
  } else {
    if (ct.source === 'glossary' && ct.atMs !== null) { ko.push(`용어 「${ct.text}」 첫 언급 ${clock(ct.atMs)}`); en.push(`term "${ct.text}" first said at ${clock(ct.atMs)}`); }
    else if (ct.source === 'word' && ct.atMs !== null) { ko.push(`자주 나온 말 「${ct.text}」`); en.push(`most repeated word "${ct.text}"`); }
    else { ko.push('용어를 찾지 못해 제목 단어'); en.push('no term found, title words'); }
  }
  if (sharp !== null) { ko.push(`선명도 ${sharp}`); en.push(`sharpness ${sharp}`); }
  if (s.contrast !== null) { ko.push(`대비 ${s.contrast}:1`); en.push(`contrast ${s.contrast}:1`); }
  void timeMs;
  return { ko: ko.join(' · '), en: en.join(' · ') };
}

// ---------------------------------------------------------------------------------------------
// The chosen thumbnail per saved project
export interface ThumbChoice { thumbnailId: string; imageUrl: string; timeMs: number | null; concept: string | null; text: string | null; chosenAt: string }
const choiceFile = (root: string) => join(root, 'thumbnail-choices.json');
function readChoices(root: string): Record<string, ThumbChoice> {
  if (!existsSync(choiceFile(root))) return {};
  try { const j = JSON.parse(readFileSync(choiceFile(root), 'utf8')) as { choices?: unknown }; return plain(j.choices) ? j.choices as Record<string, ThumbChoice> : {}; } catch { return {}; }
}
function writeChoices(root: string, all: Record<string, ThumbChoice>) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = `${choiceFile(root)}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ choices: all }), { mode: 0o600 });
  renameSync(tmp, choiceFile(root));
}
export function getThumbChoice(root: string, projectId: string): ThumbChoice | null {
  const c = readChoices(root)[projectId];
  if (!c) return null;
  try { resolveThumbnail(root, c.thumbnailId); return c; } catch { return null; } // the picture was removed: no choice
}
export function setThumbChoice(root: string, projectId: string, body: unknown): ThumbChoice {
  editorProjectStore(root).read(projectId); // 404 for an unknown project
  if (!plain(body) || typeof body.thumbnailId !== 'string') throw bad('thumbnailId is required');
  const { meta } = resolveThumbnail(root, body.thumbnailId);
  const choice: ThumbChoice = {
    thumbnailId: meta.id, imageUrl: `/api/editor/thumbnails/${meta.id}/image`, timeMs: meta.timeMs,
    concept: typeof body.concept === 'string' ? body.concept.slice(0, 20) : null, text: meta.title, chosenAt: new Date().toISOString(),
  };
  writeChoices(root, { ...readChoices(root), [projectId]: choice });
  return choice;
}
export function clearThumbChoice(root: string, projectId: string) {
  const all = readChoices(root);
  if (all[projectId]) { delete all[projectId]; writeChoices(root, all); }
}

// ---------------------------------------------------------------------------------------------
// Routes and tools
function projectBody(root: string, body: unknown): { project: EditorProject; projectId: string | null } {
  if (!plain(body)) throw bad('send JSON with project or projectId');
  if (body.project !== undefined) {
    if (!validateEditorProjectShape(body.project)) throw bad('project is not a valid editor project');
    return { project: body.project, projectId: typeof body.projectId === 'string' ? body.projectId : null };
  }
  if (typeof body.projectId !== 'string') throw bad('send project or projectId');
  return { project: editorProjectStore(root).read(body.projectId).project, projectId: body.projectId };
}
function thumbOptions(body: Record<string, unknown>): ThumbsOptions {
  const o: ThumbsOptions = {};
  for (const k of ['texts', 'alts'] as const) {
    const v = body[k];
    if (v === undefined) continue;
    if (!plain(v) || Object.keys(v).some((c) => !(THUMB_CONCEPTS as readonly string[]).includes(c))) throw bad(`${k} keys must be ${THUMB_CONCEPTS.join(', ')}`);
    if (k === 'texts') {
      for (const [c, t] of Object.entries(v)) {
        // Same rule as the thumbnail maker: 1-40 characters, at most two non-empty lines, no control characters.
        const lines = typeof t === 'string' ? t.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()) : [];
        if (typeof t !== 'string' || !lines.length || lines.length > 2 || lines.some((l) => !l) || /[\u0000-\u0009\u000B-\u001F\u007F]/u.test(t) || [...lines.join('')].length > 40)
          throw new HttpError(400, 'invalid_title', `texts.${c}: 썸네일 문구는 1~40자, 최대 두 줄입니다. / 1-40 characters, at most two lines.`);
      }
      o.texts = v as ThumbsOptions['texts'];
    } else {
      if (Object.values(v).some((n) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > RECOMMEND.maxAlt)) throw bad(`alts values must be integers 0..${RECOMMEND.maxAlt}`);
      o.alts = v as ThumbsOptions['alts'];
    }
  }
  return o;
}
export function registerEditorRecommend(app: FastifyInstance, root: string) {
  app.post('/editor/recommend/shorts', { bodyLimit: 1024 * 1024 }, async (req) => recommendShortsFor(root, projectBody(root, req.body).project));
  app.post('/editor/recommend/thumbnails', { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    const { project } = projectBody(root, req.body);
    reply.header('Cache-Control', 'no-store');
    return recommendThumbnails(root, project, thumbOptions(req.body as Record<string, unknown>));
  });
  app.get<{ Params: { id: string } }>('/editor/projects/:id/thumbnail-choice', async (req) => ({ choice: getThumbChoice(root, req.params.id) }));
  app.put<{ Params: { id: string } }>('/editor/projects/:id/thumbnail-choice', async (req) => ({ choice: setThumbChoice(root, req.params.id, req.body) }));
  app.delete<{ Params: { id: string } }>('/editor/projects/:id/thumbnail-choice', async (req) => { editorProjectStore(root).read(req.params.id); clearThumbChoice(root, req.params.id); return { choice: null }; });
}

const obj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema => ({ type: 'object', properties, required, additionalProperties: false });
const projectId: JsonSchema = { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects or create_draft.' };
export function recommendTools(root: string, services: Services = { analyzeSilence, analyzeLoudness }): EditorTool[] {
  const store = editorProjectStore(root);
  return [
    {
      name: 'recommend_shorts', title: '쇼츠 추천', readOnly: true, destructive: false,
      description: 'Recommended vertical-short segments of a project, best first (up to 5), deterministic and local (no model). Each row: start_ms/end_ms (sequence ms), score 0..100 split into parts hook (0..30: question, number, contrast, speaking to the viewer, short first sentence in the first 8 s), boundary (0..30: starts on a sentence start without a conjunction, ends on a terminal sentence end), density (0..20: words per second and caption coverage) and terms (0..20: glossary terms spoken), the hook line (first caption), a transcript excerpt, one-sentence why (ko/en) and warnings (mid_sentence_start, mid_sentence_end, over_60s, under_15s, overlaps, greeting, no_captions). Nothing is created: pass a row to create_short to make one draft.',
      inputSchema: obj({ project_id: projectId }, ['project_id']),
      handler: async (a) => {
        const f = store.read(String(a.project_id));
        const r = await recommendShortsFor(root, f.project, services);
        return { project_id: f.id, revision: f.revision, score_max: 100, measured: r.measured, rows: r.rows.map((x, i) => ({ n: i + 1, start_ms: x.startMs, end_ms: x.endMs, duration_ms: x.endMs - x.startMs, score: x.score, parts: x.parts, hook_line: x.hookLine, excerpt: x.excerpt, terms: x.termsFound, why: x.why, warnings: x.warnings, overlaps_with: x.overlapsWith.map((j) => j + 1) })) };
      },
    },
    {
      name: 'recommend_thumbnails', title: '썸네일 추천', readOnly: false, destructive: false,
      description: 'Exactly three thumbnail recommendations, one per concept: face (face close-up + 3 title words; best clear, large, open-eyed face via the local Apple Vision check), question (the strongest caption question), keyword (the most spoken glossary term, else the most repeated word). Each card: concept, the text used, a one-line reason from measured facts, the frame time, measured signals (sharpness 0..1, face height share, eye openness, words, characters, WCAG contrast of white text against the text zone before the scrim), warnings (including review_edit\'s thumbnail checks) and a rendered 1280x720 JPEG (thumbnail_id, path, image_url). No model; cached per project content. texts overrides a concept\'s text, alts picks the next best frame of a concept. Writes only the content-addressed thumbnail files; never uploads.',
      inputSchema: obj({
        project_id: projectId,
        texts: { type: 'object', additionalProperties: false, properties: Object.fromEntries(THUMB_CONCEPTS.map((c) => [c, { type: 'string', minLength: 1, maxLength: 41 }])), description: 'Own text per concept (1-40 characters, at most two lines).' },
        alts: { type: 'object', additionalProperties: false, properties: Object.fromEntries(THUMB_CONCEPTS.map((c) => [c, { type: 'integer', minimum: 0, maximum: RECOMMEND.maxAlt }])), description: 'Skip the n best frames of a concept ("another frame"). Default 0.' },
      }, ['project_id']),
      handler: async (a) => {
        const f = store.read(String(a.project_id));
        const r = await recommendThumbnails(root, f.project, thumbOptions({ texts: a.texts, alts: a.alts }));
        return { project_id: f.id, revision: f.revision, face_detector: r.detector, chosen: getThumbChoice(root, f.id), cards: r.cards.map((c) => ({ concept: c.concept, label: c.label, status: c.status, text: c.text, reason: c.reason, time_ms: c.timeMs, thumbnail_id: c.thumbnailId, image_url: c.imageUrl, path: c.thumbnailId ? resolveThumbnail(root, c.thumbnailId).path : null, face: c.face, signals: c.signals, warnings: c.warnings, alt: c.alt, ...(c.error ? { error: c.error } : {}) })) };
      },
    },
    {
      name: 'use_thumbnail', title: '썸네일 정하기', readOnly: false, destructive: false,
      description: 'Store a made thumbnail (thumbnail_id from recommend_thumbnails, thumbnail_candidates or make_thumbnail) as the chosen thumbnail of a saved project; the export dialog offers it and uploads it after the person confirms. Pass thumbnail_id null to clear. Never uploads anything itself.',
      inputSchema: obj({ project_id: projectId, thumbnail_id: { type: ['string', 'null'], maxLength: 64, description: 'Thumbnail id, or null to clear the choice.' } as JsonSchema, concept: { type: 'string', maxLength: 20, description: 'Optional concept label.' } }, ['project_id', 'thumbnail_id']),
      handler: (a) => {
        const id = String(a.project_id);
        if (a.thumbnail_id === null) { store.read(id); clearThumbChoice(root, id); return { project_id: id, chosen: null }; }
        return { project_id: id, chosen: setThumbChoice(root, id, { thumbnailId: a.thumbnail_id, ...(typeof a.concept === 'string' ? { concept: a.concept } : {}) }) };
      },
    },
  ];
}
