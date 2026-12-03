import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EditorClip, EditorProject } from '../../../../contracts/editor.ts';
import { fontIndexFor } from '../../../../contracts/editor-captions.ts';
import { resolveFonts } from './fonts.ts';
import { linkFonts } from './render-captions.ts';
import { ffEx, fxFor, fxStateAt, type FxLayout, type FxText } from '../../../../contracts/editor-motion-fx.ts';
import { BACK_C1, BACK_C3, frameAt, graphicLayout, lineGap, motionState, motionTiming, ruleAt, sequenceGraphics, type GraphicLayout, type SequencedGraphic, type TermCard, type TermCardText } from '../../../../contracts/editor-motion.ts';

/** FFmpeg colour literal with alpha, e.g. 0xFFD23F@0.500. */
const color = (hex: string, alpha = 1) => `0x${hex.slice(1)}@${Math.max(0, Math.min(1, alpha)).toFixed(3)}`;
const fonts = process.platform === 'darwin' ? ['Apple SD Gothic Neo', 'Arial Unicode MS'] : ['Noto Sans CJK KR', 'Noto Sans CJK JP', 'Noto Sans'];
const covered = new Map<string, Promise<boolean>>();
/** drawtext has no per-glyph fallback: pick the first font whose charset covers every code point (fontconfig). */
function covers(family: string, text: string) {
  const hex = [...new Set(Array.from(text.replace(/\s/g, ''), c => c.codePointAt(0)!.toString(16)))].join(' ');
  const key = family + '\0' + hex;
  if (!covered.has(key)) covered.set(key, new Promise(done => {
    execFile('fc-list', [`:family=${family}:charset=${hex}`, 'family'], { timeout: 5000, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      (err, out) => done(!err && String(out).trim().length > 0));
  }));
  return covered.get(key)!;
}
export async function graphicFont(text: string) {
  for (const f of fonts) if (await covers(f, text)) return f;
  return fonts[0]!;
}
/** Shared animation expressions in the clip-local frame index n (identical maths to motionState). */
function expressions(lo: number, frames: number) {
  const { inFrames, outFrames } = motionTiming(frames);
  const enter = `(1-pow(1-min(1,(n-${lo}+1)/${inFrames}),3))`;
  // Ease-out back (contract motionState 'back'): 1 - c3*q^3 + c1*q^2 with q = 1-p >= 0, so pow never sees a negative base.
  const q = `(1-min(1,(n-${lo}+1)/${inFrames}))`;
  return { enter, back: `(1-${BACK_C3}*pow(${q},3)+${BACK_C1}*pow(${q},2))`, opacity: `${enter}*min(1,(${frames}-(n-${lo}))/${outFrames})` };
}
function textFilter(l: GraphicLayout, name: string, lo: number, frames: number, font: string, fontFile?: string) {
  const { enter, back, opacity } = expressions(lo, frames);
  const slide = `${l.slide}*(1-${l.ease === 'back' ? back : enter})`;
  const baseX = l.align === 'center' ? `${l.anchorX}-tw/2` : l.align === 'right' ? `${l.anchorX}-tw` : `${l.anchorX}`;
  const x = l.slideAxis === 'x' ? `${baseX}+${slide}` : baseX, y = l.slideAxis === 'y' ? `${l.top}+${slide}` : `${l.top}`;
  const plate = l.plate ? `:box=1:boxcolor=${color(l.plate.color, l.plate.opacity)}:boxborderw=${l.plate.pad}` : '';
  const shadow = l.shadow ? `:shadowcolor=${color('#000000', 0.55)}:shadowx=0:shadowy=${l.shadow}` : '';
  return `drawtext=${fontFile ? `fontfile=${fontFile}` : `font='${font}'`}:textfile=${name}:expansion=none:fontsize=${l.fontSize}:fontcolor=${color(l.color)}` +
    `:borderw=${l.stroke}:bordercolor=${color(l.color)}:line_spacing=${lineGap(l)}:y_align=font:text_align=${l.align === 'center' ? 'C' : l.align === 'right' ? 'R' : 'L'}${plate}${shadow}` +
    `:x='${x}':y='${y}':alpha='${opacity}':enable='between(n,${lo},${lo + frames - 1})'`;
}
/** The rule is integer geometry per frame, so it is emitted as one drawbox per animated frame plus a hold. */
function ruleFilters(l: GraphicLayout, lo: number, frames: number) {
  const rule = l.rule; if (!rule) return [];
  const { inFrames, outFrames } = motionTiming(frames);
  const out: string[] = []; const box = (r: { x: number; y: number; w: number; h: number }, a: number, from: number, to: number) => {
    if (r.w >= 1 && r.h >= 1 && a > 0) out.push(`drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:color=${color(rule.color, a)}:t=fill:enable='between(n,${from},${to})'`);
  };
  const holdFrom = inFrames, holdTo = frames - outFrames - 1;
  for (let k = 0; k < frames; k++) {
    if (k >= holdFrom && k <= holdTo) { if (k === holdFrom) box(ruleAt(rule, 1), 1, lo + holdFrom, lo + holdTo); continue; }
    const s = motionState(k, frames); box(ruleAt(rule, s.enter), s.opacity, lo + k, lo + k);
  }
  return out;
}
/** Glossary card plates, icon tile and pixel glyph: integer rectangles, one drawbox per animated frame (like the rule) plus one for the hold. */
function cardBoxes(l: GraphicLayout, card: TermCard, lo: number, frames: number) {
  const { inFrames, outFrames } = motionTiming(frames), out: string[] = [];
  const rects = [{ x: card.rect.x, y: card.rect.y, w: card.rect.w, h: card.rect.h, c: card.plate.color, a: card.plate.opacity },
    { x: card.tile.x, y: card.tile.y, w: card.tile.size, h: card.tile.size, c: card.tile.color, a: 1 }, ...card.glyph.map(q => ({ x: q.x, y: q.y, w: q.w, h: q.h, c: q.color, a: 1 }))];
  const emit = (dx: number, dy: number, opacity: number, from: number, to: number) => {
    for (const q of rects) if (opacity > 0) out.push(`drawbox=x=${q.x + dx}:y=${q.y + dy}:w=${q.w}:h=${q.h}:color=${color(q.c, q.a * opacity)}:t=fill:enable='between(n,${from},${to})'`);
  };
  const holdFrom = inFrames, holdTo = frames - outFrames - 1;
  for (let k = 0; k < frames; k++) {
    if (k >= holdFrom && k <= holdTo) { if (k === holdFrom) emit(0, 0, 1, lo + holdFrom, lo + holdTo); continue; }
    const s = motionState(k, frames, l.ease), off = Math.round(l.slide * (1 - s.slide));
    emit(l.slideAxis === 'x' ? off : 0, l.slideAxis === 'y' ? off : 0, s.opacity, lo + k, lo + k);
  }
  return out;
}
function cardTextFilter(l: GraphicLayout, t: TermCardText, name: string, lo: number, frames: number, font: string, fontFile?: string) {
  const { enter, back, opacity } = expressions(lo, frames);
  const slide = `${l.slide}*(1-${l.ease === 'back' ? back : enter})`;
  const cx = t.align === 'center' ? `${t.x}-text_w/2` : `${t.x}`;
  const x = l.slideAxis === 'x' ? `${cx}+${slide}` : cx, y = l.slideAxis === 'y' ? `${t.top}+${slide}` : `${t.top}`;
  return `drawtext=${fontFile ? `fontfile=${fontFile}` : `font='${font}'`}:textfile=${name}:expansion=none:fontsize=${t.fontSize}:fontcolor=${color(t.color, t.alpha)}` +
    `:borderw=${t.stroke}:bordercolor=${color(t.color, t.alpha)}:line_spacing=${lineGap({ fontSize: t.fontSize, lineHeight: t.lineHeight })}:y_align=font:text_align=${t.align === 'center' ? 'C' : 'L'}` +
    `:x='${x}':y='${y}':alpha='${opacity}':enable='between(n,${lo},${lo + frames - 1})'`;
}
/** Project-motion boxes: the contract's integer rectangle per frame, merged into runs of identical frames (one drawbox per run). */
export function fxBoxFilters(fx: FxLayout, lo: number, layer: 'under' | 'over' | 'all' = 'all'): string[] {
  const out: string[] = [];
  fx.pieces.forEach((piece, i) => {
    if (piece.type !== 'box' || (layer === 'under' && piece.over) || (layer === 'over' && !piece.over)) return;
    let run: { key: string; from: number; to: number; f: string } | null = null;
    const flush = () => { if (run) out.push(`${run.f}:enable='between(n,${lo + run.from},${lo + run.to})'`); run = null; };
    for (let k = 0; k < fx.frames; k++) {
      const s = fxStateAt(fx, k)[i]!, q = s.rect!, a = Math.round(piece.alpha * s.opacity * 1000) / 1000;
      if (q.w < 1 || q.h < 1 || a <= 0) { flush(); continue; }
      const f = `drawbox=x=${q.x}:y=${q.y}:w=${q.w}:h=${q.h}:color=${color(piece.color, a)}:t=fill`;
      if (run && run.f === f && run.to === k - 1) { run.to = k; continue; }
      flush(); run = { key: f, from: k, to: k, f };
    }
    flush();
  });
  return out;
}
/** Project-motion text: position and opacity are the contract's expression trees written as FFmpeg expressions in n. */
export function fxTextFilter(t: FxText, name: string, lo: number, frames: number, font: string, fontFile?: string) {
  const kx = `(n-${lo})`, baseX = t.align === 'center' ? `${t.x}-tw/2` : t.align === 'right' ? `${t.x}-tw` : `${t.x}`;
  const plate = t.plate ? `:box=1:boxcolor=${color(t.plate.color, t.plate.opacity)}:boxborderw=${t.plate.pad}` : '';
  const shadow = t.shadow ? `:shadowcolor=${color('#000000', 0.55)}:shadowx=0:shadowy=${t.shadow}` : '';
  return `drawtext=${fontFile ? `fontfile=${fontFile}` : `font='${font}'`}:textfile=${name}:expansion=none:fontsize=${t.fontSize}:fontcolor=${color(t.color, t.alpha)}` +
    `:borderw=${t.stroke}:bordercolor=${color(t.color, t.alpha)}:line_spacing=${lineGap(t)}:y_align=font:text_align=${t.align === 'center' ? 'C' : t.align === 'right' ? 'R' : 'L'}${plate}${shadow}` +
    `:x='${baseX}+${ffEx(t.dx, kx)}':y='${t.top}+${ffEx(t.dy, kx)}':alpha='${ffEx(t.opacity, kx)}':enable='between(n,${lo},${lo + frames - 1})'`;
}
/** Burn-in filters for graphics anchored to `clip`. Text only ever reaches FFmpeg via data files. */
/** Weight graphics are drawn at when they name a font FAMILY from the library. */
export const GRAPHIC_FONT_WEIGHT = 700;
/** A graphic that names a font: the first file of its chain that has every character (drawtext has no
 * per-glyph fallback), linked into the segment folder; the link name carries the file's hash, so the
 * segment cache sees a changed font. Graphics without `font` keep the system font path untouched. */
async function libraryFont(root: string, dir: string, fontId: string, text: string) {
  const chain = resolveFonts(root, fontId, GRAPHIC_FONT_WEIGHT);
  const cps = Array.from(text.replace(/\s/g, ''), c => c.codePointAt(0)!);
  const font = chain.find(f => cps.every(cp => fontIndexFor([f.metrics], cp) === 0)) ?? chain[0]!;
  await linkFonts(dir, 'gfonts', [font]);
  return `gfonts/${font.id}-${font.sha256.slice(0, 8)}.${font.format}`;
}
export async function motionFilters(project: EditorProject, clip: EditorClip, offset: number, dir: string, index: number, sequenced: SequencedGraphic[] = sequenceGraphics(project), root = '') {
  const first = frameAt(offset), filters: string[] = [];
  for (const [j, g] of sequenced.entries()) {
    if (g.clipId !== clip.id) continue;
    const frames = g.endFrame - g.startFrame, lo = g.startFrame - first;
    const fx = fxFor(g, project, sequenced);
    if (fx) {
      if (frames <= 0 || lo < 0) continue;
      // Boxes below the text first (dim, plates, rules, marks), then the text runs, then boxes drawn over the text (underline), in piece order.
      filters.push(...fxBoxFilters(fx, lo, 'under'));
      for (const [pi, t] of fx.pieces.entries()) {
        if (t.type !== 'text' || !t.lines.length) continue;
        const name = `graphic-${index}-${j}-${pi}.txt`, body = t.lines.join('\n');
        await writeFile(join(dir, name), body);
        const file = g.font ? await libraryFont(root, dir, g.font, body) : undefined;
        filters.push(fxTextFilter(t, name, lo, frames, file ? '' : await graphicFont(body), file));
      }
      filters.push(...fxBoxFilters(fx, lo, 'over'));
      continue;
    }
    const layout = graphicLayout(g, project.aspect);
    if (frames <= 0 || lo < 0 || !layout.lines.length) continue;
    if (layout.card) {
      filters.push(...cardBoxes(layout, layout.card, lo, frames));
      for (const t of layout.card.texts) {
        const name = `graphic-${index}-${j}-${t.role}.txt`, body = t.lines.join('\n');
        await writeFile(join(dir, name), body);
        const file = g.font ? await libraryFont(root, dir, g.font, body) : undefined;
        filters.push(cardTextFilter(layout, t, name, lo, frames, file ? '' : await graphicFont(body), file));
      }
      continue;
    }
    const name = `graphic-${index}-${j}.txt`;
    await writeFile(join(dir, name), layout.lines.join('\n'));
    const file = g.font ? await libraryFont(root, dir, g.font, g.text) : undefined;
    filters.push(...ruleFilters(layout, lo, frames), textFilter(layout, name, lo, frames, file ? '' : await graphicFont(g.text), file));
  }
  return filters;
}
