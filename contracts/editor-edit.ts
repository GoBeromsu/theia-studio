/** Pure Cutroom edit primitives shared by the web editor, the server and applyCommands
 * (contracts/editor-commands.ts). No I/O, no randomness: operations that create ids take a `MakeId`
 * so the caller chooses random ids (web UI) or derived, repeatable ids (commands).
 * Every function returns a new project, or the input object itself when nothing applies. Captions,
 * graphics and markers stay anchored to a clip INSTANCE id plus ORIGINAL media time; clip framing is
 * carried over as is and clip audio through `clipPiece` (fades belong to the clip's own edges).
 * Grade, look and audio fx stay on every piece of a clip; a video fade-in stays with the head and a
 * fade-out with the tail. `project.music` and `project.overlays` live in sequence time on their own
 * lanes: none of these functions changes them. Caption translations follow their caption: a caption
 * piece that gets a new id takes a copy, a removed caption's entries are dropped. */
import { carryTranslations, clipAt, type EditorClip, type EditorMarker, type EditorProject } from './editor.ts';
import { clipPiece } from './editor-audio.ts';

export type NewIdKind = 'clip' | 'caption' | 'graphic' | 'marker';
/** Returns a fresh id for a new item of `kind` derived from (or replacing) `baseId` at source `atMs`. */
export type MakeId = (kind: NewIdKind, baseId: string, atMs: number) => string;
/** Shortest clip piece a split or trim may leave: one 30 fps output frame rounded up to integer ms. */
export const MIN_CLIP_MS = 34;

type Overlay = { id: string; clipId: string; startMs: number; endMs: number };
type OverlayMap = <T extends Overlay>(item: T, kind: 'caption' | 'graphic') => T[];
/** Apply the same per-item rule to captions and (when present) graphics; leaves `graphics` absent if it was absent. */
function overlays(p: EditorProject, map: OverlayMap): EditorProject {
  return {
    ...p,
    captions: p.captions.flatMap((v) => map(v, 'caption')),
    ...(p.graphics ? { graphics: p.graphics.flatMap((v) => map(v, 'graphic')) } : {}),
  };
}
/** Replace the marker list; the key is omitted when the list is empty (absent = no markers). An
 * existing `markers` key keeps its position, so an unchanged project serialises byte-identically. */
export function withMarkers(p: EditorProject, markers: readonly EditorMarker[] | undefined): EditorProject {
  if (markers?.length) return { ...p, markers: [...markers] };
  const { markers: _old, ...rest } = p;
  return rest;
}
const markers = (p: EditorProject, map: (m: EditorMarker) => EditorMarker[]): EditorProject =>
  p.markers ? withMarkers(p, p.markers.flatMap(map)) : p;

/** Sequence start of a clip (0 when the id is unknown). */
export function clipStart(p: Pick<EditorProject, 'clips'>, id: string) {
  let t = 0;
  for (const c of p.clips) {
    if (c.id === id) return t;
    t += c.outMs - c.inMs;
  }
  return 0;
}
/** Split the clip under sequence `time` in two. The head keeps the id, framing and the fade-in; the
 * tail gets a new id and keeps the fade-out. Overlays crossing the cut are divided (the tail part gets
 * a new id); markers at or after the cut move to the tail. Returns `p` when either side would be
 * shorter than one frame. */
export function splitAt(p: EditorProject, time: number, makeId: MakeId): EditorProject {
  const here = clipAt(p, Math.round(time));
  if (!here) return p;
  const { clip, index, sourceMs } = here;
  if (sourceMs - clip.inMs < MIN_CLIP_MS || clip.outMs - sourceMs < MIN_CLIP_MS) return p;
  const after = clipPiece(clip, makeId('clip', clip.id, sourceMs), sourceMs, clip.outMs, false, true);
  const clips = [...p.clips];
  clips.splice(index, 1, clipPiece(clip, clip.id, clip.inMs, sourceMs, true, false), after);
  const copies = new Map<string, string>();
  const tailId = (kind: 'caption' | 'graphic', from: string) => {
    const id = makeId(kind, from, sourceMs);
    if (kind === 'caption') copies.set(id, from);
    return id;
  };
  const next = overlays({ ...p, clips }, (v, kind) =>
    v.clipId !== clip.id
      ? [v]
      : [
          ...(v.startMs < sourceMs ? [{ ...v, endMs: Math.min(v.endMs, sourceMs) }] : []),
          ...(v.endMs > sourceMs
            ? [
                {
                  ...v,
                  id: v.startMs < sourceMs ? tailId(kind, v.id) : v.id,
                  clipId: after.id,
                  startMs: Math.max(v.startMs, sourceMs),
                },
              ]
            : []),
        ],
  );
  return carryTranslations(markers(next, (m) => [m.clipId === clip.id && m.atMs >= sourceMs ? { ...m, clipId: after.id } : m]), copies);
}
/** Set a clip's source in/out (clamped to 0..limit). Overlays are cropped, markers outside the new
 * range are dropped, fades are clamped to the new length. Returns `p` when unchanged or too short. */
export function trimClip(p: EditorProject, id: string, inMs: number, outMs: number, limit: number): EditorProject {
  const c = p.clips.find((c) => c.id === id);
  if (!c || !Number.isFinite(inMs) || !Number.isFinite(outMs)) return p;
  const a = Math.max(0, Math.round(inMs)),
    b = Math.min(Math.round(limit), Math.round(outMs));
  if (b - a < MIN_CLIP_MS || (a === c.inMs && b === c.outMs)) return p;
  const next = overlays({ ...p, clips: p.clips.map((x) => (x.id === id ? clipPiece(c, c.id, a, b) : x)) }, (x) => {
    if (x.clipId !== id) return [x];
    const startMs = Math.max(x.startMs, a),
      endMs = Math.min(x.endMs, b);
    return startMs < endMs ? [{ ...x, startMs, endMs }] : [];
  });
  return carryTranslations(markers(next, (m) => (m.clipId !== id || (m.atMs >= a && m.atMs < b) ? [m] : [])));
}
/** Remove a clip with its captions, graphics and markers. */
export const removeClip = (p: EditorProject, id: string): EditorProject =>
  p.clips.some((x) => x.id === id)
    ? carryTranslations(markers(
        overlays({ ...p, clips: p.clips.filter((x) => x.id !== id) }, (x) => (x.clipId === id ? [] : [x])),
        (m) => (m.clipId === id ? [] : [m]),
      ))
    : p;
/** Move a clip to index `to`; everything attached follows because it is anchored to the clip id. */
export function moveClip(p: EditorProject, id: string, to: number): EditorProject {
  const from = p.clips.findIndex((c) => c.id === id);
  if (from < 0 || from === to || to < 0 || to >= p.clips.length) return p;
  const clips = [...p.clips];
  clips.splice(to, 0, clips.splice(from, 1)[0]!);
  return { ...p, clips };
}
/** Insert a copy of a clip right after it, with copies of its captions, graphics and markers (each
 * right after its original, caption translations included) and the same framing, audio, grade, look and video fade. Returns `p` when the id is unknown. */
export function duplicateClip(p: EditorProject, id: string, makeId: MakeId): EditorProject {
  const index = p.clips.findIndex((c) => c.id === id);
  const clip = p.clips[index];
  if (!clip) return p;
  const copy: EditorClip = { ...clip, id: makeId('clip', clip.id, clip.inMs) };
  const clips = [...p.clips];
  clips.splice(index + 1, 0, copy);
  const copies = new Map<string, string>();
  const next = overlays({ ...p, clips }, (v, kind) => {
    if (v.clipId !== id) return [v];
    const twin = { ...v, id: makeId(kind, v.id, v.startMs), clipId: copy.id };
    if (kind === 'caption') copies.set(twin.id, v.id);
    return [v, twin];
  });
  return carryTranslations(markers(next, (m) => (m.clipId === id ? [m, { ...m, id: makeId('marker', m.id, m.atMs), clipId: copy.id }] : [m])), copies);
}
/** Latest end a caption starting at source `start` may have on a clip without overlapping another
 * caption, or null when the start is taken or the clip is unknown. */
export function captionBounds(p: Pick<EditorProject, 'clips' | 'captions'>, clipId: string, start: number, skipId?: string) {
  const clip = p.clips.find((x) => x.id === clipId);
  if (!clip) return null;
  const others = p.captions.filter((x) => x.clipId === clipId && x.id !== skipId);
  if (others.some((x) => start >= x.startMs && start < x.endMs)) return null;
  return Math.min(clip.outMs, ...others.filter((x) => x.startMs > start).map((x) => x.startMs));
}
