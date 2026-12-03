/** Face-aware placement of every motion graphic (callout, quote, chapter, lower-third, hook, title, cta and term cards).
 * Read-only. For each graphic it samples several CLEAN output-space frames across its WHOLE on-screen time (the speaker
 * moves: a handheld camera walks the face across the frame), finds the faces with the same local Apple Vision helper the
 * term-card check uses (detectFaces, thumbnail-face.ts; nothing leaves the Mac, no model download, no new dependency),
 * and scores every safe place of the kind:
 *   clear = on EVERY measured sample the graphic's box misses every protected head (face + hair/chin, + margin),
 *           misses the caption band while captions are on screen, and misses every other graphic on screen at the same time.
 * The current place is kept when clear; otherwise the clear place nearest to it is proposed. When no place is clear the
 * least-bad place is proposed together with a time shift inside the same clip (sampled again) or a shorter duration
 * (the longest clear run of samples), as `set_graphic` commands for apply_commands.
 * No detector = an error with a hint (the caller never gets a guess). Frames are cached per source/time in memory. */
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../../contracts/editor.ts';
import {
  CAPTION_BANDS, EXPLAINER_PLACES, GRAPHIC_PLACES, OUTPUT_SIZE, graphicLayout, graphicRect, sequenceGraphics,
  type EditorGraphic, type GraphicPlace, type ProjectMotion, type SequencedGraphic,
} from '../../../../contracts/editor-motion.ts';
import { chapterOrdinal, placedRect } from '../../../../contracts/editor-motion-fx.ts';
import { resolveEditorAsset } from './media.ts';
import { mediaTool } from './media-tools.ts';
import { cleanFrameFilters, headBox, PROTECT_MIN_CONF } from './term-face-check.ts';
import { detectFaces, faceTool, type FaceScan } from './thumbnail-face.ts';

export interface Rect { x: number; y: number; w: number; h: number }
/** A candidate: an explicit place, or 'default' = the kind's v1 position (place absent). */
export type PlaceChoice = GraphicPlace | 'default';
/** Extra margin around each protected head (fraction of the frame), for motion between samples. */
export const FACE_MARGIN = 0.03;
/** Samples per graphic: about one per 700 ms, 3..6; the shift search adds up to SHIFT_STEPS x that many on each side (a shift of up to twice the duration). */
export const MIN_SAMPLES = 3, MAX_SAMPLES = 6, SHIFT_STEPS = 2, MAX_FRAMES = 640;
/** A shorter duration is only proposed when at least this long (review_edit's graphic_too_short limit). */
export const MIN_SHORT_MS = 1500;
const SAMPLE_WIDTH = 960;

export const area = (r: Rect) => Math.max(0, r.w) * Math.max(0, r.h);
export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, x1 - x), h: Math.max(0, y1 - y) };
}
/** Normalised head box -> output px, grown by `margin` (fraction of each dimension of the frame), clipped to the frame. */
export function protectedPx(head: Rect, W: number, H: number, margin = FACE_MARGIN): Rect {
  // Rounded outwards to whole pixels, so the protected area never shrinks.
  const x0 = Math.max(0, Math.floor((head.x - margin) * W + 1e-9)), y0 = Math.max(0, Math.floor((head.y - margin) * H + 1e-9)), x1 = Math.min(W, Math.ceil((head.x + head.w + margin) * W - 1e-9)), y1 = Math.min(H, Math.ceil((head.y + head.h + margin) * H - 1e-9));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}
/** Share (0..1) of the protected head area the graphic box covers; the largest over all heads. */
export function faceCover(box: Rect, heads: readonly Rect[]): number {
  return heads.reduce((m, h) => (area(h) ? Math.max(m, area(intersect(box, h)) / area(h)) : m), 0);
}

/** One sample of one graphic: sequence time and the protected heads (output px); `heads: null` = no frame could be measured. */
export interface Sample { t: number; heads: Rect[] | null }
export interface Candidate { place: PlaceChoice; rect: Rect }
export interface Obstacles {
  /** Caption band in output px while captions are on screen, by sample time; null = no caption then. */
  captionAt: (t: number) => Rect | null;
  /** Boxes of the other graphics on screen at time t. */
  othersAt: (t: number) => Rect[];
}
export interface SampleVerdict { t: number; measured: boolean; faceCover: number; caption: boolean; graphic: boolean; clear: boolean }
export function judge(c: Candidate, samples: readonly Sample[], o: Obstacles): SampleVerdict[] {
  return samples.map((s) => {
    const cap = o.captionAt(s.t), caption = !!cap && area(intersect(c.rect, cap)) > 0;
    const graphic = o.othersAt(s.t).some((r) => area(intersect(c.rect, r)) > 0);
    const cover = s.heads ? faceCover(c.rect, s.heads) : 0, touches = !!s.heads && s.heads.some((h) => area(intersect(c.rect, h)) > 0);
    return { t: s.t, measured: !!s.heads, faceCover: Math.round(cover * 1000) / 1000, caption, graphic, clear: !!s.heads && !touches && !caption && !graphic };
  });
}
export interface Score { place: PlaceChoice; clearAll: boolean; clearShare: number; maxCover: number; meanCover: number; blockedBy: string[] }
export function score(c: Candidate, v: readonly SampleVerdict[]): Score {
  const m = v.filter((x) => x.measured), n = Math.max(1, m.length);
  const blocked = new Set<string>();
  for (const x of m) { if (x.faceCover > 0 || !x.clear && !x.caption && !x.graphic) blocked.add('face'); if (x.caption) blocked.add('captions'); if (x.graphic) blocked.add('graphic'); }
  return { place: c.place, clearAll: m.length > 0 && m.every((x) => x.clear), clearShare: m.filter((x) => x.clear).length / n, maxCover: Math.max(0, ...m.map((x) => x.faceCover)),
    meanCover: Math.round((m.reduce((s, x) => s + x.faceCover, 0) / n) * 1000) / 1000, blockedBy: [...blocked] };
}
const centre = (r: Rect) => [r.x + r.w / 2, r.y + r.h / 2] as const;
/** Choice among scored candidates: current place when clear; else the clear one nearest to the current box; else least bad
 * (most clear samples, then least face cover, then nearest). Deterministic: ties go to catalogue order. */
export function choose(current: Candidate, cands: readonly Candidate[], scores: readonly Score[]): { pick: Candidate; score: Score; clear: boolean } {
  const [cx, cy] = centre(current.rect), dist = (c: Candidate) => { const [x, y] = centre(c.rect); return Math.hypot(x - cx, y - cy); };
  const idx = cands.map((_, i) => i), cur = cands.findIndex((c) => c.place === current.place);
  if (cur >= 0 && scores[cur]!.clearAll) return { pick: cands[cur]!, score: scores[cur]!, clear: true };
  const clear = idx.filter((i) => scores[i]!.clearAll);
  if (clear.length) { const i = clear.reduce((a, b) => (dist(cands[b]!) < dist(cands[a]!) ? b : a)); return { pick: cands[i]!, score: scores[i]!, clear: true }; }
  const better = (a: number, b: number) => {
    const A = scores[a]!, B = scores[b]!;
    if (B.clearShare !== A.clearShare) return B.clearShare > A.clearShare ? b : a;
    if (B.maxCover !== A.maxCover) return B.maxCover < A.maxCover ? b : a;
    if (B.meanCover !== A.meanCover) return B.meanCover < A.meanCover ? b : a;
    return dist(cands[b]!) < dist(cands[a]!) ? b : a;
  };
  const i = idx.reduce(better);
  return { pick: cands[i]!, score: scores[i]!, clear: false };
}
/** Longest run of consecutive clear samples (as indices), first one wins on ties. */
export function longestRun(v: readonly SampleVerdict[]): [number, number] | null {
  let best: [number, number] | null = null, start = -1;
  for (let i = 0; i <= v.length; i++) {
    if (i < v.length && v[i]!.clear) { if (start < 0) start = i; continue; }
    if (start >= 0 && (!best || i - 1 - start > best[1] - best[0])) best = [start, i - 1];
    start = -1;
  }
  return best;
}
/** Evenly spread sample times inside [a, b): n samples at the centres of n equal parts. */
export function sampleTimes(a: number, b: number): number[] {
  const d = b - a, n = Math.max(MIN_SAMPLES, Math.min(MAX_SAMPLES, Math.round(d / 700)));
  return Array.from({ length: n }, (_, i) => Math.round(a + (d * (i + 0.5)) / n));
}

/** Candidates of a graphic: the current place first, then 'default' (non-term), then the kind's catalogue. Full-frame term explainers have none. */
export function candidatesFor(g: EditorGraphic, aspect: EditorProject['aspect'], motion?: ProjectMotion, frames = 90, ordinal = 1): { current: Candidate; all: Candidate[] } {
  const rectAt = (place: PlaceChoice) => { const at = { ...g, ...(place === 'default' ? { place: undefined } : { place }) }; return motion ? placedRect(at, { aspect, motion }, frames, ordinal) : graphicRect(graphicLayout(at, aspect)); };
  const now: PlaceChoice = g.place ?? (g.kind === 'term' ? 'left' : 'default');
  const list: PlaceChoice[] = g.kind === 'term' ? [...EXPLAINER_PLACES] : ['default', ...GRAPHIC_PLACES];
  const uniq = [...new Set<PlaceChoice>([now, ...list])];
  const all = uniq.map((place) => ({ place, rect: rectAt(place) }));
  return { current: all[0]!, all };
}

// ------------------------------------------------------------------------------------------------ measurement
export interface PlacementDeps {
  extractFrame?: (a: { path: string; sourceMs: number; clip: EditorProject['clips'][number]; aspect: EditorProject['aspect']; dir: string; name: string }) => Promise<string | null>;
  detect?: (root: string, files: readonly string[]) => Promise<Map<string, FaceScan> | null>;
  resolveAsset?: (root: string, assetId: string) => { path: string };
  statSource?: (path: string) => Promise<string | null>;
}
const FRAME_FACES = new Map<string, FaceScan>(), FRAME_FACES_MAX = 2048;
export const clearPlacementCache = () => { FRAME_FACES.clear(); RESULT_CACHE.clear(); };
const keep = (k: string, v: FaceScan) => { FRAME_FACES.delete(k); FRAME_FACES.set(k, v); while (FRAME_FACES.size > FRAME_FACES_MAX) FRAME_FACES.delete(FRAME_FACES.keys().next().value!); };
const realExtract: NonNullable<PlacementDeps['extractFrame']> = async ({ path, sourceMs, clip, aspect, dir, name }) => {
  const out = join(dir, name);
  try {
    await mediaTool('ffmpeg', ['-v', 'error', '-y', '-threads', '1', '-filter_threads', '1', '-ss', (sourceMs / 1000).toFixed(3), '-i', path, '-frames:v', '1', '-vf', cleanFrameFilters(clip, aspect).join(','), out], { timeoutMs: 30_000 });
    return out;
  } catch { return null; }
};
const realStat: NonNullable<PlacementDeps['statSource']> = async (path) => { try { const s = await stat(path); return `${path}|${s.size}|${s.mtimeMs}|${s.ino}`; } catch { return null; } };
export const detectorMissing = () => new HttpError(503, 'face_detector_unavailable',
  'the local face detector is not available on this Mac (it needs macOS with swiftc from the Xcode Command Line Tools: xcode-select --install). Nothing was guessed; place graphics by hand with set_graphic, or install the tools and call again');

/** Measures protected heads (output px) at sequence times; one detector call for all frames. Returns null when there is no detector. */
async function measure(root: string, project: EditorProject, times: readonly number[], deps: PlacementDeps): Promise<{ heads: Map<number, Rect[] | null>; hits: number; misses: number } | null> {
  const [W, H] = OUTPUT_SIZE[project.aspect];
  const extract = deps.extractFrame ?? realExtract, detect = deps.detect ?? detectFaces, statSource = deps.statSource ?? realStat;
  const resolve = deps.resolveAsset ?? ((r: string, id: string) => resolveEditorAsset(r, id));
  const spans: { clip: EditorProject['clips'][number]; from: number; to: number }[] = [];
  let at = 0; for (const c of project.clips) { spans.push({ clip: c, from: at, to: at + c.outMs - c.inMs }); at += c.outMs - c.inMs; }
  const out = new Map<number, Rect[] | null>(), scanOf = new Map<number, FaceScan>(), pending = new Map<string, { t: number; key: string | null }>();
  let hits = 0, misses = 0;
  // Refuse up front when there is no detector, so "no frame" or "all cached" is never mistaken for "no face".
  if (!deps.detect && !(await faceTool(root))) return null;
  const dir = await mkdtemp(join(tmpdir(), 'graphic-place-'));
  try {
    const ids = new Map<string, string | null>();
    for (const [n, t] of [...new Set(times)].slice(0, MAX_FRAMES).entries()) {
      const span = spans.find((s) => t >= s.from && t < s.to);
      if (!span) { out.set(t, null); continue; }
      let path: string | null = null; try { path = resolve(root, span.clip.assetId).path; } catch { path = null; }
      if (!path) { out.set(t, null); continue; }
      if (!ids.has(path)) ids.set(path, await statSource(path));
      const id = ids.get(path), sourceMs = span.clip.inMs + (t - span.from);
      const key = id ? createHash('sha256').update(JSON.stringify([1, id, project.aspect, span.clip.framing ?? null, sourceMs, SAMPLE_WIDTH])).digest('hex') : null;
      const known = key ? FRAME_FACES.get(key) : undefined;
      if (known) { hits++; scanOf.set(t, known); continue; }
      misses++;
      const file = await extract({ path, sourceMs, clip: span.clip, aspect: project.aspect, dir, name: `f${n}.png` });
      if (file) pending.set(file, { t, key }); else out.set(t, null);
    }
    if (pending.size) {
      const scans = await detect(root, [...pending.keys()]);
      if (!scans) return null;
      for (const [file, { t, key }] of pending) { const s = scans.get(file); if (s) { scanOf.set(t, s); if (key) keep(key, s); } else out.set(t, null); }
    }
    for (const [t, s] of scanOf) out.set(t, s.faces.filter((f) => f.conf >= PROTECT_MIN_CONF).map((f) => protectedPx(headBox(f), W, H)));
  } finally { await rm(dir, { recursive: true, force: true }); }
  return { heads: out, hits, misses };
}

// ------------------------------------------------------------------------------------------------ planner
export type PlacementStatus = 'ok' | 'moved' | 'no_clear_place' | 'unmeasured';
export interface PlacementShift { start_ms: number; end_ms: number; place: PlaceChoice }
export interface GraphicPlacement {
  id: string; kind: EditorGraphic['kind']; text: string; start_ms: number; end_ms: number;
  status: PlacementStatus; reason: string;
  current_place: PlaceChoice; best_place: PlaceChoice; clear: boolean;
  /** Face cover of the current place: largest and mean share of a protected head it covers over the samples; frames = samples where it touches a head. */
  current_overlap: { max: number; mean: number; frames: number; captions: boolean; graphics: boolean };
  samples: number; measured: number; frames_with_faces: number;
  /** Only when no place is clear: options, the recommended one first. */
  shift?: PlacementShift; shorten?: PlacementShift;
  commands: Record<string, unknown>[];
  /** Every candidate's score (place, clear share, max cover). */
  scores: { place: PlaceChoice; clear_share: number; max_cover: number }[];
}
export interface PlacementResult { graphics: GraphicPlacement[]; commands: Record<string, unknown>[]; cache: { hits: number; misses: number }; note: string }

const setPlace = (id: string, from: PlaceChoice, to: PlaceChoice): Record<string, unknown>[] =>
  from === to ? [] : to === 'default' ? [{ op: 'set_graphic', graphic_id: id, clear: ['place'] }] : [{ op: 'set_graphic', graphic_id: id, place: to }];

/** Plans places for the graphics of `project` (all, or `ids`). Throws HttpError 503 face_detector_unavailable when there is no detector. */
export async function planGraphicPlacement(root: string, project: EditorProject, opts: { ids?: readonly string[] } = {}, deps: PlacementDeps = {}): Promise<PlacementResult> {
  const [W, H] = OUTPUT_SIZE[project.aspect];
  const seq = sequenceGraphics(project).filter((g) => !(g.kind === 'term' && g.display === 'full'));
  const want = opts.ids ? new Set(opts.ids) : null;
  const targets = seq.filter((g) => !want || want.has(g.id));
  if (!targets.length) return { graphics: [], commands: [], cache: { hits: 0, misses: 0 }, note: 'no graphic to place (full-frame explainers are not placed)' };
  // Clip spans (sequence) and captions in sequence time.
  const spans = new Map<string, { from: number; to: number }>(); let at = 0;
  for (const c of project.clips) { spans.set(c.id, { from: at, to: at + c.outMs - c.inMs }); at += c.outMs - c.inMs; }
  const caps = project.captions.flatMap((c) => {
    const clip = project.clips.find((x) => x.id === c.clipId), s = spans.get(c.clipId); if (!clip || !s) return [];
    const a = Math.max(c.startMs, clip.inMs), b = Math.min(c.endMs, clip.outMs); return a < b ? [[s.from + a - clip.inMs, s.from + b - clip.inMs] as const] : [];
  });
  const band = CAPTION_BANDS[project.captionStyle?.position ?? 'bottom'], bandRect: Rect = { x: 0, y: band[0] * H, w: W, h: (band[1] - band[0]) * H };
  const captionAt = (t: number) => (caps.some(([a, b]) => t >= a && t < b) ? bandRect : null);
  // Boxes of every graphic at its current place; replaced by the decision once a graphic is decided (time order).
  const boxOf = new Map<string, Rect>(seq.map((g) => [g.id, candidatesFor(g, project.aspect, project.motion, g.endFrame - g.startFrame, chapterOrdinal(seq, g.id)).current.rect]));
  const othersAt = (self: string) => (t: number) => seq.filter((g) => g.id !== self && t >= g.seqStartMs && t < g.seqEndMs).map((g) => boxOf.get(g.id)!);

  // Phase 1: samples across each graphic's whole time.
  const timesOf = new Map(targets.map((g) => [g.id, sampleTimes(g.seqStartMs, g.seqEndMs)]));
  const m1 = await measure(root, project, [...timesOf.values()].flat(), deps);
  if (!m1) throw detectorMissing();
  let hits = m1.hits, misses = m1.misses;
  const heads = m1.heads;
  const verdicts = (g: SequencedGraphic, times: readonly number[]) => {
    const { current, all } = candidatesFor(g, project.aspect, project.motion, g.endFrame - g.startFrame, chapterOrdinal(seq, g.id)), samples = times.map((t) => ({ t, heads: heads.get(t) ?? null }));
    const o = { captionAt, othersAt: othersAt(g.id) };
    const v = all.map((c) => judge(c, samples, o));
    return { current, all, samples, v, scores: all.map((c, i) => score(c, v[i]!)) };
  };
  // Phase 2 needs to know which graphics fail; decide in time order so later graphics see earlier decisions.
  const out: GraphicPlacement[] = [];
  const failing: SequencedGraphic[] = [];
  const first = new Map<string, ReturnType<typeof verdicts>>();
  for (const g of targets) {
    const r = verdicts(g, timesOf.get(g.id)!);
    first.set(g.id, r);
    const c = choose(r.current, r.all, r.scores);
    if (!c.clear && r.samples.some((s) => s.heads)) failing.push(g);
    else boxOf.set(g.id, c.pick.rect);
  }
  // Phase 2: for graphics with no clear place, sample the same spacing up to n steps before and after inside the same clip.
  const stepOf = (g: SequencedGraphic) => Math.max(100, Math.round((g.seqEndMs - g.seqStartMs) / timesOf.get(g.id)!.length));
  const ext = new Map<string, number[]>();
  for (const g of failing) {
    const times = timesOf.get(g.id)!, step = stepOf(g), span = spans.get(g.clipId)!;
    const before = Array.from({ length: SHIFT_STEPS * times.length }, (_, i) => times[0]! - step * (i + 1)).filter((t) => t >= span.from).reverse();
    const after = Array.from({ length: SHIFT_STEPS * times.length }, (_, i) => times.at(-1)! + step * (i + 1)).filter((t) => t < span.to);
    ext.set(g.id, [...before, ...times, ...after]);
  }
  if (failing.length) {
    const m2 = await measure(root, project, [...ext.values()].flat().filter((t) => !heads.has(t)), deps);
    if (!m2) throw detectorMissing();
    hits += m2.hits; misses += m2.misses;
    for (const [t, h] of m2.heads) heads.set(t, h);
  }

  for (const g of targets) {
    const r = first.get(g.id)!, measured = r.samples.filter((s) => s.heads).length, withFaces = r.samples.filter((s) => s.heads?.length).length;
    const ci = r.all.findIndex((c) => c.place === r.current.place), cv = r.v[ci]!;
    const base = {
      id: g.id, kind: g.kind, text: g.text, start_ms: g.seqStartMs, end_ms: g.seqEndMs, current_place: r.current.place,
      current_overlap: { max: r.scores[ci]!.maxCover, mean: r.scores[ci]!.meanCover, frames: cv.filter((x) => x.faceCover > 0).length, captions: cv.some((x) => x.caption), graphics: cv.some((x) => x.graphic) },
      samples: r.samples.length, measured, frames_with_faces: withFaces, scores: r.scores.map((s) => ({ place: s.place, clear_share: Math.round(s.clearShare * 100) / 100, max_cover: s.maxCover })),
    };
    if (!measured) { out.push({ ...base, status: 'unmeasured', reason: 'no clean frame could be made for this graphic (source missing or unreadable); its place is unchanged and NOT checked', best_place: r.current.place, clear: false, commands: [] }); continue; }
    // Re-judge against the final boxes of the graphics decided before (time order).
    const again = verdicts(g, timesOf.get(g.id)!), c = choose(again.current, again.all, again.scores);
    const seen = `${withFaces} of ${measured} measured frame(s) had a face`;
    if (c.clear) {
      boxOf.set(g.id, c.pick.rect);
      const moved = c.pick.place !== r.current.place;
      out.push({ ...base, status: moved ? 'moved' : 'ok', best_place: c.pick.place, clear: true, commands: setPlace(g.id, r.current.place, c.pick.place),
        reason: moved ? `current place covers ${again.scores[ci]!.blockedBy.join(', ') || 'something'} on some samples; ${c.pick.place} is clear on all ${measured} samples (${seen})` : withFaces ? `clear of faces, captions and other graphics on all ${measured} samples (${seen})` : `no face was detected on any of the ${measured} samples (no one on screen, or a detector miss); clear of captions and other graphics` });
      continue;
    }
    // No clear place over the whole time. Least bad place, then try a shift of the same length inside the clip, then a shorter run.
    const times = ext.get(g.id) ?? timesOf.get(g.id)!, n = timesOf.get(g.id)!.length, i0 = times.indexOf(timesOf.get(g.id)![0]!);
    const step = stepOf(g), dur = g.seqEndMs - g.seqStartMs, span = spans.get(g.clipId)!;
    const samplesAll = times.map((t) => ({ t, heads: heads.get(t) ?? null }));
    const sameKind = seq.filter((x) => x.id !== g.id && x.kind === g.kind);
    let shift: PlacementShift | undefined;
    const offsets = Array.from({ length: times.length - n + 1 }, (_, k) => k - i0).sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
    for (const k of offsets) {
      if (k === 0) continue;
      const start = g.seqStartMs + k * step, end = start + dur;
      if (start < span.from || end > span.to || sameKind.some((x) => start < x.seqEndMs && x.seqStartMs < end)) continue;
      const win = samplesAll.slice(i0 + k, i0 + k + n), o = { captionAt, othersAt: (t: number) => seq.filter((x) => x.id !== g.id && t >= x.seqStartMs && t < x.seqEndMs).map((x) => boxOf.get(x.id)!) };
      if (win.some((s) => !s.heads)) continue;
      const pick = again.all.find((cand) => judge(cand, win, o).every((x) => x.clear));
      if (pick) { shift = { start_ms: start, end_ms: end, place: pick.place }; break; }
    }
    let shorten: PlacementShift | undefined;
    for (const cand of [c.pick, ...again.all.filter((x) => x !== c.pick)]) {
      const run = longestRun(judge(cand, again.samples, { captionAt, othersAt: othersAt(g.id) }));
      if (!run) continue;
      const a = Math.max(g.seqStartMs, again.samples[run[0]]!.t - Math.floor(step / 2)), b = Math.min(g.seqEndMs, again.samples[run[1]]!.t + Math.ceil(step / 2));
      if (b - a >= MIN_SHORT_MS && (!shorten || b - a > shorten.end_ms - shorten.start_ms)) shorten = { start_ms: a, end_ms: b, place: cand.place };
    }
    const rec = shift ?? shorten;
    const commands = rec ? [{ op: 'set_graphic', graphic_id: g.id, start_ms: rec.start_ms, end_ms: rec.end_ms, ...(rec.place === 'default' ? (r.current.place === 'default' ? {} : { clear: ['place'] }) : rec.place === r.current.place ? {} : { place: rec.place }) }]
      : setPlace(g.id, r.current.place, c.pick.place);
    boxOf.set(g.id, (rec ? again.all.find((x) => x.place === rec.place)! : c.pick).rect);
    out.push({ ...base, status: 'no_clear_place', best_place: c.pick.place, clear: false, commands, ...(shift ? { shift } : {}), ...(shorten ? { shorten } : {}),
      reason: `no place is clear of the measured face(s), the captions and the other graphics over the whole time (${seen}); least bad is ${c.pick.place} (clear on ${Math.round(c.score.clearShare * measured)} of ${measured} samples, covers at most ${Math.round(c.score.maxCover * 100)}% of a face)` +
        (shift ? `; recommended: move it to ${shift.start_ms}-${shift.end_ms} ms at ${shift.place}, where it is clear` : shorten ? `; recommended: shorten it to ${shorten.start_ms}-${shorten.end_ms} ms at ${shorten.place}, the longest clear stretch` : '; no clear shift or stretch of at least 1.5 s was found inside the clip: consider deleting it or moving it to another moment') });
  }
  out.sort((a, b) => a.start_ms - b.start_ms || a.id.localeCompare(b.id));
  return { graphics: out, commands: out.flatMap((g) => g.commands), cache: { hits, misses },
    note: `sampled ${MIN_SAMPLES}-${MAX_SAMPLES} clean frames across each graphic's time (Apple Vision, local); clear = on every sample the box misses every face (+${Math.round(FACE_MARGIN * 100)}% margin), the caption band while captions show, and every other graphic on screen. Samples are not continuous: a fast move between samples can still clip a face.` };
}

// ------------------------------------------------------------------------------------------------ review cache
/** Per project revision: the review reuses one measurement as long as the project does not change. */
const RESULT_CACHE = new Map<string, Promise<PlacementResult | null>>();
export function placementForReview(root: string, file: { id: string; revision: number; project: EditorProject }, deps: PlacementDeps = {}): Promise<PlacementResult | null> {
  const key = `${file.id}|${file.revision}|${createHash('sha256').update(JSON.stringify([file.project.aspect, file.project.clips, file.project.graphics ?? [], file.project.captions.length, file.project.captionStyle?.position ?? null, file.project.motion ?? null])).digest('hex')}`;
  if (!RESULT_CACHE.has(key)) {
    RESULT_CACHE.set(key, planGraphicPlacement(root, file.project, {}, deps).catch((e) => { RESULT_CACHE.delete(key); if (e instanceof HttpError && e.code === 'face_detector_unavailable') return null; throw e; }));
    while (RESULT_CACHE.size > 64) RESULT_CACHE.delete(RESULT_CACHE.keys().next().value!);
  }
  return RESULT_CACHE.get(key)!;
}
