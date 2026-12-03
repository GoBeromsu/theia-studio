import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { readEditorDrafts } from '../src/editor/draft-store.ts';
import { editorProjectStore } from '../src/editor/projects.ts';
import { createVisualReviewService, registerVisualReview, type VisualReviewService } from '../src/editor/visual-review.ts';
import { studio } from './editor-render-audio-fixture.ts';
import Fastify from 'fastify';

let s: Awaited<ReturnType<typeof studio>>, svc: VisualReviewService, id: string, secondAsset: string;
const store = () => editorProjectStore(s.root);
const SECRET_TITLE = 'Private Wedding Reel Title', SECRET_CAPTION = '비밀 자막 문장';
async function fresh() {
  const a = await s.upload('selected-secret-name.wav.mkv', 12, '0.1*sin(2*PI*220*t)');
  const b = await s.upload('unselected-other-media.mkv', 5, '0.1*sin(2*PI*330*t)');
  secondAsset = b.id;
  const p: EditorProject = {
    version: 1, title: SECRET_TITLE, aspect: '16:9', muted: false,
    clips: [{ id: 'secret-unselected-clip-id', assetId: b.id, inMs: 0, outMs: 3000 }, { id: 'secret-selected-clip-id', assetId: a.id, inMs: 1000, outMs: 11000 }],
    captions: [{ id: 'cap1', clipId: 'secret-selected-clip-id', startMs: 1000, endMs: 2000, text: SECRET_CAPTION }],
  };
  id = randomUUID(); store().write(id, 1, p);
}
beforeAll(async () => { s = await studio('cutroom-vr-'); await fresh(); svc = createVisualReviewService({ root: s.root }); });
afterAll(async () => { await s.close(); });

const reply = (req: ReturnType<VisualReviewService['request']>['request'], over: Record<string, unknown> = {}) => ({
  schema: 'visual-review-reply/v1', token: req.token, session: req.session, project: req.project, clip: req.clip, revision: req.revision, focus: req.focus,
  window: { start_ms: 0, end_ms: req.window.end_ms }, summary: '조명이 점점 어두워집니다.', suggestions: [{ kind: 'marker', at_ms: 1500, label: '어두워지는 지점' }], ...over,
});
const ask = (focus: 'markers' | 'grade' | 'framing' = 'markers', extra: object = {}) => svc.request({ projectId: id, clipId: 'secret-selected-clip-id', revision: 1, focus, ...extra });
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as { code?: string }).code; } return 'no-error'; };

describe('visual review packet', () => {
  it('binds to alias/revision/session and leaks no path, title, transcript, ids or other media', () => {
    const { request, json, filename } = ask();
    expect(request).toMatchObject({ schema: 'visual-review-request/v1', revision: 1, focus: 'markers', window: { start_ms: 0, end_ms: 8000 } });
    expect(request.sample).toEqual({ filename: `visual-review-${request.clip}.mp4`, max_ms: 8000, silent: true });
    expect(filename).toBe(`visual-review-${request.clip}.json`);
    for (const forbidden of [s.root, SECRET_TITLE, SECRET_CAPTION, id, 'secret-selected-clip-id', 'secret-unselected-clip-id', 'cap1', 'selected-secret-name', 'unselected-other-media', secondAsset, tmpdir(), '/Users/', 'google', 'Google']) expect(json, forbidden).not.toContain(forbidden);
    expect(json).not.toMatch(/[\\/][A-Za-z0-9._-]+\.(mkv|mp4|wav|json)/);
    expect(request.instructions.join(' ')).toMatch(/silent/);
  });
  it('rejects unknown focus, stale revision, bad window and missing clip', () => {
    expect(code(() => svc.request({ projectId: id, clipId: 'secret-selected-clip-id', revision: 1, focus: 'cut' as never }))).toBe('visual_review_input');
    expect(code(() => svc.request({ projectId: id, clipId: 'secret-selected-clip-id', revision: 9, focus: 'markers' }))).toBe('visual_review_stale');
    expect(code(() => svc.request({ projectId: id, clipId: 'nope', revision: 1, focus: 'markers' }))).toBe('visual_review_clip');
    expect(code(() => svc.request({ projectId: id, clipId: 'secret-selected-clip-id', revision: 1, focus: 'markers', windowStartMs: 10_000 }))).toBe('visual_review_window');
    expect(ask('markers', { windowStartMs: 4000 }).request.window.end_ms).toBe(6000);
  });
});

describe('sample', () => {
  it('is a <=8 s low-res silent MP4 with no source metadata (ffprobe)', async () => {
    const { request } = ask();
    const out = await svc.sample(request.token), file = join(s.root, 'probe.mp4'); await writeFile(file, out.bytes);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' })) as { streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]; format: { duration: string; tags?: Record<string, string> } };
    expect(probe.streams.filter((x) => x.codec_type === 'audio')).toHaveLength(0);
    const v = probe.streams.find((x) => x.codec_type === 'video')!;
    expect(v.codec_name).toBe('h264'); expect(v.width!).toBeLessThanOrEqual(480);
    expect(Number(probe.format.duration)).toBeLessThanOrEqual(8.1); expect(Number(probe.format.duration)).toBeGreaterThan(7);
    expect(out.bytes.length).toBeLessThan(2_000_000);
    expect(JSON.stringify(probe.format.tags ?? {})).not.toContain('selected-secret-name');
    expect(out.bytes.includes(Buffer.from(s.root))).toBe(false);
    expect(out.filename).toBe(`visual-review-${request.clip}.mp4`);
  });
  it('refuses an unknown or expired token', async () => {
    await expect(svc.sample('vr_nope')).rejects.toMatchObject({ code: 'visual_review_unknown' });
    let t = 0; const short = createVisualReviewService({ root: s.root, now: () => t });
    const r = short.request({ projectId: id, clipId: 'secret-selected-clip-id', revision: 1, focus: 'markers' }).request; t += 25 * 3600_000;
    await expect(short.sample(r.token)).rejects.toMatchObject({ code: 'visual_review_unknown' });
  });
});

describe('pasted reply -> dry run -> new draft', () => {
  it('validates, shows a diff, then saves a NEW draft only after explicit confirmation', () => {
    const { request } = ask(), before = store().read(id), n = readEditorDrafts(s.root).length;
    const text = 'Here you go:\n```json\n' + JSON.stringify(reply(request, { suggestions: [{ kind: 'marker', at_ms: 1500, label: '어두워지는 지점' }, { kind: 'marker', at_ms: 6000, label: '움직임 시작' }] })) + '\n```';
    const pv = svc.preview(text);
    expect(pv.origin).toBe('manual_paste_unverified');
    expect(JSON.stringify(pv)).not.toMatch(/authenticated|verified_google|logged/i);
    expect(pv.diff.markers.map((m) => [m.atMs, m.sequenceMs, m.label])).toEqual([[1500, 3000 + 1500, '어두워지는 지점'], [6000, 3000 + 6000, '움직임 시작']]);
    expect(store().read(id)).toEqual(before); expect(readEditorDrafts(s.root)).toHaveLength(n); // dry run writes nothing
    expect(code(() => svc.confirm({ token: request.token, resultSha256: pv.resultSha256, confirm: false }))).toBe('visual_review_confirm');
    expect(code(() => svc.confirm({ token: request.token, resultSha256: 'x'.repeat(64), confirm: true }))).toBe('visual_review_changed');
    const saved = svc.confirm({ token: request.token, resultSha256: pv.resultSha256, confirm: true });
    expect(saved.draftId).not.toBe(id); expect(saved.sourceId).toBe(id);
    expect(store().read(id)).toEqual(before); // source never overwritten
    const draft = store().read(saved.draftId);
    expect(draft.project.title).toContain('시각 검토');
    const marks = draft.project.markers!; expect(marks).toHaveLength(2);
    expect(marks.map((m) => [m.clipId, m.atMs])).toEqual([['secret-selected-clip-id', 1000 + 1500], ['secret-selected-clip-id', 1000 + 6000]]);
    expect(readEditorDrafts(s.root)).toHaveLength(n + 1);
    expect(code(() => svc.confirm({ token: request.token, resultSha256: pv.resultSha256, confirm: true }))).toBe('visual_review_saved');
  });
  it('applies a bounded grade and a framing suggestion to the selected clip only', () => {
    const g = ask('grade').request, pg = svc.preview(JSON.stringify(reply(g, { suggestions: [{ kind: 'grade', exposure: 0.3, temperature: -8 }] })));
    expect(pg.diff.grade?.after).toMatchObject({ exposure: 0.3, temperature: -8 });
    const sg = svc.confirm({ token: g.token, resultSha256: pg.resultSha256, confirm: true }), dg = store().read(sg.draftId).project;
    expect(dg.clips.find((c) => c.id === 'secret-selected-clip-id')!.grade).toMatchObject({ exposure: 0.3 }); expect(dg.clips.find((c) => c.id === 'secret-unselected-clip-id')!.grade).toBeUndefined();
    const f = ask('framing').request, pf = svc.preview(JSON.stringify(reply(f, { suggestions: [{ kind: 'framing', zoom: 1.3, x: 0.4, y: 0.5 }] })));
    expect(pf.diff.framing?.after).toEqual({ zoom: 1.3, x: 0.4, y: 0.5 });
    const df = store().read(svc.confirm({ token: f.token, resultSha256: pf.resultSha256, confirm: true }).draftId).project;
    expect(df.clips.find((c) => c.id === 'secret-selected-clip-id')!.framing).toEqual({ zoom: 1.3, x: 0.4, y: 0.5 });
  });
  it('rejects every binding mismatch exactly', () => {
    const r = ask().request, other = ask().request;
    const cases: [string, Record<string, unknown>][] = [
      ['visual_review_unknown', { token: 'vr_forged' }], ['visual_review_mismatch', { session: 'ffff' }], ['visual_review_mismatch', { project: 'proj-0000' }],
      ['visual_review_mismatch', { clip: other.clip }], ['visual_review_mismatch', { revision: 2 }], ['visual_review_mismatch', { focus: 'grade' }],
      ['visual_review_mismatch', { window: { start_ms: 0, end_ms: 7999 } }], ['visual_review_mismatch', { window: { start_ms: 100, end_ms: 8000 } }],
      ['visual_review_reply', { schema: 'other/v1' }],
    ];
    for (const [c, over] of cases) expect(code(() => svc.preview(JSON.stringify(reply(r, over)))), JSON.stringify(over)).toBe(c);
  });
  it('rejects unlisted kinds, extra fields, out-of-bounds values, duplicates and over-long labels', () => {
    const m = ask('markers').request, g = ask('grade').request;
    const bad = (req: typeof m, suggestions: unknown[], c: string) => expect(code(() => svc.preview(JSON.stringify(reply(req, { suggestions }))))).toBe(c);
    bad(m, [{ kind: 'grade', exposure: 0.1 }], 'visual_review_not_allowed');
    bad(m, [{ kind: 'marker', at_ms: 1, label: 'a', extra: 1 }], 'visual_review_reply');
    bad(m, [{ kind: 'marker', at_ms: 8000, label: 'a' }], 'visual_review_reply');
    bad(m, [{ kind: 'marker', at_ms: 1.5, label: 'a' }], 'visual_review_reply');
    bad(m, [{ kind: 'marker', at_ms: 1, label: 'see https://x.example' }], 'visual_review_reply');
    bad(m, [{ kind: 'marker', at_ms: 1, label: '/Users/me/a' }], 'visual_review_reply');
    bad(m, [{ kind: 'marker', at_ms: 1, label: 'x'.repeat(41) }], 'visual_review_reply');
    bad(m, [{ kind: 'marker', at_ms: 1, label: 'a' }, { kind: 'marker', at_ms: 1, label: 'b' }], 'visual_review_reply');
    bad(m, Array.from({ length: 7 }, (_, i) => ({ kind: 'marker', at_ms: i, label: 'a' })), 'visual_review_reply');
    bad(g, [{ kind: 'grade', exposure: 1.5 }], 'visual_review_reply');
    bad(g, [{ kind: 'grade' }], 'visual_review_reply');
    bad(g, [{ kind: 'grade', clip_id: 'secret-unselected-clip-id', exposure: 0.1 }], 'visual_review_reply');
    bad(g, [{ kind: 'marker', at_ms: 1, label: 'a' }], 'visual_review_not_allowed');
    expect(code(() => svc.preview('not json at all'))).toBe('visual_review_reply');
    expect(code(() => svc.preview('x'.repeat(70_000)))).toBe('visual_review_reply');
  });
  it('refuses after the source changed and writes nothing', () => {
    const r = ask().request, cur = store().read(id);
    store().write(id, cur.revision + 1, { ...cur.project, muted: true });
    const n = readEditorDrafts(s.root).length;
    expect(code(() => svc.preview(JSON.stringify(reply(r))))).toBe('visual_review_stale');
    expect(readEditorDrafts(s.root)).toHaveLength(n);
    store().write(id, cur.revision + 2, cur.project); // restore content; revision still differs from the request
    expect(code(() => svc.preview(JSON.stringify(reply(r))))).toBe('visual_review_stale');
  });
});

describe('routes', () => {
  it('require the web client header and run the same flow', async () => {
    const app = Fastify(); const real = createVisualReviewService({ root: s.root }); registerVisualReview(app, s.root, real);
    const cur = store().read(id);
    const h = { 'x-studio-client': 'web', 'content-type': 'application/json' };
    const body = JSON.stringify({ project_id: id, clip_id: 'secret-selected-clip-id', revision: cur.revision, focus: 'markers' });
    expect((await app.inject({ method: 'POST', url: '/editor/visual-review/request', headers: { 'content-type': 'application/json' }, payload: body })).statusCode).toBe(403);
    const q = await app.inject({ method: 'POST', url: '/editor/visual-review/request', headers: h, payload: body }); expect(q.statusCode, q.body).toBe(200);
    const req = q.json().request;
    const smp = await app.inject({ method: 'POST', url: '/editor/visual-review/sample', headers: h, payload: JSON.stringify({ token: req.token }) });
    expect(smp.statusCode).toBe(200); expect(smp.headers['content-type']).toBe('video/mp4'); expect(smp.headers['content-disposition']).toContain(req.clip);
    const pv = await app.inject({ method: 'POST', url: '/editor/visual-review/preview', headers: h, payload: JSON.stringify({ reply: JSON.stringify(reply(req)) }) });
    expect(pv.statusCode, pv.body).toBe(200);
    const bad = await app.inject({ method: 'POST', url: '/editor/visual-review/confirm', headers: h, payload: JSON.stringify({ token: req.token, result_sha256: pv.json().resultSha256, confirm: false }) });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/editor/visual-review/confirm', headers: h, payload: JSON.stringify({ token: req.token, result_sha256: pv.json().resultSha256, confirm: true }) });
    expect(ok.statusCode, ok.body).toBe(200); expect(ok.json().draftId).not.toBe(id);
    await app.close();
  });
});
