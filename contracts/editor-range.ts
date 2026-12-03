/** Pure editorial range cut + 30fps frame stepping for the Cutroom timeline (shared by web, server and applyCommands).
 *
 * Clock: the shared integer edit clock in contracts/editor-clock.ts. Output frame k is SHOWN from its
 * canonical stamp `frameMs(k) = ceil(k * 100 / 3)` (integer ms) until `frameMs(k + 1)` (end-exclusive);
 * the monitor (frameShownAt), captions/graphics (frameAt) and the exporter use the same table.
 * Boundaries are computed from the frame index, never by accumulating 33.33ms, so repeated steps cannot
 * drift. The sequence end `total` is a stop of its own even when it is not a frame boundary.
 *
 * Marks: `usableRange` takes the marks exactly as selected. Keyboard stepping / snapFrame already put
 * marks on frame stamps; marks set on an existing caption or clip edge (e.g. 550..4750) are kept at
 * that exact integer ms and are NOT snapped again, so a cut never shifts to 534..4734 or trims a
 * sliver of neighbouring narration. Only sub-millisecond fractions are rounded to integer ms.
 *
 * Range cut: removes sequence interval [startMs, endMs) and ripples everything after it left.
 * Captions and graphics stay anchored to ORIGINAL source time on a clip instance; only clips whose
 * kept part changes get new in/out. When the range lies strictly inside one clip, that clip becomes two
 * fragments: the head keeps the original id, the tail gets a deterministic id derived from the original
 * id and its new source in-point (`<id>_c<sourceMs>`, suffixed `_2`, `_3`... on collision, base
 * truncated to stay within the 96-char id contract). Overlays spanning both fragments are copied the
 * same way (head keeps id, tail gets a derived id). Same input => same output ids. Which source frame
 * the export shows after the cut is decided by the exporter from the clip's canonical stamps
 * (clipFirstSourceMs), e.g. removing [34,67) from one clip yields source frames 0, 2, 3, ...
 *
 * Markers and audio: a marker follows the fragment that still contains its source time (keeping its
 * id) and is dropped when its time was removed. Clip framing, gain and mute are carried to every
 * fragment. When a clip becomes two fragments the head keeps the fade-in and the tail the fade-out;
 * a clip that is only shortened keeps both. Surviving fades are clamped to the fragment length.
 *
 * Music: `project.music` is placed in sequence time and is never changed by a cut; whatever now lies
 * past the shorter sequence end is simply not played (sequenceMusic). `project.overlays` behave the
 * same way (sequenceOverlays).
 *
 * Colour and fx: grade, look and audio fx are carried to every fragment. The video fade follows the
 * audio fade rule: in with the head, out with the tail, clamped to the fragment length.
 *
 * Translations: a caption fragment that gets a derived id takes a copy of the original caption's
 * translations; entries of captions the cut removed are dropped.
 *
 * Tiny fragment policy:
 *  - Clip fragments are kept at any length >= 1ms, so the result duration is always exactly
 *    `total - (endMs - startMs)`; nothing outside the marked range is removed.
 *  - An overlay that the cut shortens or splits is dropped when the surviving piece is shorter than
 *    one output frame (MIN_OVERLAY_FRAGMENT_MS = 34ms), so a cut never leaves an invisible flash.
 *    Overlays only re-anchored to the tail fragment, or untouched, are preserved whatever their length.
 *
 * Rejection: invalid input project, non-integer / out-of-range / empty ranges, the whole timeline, or a
 * result that would break the contract (e.g. more than 32 graphics or 5000 captions after a split)
 * return the input project object unchanged (`result === p`). No partial output, no input mutation. */
import { carryTranslations, durationOf, validateEditorProjectShape, type EditorClip, type EditorProject } from './editor.ts';
import { clipPiece } from './editor-audio.ts';
import { EDIT_FPS, frameMs, frameShownAt } from './editor-clock.ts';

export { frameMs };
export type CutMarks = { inMs: number | null; outMs: number | null };

export const CUT_FPS = EDIT_FPS;
/** One output frame rounded up to integer ms: the shortest overlay fragment a cut may leave. */
export const MIN_OVERLAY_FRAGMENT_MS = 34;
const MAX_ID = 96;

const validTotal = (total: number) => (Number.isFinite(total) && total > 0 ? Math.floor(total) : 0);

/** Canonical stamp of the frame displayed at `atMs`, clamped to [0, total]. At or past `total`
 * returns `total` (the end stop, which may be a non-frame boundary). Non-finite input returns 0. */
export function snapFrame(atMs: number, total: number): number {
  const end = validTotal(total);
  if (!Number.isFinite(atMs) || atMs <= 0 || end === 0) return 0;
  if (atMs >= end) return end;
  return Math.min(end, frameMs(frameShownAt(atMs)));
}

/** Move `frames` (positive integer, default 1) frame stamps in `dir`. From inside a frame (or from a
 * non-grid mark), one step back lands on that frame's stamp and one step forward on the next stamp.
 * Forward stops at `total`; backward stops at 0. Stepping +n then -n from a stamp (or from `total`)
 * returns to the exact same integer ms. Invalid `frames` is treated as 1. */
export function stepFrame(atMs: number, dir: -1 | 1, total: number, frames = 1): number {
  const end = validTotal(total);
  if (end === 0) return 0;
  const n = Number.isSafeInteger(frames) && frames > 0 ? frames : 1;
  const at = Number.isFinite(atMs) ? Math.min(end, Math.max(0, atMs)) : 0;
  const k = frameShownAt(at);
  if (dir === 1) return Math.min(end, frameMs(k + n));
  const onStamp = frameMs(k) === at;
  return Math.max(0, frameMs(Math.max(0, k - n + (onStamp ? 0 : 1))));
}

/** The marked [startMs, endMs) exactly as selected (sub-ms fractions rounded, never frame-snapped), or
 * null when unusable: a mark missing or non-finite, outside [0, total], inverted, zero-length, or the
 * entire timeline. Out-of-range marks are rejected, not clamped. */
export function usableRange(m: CutMarks, total: number): { startMs: number; endMs: number } | null {
  if (!Number.isSafeInteger(total) || total <= 0 || m.inMs === null || m.outMs === null) return null;
  if (!Number.isFinite(m.inMs) || !Number.isFinite(m.outMs)) return null;
  const startMs = Math.round(m.inMs) || 0,
    endMs = Math.round(m.outMs) || 0;
  if (startMs < 0 || endMs > total || startMs >= endMs || (startMs === 0 && endMs === total)) return null;
  return { startMs, endMs };
}

type Overlay = { id: string; clipId: string; startMs: number; endMs: number };
/** A kept source window of an original clip, in its new (possibly derived) clip identity. */
type Piece = { id: string; inMs: number; outMs: number; head: boolean };

function derivedId(base: string, at: number, used: Set<string>): string {
  for (let i = 1; ; i++) {
    const suffix = `_c${at}${i === 1 ? '' : `_${i}`}`;
    const id = base.slice(0, MAX_ID - suffix.length) + suffix;
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
}

/** Remove sequence interval [startMs, endMs) with ripple. Returns `p` itself when rejected. */
export function cutRange(p: EditorProject, startMs: number, endMs: number): EditorProject {
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || !validateEditorProjectShape(p)) return p;
  const total = durationOf(p);
  if (startMs < 0 || endMs > total || startMs >= endMs || (startMs === 0 && endMs === total)) return p;

  // Music ids share the clip id space, so a derived fragment id must avoid them too.
  const clipIds = new Set([...p.clips, ...(p.music ?? []), ...(p.overlays ?? [])].map((c) => c.id));
  const captionIds = new Set(p.captions.map((c) => c.id));
  const graphicIds = new Set((p.graphics ?? []).map((g) => g.id));
  const clips: EditorClip[] = [];
  /** Original clip id -> pieces that survive. Absent key => clip untouched. */
  const changed = new Map<string, Piece[]>();
  let s = 0;
  for (const c of p.clips) {
    const e = s + c.outMs - c.inMs;
    if (e <= startMs || s >= endMs) clips.push(c);
    else {
      const pieces: Piece[] = [];
      if (s < startMs) pieces.push({ id: c.id, inMs: c.inMs, outMs: c.inMs + (startMs - s), head: true });
      if (e > endMs) {
        const inMs = c.inMs + (endMs - s);
        const id = pieces.length ? derivedId(c.id, inMs, clipIds) : c.id;
        pieces.push({ id, inMs, outMs: c.outMs, head: !pieces.length });
      }
      changed.set(c.id, pieces);
      const two = pieces.length === 2;
      for (const x of pieces) clips.push(clipPiece(c, x.id, x.inMs, x.outMs, !two || x.head, !two || !x.head));
    }
    s = e;
  }

  const copies = new Map<string, string>();
  const remap = <T extends Overlay>(list: readonly T[], used: Set<string>): T[] =>
    list.flatMap((v) => {
      const pieces = changed.get(v.clipId);
      if (!pieces) return [v];
      const out: T[] = [];
      for (const x of pieces) {
        const a = Math.max(v.startMs, x.inMs),
          b = Math.min(v.endMs, x.outMs);
        if (a >= b) continue;
        const shortened = a !== v.startMs || b !== v.endMs;
        if (shortened && b - a < MIN_OVERLAY_FRAGMENT_MS) continue;
        if (!shortened && x.id === v.clipId) {
          out.push(v);
          continue;
        }
        const id = out.length ? derivedId(v.id, a, used) : v.id;
        if (id !== v.id) copies.set(id, v.id);
        out.push({ ...v, id, clipId: x.id, startMs: a, endMs: b });
      }
      return out;
    });

  const captions = remap(p.captions, captionIds);
  const captionCopies = new Map(copies);
  let next: EditorProject = {
    ...p,
    clips,
    captions,
    ...(p.graphics ? { graphics: remap(p.graphics, graphicIds) } : {}),
  };
  if (p.markers) {
    const kept = p.markers.flatMap((m) => {
      const pieces = changed.get(m.clipId);
      if (!pieces) return [m];
      const x = pieces.find((x) => m.atMs >= x.inMs && m.atMs < x.outMs);
      return x ? [x.id === m.clipId ? m : { ...m, clipId: x.id }] : [];
    });
    if (kept.length) next.markers = kept;
    else delete next.markers;
  }
  next = carryTranslations(next, captionCopies);
  if (!validateEditorProjectShape(next) || durationOf(next) !== total - (endMs - startMs)) return p;
  return next;
}
