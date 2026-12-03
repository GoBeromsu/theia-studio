import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorProject } from '../editor.ts';
import {
  frameAt, frameShownAt, graphicLayout, graphicsAtFrame, lineGap, MAX_GRAPHICS, motionState, motionTiming, OUTPUT_SIZE, ruleAt,
  sequenceGraphics, validGraphicText, wrapGraphicText, type EditorGraphic,
} from '../editor-motion.ts';

const base = (): EditorProject => ({
  version: 1, title: 'x', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId: 's', inMs: 1000, outMs: 3000 }, { id: 'b', assetId: 's', inMs: 0, outMs: 1000 }],
  captions: [],
});
const g = (over: Partial<EditorGraphic> = {}): EditorGraphic => ({ id: 'g1', clipId: 'a', kind: 'title', text: '제목 Title', startMs: 1200, endMs: 2000, ...over });

describe('EditorProject.graphics contract', () => {
  it('is optional and backward compatible', () => {
    expect(validateEditorProjectShape(base())).toBe(true);
    expect(validateEditorProjectShape({ ...base(), graphics: [] })).toBe(true);
    expect(validateEditorProjectShape({ ...base(), graphics: [g(), g({ id: 'g2', kind: 'lower-third' }), g({ id: 'g3', kind: 'callout', clipId: 'b', startMs: 0, endMs: 1000 })] })).toBe(true);
  });
  it('rejects malformed, out-of-bounds or oversized graphics', () => {
    const bad: unknown[] = [
      null, {}, [null], [g({ kind: 'banner' as EditorGraphic['kind'] })], [g({ clipId: 'zz' })], [g({ startMs: 900 })], [g({ endMs: 3001 })],
      [g({ endMs: 1200 })], [g({ startMs: 1.5 })], [g(), g()], [g({ id: '../x' })], [g({ text: '' })], [g({ text: ' 앞뒤 공백 ' })],
      [g({ text: '줄\n바꿈' })], [g({ text: 'tab\tx' })], [g({ text: 'rtl\u202eoverride' })], [g({ text: 'x'.repeat(61) })],
      [g({ text: 1 as unknown as string })], Array.from({ length: MAX_GRAPHICS + 1 }, (_, i) => g({ id: `g${i}` })),
    ];
    for (const graphics of bad) expect(validateEditorProjectShape({ ...base(), graphics }), JSON.stringify(graphics)?.slice(0, 80)).toBe(false);
    expect(validateEditorProjectShape({ ...base(), graphics: Array.from({ length: MAX_GRAPHICS }, (_, i) => g({ id: `g${i}` })) })).toBe(true);
  });
  it('limits text to 60 code points across scripts', () => {
    expect(validGraphicText('가'.repeat(60))).toBe(true);
    expect(validGraphicText('가'.repeat(61))).toBe(false);
    expect(validGraphicText('𠀋'.repeat(60))).toBe(true); // astral CJK counts once
    expect(validGraphicText('日本語 English 한국어 Español')).toBe(true);
  });
});

describe('sequencing and deterministic motion', () => {
  it('maps source-anchored graphics through clip order and clips to bounds', () => {
    const p = { ...base(), graphics: [g(), g({ id: 'late', clipId: 'b', kind: 'callout', startMs: 500, endMs: 1000 }), g({ id: 'orphan', clipId: 'gone' })] };
    expect(sequenceGraphics(p).map(v => [v.id, v.seqStartMs, v.seqEndMs, v.startFrame, v.endFrame])).toEqual([['g1', 200, 1000, 6, 30], ['late', 2500, 3000, 75, 90]]);
    const reordered = { ...p, clips: [p.clips[1]!, p.clips[0]!] };
    expect(sequenceGraphics(reordered).map(v => [v.id, v.seqStartMs])).toEqual([['late', 500], ['g1', 1200]]);
    const trimmed = { ...p, clips: [{ ...p.clips[0]!, inMs: 1500 }, p.clips[1]!] };
    expect(sequenceGraphics(trimmed)[0]).toMatchObject({ id: 'g1', seqStartMs: 0, seqEndMs: 500 });
    expect(sequenceGraphics({ clips: base().clips })).toEqual([]);
  });
  it('frame helpers agree with the exporter clock', () => {
    // 34ms is frame 1's canonical integer stamp (editor-clock.ts); the legacy float rule said 2.
    expect([frameAt(0), frameAt(33), frameAt(34), frameAt(1000)]).toEqual([0, 1, 1, 30]);
    expect([frameShownAt(0), frameShownAt(33), frameShownAt(34), frameShownAt(1000)]).toEqual([0, 0, 1, 30]);
    for (let ms = 0; ms < 2000; ms++) { const f = frameShownAt(ms); expect(f * 1000 / 30).toBeLessThanOrEqual(ms); expect((f + 1) * 1000 / 30).toBeGreaterThan(ms); }
  });
  it('eases in, holds and fades out deterministically', () => {
    expect(motionTiming(24)).toEqual({ inFrames: 8, outFrames: 6 });
    expect(motionTiming(300)).toEqual({ inFrames: 12, outFrames: 8 });
    expect(motionTiming(1)).toEqual({ inFrames: 1, outFrames: 1 });
    const D = 60, states = Array.from({ length: D }, (_, k) => motionState(k, D));
    for (let k = 1; k < 12; k++) expect(states[k]!.enter).toBeGreaterThan(states[k - 1]!.enter);
    expect(states[0]!.opacity).toBeGreaterThan(0); expect(states[0]!.opacity).toBeLessThan(0.4);
    expect(states.slice(12, D - 8).every(s => s.enter === 1 && s.opacity === 1)).toBe(true);
    expect(states[D - 1]!.opacity).toBeCloseTo(1 / 8); expect(motionState(5, D)).toEqual(motionState(5, D));
  });
  it('lays out every style inside the frame for every aspect and script', () => {
    const samples = ['가'.repeat(60), 'W'.repeat(60), 'Subscribe for more weekly deep dives on agents and editors!', '日本語のテキストと한국어 그리고 English mixed 文字列テスト 確認', '𠀋'.repeat(60)];
    for (const aspect of ['16:9', '9:16', '1:1'] as const) for (const kind of ['title', 'lower-third', 'callout'] as const) for (const text of samples) {
      const l = graphicLayout({ kind, text }, aspect); const [W, H] = OUTPUT_SIZE[aspect];
      expect([l.width, l.height]).toEqual([W, H]);
      expect(l.lines.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
      expect(lineGap(l)).toBeGreaterThanOrEqual(0);
      const pad = l.plate?.pad ?? 0, bottom = l.top + l.lines.length * l.lineHeight + pad;
      expect(l.top - pad).toBeGreaterThanOrEqual(0); expect(bottom).toBeLessThanOrEqual(H * 0.82);
      if (kind === 'lower-third') expect(bottom).toBeLessThanOrEqual(H * 0.8);
      if (l.rule) { expect(l.rule.x).toBeGreaterThanOrEqual(0); expect(l.rule.x + l.rule.w).toBeLessThanOrEqual(W); }
    }
  });
  it('wraps deterministically, preferring spaces for Latin', () => {
    expect(wrapGraphicText('Hello wonderful world of agents', 10)).toEqual(['Hello wonderful', 'world of agents']);
    expect(wrapGraphicText('가나다라마바사', 3)).toEqual(['가나다', '라마바', '사']);
  });
  it('grows rules from the centre or downward', () => {
    const rule = graphicLayout({ kind: 'title', text: 'x' }, '16:9').rule!;
    expect(ruleAt(rule, 0).w).toBe(0); expect(ruleAt(rule, 1)).toEqual({ x: rule.x, y: rule.y, w: rule.w, h: rule.h });
    const half = ruleAt(rule, 0.5); expect(half.x + half.w / 2).toBeCloseTo(rule.x + rule.w / 2, 0);
    const bar = graphicLayout({ kind: 'lower-third', text: 'x' }, '9:16').rule!;
    expect(ruleAt(bar, 0.5)).toMatchObject({ x: bar.x, y: bar.y, h: Math.round(bar.h / 2) });
  });
  it('graphicsAtFrame returns only live graphics with shared offsets', () => {
    const p = { ...base(), graphics: [g(), g({ id: 'lt', kind: 'lower-third', startMs: 1500, endMs: 2500 })] };
    expect(graphicsAtFrame(p, 5)).toEqual([]);
    const live = graphicsAtFrame(p, 20);
    expect(live.map(f => f.graphic.id)).toEqual(['g1', 'lt']);
    expect(live[1]!.offset).toBeLessThan(0); expect(live[0]!.offset).toBe(0);
    expect(graphicsAtFrame(p, 30).map(f => f.graphic.id)).toEqual(['lt']);
  });
});

// ---- Template catalogue (kinds x styles) ----
import v1Snapshot from './editor-motion-v1.snapshot.json' with { type: 'json' };
import { v1Layouts } from './editor-motion-v1-fixture.ts';
import { BACK_C1, BACK_C3, GRAPHIC_KINDS, GRAPHIC_KINDS_V1, GRAPHIC_STYLES, GRAPHIC_TEMPLATES, MAX_GRAPHIC_LINES, MAX_GRAPHIC_TEXT, MOTION_ACCENT, MOTION_ACCENT_TEXT, validGraphicStyle } from '../editor-motion.ts';

/** Kinds drawn as one text block; the glossary card (term) has its own layout tests in editor-term-card.test.ts. */
const PLAIN = GRAPHIC_KINDS.filter(k => k !== 'term');
describe('graphic template catalogue', () => {
  it('keeps the three original kinds first and adds hook, quote, chapter, cta in three styles', () => {
    expect([...GRAPHIC_KINDS]).toEqual(['title', 'lower-third', 'callout', 'hook', 'quote', 'chapter', 'cta', 'term']);
    expect([...GRAPHIC_KINDS_V1]).toEqual(['title', 'lower-third', 'callout']);
    expect([...GRAPHIC_STYLES]).toEqual(['clean', 'bold', 'box']);
    expect(Object.keys(GRAPHIC_TEMPLATES)).toEqual([...GRAPHIC_KINDS]);
    expect(Object.keys(MAX_GRAPHIC_LINES)).toEqual([...GRAPHIC_KINDS]);
    for (const k of GRAPHIC_KINDS) {
      const t = GRAPHIC_TEMPLATES[k];
      expect(t.title).toMatch(/[가-힣]/); expect(t.hint).toMatch(/[가-힣]/);
      expect(Array.from(t.hint).length, k).toBeLessThanOrEqual(12);
      expect(t.defaultMs % 500).toBe(0); expect(t.defaultMs).toBeGreaterThanOrEqual(1000); expect(t.defaultMs).toBeLessThanOrEqual(6000);
      expect(t.maxChars).toBeLessThanOrEqual(MAX_GRAPHIC_TEXT);
      expect(validGraphicText(t.sample)).toBe(true); expect(Array.from(t.sample).length).toBeLessThanOrEqual(t.maxChars);
    }
  });
  it('validates style: optional, one of the three, anything else rejected', () => {
    for (const s of ['clean', 'bold', 'box']) expect(validGraphicStyle(s)).toBe(true);
    for (const s of [undefined, null, '', 'Bold', 'neon', 1, {}]) expect(validGraphicStyle(s)).toBe(false);
    for (const kind of PLAIN) for (const style of GRAPHIC_STYLES) expect(validateEditorProjectShape({ ...base(), graphics: [g({ kind, style })] }), `${kind} ${style}`).toBe(true);
    for (const style of ['neon', '', null, 3]) expect(validateEditorProjectShape({ ...base(), graphics: [g({ style: style as never })] })).toBe(false);
    expect(validateEditorProjectShape({ ...base(), graphics: [g({ kind: 'banner' as never, style: 'bold' })] })).toBe(false);
  });
  it('old projects (three kinds, no style) lay out and animate exactly as before the catalogue', () => {
    expect(JSON.parse(JSON.stringify(v1Layouts()))).toEqual(v1Snapshot);
    for (const kind of GRAPHIC_KINDS_V1) for (const aspect of ['16:9', '9:16', '1:1'] as const)
      expect(graphicLayout({ kind, text: '같은 그림', style: 'clean' }, aspect)).toEqual(graphicLayout({ kind, text: '같은 그림' }, aspect));
  });
  it('every kind x style stays inside the frame for every aspect and script, and above the captions', () => {
    const samples = ['가'.repeat(60), 'W'.repeat(60), 'Subscribe for more weekly deep dives on agents and editors!', '日本語のテキストと한국어 그리고 English mixed 文字列テスト 確認', 'x'];
    for (const aspect of ['16:9', '9:16', '1:1'] as const) for (const kind of PLAIN) for (const style of GRAPHIC_STYLES) for (const text of samples) {
      const l = graphicLayout({ kind, text, style }, aspect); const [W, H] = OUTPUT_SIZE[aspect], tag = `${aspect} ${kind} ${style} ${text.slice(0, 6)}`;
      expect(l.lines.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
      expect(lineGap(l), tag).toBeGreaterThanOrEqual(0);
      const pad = l.plate?.pad ?? 0, over = l.ease === 'back' ? Math.abs(l.slide) * 0.11 : 0, widest = Math.max(...l.lines.map(line => Array.from(line).reduce((n, c) => n + (/^[\x21-\x7e]$/.test(c) ? (/[MW@%]/.test(c) ? 0.94 : 0.64) : /\s/.test(c) ? 0.33 : 1), 0))) * l.fontSize;
      expect(l.top - pad - over, tag).toBeGreaterThanOrEqual(0);
      expect(l.top + l.lines.length * l.lineHeight + pad + over, tag).toBeLessThanOrEqual(H * 0.82);
      const left = l.align === 'center' ? l.anchorX - widest / 2 : l.align === 'right' ? l.anchorX - widest : l.anchorX;
      expect(left - pad - over, tag).toBeGreaterThanOrEqual(0); expect(left + widest + pad + over, tag).toBeLessThanOrEqual(W);
      if (l.rule) { expect(l.rule.x).toBeGreaterThanOrEqual(0); expect(l.rule.x + l.rule.w, tag).toBeLessThanOrEqual(l.align === 'left' ? l.anchorX - pad : W); }
    }
  });
  it('defines each look once: bold is larger, heavier and overshoots; box swaps plates', () => {
    for (const kind of PLAIN) {
      const clean = graphicLayout({ kind, text: '가나다' }, '16:9'), bold = graphicLayout({ kind, text: '가나다', style: 'bold' }, '16:9'), box = graphicLayout({ kind, text: '가나다', style: 'box' }, '16:9');
      expect(clean.ease).toBeUndefined(); expect(box.ease).toBeUndefined(); expect(bold.ease).toBe('back');
      expect(bold.fontSize / clean.fontSize).toBeCloseTo(1.2, 1); expect(bold.stroke).toBeGreaterThan(clean.stroke);
      expect(Math.abs(bold.slide)).toBeGreaterThan(Math.abs(clean.slide)); expect(Math.sign(bold.slide)).toBe(Math.sign(clean.slide));
      expect(box.fontSize).toBe(clean.fontSize); expect(box.plate).toBeDefined(); expect(box.shadow).toBe(0);
      expect(box.plate!.color === clean.plate?.color && box.color === clean.color, kind).toBe(false);
      if (clean.plate?.color === MOTION_ACCENT) { expect(bold.color).toBe(clean.color); expect(box.color).toBe(MOTION_ACCENT_TEXT); }
      else expect(bold.color).toBe(MOTION_ACCENT_TEXT);
    }
    // The four new kinds sit where the catalogue says.
    const at = (kind: EditorGraphic['kind']) => graphicLayout({ kind, text: '가나다' }, '16:9');
    expect(at('hook')).toMatchObject({ align: 'center', anchorX: 960 }); expect(at('hook').fontSize).toBeGreaterThan(at('title').fontSize);
    expect(at('hook').top + at('hook').lineHeight / 2).toBeCloseTo(1080 * 0.42, -1);
    expect(at('quote')).toMatchObject({ align: 'left', slideAxis: 'x' }); expect(at('quote').rule!.grow).toBe('down');
    expect(at('chapter').anchorX).toBeLessThan(1920 * 0.12); expect(at('chapter').top).toBeLessThan(1080 * 0.12); expect(at('chapter').fontSize).toBeLessThan(at('callout').fontSize);
    expect(at('cta')).toMatchObject({ align: 'center', plate: { color: MOTION_ACCENT, opacity: 1 } });
    expect(at('cta').top + at('cta').lineHeight + at('cta').plate!.pad).toBe(Math.round(1080 * 0.72));
  });
  it('ease-out back overshoots once and settles exactly; cubic states are untouched', () => {
    const D = 60, back = Array.from({ length: D }, (_, k) => motionState(k, D, 'back')), cubic = Array.from({ length: D }, (_, k) => motionState(k, D));
    for (let k = 0; k < D; k++) { expect(cubic[k]!.slide).toBe(cubic[k]!.enter); expect(back[k]!.enter).toBe(cubic[k]!.enter); expect(back[k]!.opacity).toBe(cubic[k]!.opacity); }
    expect(Math.max(...back.map(s => s.slide))).toBeGreaterThan(1.05); expect(Math.max(...back.map(s => s.slide))).toBeLessThan(1.11);
    expect(back.slice(11).every(s => Math.abs(s.slide - 1) < 1e-12)).toBe(true);
    const p = 0.5; expect(motionState(5, D, 'back').slide).toBeCloseTo(1 - BACK_C3 * (1 - p) ** 3 + BACK_C1 * (1 - p) ** 2, 12);
    const proj = { ...base(), graphics: [g({ kind: 'hook', style: 'bold' })] }, seq = sequenceGraphics(proj);
    expect(seq[0]!.style).toBe('bold');
    const offs = Array.from({ length: 14 }, (_, k) => graphicsAtFrame(proj, seq[0]!.startFrame + k, seq)[0]!.offset);
    expect(offs[0]).toBeGreaterThan(0); expect(Math.min(...offs)).toBeLessThan(0); expect(offs[13]).toBeCloseTo(0, 9);
  });
});
