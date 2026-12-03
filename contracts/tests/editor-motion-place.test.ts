import { describe, expect, it } from 'vitest';
import { applyCommands } from '../editor-commands.ts';
import { CAPTION_BANDS, GRAPHIC_PLACES, OUTPUT_SIZE, PLACE_SAFE, graphicLayout, graphicRect, placeAxes, validateEditorGraphics, type EditorGraphicKind } from '../editor-motion.ts';
import type { EditorProject } from '../editor.ts';

const KINDS = ['title', 'lower-third', 'callout', 'hook', 'quote', 'chapter', 'cta'] as const satisfies readonly EditorGraphicKind[];
const TEXTS = ['짧은 문장', 'A longer line that wraps across the frame 그리고 한국어', '가'.repeat(60)];

describe('graphic places', () => {
  it('every kind x place x style x aspect stays inside the title-safe box and above the bottom caption band', () => {
    for (const aspect of ['16:9', '9:16', '1:1'] as const) {
      const [W, H] = OUTPUT_SIZE[aspect];
      for (const kind of KINDS) for (const place of GRAPHIC_PLACES) for (const style of [undefined, 'bold', 'box'] as const) for (const text of TEXTS) {
        const l = graphicLayout({ kind, text, place, ...(style ? { style } : {}) }, aspect), r = graphicRect(l);
        const where = `${aspect} ${kind} ${place} ${style ?? 'clean'} "${text.slice(0, 8)}"`;
        expect(r.y, where).toBeGreaterThanOrEqual(Math.round(H * PLACE_SAFE.y0));
        expect(r.y + r.h - l.shadow, where).toBeLessThanOrEqual(Math.round(H * PLACE_SAFE.y1));
        expect(r.y + r.h, where).toBeLessThan(CAPTION_BANDS.bottom[0] * H);
        // Horizontal: the estimate may only exceed the margins for centred text (it is centred), never cross the frame.
        const { col } = placeAxes(place);
        if (col === 'left') expect(r.x, where).toBeGreaterThanOrEqual(Math.round(W * PLACE_SAFE.x0));
        if (col === 'right') expect(r.x + r.w, where).toBeLessThanOrEqual(Math.round(W * PLACE_SAFE.x1));
        expect(r.x, where).toBeGreaterThanOrEqual(Math.round(W * 0.05) - 1);
        expect(r.x + r.w, where).toBeLessThanOrEqual(Math.round(W * 0.95) + 1);
        expect(l.lines.length, where).toBeGreaterThan(0);
      }
    }
  });
  it('places differ from each other and an absent place is the legacy layout', () => {
    for (const kind of KINDS) {
      const rects = GRAPHIC_PLACES.map((place) => JSON.stringify(graphicRect(graphicLayout({ kind, text: '여기를 보세요', place }, '16:9'))));
      expect(new Set(rects).size).toBe(GRAPHIC_PLACES.length);
    }
    // callout at top-right is its legacy geometry.
    const legacy = graphicLayout({ kind: 'callout', text: '여기를 보세요' }, '16:9'), placed = graphicLayout({ kind: 'callout', text: '여기를 보세요', place: 'top-right' }, '16:9');
    expect([placed.anchorX, placed.top, placed.fontSize, placed.align, placed.slide, placed.slideAxis]).toEqual([legacy.anchorX, legacy.top, legacy.fontSize, legacy.align, legacy.slide, legacy.slideAxis]);
  });
  it('validation: non-term kinds take GRAPHIC_PLACES, term keeps its card places', () => {
    const clips = new Map([['c', { inMs: 0, outMs: 5000 }]]);
    const g = (o: Record<string, unknown>) => validateEditorGraphics([{ id: 'g', clipId: 'c', kind: 'callout', text: 'x', startMs: 0, endMs: 1000, ...o }], clips);
    expect(g({ place: 'lower-left' })).toBe(true);
    expect(g({ place: 'nowhere' })).toBe(false);
    expect(g({ kind: 'term', def: 'd', place: 'lower-left' })).toBe(false);
    expect(g({ kind: 'term', def: 'd', place: 'upper-left' })).toBe(true);
  });
});

describe('add_graphic place / set_graphic', () => {
  const P: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 10000 }], captions: [], graphics: [{ id: 'g1', clipId: 'c', kind: 'callout', text: '보세요', startMs: 1000, endMs: 3000 }] };
  const run = (commands: unknown[]) => applyCommands(P, commands, { assets: { a: { durationMs: 10_000 } } }) as unknown as { ok: boolean; project: EditorProject; error: { code: string } };
  it('add_graphic stores a place on any kind and refuses a place the kind does not take', () => {
    const ok = run([{ op: 'add_graphic', kind: 'quote', start_ms: 4000, end_ms: 6000, text: '인용', place: 'upper-right' }]);
    expect(ok.project.graphics!.at(-1)!.place).toBe('upper-right');
    const bad = run([{ op: 'add_graphic', kind: 'term', start_ms: 4000, end_ms: 6000, text: 'RAG', def: 'retrieval', place: 'lower-left' }]);
    expect(bad.error.code).toBe('conflicting_fields');
  });
  it('set_graphic moves, retimes and clears the place', () => {
    const moved = run([{ op: 'set_graphic', graphic_id: 'g1', place: 'left', start_ms: 1500, end_ms: 2500 }]);
    expect(moved.project.graphics![0]).toEqual({ id: 'g1', clipId: 'c', kind: 'callout', text: '보세요', startMs: 1500, endMs: 2500, place: 'left' });
    const back = run([{ op: 'set_graphic', graphic_id: 'g1', place: 'left' }, { op: 'set_graphic', graphic_id: 'g1', clear: ['place'] }]);
    expect(back.project.graphics![0]).toEqual(P.graphics![0]);
    expect(run([{ op: 'set_graphic', graphic_id: 'g1' }]).error.code).toBe('empty_patch');
    expect(run([{ op: 'set_graphic', graphic_id: 'nope', place: 'left' }]).error.code).toBe('unknown_graphic');
    expect(run([{ op: 'set_graphic', graphic_id: 'g1', place: 'left', clear: ['place'] }]).error.code).toBe('conflicting_fields');
  });
});
