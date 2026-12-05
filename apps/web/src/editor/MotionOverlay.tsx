import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { FONT_ADVANCE, frameShownAt, GRAPHIC_TEMPLATES, graphicsAtFrame, MOTION_FPS, sequenceGraphics, type EditorGraphic, type GraphicFrame } from '../../../../contracts/editor-motion.ts';
import { isFxFrame, motionAtFrame, type FxFrame } from '../../../../contracts/editor-motion-fx.ts';
import { fontFamilyFor, useCaptionFonts } from './CaptionLayer.tsx';
import './motion.css';

/** Output px -> container width units, so the overlay scales exactly like the burned 1920/1080 raster. */
const cq = (px: number, width: number) => `${(px / width) * 100}cqw`;
function hexAlpha(hex: string, a: number) {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255} / ${a})`;
}
/** Glossary card: plate, icon tile with pixel glyph and three text tiers, positioned with the same integer geometry the exporter draws. */
function CardGraphic({ f }: { f: GraphicFrame }) {
  const { layout: l, state } = f, card = l.card!, W = l.width, off = Math.round(l.slide * (1 - (state.slide)));
  const book = useCaptionFonts(!!f.graphic.font), family = f.graphic.font ? fontFamilyFor(book, f.graphic.font, 700) : undefined;
  const dx = l.slideAxis === 'x' ? off : 0, dy = l.slideAxis === 'y' ? off : 0;
  const box = (q: { x: number; y: number; w: number; h: number }, bg: string, alpha = 1): CSSProperties => ({ position: 'absolute', left: cq(q.x + dx, W), top: cq(q.y + dy, W), width: cq(q.w, W), height: cq(q.h, W), background: alpha === 1 ? bg : hexAlpha(bg, alpha) });
  return <div className="ed-motion ed-motion-term" data-graphic-id={f.graphic.id} data-kind="term" data-style={f.graphic.style} data-place={card.place} data-display={f.graphic.display ?? 'card'} style={{ opacity: state.opacity }}>
    <i className="ed-motion-card" style={box(card.rect, card.plate.color, card.plate.opacity)}/>
    <i className="ed-motion-tile" style={box({ ...card.tile, w: card.tile.size, h: card.tile.size }, card.tile.color)}/>
    {card.glyph.map((q, i) => <i key={i} className="ed-motion-glyph" style={box(q, q.color)}/>)}
    {card.texts.map(t => <div key={t.role} className={`ed-motion-text ed-motion-term-${t.role}`} style={{
      left: cq(t.x + dx, W), ...(t.align === 'center' ? { transform: 'translateX(-50%)', textAlign: 'center' as const, whiteSpace: 'pre' as const } : {}), top: cq(t.top + dy - (t.lineHeight - Math.round(t.fontSize * FONT_ADVANCE)) / 2, W), fontSize: cq(t.fontSize, W), lineHeight: cq(t.lineHeight, W), color: hexAlpha(t.color, t.alpha),
      WebkitTextStroke: t.stroke ? `${cq(t.stroke * 2, W)} ${hexAlpha(t.color, t.alpha)}` : undefined, ...(family ? { fontFamily: family, fontWeight: 'normal' as const } : {}) }}>{t.lines.join('\n')}</div>)}
  </div>;
}
/** Project-motion graphic: the contract's pieces at this frame, boxes first then text, same integer boxes and expression values as the export. */
function FxGraphic({ f }: { f: FxFrame }) {
  const W = f.fx.width, book = useCaptionFonts(!!f.graphic.font), family = f.graphic.font ? fontFamilyFor(book, f.graphic.font, 700) : undefined;
  const ordered = [...f.states.filter(s => s.piece.type === 'box' && !s.piece.over), ...f.states.filter(s => s.piece.type === 'text'), ...f.states.filter(s => s.piece.type === 'box' && s.piece.over)];
  return <div className={`ed-motion ed-motion-${f.fx.kind} ed-motion-fx`} data-graphic-id={f.graphic.id} data-kind={f.fx.kind} data-style={f.graphic.style} data-place={f.graphic.place ?? 'default'}>
    {ordered.map(s => {
      const p = s.piece;
      if (p.type === 'box') {
        const q = s.rect!, a = Math.round(p.alpha * s.opacity * 1000) / 1000;
        if (q.w < 1 || q.h < 1 || a <= 0) return null;
        return <i key={p.key} className="ed-motion-fx-box" data-piece={p.key} style={{ position: 'absolute', left: cq(q.x, W), top: cq(q.y, W), width: cq(q.w, W), height: cq(q.h, W), background: hexAlpha(p.color, a) }}/>;
      }
      const pad = p.plate?.pad ?? 0, leading = (p.lineHeight - Math.round(p.fontSize * FONT_ADVANCE)) / 2;
      const move = `translate(${cq(s.dx, W)}, ${cq(s.dy, W)})`;
      const style: CSSProperties = {
        top: cq(p.top - pad - leading, W), padding: cq(pad, W), fontSize: cq(p.fontSize, W), lineHeight: cq(p.lineHeight, W), color: hexAlpha(p.color, p.alpha), opacity: s.opacity,
        WebkitTextStroke: p.stroke ? `${cq(p.stroke * 2, W)} ${hexAlpha(p.color, p.alpha)}` : undefined, textAlign: p.align,
        textShadow: p.shadow ? `0 ${cq(p.shadow, W)} 0 rgb(0 0 0 / .55)` : undefined, background: p.plate ? hexAlpha(p.plate.color, p.plate.opacity) : undefined,
        ...(family ? { fontFamily: family, fontWeight: 'normal' as const } : {}),
        ...(p.align === 'center' ? { left: cq(p.x, W), transform: `translateX(-50%) ${move}` } : p.align === 'right' ? { right: cq(W - p.x - pad, W), transform: move } : { left: cq(p.x - pad, W), transform: move }),
      };
      return <div key={p.key} className="ed-motion-text" data-piece={p.key} style={style}>{p.lines.join('\n')}</div>;
    })}
  </div>;
}
function Graphic({ f }: { f: GraphicFrame }) {
  return f.layout.card ? <CardGraphic f={f}/> : <TextGraphic f={f}/>;
}
/** Card and text previews keep independent font-hook lifecycles when the same tile changes kind. */
function TextGraphic({ f }: { f: GraphicFrame }) {
  const { layout: l, state, offset, rule } = f, W = l.width;
  // A graphic that names a library font is drawn with that file (weight 700, like the export); others keep the system stack of motion.css.
  const book = useCaptionFonts(!!f.graphic.font), family = f.graphic.font ? fontFamilyFor(book, f.graphic.font, 700) : undefined;
  const pad = l.plate?.pad ?? 0, leading = (l.lineHeight - Math.round(l.fontSize * FONT_ADVANCE)) / 2;
  const slide = l.slideAxis === 'x' ? `translateX(${cq(offset, W)})` : `translateY(${cq(offset, W)})`;
  const text: CSSProperties = {
    top: cq(l.top - pad - leading, W), padding: cq(pad, W), fontSize: cq(l.fontSize, W), lineHeight: cq(l.lineHeight, W), color: l.color,
    WebkitTextStroke: `${cq(l.stroke * 2, W)} ${l.color}`, textAlign: l.align,
    textShadow: l.shadow ? `0 ${cq(l.shadow, W)} 0 rgb(0 0 0 / .55)` : undefined,
    background: l.plate ? hexAlpha(l.plate.color, l.plate.opacity) : undefined,
    ...(family ? { fontFamily: family, fontWeight: 'normal' as const } : {}),
    ...(l.align === 'center' ? { left: cq(l.anchorX, W), transform: `translateX(-50%) ${slide}` }
      : l.align === 'right' ? { right: cq(W - l.anchorX - pad, W), transform: slide } : { left: cq(l.anchorX - pad, W), transform: slide }),
  };
  return <div className={`ed-motion ed-motion-${l.kind}`} data-graphic-id={f.graphic.id} data-kind={l.kind} data-style={f.graphic.style} data-place={f.graphic.place ?? 'default'} style={{ opacity: state.opacity }}>
    {rule && rule.w > 0 && rule.h > 0 && <i className="ed-motion-rule" style={{ left: cq(rule.x, W), top: cq(rule.y, W), width: cq(rule.w, W), height: cq(rule.h, W), background: l.rule?.color }}/>}
    <div className="ed-motion-text" style={text}>{l.lines.join('\n')}</div>
  </div>;
}
/** Program-monitor overlay: renders the same frame-quantized motion state that the exporter burns in. */
export function MotionOverlay({ project, timeMs }: { project: Pick<EditorProject, 'clips' | 'aspect' | 'graphics' | 'motion'>; timeMs: number }) {
  const sequenced = useMemo(() => sequenceGraphics(project), [project.clips, project.graphics]);
  if (!sequenced.length) return null;
  const frames = motionAtFrame(project, frameShownAt(timeMs), sequenced);
  if (!frames.length) return null;
  return <div className="ed-motion-layer" aria-hidden="true">{frames.map(f => isFxFrame(f) ? <FxGraphic key={f.graphic.id} f={f}/> : <Graphic key={f.graphic.id} f={f}/>)}</div>;
}

const PREVIEW_LEAD = 6, PREVIEW_TAIL = 12;
/** One graphic on its own, for gallery tiles: the same layout and motion maths as the monitor, in a box of the output aspect.
 * Still on the hold frame until `play`; then it loops in → hold → out on the 30fps clock (never under prefers-reduced-motion). */
export function GraphicPreview({ kind, style, text, aspect = '16:9', play = false, card }: Pick<EditorGraphic, 'kind' | 'style'> & { card?: Partial<Pick<EditorGraphic, 'def' | 'ko' | 'icon' | 'place'>>; text?: string; aspect?: EditorProject['aspect']; play?: boolean }) {
  const ms = Math.min(GRAPHIC_TEMPLATES[kind].defaultMs, 2000), total = Math.round((ms * MOTION_FPS) / 1000);
  const [tick, setTick] = useState<number | null>(null);
  useEffect(() => {
    if (!play || typeof window === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setTick(null); return; }
    const t0 = performance.now(), span = PREVIEW_LEAD + total + PREVIEW_TAIL; let id = 0;
    const step = (now: number) => { setTick(Math.floor(((now - t0) * MOTION_FPS) / 1000) % span); id = requestAnimationFrame(step); };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [play, total]);
  const project = useMemo(() => ({ aspect, clips: [{ id: 'c', assetId: 'preview', inMs: 0, outMs: ms }],
    graphics: [{ id: 'g', clipId: 'c', kind, text: (text ?? '').trim() || GRAPHIC_TEMPLATES[kind].sample, startMs: 0, endMs: ms, ...(style && style !== 'clean' ? { style } : {}), ...(kind === 'term' ? { ...GRAPHIC_TEMPLATES.term.sampleTerm, ...card } : {}) }] }), [aspect, kind, style, text, ms, card]);
  const frame = tick === null ? Math.floor(total / 2) : tick - PREVIEW_LEAD;
  const [w, h] = aspect === '16:9' ? [16, 9] : aspect === '9:16' ? [9, 16] : [1, 1];
  return <div className="ed-motion-preview" data-kind={kind} data-style={style ?? 'clean'} style={{ aspectRatio: `${w} / ${h}` }} aria-hidden="true">
    {graphicsAtFrame(project, frame).map(f => <Graphic key={f.graphic.id} f={f}/>)}
  </div>;
}
