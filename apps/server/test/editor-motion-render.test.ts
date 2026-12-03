import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { graphicLayout, graphicsAtFrame, motionState, ruleAt, sequenceGraphics, type EditorGraphic, type SequencedGraphic } from '../../../contracts/editor-motion.ts';
import { registerEditorMedia, resolveEditorAsset } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';
import { graphicFont } from '../src/editor/render-motion.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
type Img = { data: Buffer; w: number; h: number };
type Rect = { x: number; y: number; w: number; h: number };
/** Exact decoded output frame n (global 30fps index) at full resolution. */
const frame = (path: string, n: number, w: number, h: number): Img =>
  ({ data: ff('-i', path, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'), w, h });
const clampRect = (img: Img, r: Rect) => {
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  return { x0, y0, x1: Math.min(img.w, Math.ceil(r.x + r.w)), y1: Math.min(img.h, Math.ceil(r.y + r.h)) };
};
function scan(img: Img, r: Rect, hit: (p: [number, number, number]) => boolean) {
  const { x0, y0, x1, y1 } = clampRect(img, r); let count = 0, sx = 0, sy = 0, minY = Infinity, minX = Infinity, maxX = -1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * img.w + x) * 3; const p: [number, number, number] = [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!];
    if (!hit(p)) continue; count++; sx += x; sy += y; minY = Math.min(minY, y); minX = Math.min(minX, x); maxX = Math.max(maxX, x);
  }
  return { count, cx: count ? sx / count : NaN, cy: count ? sy / count : NaN, minY, minX, maxX };
}
const accent = ([r, g, b]: [number, number, number]) => (r > 120 && g < 90 && b < 120 && r - g > 70) || (r > 220 && g > 150 && g < 215 && b > 165 && b < 230); // brand crimson fill or pink accent_text
const white = ([r, g, b]: [number, number, number]) => r > 215 && g > 215 && b > 215;
const dark = ([r, g, b]: [number, number, number]) => r < 70 && g < 70 && b < 80;
const sha = async (p: string) => createHash('sha256').update(await readFile(p)).digest('hex');

describe('burned motion graphics (real FFmpeg frames)', () => {
  const api = Fastify(); let root: string, src: EditorAsset, srcHash: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-motion-'));
    registerEditorMedia(api, root); registerEditorRender(api, root);
    const file = join(root, 'slate.mkv');
    ff('-f', 'lavfi', '-i', 'color=0x405060:s=320x180:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=slate.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>(); srcHash = await sha(resolveEditorAsset(root, src.id).path);
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function render(p: EditorProject) {
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 2400; i++) {
      const s = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error); if (s.status === 'ready') return { id, ...resolveEditorRender(root, id) };
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  const texts = {
    title: 'Cutroom 모션 タイトル 標題',
    'lower-third': '고범수 · Beomsu Koh — 서비스를 만들고 일과 삶을 기록합니다 Building software',
    callout: '구독 Subscribe 登録',
  } as const;
  const project = (aspect: EditorProject['aspect']): EditorProject => ({
    version: 1, title: '모션', aspect, muted: false,
    // A lead-in clip shifts sequence time, proving graphics follow source clip bounds like captions.
    clips: [{ id: 'lead', assetId: src.id, inMs: 0, outMs: 300 }, { id: 'main', assetId: src.id, inMs: 200, outMs: 2400 }],
    captions: [{ id: 'cap', clipId: 'main', startMs: 1000, endMs: 1800, text: '자막은 그대로 Captions stay' }],
    graphics: [
      { id: 'g-title', clipId: 'main', kind: 'title', text: texts.title, startMs: 200, endMs: 1000 },
      { id: 'g-lower', clipId: 'main', kind: 'lower-third', text: texts['lower-third'], startMs: 1000, endMs: 1800 },
      { id: 'g-call', clipId: 'main', kind: 'callout', text: texts.callout, startMs: 1800, endMs: 2400 },
    ],
  });

  it.each(['16:9', '9:16', '1:1'] as const)('burns title, lower-third and callout with deterministic motion at %s', async (aspect) => {
    const p = project(aspect); const out = await render(p);
    const seq = sequenceGraphics(p); const byKind = (k: EditorGraphic['kind']) => seq.find(g => g.kind === k)!;
    expect(seq.map(g => [g.kind, g.startFrame, g.endFrame])).toEqual([['title', 9, 33], ['lower-third', 33, 57], ['callout', 57, 75]]);
    const [W, H] = [graphicLayout(byKind('title'), aspect).width, graphicLayout(byKind('title'), aspect).height];
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,nb_frames', '-of', 'json', out.path], { encoding: 'utf8' })).streams[0];
    expect([probe.width, probe.height]).toEqual([W, H]); expect(Number(probe.nb_frames)).toBe(75);
    const at = (n: number) => frame(out.path, n, W, H);
    const hold = (g: SequencedGraphic) => Math.floor((g.startFrame + g.endFrame) / 2);

    // Title: rule grows from the centre, text eases up into place; nothing before/after its span.
    const t = byKind('title'), tl = graphicLayout(t, aspect), rule = tl.rule!;
    const ruleBox = { x: rule.x - 4, y: rule.y - 4, w: rule.w + 8, h: rule.h + 8 };
    const textBox = { x: W * 0.06, y: tl.top - tl.slide - 10, w: W * 0.88, h: tl.lines.length * tl.lineHeight + tl.slide * 2 + 20 };
    expect(scan(at(t.startFrame - 1), ruleBox, accent).count).toBe(0);
    expect(scan(at(t.startFrame - 1), textBox, white).count).toBe(0);
    const tHold = at(hold(t)), rHold = scan(tHold, ruleBox, accent);
    expect(rHold.count).toBeGreaterThan(rule.w * rule.h * 0.75);
    expect(rHold.maxX - rHold.minX + 1).toBeGreaterThanOrEqual(rule.w - 3);
    const k = 2, early = at(t.startFrame + k), expected = ruleAt(rule, motionState(k, t.endFrame - t.startFrame).enter);
    const rEarly = scan(early, ruleBox, accent);
    expect(rEarly.maxX - rEarly.minX + 1).toBeLessThan(rule.w - 10);
    expect(Math.abs(rEarly.maxX - rEarly.minX + 1 - expected.w)).toBeLessThanOrEqual(6);
    expect(Math.abs((rEarly.minX + rEarly.maxX) / 2 - (rHold.minX + rHold.maxX) / 2)).toBeLessThanOrEqual(3); // grows from the centre
    const bright = ([r, g, b]: [number, number, number]) => r > 120 && g > 120 && b > 120 && Math.abs(r - b) < 40;
    const inkHold = scan(tHold, textBox, bright), inkEarly = scan(at(t.startFrame + 1), textBox, bright);
    expect(inkHold.count).toBeGreaterThan(800);
    expect(inkHold.minY).toBeGreaterThanOrEqual(tl.top - 2); expect(inkHold.minY).toBeLessThan(tl.top + tl.lineHeight);
    const shift = tl.slide * (1 - motionState(1, t.endFrame - t.startFrame).enter);
    expect(Math.abs(inkEarly.minY - inkHold.minY - shift)).toBeLessThanOrEqual(4); // still sliding up by the shared offset
    expect(scan(at(t.endFrame), ruleBox, accent).count).toBe(0);

    // Lower-third: accent bar grows downward, plate + text slide in from the left above the caption.
    const l = byKind('lower-third'), ll = graphicLayout(l, aspect), bar = ll.rule!;
    expect(ll.lines.length).toBeGreaterThan(1); // wraps multilingual text deterministically
    const barBox = { x: bar.x - 3, y: bar.y - 3, w: bar.w + 6, h: bar.h + 6 };
    expect(scan(at(l.startFrame - 1), barBox, accent).count).toBe(0);
    const lHold = at(hold(l)), bHold = scan(lHold, barBox, accent);
    expect(bHold.count).toBeGreaterThan(bar.w * bar.h * 0.75);
    const bEarly = scan(at(l.startFrame + 2), barBox, accent);
    expect(bEarly.count).toBeGreaterThan(0); expect(bEarly.count).toBeLessThan(bHold.count * 0.95);
    expect(bEarly.minY).toBeLessThanOrEqual(bar.y + 2); // anchored at the top, growing down
    const lText = { x: 0, y: ll.top - 4, w: W, h: ll.lines.length * ll.lineHeight + 8 };
    const lInkHold = scan(lHold, lText, bright), lInkEarly = scan(at(l.startFrame + 1), lText, bright);
    expect(lInkHold.count).toBeGreaterThan(600); expect(lInkHold.minX).toBeGreaterThanOrEqual(ll.anchorX - 4);
    expect(Math.abs(lInkHold.minX - lInkEarly.minX + ll.slide * (1 - motionState(1, l.endFrame - l.startFrame).enter))).toBeLessThanOrEqual(4);
    expect(ll.top + ll.lines.length * ll.lineHeight).toBeLessThan(H * 0.8);
    // Burned caption still present in the same frame, below the lower-third.
    expect(scan(lHold, { x: 0, y: H * 0.8, w: W, h: H * 0.2 }, white).count).toBeGreaterThan(150);
    expect(scan(at(l.endFrame + 1), barBox, accent).count).toBe(0);

    // Callout: accent plate drops in at top-right, white text on it (brand crimson), fades out on its last frames.
    const c = byKind('callout'), cl = graphicLayout(c, aspect), pad = cl.plate!.pad;
    const plateZone = { x: W / 2, y: 0, w: W / 2, h: H * 0.3 };
    expect(scan(at(c.startFrame - 1), plateZone, accent).count).toBe(0);
    const cHold = at(hold(c)), pHold = scan(cHold, plateZone, accent);
    expect(pHold.count).toBeGreaterThan(3000);
    expect(Math.abs(pHold.minY - (cl.top - pad))).toBeLessThanOrEqual(3);
    expect(Math.abs(pHold.maxX - (cl.anchorX + pad - 1))).toBeLessThanOrEqual(3);
    expect(scan(cHold, { x: pHold.minX, y: pHold.minY, w: pHold.maxX - pHold.minX, h: cl.lineHeight * cl.lines.length + 2 * pad }, white).count).toBeGreaterThan(150);
    const pEarly = scan(at(c.startFrame + 3), plateZone, ([r, g, b]) => r > 120 && r - b > 60);
    expect(pHold.minY - pEarly.minY).toBeGreaterThan(Math.abs(cl.slide) * (1 - motionState(3, c.endFrame - c.startFrame).enter) * 0.5);
    const last = at(c.endFrame - 1), probeX = Math.round((pHold.minX + pHold.maxX) / 2), probeY = pHold.minY + 2;
    const hi = cHold.data[(probeY * W + probeX) * 3]!, lo = last.data[(probeY * W + probeX) * 3]!;
    expect(lo).toBeLessThan(hi - 60); // the plate's red channel falls toward the background as it fades out

    // Browser/export parity: the shared helper reports the same visible set the MP4 shows.
    expect(graphicsAtFrame(p, t.startFrame - 1).length).toBe(0);
    expect(graphicsAtFrame(p, hold(l)).map(f => f.graphic.id)).toEqual(['g-lower']);

    // Captions/SRT preserved in sequence time; original media untouched.
    expect(await readFile(out.srtPath, 'utf8')).toBe('1\n00:00:01,100 --> 00:00:01,900\n자막은 그대로 Captions stay\n\n');
    expect(await sha(resolveEditorAsset(root, src.id).path)).toBe(srcHash);
  }, 180_000);

  it('chooses an export font that covers every glyph of mixed-script text', async () => {
    const fc = (family: string, text: string) => execFileSync('fc-list', [`:family=${family}:charset=${[...new Set(Array.from(text.replace(/\s/g, ''), c => c.codePointAt(0)!.toString(16)))].join(' ')}`, 'family'], { encoding: 'utf8' }).trim();
    for (const text of [texts.title, texts['lower-third'], texts.callout, 'Привет, Cutroom!', '中文字幕 테스트']) expect(fc(await graphicFont(text), text), text).not.toBe('');
  });
  it('rejects invalid graphics before rendering and keeps graphic-free projects unchanged', async () => {
    const p = project('16:9');
    for (const bad of [
      { ...p, graphics: [{ ...p.graphics![0]!, endMs: 2500 }] },
      { ...p, graphics: [{ ...p.graphics![0]!, text: 'x'.repeat(61) }] },
      { ...p, graphics: Array.from({ length: 33 }, (_, i) => ({ ...p.graphics![0]!, id: `g${i}` })) },
      { ...p, graphics: [{ ...p.graphics![0]!, kind: 'banner' }] },
    ]) expect((await api.inject({ method: 'POST', url: '/editor/renders', payload: bad })).statusCode).toBe(400);
    const plain = { ...p, aspect: '1:1' as const, graphics: undefined, clips: [p.clips[1]!], captions: [] };
    delete (plain as Partial<EditorProject>).graphics;
    const out = await render(plain);
    expect(scan(frame(out.path, 5, 1080, 1080), { x: 0, y: 0, w: 1080, h: 1080 }, accent).count).toBe(0);
  }, 120_000);
});
