// Shorts batch and templates: deterministic picks that never overlap, six templates as valid command lists with
// captions inside the conservative Shorts zone, draft rows, idempotency, and one real-FFmpeg render (x264).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import { durationOf, sequenceCaptions, validateEditorProjectShape, type EditorAsset, type EditorProject, type EditorRender, type ProjectFile } from '../../../contracts/editor.ts';
import { layoutCaption, resolveCaptionStyle } from '../../../contracts/editor-captions.ts';
import { COMMANDS, applyCommands } from '../../../contracts/editor-commands.ts';
import { activeFraming } from '../../../contracts/editor-framing.ts';
import { sequenceGraphics } from '../../../contracts/editor-motion.ts';
import { makeShort } from '../../../contracts/editor-shorts.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';
import { batchRanges, batchTitle, registerEditorShorts, shortsTools, type ShortsBatchResult, type ShortsServices } from '../src/editor/shorts.ts';
import {
  CAPTION_FIT, SHORTS_FRAME, SHORTS_ZONE, SHORT_TEMPLATES, SHORT_TEMPLATE_IDS, applyShortTemplate, captionsOutside, estimateCaptionWidth, fitCaptionSize, shortTemplate, shortsZone, templateCommands,
} from '../src/editor/shorts-templates.ts';

// 24 spoken sentences of 4.5 s every 5 s on a 120 s sequence (three clips of one asset).
const LINES = ['왜 이렇게 될까요?', '속도가 3배 빨라집니다.', '하지만 조심해야 합니다.', '여러분 차례입니다.', '여기서 끝냅니다.', '다음으로 넘어갑니다.'];
const WORDS = Array.from({ length: 24 }, (_, i) => `${LINES[i % LINES.length]!.slice(0, -1)} ${i + 1}번${LINES[i % LINES.length]!.slice(-1)}`);
const project = (assetId: string): EditorProject => ({
  version: 1, title: '긴 영상', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId, inMs: 0, outMs: 40_000 }, { id: 'b', assetId, inMs: 40_000, outMs: 80_000 }, { id: 'c', assetId, inMs: 80_000, outMs: 120_000 }],
  captions: WORDS.map((text, i) => ({ id: `k${i + 1}`, clipId: i < 8 ? 'a' : i < 16 ? 'b' : 'c', startMs: i * 5000, endMs: i * 5000 + 4500, text })),
});
const fakes: ShortsServices = {
  analyzeSilence: async (_root, p) => p.clips.map((c) => ({ clipId: c.id, ranges: [] })),
  analyzeLoudness: async (_root, p) => p.clips.map((c, i) => ({ clipId: c.id, integratedLufs: -16 - 3 * i, truePeakDb: -2 })),
};
const errors = (a: FastifyInstance) => a.setErrorHandler((err, _q, rep) => rep.status(err instanceof HttpError ? err.status : ((err as { statusCode?: number }).statusCode ?? 500)).send({ error: { code: (err as { code?: string }).code, message: (err as Error).message } }));

let root: string, app: FastifyInstance, asset: EditorAsset, base: EditorProject;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cutroom-shorts-batch-'));
  app = Fastify(); errors(app);
  registerEditorMedia(app, root); registerEditorRender(app, root); registerEditorProjects(app, root);
  registerEditorShorts(app, root, fakes);
  await app.ready();
  const file = join(root, 'long.mkv');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=120', '-f', 'lavfi', '-i', 'sine=f=330:d=120', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  const up = await app.inject({ method: 'POST', url: '/editor/assets?name=long.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
  expect(up.statusCode, up.body).toBe(201);
  asset = up.json<EditorAsset>(); base = project(asset.id);
  expect(validateEditorProjectShape(base)).toBe(true);
}, 120_000);
afterAll(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
const post = async (url: string, payload: unknown) => { const r = await app.inject({ method: 'POST', url, payload: payload as object }); return { status: r.statusCode, body: r.json() }; };
const seed = async (p: EditorProject = base) => (await post('/editor/projects', { project: p })).body.id as string;
const files = () => readdirSync(join(root, 'projects')).length;
const drafts = () => { try { return JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8')).drafts as { draftId: string; sourceId: string; createdAt: string }[]; } catch { return []; } };
const read = (id: string) => JSON.parse(readFileSync(join(root, 'projects', `${id}.json`), 'utf8')) as ProjectFile;
const evidence = async () => ({ silence: await fakes.analyzeSilence(root, base), loudness: (await fakes.analyzeLoudness(root, base)).map((l) => ({ clipId: l.clipId, integratedLufs: l.integratedLufs })) });

describe('short templates (pure)', () => {
  const short = () => makeShort(base, { startMs: 5000, endMs: 44_500 });
  it('lists six templates and none rests captions on the bottom line', () => {
    expect(SHORT_TEMPLATE_IDS).toEqual(['clean', 'creator-bold', 'podcast', 'tutorial', 'quote', 'minimal']);
    for (const t of SHORT_TEMPLATES) {
      expect(t.title).toBeTruthy(); expect(t.hint.length).toBeGreaterThan(8);
      expect(['lower', 'middle', 'top']).toContain(t.caption.position);
      expect(resolveCaptionStyle({ preset: t.caption.preset }).preset).toBe(t.caption.preset);
    }
    expect(shortTemplate('podcast').zoom).toBe(1); // whole 16:9 picture on black; no blur-pad exists in the contract
    expect(SHORT_TEMPLATES.filter((t) => t.hook).map((t) => t.id)).toEqual(['podcast', 'tutorial', 'quote']);
  });
  it.each(SHORT_TEMPLATE_IDS.map((id) => [id]))('%s: only existing commands, a valid 9:16 project, captions inside the zone', (id) => {
    const s = short();
    const frozen = JSON.stringify(s);
    const { commands } = templateCommands(s, id, { title: batchTitle('제목', 1), hookText: '3초 안에 끝냅니다' });
    expect(commands.length).toBeGreaterThanOrEqual(2);
    for (const c of commands) expect(Object.keys(COMMANDS)).toContain(c.op);
    expect(JSON.stringify(templateCommands(short(), id, { title: batchTitle('제목', 1), hookText: '3초 안에 끝냅니다' }).commands)).toBe(JSON.stringify(commands));
    const done = applyShortTemplate(s, id, { title: batchTitle('제목', 1), hookText: '3초 안에 끝냅니다' });
    if (!done.ok) throw Error(done.hint);
    expect(JSON.stringify(s)).toBe(frozen); // input untouched
    const p = done.project, t = shortTemplate(id);
    expect(validateEditorProjectShape(p)).toBe(true);
    expect(p.aspect).toBe('9:16'); expect(p.title).toBe('제목 · 쇼츠 1'); expect(durationOf(p)).toBe(39_500);
    expect(done.captionsOutside).toBe(0); expect(done.notes).toEqual([]);
    // Captions: the contract layout puts every line inside the conservative zone (top 15 %, bottom 22 %, right 14 % clear).
    const zone = shortsZone();
    expect(zone).toEqual({ x: 54, y: 288, width: 875, height: 1210 });
    const caps = sequenceCaptions(p); expect(caps.length).toBeGreaterThan(4);
    expect(p.captionStyle?.preset ?? 'clean-bottom').toBe(t.caption.preset);
    for (const c of caps) {
      const l = layoutCaption(c.text, p.captionStyle, SHORTS_FRAME, estimateCaptionWidth);
      expect(l.overflow).toBe(false); expect(l.lines.length).toBeLessThanOrEqual(2);
      expect(l.bounds.x - l.strokePx).toBeGreaterThanOrEqual(zone.x);
      expect(l.bounds.y - l.strokePx).toBeGreaterThanOrEqual(SHORTS_FRAME.h * SHORTS_ZONE.top);
      expect(l.bounds.x + l.bounds.width + l.strokePx).toBeLessThanOrEqual(SHORTS_FRAME.w * (1 - SHORTS_ZONE.right));
      expect(l.bounds.y + l.bounds.height + l.strokePx).toBeLessThanOrEqual(SHORTS_FRAME.h * (1 - SHORTS_ZONE.bottom));
      expect(l.fontPx).toBeGreaterThanOrEqual(50); expect(l.fontPx).toBeLessThanOrEqual(90);
    }
    // Framing: the template's punch-in on every clip; podcast shows the whole picture.
    expect(p.clips.map((c) => activeFraming(c)?.zoom ?? 1)).toEqual(p.clips.map(() => t.zoom));
    const g = sequenceGraphics(p);
    if (t.hook) expect(g.map((x) => [x.kind, x.style, x.seqStartMs, x.seqEndMs, x.text])).toEqual([[t.hook.kind, t.hook.style, 0, t.hook.ms, '3초 안에 끝냅니다']]);
    else expect(g).toEqual([]);
    const fades = [p.clips[0]!.videoFade?.inMs ?? 0, p.clips.at(-1)!.videoFade?.outMs ?? 0];
    expect(fades).toEqual(t.fade ? [t.fade.inMs, t.fade.outMs] : [0, 0]);
    // An ordinary project: the next edit is just another command.
    expect(applyCommands(p, [{ op: 'set_caption_style', preset: 'documentary' }], { assets: {} }).ok).toBe(true);
  });
  it('shrinks captions that would leave the zone and says so when even the smallest size cannot hold them', () => {
    const t = shortTemplate('creator-bold');
    expect(fitCaptionSize(['짧은 자막'], t)).toEqual({ sizePct: 4.2, outside: 0 });
    const long = '가나다라마바사아자차카 가나다라마바사아자차카'; // two lines of eleven full-width glyphs
    const fit = fitCaptionSize([long], t);
    expect(fit.outside).toBe(0); expect(fit.sizePct).toBeLessThan(4.2); expect(fit.sizePct).toBeGreaterThanOrEqual(CAPTION_FIT.minSizePct);
    expect(captionsOutside([long], { preset: t.caption.preset, sizePct: 4.2, position: 'middle', maxCharsPerLine: 12, lines: 2 })).toBe(1);
    const huge = Array.from({ length: 12 }, () => '가나다라마바사').join(' ');
    expect(fitCaptionSize([huge], t)).toEqual({ sizePct: CAPTION_FIT.minSizePct, outside: 1 });
    const s = { ...short(), captions: short().captions.map((c, i) => (i ? c : { ...c, text: huge })) };
    const done = applyShortTemplate(s, 'creator-bold');
    expect(done.ok && done.captionsOutside).toBe(1); expect(done.ok && done.notes[0]).toContain('안전 구역');
    // Position 'bottom' rests on the contract's 20 % line, below the 22 % zone: that is why no template uses it.
    expect(captionsOutside(['짧은 자막'], { preset: 'subtitle-box', sizePct: 3.4, position: 'bottom' })).toBe(1);
  });
  it('keeps a clip anchor, clears a punch-in for podcast, skips a card that has no room, and can leave framing alone', () => {
    const s = short();
    const framed = { ...s, clips: s.clips.map((c, i) => (i ? c : { ...c, framing: { zoom: 1.3, x: 0.2, y: 0.4 } })) };
    const clean = applyShortTemplate(framed, 'clean');
    expect(clean.ok && clean.project.clips.map((c) => c.framing)).toEqual([{ zoom: 1.8, x: 0.2, y: 0.4 }, { zoom: 1.8, x: 0.5, y: 0.5 }]);
    const pod = applyShortTemplate(framed, 'podcast');
    expect(pod.ok && pod.project.clips.every((c) => !c.framing)).toBe(true);
    const kept = applyShortTemplate(framed, 'clean', { keepFraming: true });
    expect(kept.ok && kept.project.clips.map((c) => c.framing?.zoom)).toEqual([1.3, undefined]);
    const zoomed = applyShortTemplate(framed, 'podcast', { zoom: 9 });
    expect(zoomed.ok && zoomed.project.clips.map((c) => c.framing?.zoom)).toEqual([2.5, 2.5]);
    const taken = applyCommands(s, [{ op: 'add_graphic', kind: 'hook', start_ms: 500, end_ms: 1500, text: '이미 있음' }], { assets: {} });
    if (!taken.ok) throw Error(taken.error.hint);
    const quote = applyShortTemplate(taken.project, 'quote');
    expect(quote.ok && quote.project.graphics).toHaveLength(1); expect(quote.ok && quote.notes).toEqual(['같은 종류의 그래픽이 이미 처음에 있어 첫 카드를 넣지 않았습니다.']);
    // A single short clip: both fades fit.
    const tiny = makeShort(base, { startMs: 5000, endMs: 5600 });
    const min = applyShortTemplate(tiny, 'minimal');
    expect(min.ok && min.project.clips[0]!.videoFade).toEqual({ inMs: 200, outMs: 200 });
  });
});

describe('POST /editor/shorts/batch', () => {
  it('lists templates for the picker', async () => {
    const r = await app.inject('/editor/shorts/templates');
    expect(r.statusCode).toBe(200);
    const { templates } = r.json<{ templates: { id: string; title: string; hint: string; preview: { captionPreset: string; hook: boolean } }[] }>();
    expect(templates.map((t) => t.id)).toEqual([...SHORT_TEMPLATE_IDS]);
    expect(templates[2]).toMatchObject({ id: 'podcast', title: '팟캐스트', preview: { captionPreset: 'creator-bold', hook: true, hookKind: 'title', zoom: 1 } });
    expect(templates[0]!.preview).toMatchObject({ captionPreset: 'clean-bottom', hook: false });
  });
  it('makes three drafts from the top candidates that do not overlap, the same ranges every time', async () => {
    const sourceId = await seed(), before = readFileSync(join(root, 'projects', `${sourceId}.json`));
    const n = files(), rows = drafts().length;
    const one = await post('/editor/shorts/batch', { projectId: sourceId, project: base, template: 'creator-bold' });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    const a = one.body as ShortsBatchResult;
    expect(a.template).toBe('creator-bold'); expect(a.batchId).toBeNull(); expect(a.note).toBeUndefined();
    expect(a.shorts).toHaveLength(3); // count defaults to 3
    expect(a.shorts.map((s) => [s.startMs, s.endMs, s.score])).toEqual(batchRanges(base, await evidence(), { count: 3, minMs: 15_000, maxMs: 60_000 }).map((c) => [c.startMs, c.endMs, c.score]));
    // Rank order, and no two share any time.
    expect(a.shorts.map((s) => s.score)).toEqual([...a.shorts.map((s) => s.score)].sort((x, y) => y - x));
    for (const x of a.shorts) for (const y of a.shorts) if (x !== y) expect(x.endMs <= y.startMs || x.startMs >= y.endMs).toBe(true);
    expect(a.shorts.map((s) => [s.n, s.title])).toEqual([[1, '긴 영상 · 쇼츠 1'], [2, '긴 영상 · 쇼츠 2'], [3, '긴 영상 · 쇼츠 3']]);
    expect(files()).toBe(n + 3);
    for (const s of a.shorts) {
      const f = read(s.projectId);
      expect(f.revision).toBe(1); expect(f.project.aspect).toBe('9:16'); expect(f.project.title).toBe(s.title);
      expect(durationOf(f.project)).toBe(s.endMs - s.startMs); expect(validateEditorProjectShape(f.project)).toBe(true);
      expect(f.project.captionStyle?.preset).toBe('shorts-center'); expect(f.project.clips.every((c) => c.framing?.zoom === 2.5)).toBe(true);
      expect(drafts().filter((d) => d.draftId === s.projectId)).toEqual([{ draftId: s.projectId, sourceId, createdAt: f.updatedAt }]);
    }
    expect(drafts()).toHaveLength(rows + 3);
    expect(readFileSync(join(root, 'projects', `${sourceId}.json`)).equals(before)).toBe(true);
    // Same request again (no batchId): new projects, identical ranges, scores and titles.
    const two = (await post('/editor/shorts/batch', { projectId: sourceId, project: base, template: 'creator-bold' })).body as ShortsBatchResult;
    const strip = (r: ShortsBatchResult) => r.shorts.map(({ projectId: _p, ...rest }) => rest);
    expect(strip(two)).toEqual(strip(a)); expect(two.shorts.map((s) => s.projectId)).not.toEqual(a.shorts.map((s) => s.projectId));
    const pa = read(a.shorts[0]!.projectId).project, pb = read(two.shorts[0]!.projectId).project;
    expect(JSON.stringify(pb)).toBe(JSON.stringify(pa));
  });
  it('reads the saved project when only projectId is sent, uses titles, count and the length range', async () => {
    const sourceId = await seed();
    const r = await post('/editor/shorts/batch', { projectId: sourceId, count: 2, template: 'quote', minMs: 9000, maxMs: 20_000, titles: ['첫 번째 훅'] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const b = r.body as ShortsBatchResult;
    expect(b.shorts).toHaveLength(2);
    for (const s of b.shorts) { expect(s.endMs - s.startMs).toBeGreaterThanOrEqual(9000); expect(s.endMs - s.startMs).toBeLessThanOrEqual(20_000); }
    expect(b.shorts.map((s) => s.title)).toEqual(['첫 번째 훅 · 쇼츠 1', '긴 영상 · 쇼츠 2']);
    const first = read(b.shorts[0]!.projectId).project;
    expect(sequenceGraphics(first).map((g) => [g.kind, g.text, g.seqStartMs, g.seqEndMs])).toEqual([['hook', '첫 번째 훅', 0, 2000]]);
    expect(first.clips.at(-1)!.videoFade?.outMs).toBe(300);
  });
  it('returns what exists with a Korean note when there are fewer candidates than asked', async () => {
    const two: EditorProject = { ...base, clips: [{ id: 'a', assetId: asset.id, inMs: 0, outMs: 40_000 }], captions: base.captions.slice(0, 8) };
    const few = await post('/editor/shorts/batch', { project: two, count: 5 });
    expect(few.status).toBe(201);
    const f = few.body as ShortsBatchResult;
    expect(f.shorts.length).toBeGreaterThanOrEqual(1); expect(f.shorts.length).toBeLessThan(5);
    expect(f.note).toBe(`서로 겹치지 않는 후보가 ${f.shorts.length}개뿐이라 ${f.shorts.length}개만 만들었습니다.`);
    expect(drafts().find((d) => d.draftId === f.shorts[0]!.projectId)?.sourceId).toBe(''); // unsaved source
    const n = files();
    const none = await post('/editor/shorts/batch', { project: { ...two, clips: [{ id: 'a', assetId: asset.id, inMs: 0, outMs: 3000 }], captions: [] } });
    expect(none.status).toBe(201); expect(none.body.shorts).toEqual([]); expect(none.body.note).toContain('찾지 못했습니다'); expect(files()).toBe(n);
  });
  it('is idempotent on batchId and refuses the id for a different request', async () => {
    const sourceId = await seed();
    const body = { projectId: sourceId, project: base, count: 2, template: 'minimal', batchId: 'batch-0001' };
    const n = files(), rows = drafts().length;
    const [x, y] = await Promise.all([post('/editor/shorts/batch', body), post('/editor/shorts/batch', body)]); // a double click
    expect([x.status, y.status].sort()).toEqual([200, 201]);
    expect(JSON.stringify(y.body)).toBe(JSON.stringify(x.body));
    expect(x.body.batchId).toBe('batch-0001'); expect(x.body.shorts).toHaveLength(2);
    expect(files()).toBe(n + 2); expect(drafts()).toHaveLength(rows + 2);
    const again = await post('/editor/shorts/batch', body);
    expect(again.status).toBe(200); expect(JSON.stringify(again.body)).toBe(JSON.stringify(x.body)); expect(files()).toBe(n + 2);
    const other = await post('/editor/shorts/batch', { ...body, template: 'clean' });
    expect(other.status).toBe(409); expect(other.body.error.code).toBe('shorts_batch_conflict'); expect(files()).toBe(n + 2);
  });
  it('refuses malformed requests without writing anything', async () => {
    const n = files();
    for (const bad of [
      {}, { project: base, count: 0 }, { project: base, count: 6 }, { project: base, template: 'neon' }, { project: base, minMs: 20_000, maxMs: 10_000 }, { project: base, maxMs: 181_000 },
      { project: base, titles: ['a', 'b', 'c', 'd'] }, { project: base, titles: ['두\n줄'] }, { project: base, batchId: 'short' }, { project: base, extra: 1 }, { project: { ...base, version: 2 } },
    ]) {
      const r = await post('/editor/shorts/batch', bad);
      expect(r.status, JSON.stringify(bad).slice(0, 80)).toBe(400); expect(r.body.error.code).toBe('shorts_invalid');
    }
    expect((await post('/editor/shorts/batch', { projectId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    expect(files()).toBe(n);
  });
  it('create accepts a template for a hand-picked range and stays the plain cut without one', async () => {
    const plain = await post('/editor/shorts/create', { project: base, startMs: 5000, endMs: 24_500 });
    expect(plain.status).toBe(201); expect(plain.body.project.captionStyle).toBeUndefined(); expect(plain.body.project.title).toBe('긴 영상 · 쇼츠');
    const styled = await post('/editor/shorts/create', { project: base, startMs: 5000, endMs: 24_500, title: '직접 고른 구간', template: 'tutorial' });
    expect(styled.status, JSON.stringify(styled.body)).toBe(201);
    const p = (styled.body as ProjectFile).project;
    expect(p.title).toBe('직접 고른 구간 · 쇼츠'); expect(p.captionStyle?.preset).toBe('subtitle-box'); expect(p.clips[0]!.framing?.zoom).toBe(1.6);
    expect(sequenceGraphics(p).map((g) => [g.kind, g.style, g.text])).toEqual([['title', 'box', '직접 고른 구간']]);
    expect((await post('/editor/shorts/create', { project: base, startMs: 5000, endMs: 24_500, template: 'neon' })).status).toBe(400);
  });
});

describe('tools create_shorts / list_short_templates', () => {
  it('do the same work as the routes', async () => {
    const tools = Object.fromEntries(shortsTools(root, fakes).map((t) => [t.name, t]));
    expect(tools.create_shorts).toMatchObject({ readOnly: false, destructive: false, inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'] } });
    expect(tools.list_short_templates!.readOnly).toBe(true);
    expect(((await tools.list_short_templates!.handler({})) as { templates: { id: string }[] }).templates.map((t) => t.id)).toEqual([...SHORT_TEMPLATE_IDS]);
    const sourceId = await seed(), n = files();
    const args = { project_id: sourceId, count: 2, template: 'tutorial', titles: ['도구 제목'], batch_id: 'tool-batch-1' };
    const made = await tools.create_shorts!.handler(args) as { replayed: boolean; shorts: { project_id: string; n: number; title: string; start_ms: number; end_ms: number }[]; template: string };
    expect(made.replayed).toBe(false); expect(made.template).toBe('tutorial');
    expect(made.shorts.map((s) => s.title)).toEqual(['도구 제목 · 쇼츠 1', '긴 영상 · 쇼츠 2']);
    const viaRoute = batchRanges(base, await evidence(), { count: 2, minMs: 15_000, maxMs: 60_000 });
    expect(made.shorts.map((s) => [s.start_ms, s.end_ms])).toEqual(viaRoute.map((c) => [c.startMs, c.endMs]));
    expect(files()).toBe(n + 2);
    const again = await tools.create_shorts!.handler(args) as typeof made;
    expect(again.replayed).toBe(true); expect(again.shorts).toEqual(made.shorts); expect(files()).toBe(n + 2);
    await expect(tools.create_shorts!.handler({ project_id: sourceId, titles: [3] })).rejects.toMatchObject({ status: 400 });
  });
});

describe('a template short renders (real FFmpeg, x264)', () => {
  it('exports 1080x1920 for the quote template', async () => {
    const made = await post('/editor/shorts/create', { project: base, startMs: 4000, endMs: 6500, title: '렌더 확인', template: 'quote' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const p = (made.body as ProjectFile).project;
    expect(p.graphics).toHaveLength(1); expect(p.captionStyle?.preset).toBe('karaoke-pill'); expect(p.clips.at(-1)!.videoFade?.outMs).toBe(300);
    const res = await post('/editor/renders?encoder=x264&quality=draft', p); expect(res.status, JSON.stringify(res.body)).toBe(202);
    let out: string | undefined;
    for (let i = 0; i < 4000 && !out; i++) {
      const s = (await app.inject(`/editor/renders/${res.body.id}`)).json<EditorRender>();
      if (s.status === 'failed') throw Error(s.error);
      if (s.status === 'ready') out = resolveEditorRender(root, res.body.id).path; else await new Promise((r) => setTimeout(r, 25));
    }
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name:format=duration', '-of', 'json', out!]).toString());
    expect([probe.streams[0].width, probe.streams[0].height, probe.streams[0].codec_name]).toEqual([1080, 1920, 'h264']);
    expect(Math.abs(Number(probe.format.duration) - 2.5)).toBeLessThan(0.25);
  }, 180_000);
});
