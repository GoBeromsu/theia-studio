import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { CAPTION_PRESET_IDS, captionParts, captionSafeArea, captionWordTimes, captionWords, layoutCaption, resolveCaptionStyle, type EditorCaptionStyle } from '../../../contracts/editor-captions.ts';
import { frameAt } from '../../../contracts/editor-clock.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';
import { assEscape, captionFilters } from '../src/editor/render-captions.ts';
import { graphicFont, motionFilters } from '../src/editor/render-motion.ts';
import { chainMeasure, FONT_MAX_BYTES, listFonts, parseFont, registerEditorFonts, resolveFonts } from '../src/editor/fonts.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
type Img = { data: Buffer; w: number; h: number };
type Box = { x: number; y: number; width: number; height: number };
const frame = (path: string, n: number, w: number, h: number): Img =>
  ({ data: ff('-i', path, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'), w, h });
type Px = [number, number, number];
/** Bounding box of the pixels `hit` accepts, inside `area` (default: the whole frame). */
function bbox(img: Img, hit: (p: Px) => boolean, area: Box = { x: 0, y: 0, width: img.w, height: img.h }) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, count = 0;
  const ax0 = Math.max(0, Math.floor(area.x)), ay0 = Math.max(0, Math.floor(area.y)), ax1 = Math.min(img.w, Math.ceil(area.x + area.width)), ay1 = Math.min(img.h, Math.ceil(area.y + area.height));
  for (let y = ay0; y < ay1; y++) for (let x = ax0; x < ax1; x++) {
    const i = (y * img.w + x) * 3;
    if (!hit([img.data[i]!, img.data[i + 1]!, img.data[i + 2]!])) continue;
    count++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  return { count, x0, y0, x1, y1 };
}
const BG: Px = [64, 80, 96];
const ink = (p: Px) => Math.abs(p[0] - BG[0]) > 40 || Math.abs(p[1] - BG[1]) > 40 || Math.abs(p[2] - BG[2]) > 40;
const white = (p: Px) => p[0] > 200 && p[1] > 200 && p[2] > 200;
const crimson = (p: Px) => p[0] > 140 && p[1] < 80 && p[2] < 110 && p[0] - p[1] > 90;
const DIM = { '16:9': { w: 1920, h: 1080 }, '9:16': { w: 1080, h: 1920 } } as const;

describe('styled captions (real FFmpeg frames)', () => {
  const api = Fastify(); let root: string, src: EditorAsset, tall: EditorAsset;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-type-'));
    registerEditorMedia(api, root); registerEditorRender(api, root); registerEditorFonts(api, root);
    const file = join(root, 'slate.mkv');
    ff('-f', 'lavfi', '-i', 'color=0x405060:s=1920x1080:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=slate.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>();
    ff('-f', 'lavfi', '-i', 'color=0x405060:s=1080x1920:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=330:d=2', '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', join(root, 'tall.mkv'));
    const up2 = await api.inject({ method: 'POST', url: '/editor/assets?name=tall.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(join(root, 'tall.mkv')) });
    expect(up2.statusCode, up2.body).toBe(201); tall = up2.json<EditorAsset>();
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function render(p: EditorProject) {
    const res = await api.inject({ method: 'POST', url: '/editor/renders?encoder=x264', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 4800; i++) {
      const s = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error); if (s.status === 'ready') return { id, ...resolveEditorRender(root, id) };
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  const project = (aspect: '16:9' | '9:16', captionStyle: EditorCaptionStyle | undefined, more: Partial<EditorProject> = {}, ms = 1000): EditorProject => ({
    version: 1, id: 'type', title: 'type', aspect, muted: false, clips: [{ id: 'c1', assetId: aspect === '9:16' ? tall.id : src.id, inMs: 0, outMs: ms }],
    captions: [{ id: 'k1', clipId: 'c1', startMs: 0, endMs: ms, text: 'H 자막 스타일을 확인합니다 H' }], ...(captionStyle ? { captionStyle } : {}), ...more,
  } as EditorProject);
  const measured = (style: EditorCaptionStyle) => { const s = resolveCaptionStyle(style); return chainMeasure(resolveFonts(root, s.font, s.weight)); };

  for (const aspect of ['16:9', '9:16'] as const) it(`draws every preset where the contract layout says, inside the safe area (${aspect})`, async () => {
    const dim = DIM[aspect], safe = captionSafeArea(dim);
    for (const preset of CAPTION_PRESET_IDS) {
      // The plain default stores nothing; an override sends it through the styled path.
      const style: EditorCaptionStyle = preset === 'clean-bottom' ? { preset, sizePct: 4.8, stroke: 0, lines: 2 } : { preset };
      const p = project(aspect, style, { translations: { en: { k1: 'H checking the caption style H' } }, captionLang: 'en' });
      const out = await render(p), img = frame(out.path, 10, dim.w, dim.h);
      const parts = captionParts({ text: 'H checking the caption style H', original: 'H 자막 스타일을 확인합니다 H' }, style);
      const l = layoutCaption(parts.primary, style, dim, measured(style), parts.secondary), s = l.style;
      expect(l.lines.length, preset).toBeGreaterThan(0);
      const all = bbox(img, ink), slack = Math.ceil(l.strokePx) + 2;
      expect(all.count, preset).toBeGreaterThan(200);
      // Nothing outside the caption-safe area (Shorts: right 12 %, bottom 20 %, top 10 %).
      expect([all.x0 >= safe.x - slack, all.x1 < safe.x + safe.width + slack, all.y0 >= safe.y - slack, all.y1 < safe.y + safe.height + slack], `${preset} ${aspect} ${JSON.stringify(all)} safe ${JSON.stringify(safe)}`).toEqual([true, true, true, true]);
      if (l.boxes.length) {
        // Boxes: the drawn rectangle is the contract's, within 2 px.
        const b = l.bounds;
        expect([Math.abs(all.x0 - b.x), Math.abs(all.x1 + 1 - (b.x + b.width)), Math.abs(all.y0 - b.y), Math.abs(all.y1 + 1 - (b.y + b.height))].every(d => d <= 2), `${preset} ${aspect} box ${JSON.stringify(all)} vs ${JSON.stringify(b)}`).toBe(true);
      }
      // Text: each line's ink sits in its line box, starting and ending on the measured width ('H' has a ~0.05 em side bearing).
      for (const line of l.lines) {
        const bright = s.color === '#111111' ? (q: Px) => q[0] < 60 && q[1] < 60 && q[2] < 60 : white;
        // The middle band of the line box: with tight leading the neighbours' descenders reach into the edges.
        const t = bbox(img, bright, { x: 0, y: line.y + line.height * 0.3, width: dim.w, height: line.height * 0.4 });
        const tol = Math.ceil(line.fontPx * 0.07) + 2;
        expect(t.count, `${preset} ${aspect} ${line.text}`).toBeGreaterThan(50);
        expect([Math.abs(t.x0 - line.x) <= tol, Math.abs(t.x1 + 1 - (line.x + line.width)) <= tol], `${preset} ${aspect} "${line.text}" ink ${t.x0}..${t.x1} vs ${line.x}..${line.x + line.width}`).toEqual([true, true]);
      }
    }
  }, 600_000);

  it('moves the word box at the predicted frames (hard cut) and stacks original over translation', async () => {
    const style: EditorCaptionStyle = { preset: 'word-pop' }, dim = DIM['16:9'], ms = 2000;
    const p = project('16:9', style, { captions: [{ id: 'k1', clipId: 'c1', startMs: 0, endMs: ms, text: 'now we highlight words' }], translations: { ko: { k1: '이제 단어를 강조합니다 길게 길게' } }, captionLang: 'ko' }, ms);
    const out = await render(p), measure = measured(style);
    const l = layoutCaption('now we highlight words', style, dim, measure, '이제 단어를 강조합니다 길게 길게');
    // Original (spoken) line on top, translation under it, each as wide as its own text.
    expect(l.lines.map(x => x.role)).toEqual(['primary', 'secondary']);
    expect(l.lines[0]!.y).toBeLessThan(l.lines[1]!.y);
    const words = captionWords(l, measure), times = captionWordTimes(words, 0, ms);
    expect(words.map(w => w.text)).toEqual(['now', 'we', 'highlight', 'words']);
    const starts = times.map(t => frameAt(t.startMs));
    expect(starts[0]).toBe(0);
    const boxAt = (n: number) => bbox(frame(out.path, n, dim.w, dim.h), crimson);
    const matches = (b: ReturnType<typeof bbox>, i: number) => { const w = words[i]!; return b.count > 100 && Math.abs(b.x0 - w.x) <= 2 && Math.abs(b.x1 + 1 - (w.x + w.width)) <= 2 && Math.abs(b.y0 - w.y) <= 2 && Math.abs(b.y1 + 1 - (w.y + w.height)) <= 2; };
    for (let i = 0; i < words.length; i++) {
      expect(matches(boxAt(starts[i]!), i), `word ${i} first frame ${starts[i]}: ${JSON.stringify(boxAt(starts[i]!))} vs ${JSON.stringify(words[i])}`).toBe(true);
      const last = (starts[i + 1] ?? 60) - 1;
      expect(matches(boxAt(last), i), `word ${i} last frame ${last}`).toBe(true);
    }
    // Both lines carry white ink with a dark outline around it; the second line is the wider one here.
    const img = frame(out.path, 5, dim.w, dim.h);
    const first = bbox(img, white, { x: 0, y: l.lines[0]!.y, width: dim.w, height: l.lines[0]!.height }), second = bbox(img, white, { x: 0, y: l.lines[1]!.y, width: dim.w, height: l.lines[1]!.height });
    expect(Math.abs(first.x1 - first.x0 - l.lines[0]!.width)).toBeLessThan(12);
    expect(Math.abs(second.x1 - second.x0 - l.lines[1]!.width)).toBeLessThan(12);
    const outline = bbox(img, q => q[0] < 30 && q[1] < 30 && q[2] < 30, l.bounds);
    expect(outline.count).toBeGreaterThan(500);
  }, 300_000);

  it('serves SRT and VTT per language; the default file is unchanged', async () => {
    const p = project('16:9', undefined, { translations: { en: { k1: 'Hello there' } } });
    const out = await render(p);
    const get = (q = '') => api.inject(`/editor/renders/${out.id}/captions${q}`);
    const plain = await get();
    expect(plain.statusCode).toBe(200);
    expect(plain.body).toBe('1\n00:00:00,000 --> 00:00:01,000\nH 자막 스타일을 확인합니다 H\n\n');
    expect(plain.headers['content-disposition']).toBe('attachment; filename="captions.srt"');
    expect((await get('?lang=en')).body).toBe('1\n00:00:00,000 --> 00:00:01,000\nHello there\n\n');
    expect((await get('?lang=en&format=vtt')).body).toBe('WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\nHello there\n\n');
    expect((await get('?format=vtt')).body).toContain('자막 스타일');
    expect((await get('?format=vtt')).headers['content-type']).toContain('text/vtt');
    for (const q of ['?lang=ja', '?format=ass', '?lang=../x']) expect((await get(q)).statusCode, q).toBe(404);
  }, 120_000);

  it('keeps the legacy look byte-identical and burns the chosen language', async () => {
    const dir = join(root, 'legacy'); await mkdir(dir);
    const p = project('16:9', undefined);
    const font = process.platform === 'darwin' ? 'Apple SD Gothic Neo' : 'Noto Sans CJK KR';
    expect(await captionFilters(p, p.clips[0]!, 0, 1920, dir, 0, root)).toEqual([
      `drawtext=font='${font}':textfile=caption-0-0.txt:expansion=none:fontsize=52:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=12:line_spacing=8:text_align=C:x=(w-tw)/2:y=h-th-h*0.07:enable='between(n,0,29)'`]);
    expect(readFileSync(join(dir, 'caption-0-0.txt'), 'utf8')).toBe('H 자막 스타일을 확인합니다 H');
    await captionFilters({ ...p, translations: { en: { k1: 'English' } }, captionLang: 'en' }, p.clips[0]!, 0, 1920, dir, 0, root);
    expect(readFileSync(join(dir, 'caption-0-0.txt'), 'utf8')).toBe('English');
    // Styled: one libass filter per clip; the script names the font files by hash (segment cache key) and text stays data.
    const styled = await captionFilters({ ...p, captionStyle: { preset: 'frost' }, captions: [{ id: 'k1', clipId: 'c1', startMs: 0, endMs: 1000, text: '{\\an8}x \\N y' }] }, p.clips[0]!, 0, 1920, dir, 3, root);
    expect(styled).toEqual(['ass=f=caption-3.ass.txt:fontsdir=cfonts']);
    const script = readFileSync(join(dir, 'caption-3.ass.txt'), 'utf8');
    expect(script).toMatch(/; font pretendard-500 [0-9a-f]{16}/);
    expect(script).toContain('\\{\\an8\\}x \\\u200bN y');
    expect(assEscape('{\\an8}a\\Nb\\h')).toBe('\\{\\an8\\}a\\\u200bNb\\\u200bh');
  });

  it('graphics: no font = the old system-font filter; a font id = the library file', async () => {
    const dir = join(root, 'gfx'); await mkdir(dir);
    const base = { ...project('16:9', undefined), captions: [], graphics: [{ id: 'g1', clipId: 'c1', kind: 'title', text: '제목 Title', startMs: 0, endMs: 1000 }] } as EditorProject;
    const old = await motionFilters(base, base.clips[0]!, 0, dir, 0);
    const text = old.find(f => f.startsWith('drawtext='))!;
    expect(text.startsWith(`drawtext=font='${await graphicFont('제목 Title')}':textfile=graphic-0-0.txt:expansion=none:fontsize=`)).toBe(true);
    expect(old.join(',')).not.toContain('fontfile');
    // Passing a root changes nothing for graphics without a font.
    expect(await motionFilters(base, base.clips[0]!, 0, dir, 0, undefined, root)).toEqual(old);
    const withFont = { ...base, graphics: [{ ...base.graphics![0]!, font: 'default' }] } as EditorProject;
    const now = await motionFilters(withFont, withFont.clips[0]!, 0, dir, 0, undefined, root);
    const pretendard = listFonts(root).find(f => f.id === 'pretendard-700')!;
    expect(now.find(f => f.startsWith('drawtext='))).toBe(text.replace(`font='${await graphicFont('제목 Title')}'`, `fontfile=gfonts/pretendard-700-${pretendard.sha256.slice(0, 8)}.otf`));
    const latin = { ...base, graphics: [{ ...base.graphics![0]!, text: 'Title', font: 'jetbrains-mono' }] } as EditorProject;
    expect((await motionFilters(latin, latin.clips[0]!, 0, dir, 0, undefined, root)).join(',')).toContain('fontfile=gfonts/jetbrains-mono-700-');
  });

  it('font library: bundled list, upload validation, serving, delete', async () => {
    const list = () => api.inject('/editor/fonts').then(r => r.json<{ defaultFamily: string; fonts: { id: string; familyId: string; bundled: boolean; url: string; metricsUrl: string; licence: string; weight: number }[] }>());
    const before = await list();
    expect(before.defaultFamily).toBe('pretendard');
    expect([...new Set(before.fonts.map(f => f.familyId))]).toEqual(['pretendard', 'inter', 'ibm-plex-sans-kr', 'jetbrains-mono']);
    expect(before.fonts.every(f => f.bundled && f.licence.startsWith('OFL-1.1'))).toBe(true);
    expect(before.fonts.filter(f => f.familyId === 'pretendard').map(f => f.weight)).toEqual([400, 500, 600, 700, 800, 900]);
    for (const f of listFonts(root)) expect(parseFont(readFileSync(f.path)).psName, f.id).toBe(f.psName);
    const inter = readFileSync(listFonts(root).find(f => f.id === 'inter-500')!.path);
    const post = (payload: Buffer, type = 'application/octet-stream', name = 'My Font.ttf') => api.inject({ method: 'POST', url: `/editor/fonts?name=${encodeURIComponent(name)}`, headers: { 'content-type': type }, payload });
    const table: [string, Buffer, number, string][] = [
      ['empty', Buffer.alloc(0), 422, 'editor_font_invalid'],
      ['text', Buffer.from('this is not a font at all, just text'), 422, 'editor_font_invalid'],
      ['woff', Buffer.concat([Buffer.from('wOFF'), inter.subarray(4, 4000)]), 422, 'editor_font_invalid'],
      ['collection', Buffer.concat([Buffer.from('ttcf'), inter.subarray(4, 4000)]), 422, 'editor_font_invalid'],
      ['truncated', inter.subarray(0, 5000), 422, 'editor_font_invalid'],
      ['magic only', Buffer.concat([inter.subarray(0, 12), Buffer.alloc(4000)]), 422, 'editor_font_invalid'],
      ['too large', Buffer.concat([inter, Buffer.alloc(FONT_MAX_BYTES)]), 413, 'editor_font_too_large'],
    ];
    for (const [name, body, status, code] of table) {
      const r = await post(body);
      expect([name, r.statusCode, r.json<{ error: { code: string } }>().error.code]).toEqual([name, status, code]);
    }
    expect((await post(inter, 'text/plain')).statusCode).toBe(415);
    const ok = await post(inter); expect(ok.statusCode, ok.body).toBe(201);
    const font = ok.json<{ id: string; family: string; bundled: boolean; url: string; metricsUrl: string; weight: number }>();
    expect(font).toMatchObject({ family: 'My Font', bundled: false, weight: 500 });
    expect(font.id).toMatch(/^inter-500-[0-9a-f]{8}$/);
    expect((await post(inter, undefined, '../../evil.ttf')).json<{ id: string }>().id).toBe(font.id);
    expect((await list()).fonts.filter(f => !f.bundled).map(f => f.id)).toEqual([font.id]);
    const file = await api.inject(font.url.replace('/api', ''));
    expect([file.statusCode, file.headers['cache-control'], file.headers['content-type'], file.rawPayload.length]).toEqual([200, 'public, max-age=31536000, immutable', 'font/ttf', inter.length]);
    const metrics = (await api.inject(font.metricsUrl.replace('/api', ''))).json<{ unitsPerEm: number; advances: number[] }>();
    expect(metrics.unitsPerEm).toBe(2048); expect(metrics.advances.length % 3).toBe(0);
    // A caption style can name the uploaded file; Korean falls back to Pretendard at the nearest weight.
    expect(resolveFonts(root, font.id, 800).map(f => f.id)).toEqual([font.id, 'pretendard-500', 'ibm-plex-sans-kr-500']);
    expect(resolveFonts(root, 'default', 800).map(f => f.id)).toEqual(['pretendard-800', 'ibm-plex-sans-kr-700']);
    expect(resolveFonts(root, 'inter', 600).map(f => f.id)).toEqual(['inter-600', 'pretendard-600', 'ibm-plex-sans-kr-600']);
    expect(resolveFonts(root, 'no-such-font', 400).map(f => f.id)).toEqual(['pretendard-400', 'ibm-plex-sans-kr-400']);
    expect((await api.inject({ method: 'DELETE', url: '/editor/fonts/pretendard-400' })).statusCode).toBe(409);
    expect((await api.inject({ method: 'DELETE', url: `/editor/fonts/${font.id}` })).statusCode).toBe(204);
    expect((await api.inject({ method: 'DELETE', url: `/editor/fonts/${font.id}` })).statusCode).toBe(404);
    expect((await api.inject('/editor/fonts/..%2Fx/file')).statusCode).toBe(404);
    expect((await list()).fonts.every(f => f.bundled)).toBe(true);
  }, 60_000);
});
