import { describe, expect, it } from 'vitest';
import { applyCommands } from '../editor-commands.ts';
import { chapterParts, evalEx, ffEx, fxLayout, fxRect, fxStateAt, fxTiming, motionAtFrame, isFxFrame, textRect, type FxLayout } from '../editor-motion-fx.ts';
import { GRAPHIC_PLACES, OUTPUT_SIZE, PLACE_SAFE, PROJECT_MOTIONS, graphicsAtFrame, sequenceGraphics, type EditorGraphic, type EditorGraphicKind } from '../editor-motion.ts';
import { validateEditorProjectShape, type EditorProject } from '../editor.ts';
import { evalFf } from './ff-expr.ts';

const KINDS = ['title', 'lower-third', 'callout', 'hook', 'quote', 'chapter', 'cta'] as const satisfies readonly EditorGraphicKind[];
const TEXT: Record<string, string> = { chapter: '2. 에이전트에게 일 맡기기', quote: '평범함이 쌓이면 비범함이 된다 — and it compounds over the years', default: '여기를 보세요 Look here' };
const all = function* () {
  for (const aspect of ['16:9', '9:16'] as const) for (const kind of KINDS) for (const m of PROJECT_MOTIONS) for (const style of [undefined, 'bold', 'box'] as const) for (const place of [undefined, 'top-left', 'right', 'lower', 'center'] as const)
    for (const frames of [90, 20]) yield { aspect, kind, m, style, place, frames, fx: fxLayout({ kind, text: TEXT[kind] ?? TEXT.default!, ...(style ? { style } : {}), ...(place ? { place } : {}) }, aspect, m, frames, 3) };
};

describe('project motion (fx)', () => {
  it('every expression the exporter writes evaluates to exactly the preview value on every frame', () => {
    let checked = 0;
    for (const { fx } of all()) for (const p of fx.pieces) for (const e of [p.opacity, p.dx, p.dy, ...(p.type === 'box' ? [p.reveal] : [])]) {
      const src = ffEx(e, '(n-7)');
      for (let k = 0; k < fx.frames; k++) { expect(evalFf(src, { n: k + 7 })).toBeCloseTo(evalEx(e, k), 5); checked++; }
    }
    expect(checked).toBeGreaterThan(100_000);
  }, 60_000);
  it('timing: pieces settle to full opacity in the hold, fade on the way out, stay inside the graphic, and the dim is gone after 400 ms', () => {
    for (const { fx, frames, kind } of all()) {
      const { inF, outF } = fxTiming(frames), hold = frames - outF - 1, at = (k: number) => fxStateAt(fx, k);
      for (const s of at(hold)) if (!(s.piece.type === 'box' && s.piece.backdrop)) expect(s.opacity, `${kind} ${s.piece.key} ${frames}`).toBeCloseTo(1, 6);
      for (const s of at(frames - 1)) expect(s.opacity).toBeLessThanOrEqual(1 / outF + 1e-9);
      for (const s of at(hold)) { expect(Math.abs(s.dx)).toBeLessThan(1e-6); expect(Math.abs(s.dy)).toBeLessThan(1e-6); }
      const dim = fx.pieces.find((p) => p.type === 'box' && p.backdrop);
      if (dim) { expect(kind).toBe('chapter'); expect(at(12).find((s) => s.piece === dim)!.opacity).toBe(0); expect(at(0).find((s) => s.piece === dim)!.opacity).toBeGreaterThan(0.9); }
      expect(inF).toBeLessThanOrEqual(12);
    }
  });
  it('every piece at an explicit place (and every chapter card) stays in the title-safe area and above the bottom caption band (dim excluded)', () => {
    // An absent place keeps the v1 position of the kind (the v1 lower-third sits lower, on purpose unchanged).
    for (const { fx, aspect, kind, place, m, style } of all()) {
      if (!place && kind !== 'chapter') continue;
      const [W, H] = OUTPUT_SIZE[aspect], r = fxRect(fx), where = `${aspect} ${kind} ${place} ${m} ${style}`;
      expect(r.y, where).toBeGreaterThanOrEqual(Math.round(H * PLACE_SAFE.y0) - 1);
      expect(r.y + r.h, where).toBeLessThan(0.74 * H);
      expect(r.x, where).toBeGreaterThanOrEqual(Math.round(W * 0.04));
      expect(r.x + r.w, where).toBeLessThanOrEqual(Math.round(W * 0.96));
    }
  });
  it('chapter card: index from a leading number or the chapter order, larger type than the v1 tag, accent rule draws on', () => {
    expect(chapterParts('2. 시작하기', 5)).toEqual({ index: '02', title: '시작하기' });
    expect(chapterParts('10 마무리', 1)).toEqual({ index: '10', title: '마무리' });
    expect(chapterParts('시작하기', 3)).toEqual({ index: '03', title: '시작하기' });
    expect(chapterParts('2026년 계획', 1)).toEqual({ index: '01', title: '2026년 계획' });
    const fx = fxLayout({ kind: 'chapter', text: '시작하기' }, '16:9', 'standard', 90, 2);
    const keys = fx.pieces.map((p) => p.key); expect(keys).toEqual(['dim', 'index', 'rule', 'title']);
    const index = fx.pieces[1]!, title = fx.pieces[3]!;
    expect(index.type === 'text' && index.lines).toEqual(['02']);
    expect(title.type === 'text' && title.fontSize).toBeGreaterThan(48);   // v1 chapter tag is 37 px
    const rule = (k: number) => fxStateAt(fx, k)[2]!.rect!.w;
    expect(rule(0)).toBe(0); expect(rule(6)).toBeGreaterThan(0); expect(rule(30)).toBe(fx.pieces[2]!.type === 'box' ? fx.pieces[2]!.rect.w : -1);
  });
  it('quote lines reveal one after another; lively staggers faster than calm', () => {
    const first = (m: 'calm' | 'lively') => {
      const fx = fxLayout({ kind: 'quote', text: '가'.repeat(40) }, '16:9', m, 90), lines = fx.pieces.filter((p) => p.key.startsWith('line'));
      expect(lines.length).toBeGreaterThan(1);
      return lines.map((l) => Array.from({ length: 90 }, (_, k) => k).find((k) => evalEx(l.opacity, k) > 0)!);
    };
    const calm = first('calm'), lively = first('lively');
    for (let i = 1; i < calm.length; i++) { expect(calm[i]!).toBeGreaterThan(calm[i - 1]!); expect(lively[i]! - lively[i - 1]!).toBeLessThan(calm[i]! - calm[i - 1]!); }
  });
  it('callout pops past its rest (ease-out back) in standard but not in calm, then the underline wipes in', () => {
    const fx = (m: 'calm' | 'standard') => fxLayout({ kind: 'callout', text: '여기를 보세요' }, '16:9', m, 90);
    const travel = (l: FxLayout) => Array.from({ length: 12 }, (_, k) => evalEx(l.pieces[0]!.dy, k));
    expect(Math.max(...travel(fx('standard')))).toBeGreaterThan(0);   // drops from above (negative) and overshoots below rest
    expect(Math.max(...travel(fx('calm')))).toBeLessThanOrEqual(1e-9);
    const ul = fx('standard').pieces[1]!; expect(ul.key).toBe('underline');
    expect(fxStateAt(fx('standard'), 5)[1]!.rect!.w).toBe(0); expect(fxStateAt(fx('standard'), 40)[1]!.rect!.w).toBe(ul.type === 'box' ? ul.rect.w : -1);
  });
  it('lower-third: the plate wipes from the bar side, then the text rises', () => {
    const fx = fxLayout({ kind: 'lower-third', text: '고범수 · 개발자' }, '16:9', 'standard', 90);
    expect(fx.pieces.map((p) => p.key)).toEqual(['bar', 'plate', 'text']);
    const s = (k: number) => fxStateAt(fx, k);
    expect(s(0)[1]!.rect!.w).toBeLessThan(s(6)[1]!.rect!.w); expect(s(0)[1]!.rect!.x).toBe(s(6)[1]!.rect!.x);
    expect(s(2)[2]!.opacity).toBe(0); expect(s(8)[2]!.opacity).toBeGreaterThan(0); expect(s(8)[2]!.dy).toBeGreaterThan(0);
    const t = fx.pieces[2]!; if (t.type === 'text') expect(textRect(t).x).toBeGreaterThanOrEqual(fx.pieces[1]!.type === 'box' ? fx.pieces[1]!.rect.x : 0);
  });
  it('no project motion = exactly the v1 frames; with motion, term cards keep v1 motion', () => {
    const graphics: EditorGraphic[] = [{ id: 'a', clipId: 'c', kind: 'quote', text: '인용', startMs: 0, endMs: 3000 }, { id: 't', clipId: 'c', kind: 'term', text: 'RAG', def: 'Retrieval', startMs: 0, endMs: 3000 }];
    const p = { aspect: '16:9' as const, clips: [{ id: 'c', assetId: 'x', inMs: 0, outMs: 3000 }], graphics };
    for (const f of [0, 10, 50]) expect(motionAtFrame(p, f)).toEqual(graphicsAtFrame(p, f, sequenceGraphics(p)));
    const fx = motionAtFrame({ ...p, motion: 'lively' }, 20);
    expect(fx.map((f) => [f.graphic.id, isFxFrame(f)])).toEqual([['a', true], ['t', false]]);
  });
  it('set_sequence motion sets and clears project.motion; the validator accepts only the three values', () => {
    const P: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 1000 }], captions: [] };
    const set = applyCommands(P, [{ op: 'set_sequence', motion: 'lively' }], { assets: { a: { durationMs: 1000 } } });
    expect(set.ok && set.project.motion).toBe('lively');
    const off = applyCommands(set.ok ? set.project : P, [{ op: 'set_sequence', motion: 'off' }], { assets: { a: { durationMs: 1000 } } });
    expect(off.ok && off.project).toEqual(P);
    expect(validateEditorProjectShape({ ...P, motion: 'wild' })).toBe(false);
  });
});
