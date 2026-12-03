/** Project motion ('calm' | 'standard' | 'lively'): richer, still deterministic animation of the non-term graphics, used ONLY when
 * `project.motion` is set. Absent = the v1 motion of editor-motion.ts, byte for byte (legacy goldens), so old projects never change.
 *
 * A graphic becomes a list of pieces (text runs and integer boxes). Every animated value is ONE expression tree (Ex) that the preview
 * evaluates in JS (evalEx) and the exporter writes as an FFmpeg expression (ffEx) or, for boxes, evaluates per frame into integer drawboxes.
 * Same tree, same maths: the two renderers cannot drift.
 *
 * Recipes (all inside the graphic's own start/end; every piece exits with a fade and a short drift):
 *  chapter      a chapter card: a large index ("02", from the text's leading number or the chapter's order), an accent rule that
 *               draws on under it, then the title slides in; for the first 400 ms the picture behind dims a little.
 *  callout      pops in (ease-out back; calm = no overshoot) and an underline wipes in under the text once it has landed.
 *  quote        a large quote mark drops in, the bar grows down and the lines reveal one after another (stagger).
 *  lower-third  the plate wipes out from the accent bar, then the text rises into it.
 *  title / hook / cta   rise (hook and cta with ease-out back), title rule grows from its centre.
 * Intensity: calm 0.6 x the travel and a slower stagger, standard 1, lively 1.4 x and a faster stagger. Styles (clean / bold / box)
 * and the crimson accent are kept; no new colour. 'term' cards keep their own (v1) motion. */
import type { EditorProject } from './editor.ts';
import {
  BACK_C1, BACK_C3, LINE_HEIGHT, MOTION_ACCENT, MOTION_ACCENT_TEXT, MOTION_PLATE, MOTION_WHITE, OUTPUT_SIZE, PLACE_SAFE, graphicLayout, graphicRect,
  graphicsAtFrame, lineWidthEstimate, placeAxes, sequenceGraphics, validGraphicPlace, wrapGraphicText,
  type EditorGraphic, type GraphicFrame, type GraphicLayout, type ProjectMotion, type SequencedGraphic,
} from './editor-motion.ts';

// ------------------------------------------------------------------------------------------------ expressions
/** Expression tree over the graphic-local frame index k (0 = first frame of the graphic). */
export type Ex = number | 'k' | ['+' | '-' | '*' | '/' | 'min' | 'max' | 'pow', Ex, Ex];
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
export function evalEx(e: Ex, k: number): number {
  if (typeof e === 'number') return e;
  if (e === 'k') return k;
  const a = evalEx(e[1], k), b = evalEx(e[2], k);
  switch (e[0]) {
    case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b;
    case 'min': return Math.min(a, b); case 'max': return Math.max(a, b); default: return Math.pow(a, b);
  }
}
/** FFmpeg expression for `e` with k = `kExpr` (e.g. "(n-12)"). Numbers keep 6 decimals, negatives are parenthesised. */
export function ffEx(e: Ex, kExpr: string): string {
  if (typeof e === 'number') { const v = r6(e); return v < 0 ? `(${v})` : `${v}`; }
  if (e === 'k') return kExpr;
  const a = ffEx(e[1], kExpr), b = ffEx(e[2], kExpr);
  return e[0] === 'min' || e[0] === 'max' || e[0] === 'pow' ? `${e[0]}(${a},${b})` : `(${a}${e[0]}${b})`;
}
const add = (a: Ex, b: Ex): Ex => ['+', a, b], sub = (a: Ex, b: Ex): Ex => ['-', a, b], mul = (a: Ex, b: Ex): Ex => ['*', a, b], div = (a: Ex, b: Ex): Ex => ['/', a, b];
const clamp01 = (x: Ex): Ex => ['min', 1, ['max', 0, x]];
/** 0..1 progress of a phase starting `delay` frames in and lasting `dur` frames (first frame already moves, like motionState). */
export const phase = (delay: number, dur: number): Ex => clamp01(div(sub(add('k', 1), delay), Math.max(1, dur)));
export const easeOut = (p: Ex): Ex => sub(1, ['pow', sub(1, p), 3]);
export const easeBack = (p: Ex): Ex => add(sub(1, mul(BACK_C3, ['pow', sub(1, p), 3])), mul(BACK_C1, ['pow', sub(1, p), 2]));
/** 1 until the last `out` frames, then falls linearly to 1/out on the last frame (same as v1). */
export const exitOf = (frames: number, out: number): Ex => clamp01(div(sub(frames, 'k'), Math.max(1, out)));

// ------------------------------------------------------------------------------------------------ pieces
export interface Rect { x: number; y: number; w: number; h: number }
interface PieceAnim { key: string; opacity: Ex; dx: Ex; dy: Ex }
export interface FxText extends PieceAnim {
  type: 'text'; lines: string[]; x: number; top: number; align: 'left' | 'right' | 'center';
  fontSize: number; lineHeight: number; stroke: number; color: string; alpha: number; shadow: number;
  /** Drawn as the text's own box (drawtext box / CSS background), so it moves and fades with the text. */
  plate?: { color: string; opacity: number; pad: number };
}
export interface FxBox extends PieceAnim {
  type: 'box'; rect: Rect; color: string; alpha: number;
  /** How the rectangle reveals with `reveal` (0..1): from its left edge ('right'), its right edge ('left'), its top ('down') or its centre. */
  grow: 'none' | 'right' | 'left' | 'down' | 'center-x'; reveal: Ex;
  /** Full-frame dim behind the card: excluded from placement boxes. */
  backdrop?: true;
  /** Drawn above the text runs (e.g. the callout underline over the text's own plate); default below. */
  over?: true;
}
export type FxPiece = FxText | FxBox;
export interface FxLayout { kind: EditorGraphic['kind']; width: number; height: number; pieces: FxPiece[]; frames: number }
export interface FxPieceState { piece: FxPiece; opacity: number; dx: number; dy: number; rect?: Rect }

export const MOTION_INTENSITY: Record<ProjectMotion, { travel: number; stagger: number; back: boolean; dim: number }> = {
  calm: { travel: 0.6, stagger: 4, back: false, dim: 0.22 },
  standard: { travel: 1, stagger: 3, back: true, dim: 0.32 },
  lively: { travel: 1.4, stagger: 2, back: true, dim: 0.4 },
};
/** Intro / outro length in frames, as v1 but the outro is a little longer so the exit reads. */
export function fxTiming(frames: number) {
  return { inF: Math.min(12, Math.max(2, Math.floor(frames / 3))), outF: Math.min(9, Math.max(1, Math.floor(frames / 4))) };
}
/** Chapter index ("02") and title: a leading number in the text wins ("2. 시작" -> 02, 시작); otherwise the chapter's order. */
export function chapterParts(text: string, ordinal: number): { index: string; title: string } {
  const m = /^\s*(\d{1,2})\s*[.):\-–]?\s+(\S.*)$/u.exec(text);
  return m ? { index: m[1]!.padStart(2, '0'), title: m[2]! } : { index: String(Math.max(1, ordinal)).padStart(2, '0'), title: text };
}
/** 1-based order of a chapter graphic among the chapters of the sequence (time order). */
export const chapterOrdinal = (sequenced: readonly SequencedGraphic[], id: string) => sequenced.filter((g) => g.kind === 'chapter').findIndex((g) => g.id === id) + 1;

/** Estimated text box of a text piece at rest (same estimate as graphicRect). */
export function textRect(t: FxText): Rect {
  const pad = t.plate?.pad ?? 0, tw = Math.round(Math.max(0, ...t.lines.map((s) => lineWidthEstimate(s, t.fontSize))) * 1.04) + 2 * t.stroke;
  const x = t.align === 'left' ? t.x : t.align === 'right' ? t.x - tw : t.x - Math.round(tw / 2);
  return { x: x - pad, y: t.top - pad, w: tw + 2 * pad, h: t.lines.length * t.lineHeight + 2 * pad + t.shadow };
}
/** Union of the pieces at rest (backdrop excluded): what the placement planner and the review measure. */
export function fxRect(l: FxLayout): Rect {
  const rs = l.pieces.flatMap((p) => (p.type === 'box' ? (p.backdrop ? [] : [p.rect]) : [textRect(p)]));
  const x0 = Math.min(...rs.map((q) => q.x)), y0 = Math.min(...rs.map((q) => q.y)), x1 = Math.max(...rs.map((q) => q.x + q.w)), y1 = Math.max(...rs.map((q) => q.y + q.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

type Styled = Pick<EditorGraphic, 'kind' | 'text'> & Partial<Pick<EditorGraphic, 'style' | 'place' | 'font'>>;
/** Pieces of a non-term graphic under project motion `m`, lasting `frames` frames. `ordinal` = chapter order (chapter only). */
export function fxLayout(g: Styled, aspect: EditorProject['aspect'], m: ProjectMotion, frames: number, ordinal = 1): FxLayout {
  const I = MOTION_INTENSITY[m], { inF, outF } = fxTiming(frames), [W, H] = OUTPUT_SIZE[aspect], u = Math.min(W, H) / 100, r = Math.round;
  const fit = (d: number) => Math.max(0, Math.min(d, frames - outF - inF));
  const exit = exitOf(frames, outF), fall: Ex = mul(sub(1, exit), sub(1, exit));  // 0 .. ~1 over the outro
  const pop = (p: Ex) => (I.back ? easeBack(p) : easeOut(p));
  const pieces: FxPiece[] = [];
  if (g.kind === 'chapter') return { kind: g.kind, width: W, height: H, frames, pieces: chapterCard(g, aspect, m, frames, ordinal) };
  const l: GraphicLayout = graphicLayout(g, aspect);
  const along = (amount: Ex): { dx: Ex; dy: Ex } => (l.slideAxis === 'x' ? { dx: amount, dy: 0 } : { dx: 0, dy: amount });
  const drift = -Math.sign(l.slide || 1) * r(1.2 * u * I.travel);   // exit: keep moving the way it came in, a little
  const text = (over: Partial<FxText> & Pick<FxText, 'key' | 'opacity' | 'dx' | 'dy'>): FxText => ({ type: 'text', lines: l.lines, x: l.anchorX, top: l.top, align: l.align, fontSize: l.fontSize, lineHeight: l.lineHeight,
    stroke: l.stroke, color: l.color, alpha: 1, shadow: l.shadow, ...(l.plate ? { plate: l.plate } : {}), ...over });
  const ruleBox = (key: string, reveal: Ex): FxBox | null => (l.rule ? { type: 'box', key, rect: { x: l.rule.x, y: l.rule.y, w: l.rule.w, h: l.rule.h }, color: l.rule.color, alpha: 1, grow: l.rule.grow, reveal, opacity: exit, ...along(mul(drift, fall)) } : null);
  const travel = r(l.slide * I.travel);
  if (g.kind === 'callout') {
    const p = phase(0, inF), body = text({ key: 'text', opacity: mul(easeOut(phase(0, Math.max(1, r(inF * 0.6)))), exit), ...along(add(mul(travel, sub(1, pop(p))), mul(drift, fall))) });
    pieces.push(body);
    // The underline covers 55 % of the estimated text width from the aligned edge, so an estimate error never lets it poke past the text.
    const t = textRect({ ...body, plate: undefined }), lh = l.lineHeight, ulH = Math.max(2, r(l.fontSize * 0.08)), ulW = r(t.w * 0.55);
    const ulX = l.align === 'right' ? l.anchorX - ulW : l.align === 'center' ? l.anchorX - r(ulW / 2) : l.anchorX;
    const onAccent = l.plate?.color === MOTION_ACCENT;
    pieces.push({ type: 'box', key: 'underline', over: true, rect: { x: ulX, y: l.top + l.lines.length * lh + Math.max(1, r((l.plate?.pad ?? r(u)) * 0.25)), w: ulW, h: ulH },
      color: onAccent ? MOTION_WHITE : MOTION_ACCENT, alpha: 1, grow: l.align === 'right' ? 'left' : l.align === 'center' ? 'center-x' : 'right',
      reveal: easeOut(phase(fit(inF), Math.max(2, r(inF * 0.8)))), opacity: exit, ...along(mul(drift, fall)) });
    return { kind: g.kind, width: W, height: H, frames, pieces };
  }
  if (g.kind === 'quote') {
    const rule = ruleBox('bar', easeOut(phase(0, inF))); if (rule) pieces.push(rule);
    // The quote mark is drawn, not typed (no font dependency): two blocky commas in the accent, above the first line.
    const q = Math.max(6, r(l.fontSize * 0.34)), tailW = Math.max(3, r(q * 0.45)), tailH = r(q * 0.75), gapQ = r(q * 0.45), markW = 2 * q + gapQ, markH = q + tailH, pad = l.plate?.pad ?? 0;
    const markX = l.align === 'left' ? l.anchorX - pad : l.align === 'right' ? l.anchorX + pad - markW : l.anchorX - r(markW / 2), markTop0 = l.top - pad - markH - r(q * 0.6);
    const shift = Math.max(0, r(H * PLACE_SAFE.y0) - markTop0);   // a top-row quote moves down so the mark stays inside the safe area
    if (shift && rule) rule.rect = { ...rule.rect, y: rule.rect.y + shift };
    const pm = phase(0, inF), markAnim = { opacity: mul(easeOut(pm), exit), dx: 0, dy: add(mul(-r(0.6 * markH * I.travel), sub(1, easeOut(pm))), mul(drift, fall)) };
    for (const [i, x] of [markX, markX + q + gapQ].entries()) {
      // Opening mark (66): the tail rises from the right of the blob.
      pieces.push({ type: 'box', key: `mark${i}tail`, rect: { x: x + q - tailW, y: markTop0 + shift, w: tailW, h: tailH }, color: MOTION_ACCENT, alpha: 1, grow: 'none', reveal: 1, ...markAnim });
      pieces.push({ type: 'box', key: `mark${i}`, rect: { x, y: markTop0 + shift + tailH, w: q, h: q }, color: MOTION_ACCENT, alpha: 1, grow: 'none', reveal: 1, ...markAnim });
    }
    l.lines.forEach((line, i) => {
      const p = phase(fit(2 + i * I.stagger), inF);
      pieces.push(text({ key: `line${i}`, lines: [line], top: l.top + shift + i * l.lineHeight, opacity: mul(easeOut(p), exit), dx: 0, dy: add(mul(r(0.35 * l.lineHeight * I.travel), sub(1, easeOut(p))), mul(drift, fall)) }));
    });
    return { kind: g.kind, width: W, height: H, frames, pieces };
  }
  if (g.kind === 'lower-third') {
    const rule = ruleBox('bar', easeOut(phase(0, inF))); if (rule) pieces.push(rule);
    const plain = text({ key: 'text', plate: undefined, opacity: 0, dx: 0, dy: 0 }), t = textRect(plain), pad = l.plate?.pad ?? 0;
    if (l.plate) pieces.push({ type: 'box', key: 'plate', rect: { x: t.x - pad, y: l.top - pad, w: t.w + 2 * pad, h: l.lines.length * l.lineHeight + 2 * pad }, color: l.plate.color, alpha: l.plate.opacity,
      grow: l.align === 'right' ? 'left' : l.align === 'center' ? 'center-x' : 'right', reveal: easeOut(phase(0, inF)), opacity: exit, ...along(mul(drift, fall)) });
    const p = phase(fit(r(inF * 0.5)), inF);
    pieces.push({ ...plain, opacity: mul(easeOut(p), exit), dx: l.slideAxis === 'x' ? mul(drift, fall) : 0, dy: add(mul(r(0.45 * l.lineHeight * I.travel), sub(1, easeOut(p))), l.slideAxis === 'y' ? mul(drift, fall) : 0) });
    return { kind: g.kind, width: W, height: H, frames, pieces };
  }
  // title, hook, cta
  const rule = ruleBox('rule', easeOut(phase(0, inF))); if (rule) pieces.push(rule);
  const p = phase(fit(rule ? 2 : 0), inF), ease = g.kind === 'title' ? easeOut(p) : pop(p);
  pieces.push(text({ key: 'text', opacity: mul(easeOut(p), exit), ...along(add(mul(travel, sub(1, ease)), mul(drift, fall))) }));
  return { kind: g.kind, width: W, height: H, frames, pieces };
}

/** Chapter card geometry: index, rule and title stacked at the place (absent = 'left', the middle of the left third). */
function chapterCard(g: Styled, aspect: EditorProject['aspect'], m: ProjectMotion, frames: number, ordinal: number): FxPiece[] {
  const I = MOTION_INTENSITY[m], { inF, outF } = fxTiming(frames), [W, H] = OUTPUT_SIZE[aspect], u = Math.min(W, H) / 100, r = Math.round;
  const fit = (d: number) => Math.max(0, Math.min(d, frames - outF - inF)), exit = exitOf(frames, outF), fall: Ex = mul(sub(1, exit), sub(1, exit));
  const style = g.style ?? 'clean', k = style === 'bold' ? 1.15 : 1, place = validGraphicPlace(g.place) ? g.place : 'left', { col, row } = placeAxes(place);
  const { index, title } = chapterParts(g.text, ordinal);
  const iSize = r(8.5 * u * k), iLh = r(iSize * LINE_HEIGHT), ruleH = Math.max(3, r(0.6 * u)), ruleW = r(14 * u), gap1 = r(0.6 * u), gap2 = r(2 * u);
  let tSize = r(5.2 * u * k), lines = wrapGraphicText(title, ((W > H ? 0.44 : 0.84) * W) / tSize);
  for (let i = 0; i < 6 && lines.length > 2; i++) { tSize = r(tSize * 0.92); lines = wrapGraphicText(title, ((W > H ? 0.44 : 0.84) * W) / tSize); }
  const tLh = r(tSize * LINE_HEIGHT), pad = style === 'box' ? r(2 * u) : 0;
  const blockH = iLh + gap1 + ruleH + gap2 + lines.length * tLh + 2 * pad;
  const y0 = r(H * PLACE_SAFE.y0), y1 = r(H * PLACE_SAFE.y1), x0 = r(W * PLACE_SAFE.x0) + pad, x1 = r(W * PLACE_SAFE.x1) - pad;
  const want = row === 'top' ? y0 : row === 'upper' ? r(H * 0.3 - blockH / 2) : row === 'middle' ? r(H * 0.46 - blockH / 2) : y1 - blockH;
  const top = Math.max(y0, Math.min(want, y1 - blockH)) + pad;
  const align = col === 'left' ? 'left' as const : col === 'right' ? 'right' as const : 'center' as const, x = col === 'left' ? x0 : col === 'right' ? x1 : r(W / 2);
  const ruleX = col === 'left' ? x0 : col === 'right' ? x1 - ruleW : r((W - ruleW) / 2), ruleY = top + iLh + gap1, titleTop = ruleY + ruleH + gap2;
  const amount = r(3 * u * I.travel), sideways = col === 'left' ? -amount : col === 'right' ? amount : 0, drift = col === 'right' ? r(1.2 * u * I.travel) : -r(1.2 * u * I.travel);
  const shadow = style === 'box' ? 0 : Math.max(1, r(0.35 * u));
  const pieces: FxPiece[] = [];
  if (frames > 12 && I.dim > 0) pieces.push({ type: 'box', key: 'dim', rect: { x: 0, y: 0, w: W, h: H }, color: '#000000', alpha: I.dim, grow: 'none', reveal: 1, backdrop: true,
    opacity: clamp01(div(sub(12, 'k'), 12)), dx: 0, dy: 0 });
  if (style === 'box') {
    const wEst = Math.max(lineWidthEstimate(index, iSize), ruleW, ...lines.map((s) => lineWidthEstimate(s, tSize))) * 1.04;
    const bx = col === 'left' ? x0 - pad : col === 'right' ? r(x1 - wEst) - pad : r(W / 2 - wEst / 2) - pad;
    pieces.push({ type: 'box', key: 'plate', rect: { x: bx, y: top - pad, w: r(wEst) + 2 * pad, h: blockH }, color: MOTION_PLATE, alpha: 0.85, grow: col === 'right' ? 'left' : col === 'center' ? 'center-x' : 'right',
      reveal: easeOut(phase(0, inF)), opacity: exit, dx: mul(drift, fall), dy: 0 });
  }
  const pi = phase(0, inF), pr = phase(fit(3), inF), pt = phase(fit(5), inF);
  pieces.push({ type: 'text', key: 'index', lines: [index], x, top, align, fontSize: iSize, lineHeight: iLh, stroke: Math.max(1, r(iSize * (style === 'bold' ? 0.05 : 0.03))),
    color: style === 'clean' ? MOTION_WHITE : MOTION_ACCENT_TEXT, alpha: 1, shadow, opacity: mul(easeOut(pi), exit), dx: mul(drift, fall), dy: mul(r(0.3 * iLh * I.travel), sub(1, easeOut(pi))) });
  pieces.push({ type: 'box', key: 'rule', rect: { x: ruleX, y: ruleY, w: ruleW, h: ruleH }, color: MOTION_ACCENT, alpha: 1, grow: col === 'right' ? 'left' : col === 'center' ? 'center-x' : 'right',
    reveal: easeOut(pr), opacity: exit, dx: mul(drift, fall), dy: 0 });
  pieces.push({ type: 'text', key: 'title', lines, x, top: titleTop, align, fontSize: tSize, lineHeight: tLh, stroke: Math.max(1, r(tSize * (style === 'bold' ? 0.045 : 0.02))), color: MOTION_WHITE, alpha: 1, shadow,
    opacity: mul(easeOut(pt), exit), dx: add(mul(sideways, sub(1, easeOut(pt))), mul(drift, fall)), dy: col === 'center' ? mul(r(0.4 * tLh * I.travel), sub(1, easeOut(pt))) : 0 });
  return pieces;
}

/** Integer rectangle of a box piece at reveal r (0..1) shifted by (dx, dy). */
export function boxAt(b: FxBox, reveal: number, dx: number, dy: number): Rect {
  const q = b.rect, v = Math.max(0, Math.min(1, reveal));
  const ox = Math.round(dx), oy = Math.round(dy);
  if (b.grow === 'right') return { x: q.x + ox, y: q.y + oy, w: Math.round(q.w * v), h: q.h };
  if (b.grow === 'left') { const w = Math.round(q.w * v); return { x: q.x + q.w - w + ox, y: q.y + oy, w, h: q.h }; }
  if (b.grow === 'down') return { x: q.x + ox, y: q.y + oy, w: q.w, h: Math.round(q.h * v) };
  if (b.grow === 'center-x') { const w = Math.round(q.w * v); return { x: q.x + Math.floor((q.w - w) / 2) + ox, y: q.y + oy, w, h: q.h }; }
  return { x: q.x + ox, y: q.y + oy, w: q.w, h: q.h };
}
/** State of every piece at graphic-local frame k: what both renderers draw. */
export function fxStateAt(l: FxLayout, k: number): FxPieceState[] {
  return l.pieces.map((p) => {
    const opacity = Math.max(0, Math.min(1, evalEx(p.opacity, k))), dx = evalEx(p.dx, k), dy = evalEx(p.dy, k);
    return p.type === 'box' ? { piece: p, opacity, dx, dy, rect: boxAt(p, evalEx(p.reveal, k), dx, dy) } : { piece: p, opacity, dx, dy };
  });
}

export interface FxFrame { graphic: SequencedGraphic; fx: FxLayout; states: FxPieceState[] }
/** Project motion layout of one sequenced graphic, or null when it keeps v1 motion (no project motion, or a term card). */
export function fxFor(g: SequencedGraphic, p: Pick<EditorProject, 'aspect'> & { motion?: ProjectMotion }, sequenced: readonly SequencedGraphic[]): FxLayout | null {
  if (!p.motion || g.kind === 'term') return null;
  return fxLayout(g, p.aspect, p.motion, g.endFrame - g.startFrame, g.kind === 'chapter' ? chapterOrdinal(sequenced, g.id) : 1);
}
/** Everything visible at output frame `frame`: v1 frames for graphics without project motion, fx frames for the rest. */
export function motionAtFrame(p: Pick<EditorProject, 'clips' | 'aspect'> & { graphics?: EditorGraphic[]; motion?: ProjectMotion }, frame: number, sequenced = sequenceGraphics(p)): (GraphicFrame | FxFrame)[] {
  if (!p.motion) return graphicsAtFrame(p, frame, sequenced);
  const legacy = new Map(graphicsAtFrame(p, frame, sequenced.filter((g) => g.kind === 'term')).map((f) => [f.graphic.id, f]));
  return sequenced.filter((g) => g.startFrame <= frame && frame < g.endFrame).map((g) => {
    const fx = fxFor(g, p, sequenced);
    return fx ? { graphic: g, fx, states: fxStateAt(fx, frame - g.startFrame) } : legacy.get(g.id)!;
  });
}
export const isFxFrame = (f: GraphicFrame | FxFrame): f is FxFrame => 'fx' in f;
/** Placement box of a graphic under the project's motion (v1 box when there is none). */
export function placedRect(g: EditorGraphic, p: Pick<EditorProject, 'aspect'> & { motion?: ProjectMotion }, frames = 90, ordinal = 1): Rect {
  return p.motion && g.kind !== 'term' ? fxRect(fxLayout(g, p.aspect, p.motion, frames, ordinal)) : graphicRect(graphicLayout(g, p.aspect));
}
