/** Cutroom static per-clip framing v1 (punch-in / reframe). One fixed crop per clip, no tracking and no
 * animation. The crop is taken from the OUTPUT composition (source scaled to contain + black pad), so
 * letterbox bars zoom with the picture exactly like the browser monitor, and graphics/captions are
 * drawn afterwards at their normal size. Both the FFmpeg export and the monitor preview derive from
 * the same integer rectangle in `frameCrop`, so they agree to the pixel. */
import type { EditorClip, EditorProject } from './editor.ts';
import { OUTPUT_SIZE } from './editor-motion.ts';

export interface EditorFraming {
  /** Magnification of the output frame, 1 (no crop) .. 2.5. */
  zoom: number;
  /** Optical anchor as a proportion of the frame: 0 = left edge, 0.5 = centre, 1 = right edge. */
  x: number;
  /** Optical anchor as a proportion of the frame: 0 = top edge, 0.5 = centre, 1 = bottom edge. */
  y: number;
}
export const FRAMING_MIN_ZOOM = 1;
export const FRAMING_MAX_ZOOM = 2.5;
export const FRAMING_IDENTITY: Readonly<EditorFraming> = Object.freeze({ zoom: 1, x: 0.5, y: 0.5 });
export const FRAMING_PRESETS = [1, 1.25, 1.5, 2] as const;
/** 3x3 optical anchors, row-major from top-left. The anchored point of the frame stays fixed while zooming. */
export const FRAMING_ANCHORS = [0, 0.5, 1].flatMap((y) => [0, 0.5, 1].map((x) => ({ x, y }))) as readonly { x: number; y: number }[];

const finiteIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
/** Strict: a plain object with exactly the keys zoom/x/y, finite and in range. Absent framing is validated by the caller. */
export function validFraming(v: unknown): v is EditorFraming {
  if (typeof v !== 'object' || v === null || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return false;
  const keys = Object.keys(v);
  if (keys.length !== 3 || !keys.every((k) => k === 'zoom' || k === 'x' || k === 'y')) return false;
  const o = v as Record<string, unknown>;
  return finiteIn(o.zoom, FRAMING_MIN_ZOOM, FRAMING_MAX_ZOOM) && finiteIn(o.x, 0, 1) && finiteIn(o.y, 0, 1);
}
/** A clip's framing, or null when it renders untouched (absent, invalid or zoom 1). */
export function activeFraming(clip: Pick<EditorClip, 'framing'> | null | undefined): EditorFraming | null {
  const f = clip?.framing;
  return validFraming(f) && f.zoom > FRAMING_MIN_ZOOM ? f : null;
}
/** Clamp an arbitrary UI value into a valid framing (non-finite parts fall back to the identity). */
export function clampFraming(f: Partial<EditorFraming>): EditorFraming {
  const c = (v: unknown, lo: number, hi: number, d: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  return { zoom: c(f.zoom, FRAMING_MIN_ZOOM, FRAMING_MAX_ZOOM, 1), x: c(f.x, 0, 1, 0.5), y: c(f.y, 0, 1, 0.5) };
}
/** Returns a copy of the clip with the framing set, or removed when it is the identity (zoom 1). */
export function withFraming<C extends EditorClip>(clip: C, framing: EditorFraming | null): C {
  const { framing: _old, ...rest } = clip;
  const f = framing ? clampFraming(framing) : null;
  return (f && f.zoom > FRAMING_MIN_ZOOM ? { ...rest, framing: f } : rest) as C;
}

const even = (n: number) => 2 * Math.round(n / 2);
export interface FrameCrop { width: number; height: number; left: number; top: number }
/** Even-integer crop rectangle in output pixels. The anchor proportion (x,y) of the frame maps onto
 * itself: left = x * (W - w), so x=0 keeps the left edge, 1 the right edge, 0.5 the centre. */
export function frameCrop(framing: EditorFraming | null, outW: number, outH: number): FrameCrop {
  if (!framing || framing.zoom <= FRAMING_MIN_ZOOM) return { width: outW, height: outH, left: 0, top: 0 };
  const width = Math.min(outW, Math.max(2, even(outW / framing.zoom)));
  const height = Math.min(outH, Math.max(2, even(outH / framing.zoom)));
  const left = Math.min(outW - width, Math.max(0, even(framing.x * (outW - width))));
  const top = Math.min(outH - height, Math.max(0, even(framing.y * (outH - height))));
  return { width, height, left, top };
}
/** FFmpeg filters inserted after contain+pad and before graphics/captions; [] for an untouched clip. */
export function framingFilters(clip: Pick<EditorClip, 'framing'>, aspect: EditorProject['aspect']): string[] {
  const f = activeFraming(clip);
  if (!f) return [];
  const [w, h] = OUTPUT_SIZE[aspect];
  const r = frameCrop(f, w, h);
  return [`crop=${r.width}:${r.height}:${r.left}:${r.top}:exact=1`, `scale=${w}:${h}:flags=bicubic`, 'setsar=1'];
}
/** Inline style for the monitor's <video> ONLY (never overlays, captions or menus). The video box must
 * be the full output frame with object-fit: contain, and its parent must clip overflow. Derived from
 * the same integer rectangle as the export, so the preview matches the MP4. */
export function framePreviewStyle(
  clip: Pick<EditorClip, 'framing'> | null | undefined,
  aspect: EditorProject['aspect'],
): { transform: string; transformOrigin: string } | Record<string, never> {
  const f = activeFraming(clip);
  if (!f) return {};
  const [w, h] = OUTPUT_SIZE[aspect];
  const r = frameCrop(f, w, h);
  const ox = w > r.width ? (r.left / (w - r.width)) * 100 : 50;
  const oy = h > r.height ? (r.top / (h - r.height)) * 100 : 50;
  const n = (v: number) => Number(v.toFixed(6));
  return { transform: `scale(${n(w / r.width)}, ${n(h / r.height)})`, transformOrigin: `${n(ox)}% ${n(oy)}%` };
}
