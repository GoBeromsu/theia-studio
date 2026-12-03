import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { graphicLayout, graphicsAtFrame, MOTION_ACCENT, MOTION_ACCENT_TEXT, MOTION_WHITE, ruleAt, sequenceGraphics, type EditorGraphic, type EditorGraphicKind, type EditorGraphicStyle, type GraphicLayout } from '../../../contracts/editor-motion.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';
import { motionFilters } from '../src/editor/render-motion.ts';
import v1Snapshot from './editor-motion-v1.snapshot.json' with { type: 'json' };
import { v1Filters, v1Project } from './editor-motion-v1-fixture.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 256_000_000 });
type Px = [number, number, number];
type Rect = { x0: number; y0: number; x1: number; y1: number };
/** Changed against the empty reference frame (the slate, and black bars where the aspect letterboxes it). */
const off = ([r, g, b]: Px, [R, G, B]: Px) => Math.abs(r - R) + Math.abs(g - G) + Math.abs(b - B) > 60;
const faint = ([r, g, b]: Px, [R, G, B]: Px) => Math.abs(r - R) + Math.abs(g - G) + Math.abs(b - B) > 18;
const bright = ([r, g, b]: Px) => r > 120 && g > 120 && b > 120 && Math.abs(r - b) < 40;
const warm = ([r, , b]: Px) => r - b > 40;
const accent = ([r, g, b]: Px) => (r > 120 && g < 90 && b < 120 && r - g > 70) || (r > 220 && g > 150 && g < 215 && b > 165 && b < 230); // brand crimson fill or pink accent_text
const white = ([r, g, b]: Px) => r > 215 && g > 215 && b > 215;
const isAcc = (c: string) => c === MOTION_ACCENT || c === MOTION_ACCENT_TEXT;

function scan0(img: Buffer, W: number, H: number) {
  let n = 0;
  for (let i = 0; i < W * H * 3; i += 3) { const p: Px = [img[i]!, img[i + 1]!, img[i + 2]!]; if (bright(p) || warm(p)) n++; }
  return n;
}
describe('v1 graphics are byte-identical after the template catalogue', () => {
  it.each(['16:9', '9:16', '1:1'] as const)('same FFmpeg filter text and text files for title, lower-third, callout at %s', async (aspect) => {
    // The snapshot was written from the exporter BEFORE kinds/styles were added (font name masked: it is host dependent).
    expect(await v1Filters(v1Project(aspect))).toEqual((v1Snapshot as Record<string, unknown>)[aspect]);
  });
  it('an explicit clean style produces the same filters as no style, and a style changes them', async () => {
    const p = v1Project('16:9'), dir = await mkdtemp(join(tmpdir(), 'cutroom-style-'));
    try {
      const run = (style?: EditorGraphicStyle) => motionFilters({ ...p, graphics: p.graphics!.map(g => (style ? { ...g, style } : g)) }, p.clips[1]!, 300, dir, 1);
      const plain = await run();
      expect(await run('clean')).toEqual(plain);
      expect(await run('bold')).not.toEqual(plain); expect(await run('box')).not.toEqual(plain);
      expect(plain.join('\n')).not.toContain('2.70158'); expect((await run('bold')).join('\n')).toContain('2.70158');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('template catalogue burned by real FFmpeg', () => {
  const api = Fastify(); let root: string, src: EditorAsset;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-templates-'));
    registerEditorMedia(api, root); registerEditorRender(api, root);
    const file = join(root, 'slate.mkv');
    ff('-f', 'lavfi', '-i', 'color=0x405060:s=320x180:r=30:d=14', '-f', 'lavfi', '-i', 'sine=f=330:d=14', '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=slate.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>();
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function render(p: EditorProject) {
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 4800; i++) {
      const s = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error); if (s.status === 'ready') return resolveEditorRender(root, id).path;
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  const TEXT: Record<EditorGraphicKind, string> = {
    title: 'Cutroom 모션 標題', 'lower-third': '고범수 · Beomsu Koh', callout: '구독 Subscribe 登録',
    hook: '3초 안에 끝 Hook 標題', quote: '평범함이 쌓이면 비범함이 된다 Keep going', chapter: '1. 시작 Intro', cta: '구독 Subscribe 登録', term: 'Embedding 임베딩',
  };
  const SLOT = 800, ON = 600;
  function build(aspect: EditorProject['aspect'], list: [EditorGraphicKind, EditorGraphicStyle][]): EditorProject {
    return { version: 1, title: '템플릿', aspect, muted: false, captions: [],
      clips: [{ id: 'main', assetId: src.id, inMs: 0, outMs: list.length * SLOT }],
      graphics: list.map(([kind, style], i): EditorGraphic => ({ id: `g${i}`, clipId: 'main', kind, text: TEXT[kind], startMs: i * SLOT, endMs: i * SLOT + ON, ...(style === 'clean' ? {} : { style }) })) };
  }
  /** Where the layout allows ink (text block + plate + rule, with the slide overshoot and codec fringe as margin). */
  function allowed(l: GraphicLayout): Rect {
    const pad = l.plate?.pad ?? 0, m = 10 + l.shadow + l.stroke + Math.ceil(Math.abs(l.slide) * 0.12);
    const x0 = l.align === 'left' ? Math.min(l.rule?.x ?? Infinity, l.anchorX - pad) - m : l.align === 'right' ? l.width * 0.3 : l.width * 0.03;
    const x1 = l.align === 'right' ? l.anchorX + pad + m : l.width * 0.97;
    return { x0: Math.max(0, Math.floor(x0)), x1: Math.ceil(x1), y0: Math.max(0, Math.min(l.rule?.y ?? Infinity, l.top - pad) - m), y1: Math.min(l.height, l.top + l.lines.length * l.lineHeight + pad + m) };
  }
  async function check(aspect: EditorProject['aspect'], list: [EditorGraphicKind, EditorGraphicStyle][]) {
    const p = build(aspect, list), path = await render(p), seq = sequenceGraphics(p);
    if (process.env.CUTROOM_KEEP) await copyFile(path, join(process.env.CUTROOM_KEEP, `templates-${aspect.replace(':', 'x')}.mp4`));
    expect(seq.map(g => [g.startFrame, g.endFrame])).toEqual(list.map((_, i) => [i * 24, i * 24 + 18]));
    const { width: W, height: H } = graphicLayout(seq[0]!, aspect);
    // One decode per graphic for the six frames we look at (before, in x3, hold, last, after).
    const grab = (frames: number[]) => {
      const wanted = [...new Set(frames.filter(n => n >= 0))].sort((a, b) => a - b);
      const raw = ff('-i', path, '-vf', `select='${wanted.map(n => `eq(n\\,${n})`).join('+')}'`, '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
      expect(raw.length).toBe(wanted.length * W * H * 3);
      return (n: number) => raw.subarray(wanted.indexOf(n) * W * H * 3, (wanted.indexOf(n) + 1) * W * H * 3);
    };
    // The gap after the first graphic shows the bare picture: no light or accent pixels at all.
    const ref = Buffer.from(grab([seq[0]!.endFrame])(seq[0]!.endFrame));
    expect(scan0(ref, W, H)).toBe(0);
    const scan = (img: Buffer, hit: (p: Px, ref: Px) => boolean, inside: Rect | null, outside: Rect | null = null) => {
      let count = 0, minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
      const r = inside ?? { x0: 0, y0: 0, x1: W, y1: H };
      for (let y = Math.max(0, r.y0); y < Math.min(H, r.y1); y++) for (let x = Math.max(0, r.x0); x < Math.min(W, r.x1); x++) {
        if (outside && x >= outside.x0 && x < outside.x1 && y >= outside.y0 && y < outside.y1) continue;
        const i = (y * W + x) * 3; if (!hit([img[i]!, img[i + 1]!, img[i + 2]!], [ref[i]!, ref[i + 1]!, ref[i + 2]!])) continue;
        count++; minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      }
      return { count, minX, minY, maxX, maxY };
    };
    for (const g of seq) {
      const tag = `${aspect} ${g.kind} ${g.style ?? 'clean'}`, l = graphicLayout(g, aspect), box = allowed(l), pad = l.plate?.pad ?? 0;
      const at = grab([g.startFrame - 1, g.startFrame, g.startFrame + 1, g.startFrame + 2, g.startFrame + 9, g.endFrame - 1, g.endFrame]);
      const frames = g.endFrame - g.startFrame, state = (k: number) => graphicsAtFrame(p, g.startFrame + k, seq).find(f => f.graphic.id === g.id)!;
      expect(graphicsAtFrame(p, g.startFrame + 9, seq).map(f => f.graphic.id), tag).toEqual([g.id]);
      // Nothing before its first frame or after its last one, anywhere in the picture.
      if (g.startFrame > 0) expect(scan(at(g.startFrame - 1), off, null).count, `${tag} before`).toBe(0);
      expect(scan(at(g.endFrame), off, null).count, `${tag} after`).toBe(0);
      // Hold: ink inside the layout's box, none outside it.
      const hold = at(g.startFrame + 9);
      expect(scan(hold, off, null, box).count, `${tag} outside`).toBe(0);
      expect(scan(hold, off, box).count, `${tag} inside`).toBeGreaterThan(l.fontSize * l.fontSize * 0.5);
      // The part that moves: an opaque light plate, else the text itself.
      const plateMoves = l.plate && (l.plate.color === MOTION_ACCENT || l.plate.color === MOTION_WHITE);
      const mover = plateMoves ? (l.plate!.color === MOTION_ACCENT ? warm : bright) : isAcc(l.color) ? warm : bright;
      const strict = isAcc(plateMoves ? l.plate!.color : l.color) ? accent : white;
      // Keep the accent/white rule out of the moving part's measurement.
      const zone: Rect = l.rule && l.rule.grow === 'center-x' ? { ...box, y0: l.rule.y + l.rule.h + 2 } : l.rule ? { ...box, x0: l.rule.x + l.rule.w + 2 } : box;
      const mHold = scan(hold, mover, zone), sHold = scan(hold, strict, zone);
      expect(sHold.count, `${tag} full strength`).toBeGreaterThan(l.fontSize * 4);
      expect(mHold.count, `${tag} mover`).toBeGreaterThan(l.fontSize * 8);
      if (plateMoves) {
        expect(Math.abs(mHold.minY - (l.top - pad)), `${tag} plate top`).toBeLessThanOrEqual(3);
        if (l.align === 'left') expect(Math.abs(mHold.minX - (l.anchorX - pad)), `${tag} plate left`).toBeLessThanOrEqual(3);
        if (l.align === 'right') expect(Math.abs(mHold.maxX - (l.anchorX + pad - 1)), `${tag} plate right`).toBeLessThanOrEqual(3);
        if (l.align === 'center') expect(Math.abs((mHold.minX + mHold.maxX + 1) / 2 - l.anchorX), `${tag} plate centre`).toBeLessThanOrEqual(3);
      } else {
        expect(mHold.minY, `${tag} text top`).toBeGreaterThanOrEqual(l.top - l.stroke - 2); expect(mHold.minY).toBeLessThan(l.top + l.lineHeight);
        if (l.align === 'left') { expect(mHold.minX).toBeGreaterThanOrEqual(l.anchorX - l.stroke - 3); expect(mHold.minX).toBeLessThan(l.anchorX + l.fontSize); }
        if (l.align === 'center') expect(Math.abs((mHold.minX + mHold.maxX + 1) / 2 - l.anchorX), `${tag} text centre`).toBeLessThanOrEqual(l.fontSize * 0.25);
      }
      // In: displaced by exactly the shared offset (ease-out cubic, or ease-out back which is past its mark by k=2).
      const wide: Rect = { x0: zone.x0 - Math.abs(l.slide) * (l.rule?.grow === 'down' ? 0 : 1), x1: zone.x1, y0: zone.y0, y1: Math.min(H, zone.y1 + Math.abs(l.slide)) };
      for (const k of [1, 2]) {
        const s = state(k), m = scan(at(g.startFrame + k), mover, l.slideAxis === 'x' ? zone : wide);
        expect(m.count, `${tag} in k=${k}`).toBeGreaterThan(0);
        const moved = l.slideAxis === 'y' ? m.minY - mHold.minY : m.minX - mHold.minX;
        // Left-moving plates start behind their accent bar; only the part past the bar is measured there.
        if (l.slideAxis === 'x' && s.offset < 0 && plateMoves) expect(moved, `${tag} k=${k}`).toBeLessThanOrEqual(1);
        else expect(Math.abs(moved - s.offset), `${tag} offset k=${k}: moved ${moved}, shared ${s.offset}`).toBeLessThanOrEqual(5);
      }
      if (l.ease === 'back') { expect(state(2).offset * l.slide, `${tag} overshoot`).toBeLessThan(0); expect(state(1).offset * l.slide).toBeGreaterThan(0); }
      else expect(state(2).offset * l.slide).toBeGreaterThan(0);
      // Rule: full at hold, still growing at k=0.
      if (l.rule) {
        const ruleHit = l.rule.color === MOTION_ACCENT ? accent : white, zoneR: Rect = { x0: l.rule.x - 2, y0: l.rule.y - 2, x1: l.rule.x + l.rule.w + 2, y1: l.rule.y + l.rule.h + 2 };
        const full = scan(hold, ruleHit, zoneR), early = ruleAt(l.rule, state(0).state.enter), grown = scan(at(g.startFrame), off, zoneR);
        expect(full.count, `${tag} rule`).toBeGreaterThan(l.rule.w * l.rule.h * 0.75);
        expect(early.w * early.h).toBeLessThan(l.rule.w * l.rule.h * 0.6);
        // At k=0 only the grown part of the rule is drawn (a plate sliding across the bar is excluded by measuring plain-text kinds only).
        if (!l.plate) { expect(grown.count, `${tag} rule k=0`).toBeLessThanOrEqual(early.w * early.h + 2 * (early.w + early.h) + 8); }
      }
      // Out: the last frame is at 1/outFrames opacity: still there, clearly fainter, still inside the box.
      const last = at(g.endFrame - 1);
      expect(state(frames - 1).state.opacity, tag).toBeCloseTo(0.25);
      expect(scan(last, off, null, box).count, `${tag} out outside`).toBe(0);
      expect(scan(last, strict, zone).count, `${tag} out`).toBeLessThan(sHold.count * 0.2);
      expect(scan(last, faint, box).count, `${tag} out visible`).toBeGreaterThan(l.fontSize * 4);
    }
  }
  it('16:9: hook, quote, chapter, cta in every tested look, and the old kinds in bold/box', async () => {
    await check('16:9', [['hook', 'clean'], ['hook', 'bold'], ['hook', 'box'], ['quote', 'clean'], ['quote', 'bold'], ['quote', 'box'], ['chapter', 'clean'], ['chapter', 'box'],
      ['cta', 'clean'], ['cta', 'bold'], ['cta', 'box'], ['title', 'bold'], ['title', 'box'], ['lower-third', 'box'], ['callout', 'bold'], ['callout', 'box']]);
  }, 300_000);
  it('9:16: hook, quote, chapter, cta', async () => {
    await check('9:16', [['hook', 'bold'], ['quote', 'clean'], ['chapter', 'clean'], ['cta', 'box'], ['hook', 'clean']]);
  }, 300_000);
  it('1:1: hook, quote, chapter, cta', async () => {
    await check('1:1', [['hook', 'box'], ['quote', 'bold'], ['chapter', 'box'], ['cta', 'clean']]);
  }, 300_000);
});
