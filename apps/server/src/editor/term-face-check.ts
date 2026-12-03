/** Face-aware refinement of planned glossary cards (see term-face-check.md).
 * planExplainers() assumes a typical, centred speaker. This step measures instead: for each planned `term` add_graphic it grabs
 * three CLEAN frames (no graphics, no captions) in OUTPUT coordinates, i.e. the same fit + pad + static framing the exporter uses
 * (clipPictureFilters' scale/pad and contracts framingFilters), runs the local Apple Vision helper (detectFaces, thumbnail-face.ts) and
 * keeps the card off every protected head (several faces, all three samples) and off the caption lane. The planned place is tried first, then
 * the alternatives. No safe place = a full-frame explainer (below). When nothing could be measured (no detector, no frame, no face found) the
 * planned place stays, and `checks` says `unknown`: that is "not certified safe", never "safe".
 * Clean-space: on the same frames it measures edge density (ffmpeg edgedetect, dilated 3x so a cell counts pixels NEAR an edge, area-averaged to a 48-column grid) under every candidate place and,
 * among the places that clear heads and captions, prefers the calmest. When NO place clears, the card becomes a full-frame explainer (display 'full')
 * instead of being dropped. Per-frame measurements (faces + edge grid) are cached in memory by source stat, framing, aspect and time, so a second
 * plan of the same source does not decode again (`cache.hits`).
 * Local only: ffmpeg with one thread, at most 8 cards / 24 frames, temporary PNGs that are deleted before returning. */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { framingFilters } from '../../../../contracts/editor-framing.ts';
import {
  CAPTION_BANDS, EXPLAINER_PLACES, OUTPUT_SIZE, cardOverlaps, defaultSubject, termLayout, validExplainerIcon, validExplainerPlace, validGraphicStyle,
  type EditorGraphicStyle, type ExplainerPlace,
} from '../../../../contracts/editor-motion.ts';
import { resolveEditorAsset } from './media.ts';
import { mediaTool } from './media-tools.ts';
import { detectFaces, type FaceBox, type FaceScan } from './thumbnail-face.ts';
import type { AddTermCommand } from './glossary-cards.ts';

export const MAX_CHECKED_CARDS = 8, SAMPLES_PER_CARD = 3, MAX_FRAMES = MAX_CHECKED_CARDS * SAMPLES_PER_CARD;
/** Fractions of a card's time at which clean frames are taken (after the intro ramp, before the outro). */
export const SAMPLE_AT = [0.25, 0.5, 0.75] as const;
/** Faces below this score are ignored; anything above is protected, because covering a real face is the costly mistake. */
export const PROTECT_MIN_CONF = 0.3;
const HEAD_MOTION_MARGIN = 0.02, SAMPLE_WIDTH = 960;

/** certified = planned place clear and EVERY sampled frame (3/3) had a detection; partial = planned place kept on partial evidence, NOT certified;
 * moved = place replaced (also on partial evidence); skipped = nothing clear; unknown = nothing measured; unchecked = beyond the 8-card limit. */
/** full = no place clears the measured heads and caption lane, so the card became a full-frame explainer (display 'full'). */
export type TermCheckStatus = 'certified' | 'partial' | 'moved' | 'full' | 'unknown' | 'skipped' | 'unchecked';
export interface TermCheck {
  /** Index in the input commands. */
  index: number; term: string; status: TermCheckStatus; reason: string;
  /** Place of the input command and of the output command (absent when skipped). */
  from: ExplainerPlace; to?: ExplainerPlace;
  /** Faces seen over all samples; frames = clean frames that could be made and measured (of SAMPLES_PER_CARD); framesWithFaces = how many of those had a detection. */
  faces: number; frames: number; framesWithFaces: number;
  /** full = 3/3 frames with detections; partial = fewer; none = nothing measured. Only `full` can be certified. */
  coverage: 'full' | 'partial' | 'none';
  /** Mean edge density (0..1) under each place that cleared heads and captions, averaged over the measured frames; absent = not measured. */
  busy?: Partial<Record<ExplainerPlace, number>>;
}
export interface TermSkip { index: number; term: string; reason: 'no_safe_position'; detail: string; start_ms: number }
export interface RefineResult { commands: AddTermCommand[]; skipped: TermSkip[]; checks: TermCheck[]; cache?: { hits: number; misses: number } }
/** Edge-density grid of one clean frame: `w` x `h` cells, each 0..1 (share of edge pixels). */
export interface EdgeGrid { w: number; h: number; data: Uint8Array }
export const EDGE_GRID_W = 48;
/** Mean edge density (0..1) of the grid cells under a card rectangle in output px. */
export function busyness(g: EdgeGrid, rect: { x: number; y: number; w: number; h: number }, W: number, H: number): number {
  const x0 = Math.max(0, Math.floor((rect.x / W) * g.w)), x1 = Math.min(g.w, Math.ceil(((rect.x + rect.w) / W) * g.w));
  const y0 = Math.max(0, Math.floor((rect.y / H) * g.h)), y1 = Math.min(g.h, Math.ceil(((rect.y + rect.h) / H) * g.h));
  let n = 0, sum = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += g.data[y * g.w + x]!; n++; }
  return n ? sum / n / 255 : 0;
}
interface FrameMeasure { scan?: FaceScan; edges?: EdgeGrid | null }
/** Bounded in-memory cache of per-frame measurements (process lifetime). */
const FRAME_CACHE = new Map<string, FrameMeasure>(), FRAME_CACHE_MAX = 512;
export const clearFrameCache = () => FRAME_CACHE.clear();
const remember = (k: string, m: FrameMeasure) => { FRAME_CACHE.delete(k); FRAME_CACHE.set(k, m); while (FRAME_CACHE.size > FRAME_CACHE_MAX) FRAME_CACHE.delete(FRAME_CACHE.keys().next().value!); };
/** Injected by tests; the defaults are the real local tools. */
export interface FaceCheckDeps {
  /** Clean display-space frame of `assetId` at ORIGINAL media time `sourceMs`, as a PNG path inside `dir`; null when it cannot be made. */
  extractFrame?: (a: { path: string; sourceMs: number; clip: EditorProject['clips'][number]; aspect: EditorProject['aspect']; dir: string; name: string }) => Promise<string | null>;
  detect?: (root: string, files: readonly string[]) => Promise<Map<string, FaceScan> | null>;
  resolveAsset?: (root: string, assetId: string) => { path: string };
  /** Edge grid of a clean frame PNG; null = could not measure. */
  measureEdges?: (file: string, aspect: EditorProject['aspect'], dir: string) => Promise<EdgeGrid | null>;
  /** Source identity for the cache; null = do not cache. */
  statSource?: (path: string) => Promise<string | null>;
}
const realEdges: NonNullable<FaceCheckDeps['measureEdges']> = async (file, aspect) => {
  const [W, H] = OUTPUT_SIZE[aspect], w = EDGE_GRID_W, h = Math.max(1, Math.round((EDGE_GRID_W * H) / W)), out = `${file}.gray`;
  try {
    await mediaTool('ffmpeg', ['-v', 'error', '-y', '-threads', '1', '-filter_threads', '1', '-i', file, '-frames:v', '1',
      '-vf', `format=gray,edgedetect=low=0.08:high=0.2,dilation,dilation,dilation,scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', out], { timeoutMs: 30_000 });
    const data = new Uint8Array(await readFile(out));
    return data.length === w * h ? { w, h, data } : null;
  } catch { return null; }
};
const realStat: NonNullable<FaceCheckDeps['statSource']> = async (path) => { try { const s = await stat(path); return `${path}|${s.size}|${s.mtimeMs}|${s.ino}`; } catch { return null; } };

/** Vision's face box (normalised) -> the head to protect (hair above, ears and chin below), normalised, same proportions as thumbnails' protectedHead. */
export function headBox(f: Pick<FaceBox, 'x' | 'y' | 'w' | 'h' | 'yaw'>) {
  const turn = f.yaw === undefined ? 0 : Math.min(1, Math.abs(f.yaw) / 0.7), base = f.yaw === undefined ? 0.4 : 0.15;
  const left = base + (f.yaw !== undefined && f.yaw > 0 ? 0.45 * turn : 0), right = base + (f.yaw !== undefined && f.yaw < 0 ? 0.45 * turn : 0);
  const x0 = Math.max(0, f.x - left * f.w), x1 = Math.min(1, f.x + (1 + right) * f.w), y0 = Math.max(0, f.y - 0.4 * f.h), y1 = Math.min(1, f.y + 1.1 * f.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
/** The planned place first, then its mirror, then the rest in catalogue order. */
export function placeOrder(first: ExplainerPlace): ExplainerPlace[] {
  const mirror = (p: ExplainerPlace): ExplainerPlace => {
    if (p.endsWith('left')) return p.replace('left', 'right') as ExplainerPlace;
    if (p.endsWith('right')) return p.replace('right', 'left') as ExplainerPlace;
    return p;
  };
  return [...new Set<ExplainerPlace>([first, mirror(first), ...EXPLAINER_PLACES])];
}
/** The filter chain that makes a CLEAN output-space frame: fit, pad, static framing. Same pieces the exporter runs before any graphic. */
export function cleanFrameFilters(clip: EditorProject['clips'][number], aspect: EditorProject['aspect']): string[] {
  const [w, h] = OUTPUT_SIZE[aspect];
  return [`scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`, 'setsar=1',
    ...framingFilters(clip, aspect), `scale=${SAMPLE_WIDTH}:-2`];
}
const realExtract: NonNullable<FaceCheckDeps['extractFrame']> = async ({ path, sourceMs, clip, aspect, dir, name }) => {
  const out = join(dir, name);
  try {
    await mediaTool('ffmpeg', ['-v', 'error', '-y', '-threads', '1', '-filter_threads', '1', '-ss', (sourceMs / 1000).toFixed(3), '-i', path, '-frames:v', '1',
      '-vf', cleanFrameFilters(clip, aspect).join(','), out], { timeoutMs: 30_000 });
    return out;
  } catch { return null; }
};

/** Identity of one refinement: everything the frames and the decision depend on (clips with framing, aspect, caption lane, the planned commands).
 * Equal keys = the same measurement question, so a preview's answer can be reused on save instead of sampling again. */
export function termPlanKey(project: EditorProject, commands: readonly AddTermCommand[]): string {
  return createHash('sha256').update(JSON.stringify([project.aspect, project.captionStyle?.position ?? 'bottom', project.clips.map((c) => [c.id, c.assetId, c.inMs, c.outMs, c.framing ?? null]), commands.filter(isTerm)])).digest('hex');
}
/** A refinement that could not run at all (the helper threw): every card keeps its planned place and is explicitly unknown. */
export function unmeasured(commands: readonly AddTermCommand[], reason: string): RefineResult {
  const checks = commands.flatMap((c, index): TermCheck[] => (isTerm(c) ? [{ index, term: c.text, status: 'unknown', reason, from: validExplainerPlace(c.place) ? c.place : 'left', faces: 0, frames: 0, framesWithFaces: 0, coverage: 'none' }] : []));
  return { commands: [...commands], skipped: [], checks };
}
const isTerm = (c: unknown): c is AddTermCommand => typeof c === 'object' && c !== null && (c as { op?: unknown }).op === 'add_graphic' && (c as { kind?: unknown }).kind === 'term';

export async function refineTermCommands(root: string, project: EditorProject, commands: readonly AddTermCommand[], deps: FaceCheckDeps = {}): Promise<RefineResult> {
  const measureEdges = deps.measureEdges ?? realEdges, statSource = deps.statSource ?? realStat;
  let hits = 0, misses = 0;
  const extract = deps.extractFrame ?? realExtract, detect = deps.detect ?? detectFaces, resolve = deps.resolveAsset ?? ((r: string, id: string) => resolveEditorAsset(r, id));
  const [W, H] = OUTPUT_SIZE[project.aspect], band = CAPTION_BANDS[project.captionStyle?.position ?? 'bottom'];
  const spans: { clip: EditorProject['clips'][number]; from: number; to: number }[] = [];
  let at = 0; for (const c of project.clips) { spans.push({ clip: c, from: at, to: at + c.outMs - c.inMs }); at += c.outMs - c.inMs; }
  const out: AddTermCommand[] = [...commands], checks: TermCheck[] = [], skipped: TermSkip[] = [];
  const placeOf = (c: AddTermCommand): ExplainerPlace => (validExplainerPlace(c.place) ? c.place : 'left');
  const termIdx = commands.flatMap((c, i) => (isTerm(c) ? [i] : []));
  const note = (i: number, status: TermCheckStatus, reason: string, extra: Partial<TermCheck> = {}) =>
    checks.push({ index: i, term: commands[i]!.text, status, reason, from: placeOf(commands[i]!), faces: 0, frames: 0, framesWithFaces: 0, coverage: 'none', ...extra });

  // 1. Frames: three clean frames per card, at most 8 cards (24 frames); the rest are left unchecked.
  const toCheck = termIdx.slice(0, MAX_CHECKED_CARDS);
  for (const i of termIdx.slice(MAX_CHECKED_CARDS)) note(i, 'unchecked', `only the first ${MAX_CHECKED_CARDS} cards are measured; this one keeps its planned place and is not certified safe`);
  const dir = await mkdtemp(join(tmpdir(), 'term-face-'));
  try {
    const files = new Map<number, string[]>(), measures = new Map<string, FrameMeasure>(), keys = new Map<string, string>();
    for (const i of toCheck) {
      const c = commands[i]!, span = spans.find((s) => c.start_ms >= s.from && c.start_ms < s.to);
      const list: string[] = [];
      if (span && c.end_ms <= span.to) {
        let path: string | null = null; try { path = resolve(root, span.clip.assetId).path; } catch { path = null; }
        const id = path ? await statSource(path) : null;
        if (path) for (const [k, f] of SAMPLE_AT.entries()) {
          const t = Math.round(c.start_ms + (c.end_ms - c.start_ms) * f), sourceMs = span.clip.inMs + (t - span.from);
          const key = id ? createHash('sha256').update(JSON.stringify([1, id, project.aspect, span.clip.framing ?? null, sourceMs, SAMPLE_WIDTH])).digest('hex') : null;
          const known = key ? FRAME_CACHE.get(key) : undefined;
          if (key && known?.scan && known.edges !== undefined) { hits++; const ref = `cache:${key}`; measures.set(ref, known); list.push(ref); continue; }
          misses++;
          const file = await extract({ path, sourceMs, clip: span.clip, aspect: project.aspect, dir, name: `c${i}-${k}.png` });
          if (file) { list.push(file); if (key) keys.set(file, key); measures.set(file, { edges: await measureEdges(file, project.aspect, dir) }); }
        }
      }
      files.set(i, list);
    }
    // 2. Faces: one detector call for every frame; null = no detector here.
    const all = [...files.values()].flat().filter((f) => !f.startsWith('cache:')).slice(0, MAX_FRAMES);
    const fresh = all.length ? await detect(root, all) : new Map<string, FaceScan>();
    const scans = fresh ? new Map(fresh) : null;
    if (scans) for (const [f, m] of measures) {
      if (f.startsWith('cache:')) { scans.set(f, m.scan!); continue; }
      const scan = scans.get(f), key = keys.get(f); if (scan && key) remember(key, { scan, edges: m.edges ?? null });
    }
    for (const i of toCheck) {
      const c = commands[i]!, mine = files.get(i)!;
      if (!scans) { note(i, 'unknown', 'no local face detector here; planned place kept, not certified safe'); continue; }
      if (!mine.length) { note(i, 'unknown', 'no clean frame could be made; planned place kept, not certified safe'); continue; }
      const faces = mine.flatMap((f) => (scans.get(f)?.faces ?? []).filter((x) => x.conf >= PROTECT_MIN_CONF));
      if (!faces.length) { note(i, 'unknown', 'no face found in any of the sampled frames (detector miss or no one on screen); planned place kept, not certified safe', { frames: mine.length }); continue; }
      const withFaces = mine.filter((f) => (scans.get(f)?.faces ?? []).some((x) => x.conf >= PROTECT_MIN_CONF)).length;
      const full = mine.length === SAMPLES_PER_CARD && withFaces === mine.length, coverage = full ? 'full' as const : 'partial' as const;
      const heads = faces.map(headBox);
      const style: EditorGraphicStyle | undefined = validGraphicStyle(c.style) && c.style !== 'clean' ? c.style : undefined;
      // Partial evidence: a head may sit in the frames without a detection, so a candidate must ALSO clear the typical-selfie box (the planner's conservative default).
      const fallback = full ? null : defaultSubject(project.aspect);
      const cardRect = (place: ExplainerPlace) =>
        termLayout({ kind: 'term', text: c.text, def: c.def, ...(c.ko ? { ko: c.ko } : {}), ...(validExplainerIcon(c.icon) ? { icon: c.icon } : {}), place, ...(style ? { style } : {}) }, project.aspect).card!.rect;
      const clear = (place: ExplainerPlace) => {
        const r = cardRect(place);
        const inFrame = r.x >= 0 && r.y >= 0 && r.x + r.w <= W && r.y + r.h <= H;
        const lane = r.y < band[1] * H && r.y + r.h > band[0] * H;
        return inFrame && !lane && !heads.some((h) => cardOverlaps(r, W, H, h, HEAD_MOTION_MARGIN)) && !(fallback && cardOverlaps(r, W, H, fallback));
      };
      const first = placeOf(c), clearOnes = placeOrder(first).filter(clear);
      const grids = mine.map((f) => measures.get(f)?.edges).filter((g): g is EdgeGrid => !!g);
      const busy: Partial<Record<ExplainerPlace, number>> = {};
      if (grids.length) for (const p of clearOnes) {
        const r = cardRect(p);
        busy[p] = Math.round((grids.reduce((n, g) => n + busyness(g, r, W, H), 0) / grids.length) * 1000) / 1000;
      }
      // Calmest clear place; the planned place keeps its slot unless another is clearly calmer (> 0.02 less edge density).
      const calm = grids.length && clearOnes.length ? clearOnes.reduce((a, b) => (busy[b]! < busy[a]! ? b : a)) : undefined;
      const chosen = calm && clearOnes.includes(first) && busy[first]! <= busy[calm]! + 0.02 ? first : calm ?? clearOnes[0];
      const base = { faces: faces.length, frames: mine.length, framesWithFaces: withFaces, coverage, ...(grids.length ? { busy } : {}) };
      const seen = `${withFaces} of ${mine.length} sampled frame(s) had a detection`;
      if (!chosen) {
        out[i] = { ...c, display: 'full' };
        note(i, 'full', `every card position would cover one of ${faces.length} measured face(s)${full ? '' : ' or the typical-speaker area (partial evidence)'} or the caption lane; shown as a full-frame explainer instead (audio and captions continue); ${seen}`, base); continue;
      }
      if (chosen === first) note(i, full ? 'certified' : 'partial', full ? `planned place clears ${faces.length} measured face(s) in ${mine.length} frame(s) and the caption lane` : `planned place clears what was measured (${seen}) but is NOT certified: the other frames were not measured`, { ...base, to: first });
      else { out[i] = { ...c, place: chosen }; note(i, 'moved', `${clearOnes.includes(first) ? `planned place ${first} is busier (edge density ${busy[first]} vs ${busy[chosen]})` : `planned place ${first} would cover a measured head or the caption lane`}; ${chosen} is clear on ${seen}${full ? '' : ' (not fully measured)'}`, { ...base, to: chosen }); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
  // Nothing is dropped any more (no clear place = full-frame card), so `skipped` stays empty and `out` keeps every command.
  return { commands: out, skipped, checks: checks.sort((a, b) => a.index - b.index), cache: { hits, misses } };
}
