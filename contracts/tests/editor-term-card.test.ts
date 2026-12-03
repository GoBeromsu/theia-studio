import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorProject } from '../editor.ts';
import { applyCommands } from '../editor-commands.ts';
import { CAPTION_BANDS, EXPLAINER_ICONS, EXPLAINER_ICON_IDS, cardOverlaps, defaultSubject, graphicLayout, graphicsAtFrame, iconRects, termLayout, validateEditorGraphics, type EditorGraphic } from '../editor-motion.ts';

const base = (graphics: EditorGraphic[]): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 20_000 }], captions: [], graphics } as unknown as EditorProject);
const term = (o: Partial<EditorGraphic> = {}): EditorGraphic => ({ id: 'g', clipId: 'c', kind: 'term', text: 'QMD', def: 'A local search tool for Markdown notes.', ko: '노트 검색', icon: 'search', place: 'left', startMs: 1000, endMs: 4500, ...o });

describe('term card contract', () => {
  it('validates card fields, requires def on term and forbids them elsewhere; old projects are untouched', () => {
    const clips = new Map([['c', { inMs: 0, outMs: 20_000 }]]);
    expect(validateEditorGraphics([term()], clips)).toBe(true);
    expect(validateEditorGraphics([term({ def: undefined })], clips)).toBe(false);
    expect(validateEditorGraphics([term({ icon: 'svg' as never })], clips)).toBe(false);
    expect(validateEditorGraphics([term({ place: 'center' as never })], clips)).toBe(false);
    expect(validateEditorGraphics([term({ def: 'x\ny' })], clips)).toBe(false);
    expect(validateEditorGraphics([term({ ko: '가'.repeat(49) })], clips)).toBe(false);
    expect(validateEditorGraphics([{ ...term(), kind: 'title' }], clips)).toBe(false);
    expect(validateEditorGraphics([{ id: 'a', clipId: 'c', kind: 'title', text: 'Hi', startMs: 0, endMs: 1000 }], clips)).toBe(true);
  });
  it('icons are fixed 9x9 bitmaps merged into few rectangles that cover exactly the ink', () => {
    for (const id of EXPLAINER_ICON_IDS) {
      const rows = EXPLAINER_ICONS[id];
      expect(rows).toHaveLength(9); for (const r of rows) expect(r).toMatch(/^[.#]{9}$/);
      const cells = new Set<string>(); for (const q of iconRects(id)) for (let y = 0; y < q.h; y++) for (let x = 0; x < q.w; x++) { const k = `${q.x + x},${q.y + y}`; expect(cells.has(k)).toBe(false); cells.add(k); }
      expect(cells.size).toBe(rows.join('').split('#').length - 1);
      expect(iconRects(id).length).toBeLessThanOrEqual(24);
    }
  });
  it('side cards clear the default selfie box and the caption lane in 16:9; banners clear it in 9:16', () => {
    for (const aspect of ['16:9', '9:16'] as const) {
      const [W, H] = aspect === '16:9' ? [1920, 1080] : [1080, 1920];
      for (const place of (aspect === '16:9' ? ['left', 'right', 'upper-left', 'upper-right'] : ['top']) as readonly ('left' | 'right' | 'upper-left' | 'upper-right' | 'top')[]) {
        const l = termLayout({ kind: 'term', text: 'Embedding', def: 'Text turned into numbers so similar meanings sit close together.', ko: '뜻이 비슷한 글을 가깝게 두는 숫자 표현', icon: 'vector', place }, aspect), r = l.card!.rect;
        expect(r.x).toBeGreaterThanOrEqual(0); expect(r.x + r.w).toBeLessThanOrEqual(W); expect(r.y).toBeGreaterThanOrEqual(0); expect(r.y + r.h).toBeLessThanOrEqual(H);
        expect(cardOverlaps(r, W, H, defaultSubject(aspect))).toBe(false);
        expect(r.y + r.h <= CAPTION_BANDS.bottom[0] * H || r.y >= CAPTION_BANDS.bottom[1] * H).toBe(true);
        for (const t of l.card!.texts) { expect(t.x).toBeGreaterThanOrEqual(r.x); expect(t.top + t.lines.length * t.lineHeight).toBeLessThanOrEqual(r.y + r.h); }
        expect(graphicLayout({ kind: 'term', text: 'x', def: 'd' }, aspect).card).toBeDefined();
      }
    }
  });
  it('hierarchy: term is the largest tier, definition next, Korean gloss muted; box look is light, bold slides further with ease back', () => {
    const g = { kind: 'term' as const, text: 'QMD', def: 'A search tool.', ko: '검색 도구', icon: 'search' as const };
    const c = termLayout(g, '16:9'), [t, d, k] = c.card!.texts;
    expect(t!.fontSize).toBeGreaterThan(d!.fontSize); expect(d!.fontSize).toBeGreaterThanOrEqual(k!.fontSize); expect(k!.alpha).toBeLessThan(d!.alpha);
    const box = termLayout({ ...g, style: 'box' }, '16:9'), bold = termLayout({ ...g, style: 'bold' }, '16:9');
    expect(box.card!.plate.color).toBe('#FFFFFF'); expect(bold.ease).toBe('back'); expect(Math.abs(bold.slide)).toBeGreaterThan(Math.abs(c.slide));
  });
  it('fades and slides: hidden-ish on the first frame, fully placed on the hold frame, gone after the end', () => {
    const p = base([term()]), start = Math.ceil(1000 * 30 / 1000);
    const first = graphicsAtFrame(p, start)[0]!, hold = graphicsAtFrame(p, start + 40)[0]!;
    expect(first.state.opacity).toBeLessThan(0.5); expect(first.offset).not.toBe(0);
    expect(hold.state.opacity).toBe(1); expect(Math.abs(hold.offset)).toBe(0);
    expect(graphicsAtFrame(p, start + 200)).toHaveLength(0);
  });
  it('add_graphic carries the card fields, needs def for term and refuses them on other kinds', () => {
    const p = base([]);
    const ok = applyCommands(p, [{ op: 'add_graphic', kind: 'term', start_ms: 1000, end_ms: 4000, text: 'QMD', def: 'A search tool.', ko: '검색', icon: 'search', place: 'right' }], { assets: { a: { durationMs: 20_000 } } });
    expect(ok.ok).toBe(true);
    if (ok.ok) { expect(ok.project.graphics![0]).toMatchObject({ kind: 'term', def: 'A search tool.', ko: '검색', icon: 'search', place: 'right' }); expect(validateEditorProjectShape(ok.project)).toBe(true); }
    const noDef = applyCommands(p, [{ op: 'add_graphic', kind: 'term', start_ms: 1000, end_ms: 4000, text: 'QMD' }], { assets: { a: { durationMs: 20_000 } } });
    expect(noDef.ok).toBe(false); if (!noDef.ok) expect(noDef.error.code).toBe('conflicting_fields');
    const wrong = applyCommands(p, [{ op: 'add_graphic', kind: 'title', start_ms: 1000, end_ms: 4000, text: 'QMD', def: 'x' }], { assets: { a: { durationMs: 20_000 } } });
    expect(wrong.ok).toBe(false);
    const badIcon = applyCommands(p, [{ op: 'add_graphic', kind: 'term', start_ms: 1000, end_ms: 4000, text: 'QMD', def: 'x', icon: '<svg/>' }], { assets: { a: { durationMs: 20_000 } } });
    expect(badIcon.ok).toBe(false);
  });
});
