/** Thumbnail composition: pure geometry, no FFmpeg, no files. Given where the head is, it decides how the picture is cut and
 * where the title goes so that the title never touches the head or the duration stamp. Everything is in output pixels of the 1280x720 thumbnail;
 * the picture it cuts from is the clean 1920x1080 base frame (BASE_W x BASE_H).
 *
 * What it takes from public thumbnail guidance (see docs/thumbnail-quality.md for links, dates and what was not copied):
 * one focal point, a face that is big enough to read on a phone, the title on the side the face is NOT on, a few heavy
 * words with high contrast, a title that never sits on the subject, negative space, three concepts that differ in one big
 * thing. What it adds: placement comes from the measured head box, never from a "faces sit on the left" prior; when the
 * face is large and central (the usual selfie vlog frame) there is no side to put a title on, so the picture is cut into a
 * panel, and when nothing is known about the face the whole frame is shown and the title gets its own band.
 *
 * Concepts (each face-aware one falls back to a safe one rather than guessing):
 *   scene  head on one side, title on the other over a scrim that fades out before the head. Needs free width.
 *   split  the head in a close crop in one half, the title on a flat dark panel in the other.
 *   band   picture on top, a flat title band underneath. `cover` crops the picture, `contain` shows the whole frame.
 *   panel  the whole frame, scaled down, in one half; title on the other. (no face needed; used when the face is unknown)
 *   top    like band, band above the picture. (no face needed)
 */
export const OUT_W = 1280, OUT_H = 720, BASE_W = 1920, BASE_H = 1080;
export const MARGIN = 56, GAP = 36, EDGE = 24;
/** Smallest title size (px of the 720 frame) any plan may end with: 72 px is 10 px per em at a 143 px wide phone card. */
export const MIN_TITLE = 72;
/** YouTube draws the duration stamp in the bottom-right corner of the card: keep text and heads out of it. */
export const STAMP = { x: OUT_W - 200, y: OUT_H - 84, w: 200, h: 84 } as const;

export interface Rect { x: number; y: number; w: number; h: number }
export type Concept = 'scene' | 'split' | 'band' | 'panel' | 'top';
export type Backdrop = { kind: 'blur' } | { kind: 'solid'; colour: string };
export interface ComposePlan {
  v: 1; concept: Concept; fit: 'cover' | 'contain' | 'overlay';
  /** Cut from the 1920x1080 base frame, integers. */
  crop: Rect;
  /** Where the cut lands in the 1280x720 output. */
  dest: Rect;
  backdrop: Backdrop;
  /** Flat panels drawn over the backdrop (never over the picture). */
  panels: { rect: Rect; colour: string }[];
  /** Text zone: lines are laid out inside it. */
  zone: Rect; align: 'left' | 'right' | 'center';
  /** Scrim fading from the text edge towards `reach` px; only the scene concept uses it. */
  scrim?: { side: 'left' | 'right'; reach: number };
  textColour: string; kickerColour: string; look: 'bold' | 'clean' | 'box' | 'plain';
  /** The head (face + hair + ears + neck), in OUTPUT pixels; null when no face is relied on. */
  head: Rect | null;
  /** Why this plan and not another, for the log and for tests. */
  why: string;
}

const r2 = (v: number) => Math.round(v / 2) * 2;
const rect = (x: number, y: number, w: number, h: number): Rect => ({ x: r2(x), y: r2(y), w: r2(w), h: r2(h) });
export const overlaps = (a: Rect, b: Rect, pad = 0) => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
const inside = (inner: Rect, outer: Rect, tol = 1) => inner.x >= outer.x - tol && inner.y >= outer.y - tol && inner.x + inner.w <= outer.x + outer.w + tol && inner.y + inner.h <= outer.y + outer.h + tol;

/** Vision's face box (normalised) -> the head to protect, in 1280x720 pixels of the UNCUT frame: hair above (0.4 of the face height), ears and, on a turned head, the far side of the hair at the
 * sides (see below), chin to the box bottom plus 0.1, clipped to the frame (hair that the camera already cut stays cut). */
export function protectedHead(face: { x: number; y: number; w: number; h: number; yaw?: number }, below = 0.1): Rect {
  // Sides: 0.15 of the width each, plus up to 0.45 more on the side where a turned head shows its ear and hair. Without a yaw: 0.4 each.
  const turn = face.yaw === undefined ? 0 : Math.min(1, Math.abs(face.yaw) / 0.7), base = face.yaw === undefined ? 0.4 : 0.15;
  const left = base + (face.yaw !== undefined && face.yaw > 0 ? 0.45 * turn : 0), right = base + (face.yaw !== undefined && face.yaw < 0 ? 0.45 * turn : 0);
  const x0 = Math.max(0, (face.x - left * face.w) * OUT_W), x1 = Math.min(OUT_W, (face.x + (1 + right) * face.w) * OUT_W);
  const y0 = Math.max(0, (face.y - 0.4 * face.h) * OUT_H), y1 = Math.min(OUT_H, (face.y + (1 + below) * face.h) * OUT_H);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

const toBase = (c: Rect): Rect => ({ x: Math.round(c.x * BASE_W / OUT_W), y: Math.round(c.y * BASE_H / OUT_H), w: Math.round(c.w * BASE_W / OUT_W), h: Math.round(c.h * BASE_H / OUT_H) });
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const FULL: Rect = { x: 0, y: 0, w: OUT_W, h: OUT_H };

const DARK = '0x12151C', YELLOW = '0xA32142', ACCENT_TEXT = '0xF7B6C6', RED = '0xE5342B';

/** Head on one side, title on the other. Tries both sides and zoom 1.0..1.5 and keeps the biggest head that fits; the
 * choice of side comes from the free width, not from a prior. `titleMin` is the width the title needs. null = no room. */
export function planScene(head: Rect, titleMin: number): ComposePlan | null {
  let best: { z: number; side: 'left' | 'right'; shift: number; cx0: number; cy0: number; out: Rect } | null = null;
  for (const side of ['left', 'right'] as const) for (const z of [1.5, 1.4, 1.3, 1.2, 1.1, 1]) {
    // Free band for the head, on the side opposite the title.
    const lo = side === 'left' ? MARGIN + titleMin + GAP : EDGE, hi = side === 'left' ? OUT_W - EDGE : OUT_W - MARGIN - titleMin - GAP;
    const w = head.w * z, h = head.h * z;
    if (w > hi - lo || h > OUT_H) continue;
    const want = clamp((lo + hi) / 2 - w / 2, lo, hi - w);                    // output x of the head
    const cx0 = clamp(head.x - want / z, 0, OUT_W - OUT_W / z), cy0 = clamp(head.y + head.h / 2 - OUT_H / (2 * z), 0, OUT_H - OUT_H / z);
    const out: Rect = { x: (head.x - cx0) * z, y: (head.y - cy0) * z, w, h };
    if (out.x < lo - 1 || out.x + out.w > hi + 1 || out.y < -1 || out.y + out.h > OUT_H + 1) continue;
    const shift = Math.abs(out.x + out.w / 2 - (head.x + head.w / 2));
    if (!best || z > best.z || (z === best.z && shift < best.shift)) best = { z, side, shift, cx0, cy0, out };
  }
  if (!best) return null;
  const { side, z, cx0, cy0, out } = best;
  const zoneX = side === 'left' ? MARGIN : out.x + out.w + GAP, zoneW = side === 'left' ? out.x - GAP - MARGIN : OUT_W - MARGIN - zoneX;
  return {
    v: 1, concept: 'scene', fit: 'cover', crop: toBase({ x: cx0, y: cy0, w: OUT_W / z, h: OUT_H / z }), dest: FULL, backdrop: { kind: 'blur' }, panels: [],
    zone: rect(zoneX, 0, zoneW, OUT_H), align: side, scrim: { side, reach: Math.round(side === 'left' ? out.x - 8 : OUT_W - (out.x + out.w) - 8) },
    textColour: '0xFFFFFF', kickerColour: ACCENT_TEXT, look: 'bold', head: rect(out.x, out.y, out.w, out.h),
    why: `head ${Math.round(out.w)}x${Math.round(out.h)} px at zoom ${z} on the ${side === 'left' ? 'right' : 'left'}, title ${Math.round(zoneW)} px wide on the ${side}`,
  };
}

/** The head in a close crop that fills one half of the frame; the title on a flat panel in the other half. The crop is as
 * tight as the head allows (head at most 90 % of the crop), centred on the head. null when the head is wider than the half. */
export function planSplit(head: Rect, panelW = 560): ComposePlan | null {
  const a = panelW / OUT_H, chMin = Math.max(head.h / 0.9, head.w / (0.9 * a));
  if (chMin > OUT_H + 0.5) return null;
  const ch = Math.min(OUT_H, chMin), cw = ch * a;
  const cx0 = clamp(head.x + head.w / 2 - cw / 2, 0, OUT_W - cw), cy0 = clamp(head.y + head.h / 2 - ch / 2, 0, OUT_H - ch);
  const crop: Rect = { x: cx0, y: cy0, w: cw, h: ch };
  if (!inside(head, crop, 1.5)) return null;
  // Panel on the side the head already leans to: less of the scene is thrown away.
  const left = head.x + head.w / 2 < OUT_W / 2, k = OUT_H / ch;
  const dest = rect(left ? 0 : OUT_W - panelW, 0, panelW, OUT_H), textX = left ? panelW + 48 : MARGIN, textW = OUT_W - panelW - 48 - MARGIN;
  const out = rect(dest.x + (head.x - cx0) * k, (head.y - cy0) * k, head.w * k, head.h * k);
  return {
    v: 1, concept: 'split', fit: 'cover', crop: toBase(crop), dest, backdrop: { kind: 'solid', colour: DARK },
    panels: [{ rect: rect(left ? panelW : 0, 0, OUT_W - panelW, OUT_H), colour: DARK }, { rect: rect(left ? panelW : OUT_W - panelW - 8, 0, 8, OUT_H), colour: YELLOW }],
    zone: rect(textX, 0, textW, OUT_H), align: 'left', textColour: '0xFFFFFF', kickerColour: ACCENT_TEXT, look: 'clean', head: out,
    why: `close crop at x${Math.round(k * 100) / 100} on the ${left ? 'left' : 'right'}, title on a flat panel ${textW} px wide`,
  };
}

/** Picture on top, flat title band underneath. `cover` crops the picture to the band's top part (only when the whole head
 * fits), `overlay` keeps the frame at full size under the band when the head ends above it; otherwise the whole frame is shown, scaled down (`contain`), on a blurred copy of itself. */
export function planBand(head: Rect | null, opts: { top?: boolean; colour?: string; text?: string } = {}): ComposePlan {
  const bandH = 232, picH = OUT_H - bandH, top = !!opts.top, colour = opts.colour ?? (top ? RED : YELLOW), text = opts.text ?? '0xFFFFFF';
  const picY = top ? bandH : 0, bandY = top ? 0 : picH, zone = rect(MARGIN, bandY + 8, (top ? OUT_W - MARGIN : STAMP.x - 24) - MARGIN, bandH - 16);
  const common = { v: 1 as const, concept: top ? 'top' as const : 'band' as const, backdrop: { kind: 'blur' } as Backdrop, panels: [{ rect: rect(0, bandY, OUT_W, bandH), colour }], zone, align: 'center' as const, textColour: text, kickerColour: top ? YELLOW : '0xB4121B', look: 'plain' as const };
  if (head && head.h <= picH - 8) {
    // Cover: a picH-high strip of the frame that holds the whole head.
    const cy0 = clamp(head.y + head.h / 2 - picH / 2, 0, OUT_H - picH), strip: Rect = { x: 0, y: cy0, w: OUT_W, h: picH };
    if (inside(head, strip, 1.5)) {
      const out = rect(head.x, head.y - cy0 + picY, head.w, head.h);
      return { ...common, fit: 'cover', crop: toBase(strip), dest: rect(0, picY, OUT_W, picH), head: out, why: `strip of the frame above a ${bandH} px band, head ${Math.round(head.h)} px high fits whole` };
    }
  }
  // Overlay: the frame at full size, the band over its lower part. Only when the head ends above the band (the band may cover neck and chest).
  if (head && !top && head.y + head.h <= bandY - 8)
    return { ...common, fit: 'overlay', crop: { x: 0, y: 0, w: BASE_W, h: BASE_H }, dest: FULL, head: rect(head.x, head.y, head.w, head.h), why: `full frame, band over the lower ${bandH} px; head ends at ${Math.round(head.y + head.h)} px, above the band` };
  const k = picH / OUT_H, w = OUT_W * k, dest = rect((OUT_W - w) / 2, picY, w, picH);
  const out = head ? rect(dest.x + head.x * k, picY + head.y * k, head.w * k, head.h * k) : null;
  return { ...common, fit: 'contain', crop: { x: 0, y: 0, w: BASE_W, h: BASE_H }, dest, head: out, why: head ? 'head too tall for a strip: whole frame shown above the band' : 'face unknown: whole frame shown, nothing is cut or covered' };
}

/** Whole frame scaled into one half, title on a flat panel in the other half. Nothing is cut or covered. */
export function planPanel(head: Rect | null, left = false, panelW = 724): ComposePlan {
  const k = panelW / OUT_W, h = OUT_H * k, dest = rect(left ? 0 : OUT_W - panelW, (OUT_H - h) / 2, panelW, h);
  const textX = left ? panelW + 48 : MARGIN, textW = OUT_W - panelW - 48 - MARGIN;
  return {
    v: 1, concept: 'panel', fit: 'contain', crop: { x: 0, y: 0, w: BASE_W, h: BASE_H }, dest, backdrop: { kind: 'blur' },
    panels: [{ rect: rect(left ? panelW : 0, 0, OUT_W - panelW, OUT_H), colour: DARK }, { rect: rect(left ? panelW : OUT_W - panelW - 8, 0, 8, OUT_H), colour: YELLOW }],
    zone: rect(textX, 0, textW, OUT_H), align: 'left', textColour: '0xFFFFFF', kickerColour: ACCENT_TEXT, look: 'box',
    head: head ? rect(dest.x + head.x * k, dest.y + head.y * k, head.w * k, head.h * k) : null, why: 'face unknown: whole frame scaled into one half',
  };
}

/** Face-aware plans by concept, in the order they are tried for a given rank. */
export const FACE_ORDER: readonly (readonly Concept[])[] = [['scene', 'split', 'band'], ['split', 'band', 'scene'], ['band', 'split', 'scene']];
/** Face-less (face unknown) plans by rank: all of them keep the whole frame visible. */
export function safePlan(rank: number, head: Rect | null = null): ComposePlan {
  return [() => planBand(head), () => planPanel(head, rank % 2 === 0), () => planBand(head, { top: true })][rank % 3]!();
}

/** The plan for a frame: `head` null means face unknown; `tight` is the head cut off just under the chin, for the band concept whose title band may cover the neck and chest. `fits(plan)` tells whether the title reaches MIN_TITLE in the plan's zone. */
export async function choosePlan(rank: number, head: Rect | null, fits: (p: ComposePlan) => boolean | Promise<boolean>, titleMin = 480, tight: Rect | null = head): Promise<ComposePlan> {
  if (!head) return safePlan(rank);
  for (const concept of FACE_ORDER[rank % 3]!) {
    const p = concept === 'scene' ? planScene(head, titleMin) : concept === 'split' ? planSplit(head) : planBand(tight);
    if (p && await fits(p)) return p;
  }
  // Nothing fitted: show the whole frame and keep the head's mapped place in the plan.
  const p = planBand(null);
  return { ...p, fit: 'contain', head: null, why: 'no face-aware concept fitted: whole frame shown' };
}

/** Self-check used by the maker and the tests: the title block must clear the head and the stamp, and the head must lie
 * inside its picture. Returns the problems found (empty = fine). */
export function checkPlan(plan: ComposePlan, textBlock: Rect): string[] {
  const bad: string[] = [];
  if (!inside(textBlock, FULL, 0)) bad.push('title leaves the frame');
  if (plan.head) {
    if (overlaps(textBlock, plan.head, 12)) bad.push('title touches the head');
    if (!inside(plan.head, plan.dest, 2)) bad.push('head leaves its picture');
    if (plan.concept === 'scene' && plan.scrim && overlaps(textBlock, plan.head, 0)) bad.push('scrim zone overlaps head');
  }
  if (overlaps(textBlock, STAMP)) bad.push('title in the duration-stamp corner');
  for (const p of plan.panels) if (plan.head && overlaps(p.rect, plan.head) && p.colour !== YELLOW) bad.push('panel covers the head');
  return bad;
}
