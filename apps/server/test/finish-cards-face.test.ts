import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../contracts/editor.ts';
import { editorProjectStore } from '../src/editor/projects.ts';
import { registerFinishPass, type FaceRefiner } from '../src/editor/finish-pass.ts';
import { glossaryTools } from '../src/editor/glossary-tools.ts';
import type { AddTermCommand } from '../src/editor/glossary-cards.ts';
import type { RefineResult, TermCheck } from '../src/editor/term-face-check.ts';

// Synthetic only: a made-up project and a scripted refiner. No media is read, no face detector runs.
const pid = '760448cc-cb25-4d55-9a41-c24ad38f9652', asset = 'fixture-sound';
const proj = (obsidianText = 'I keep notes in Obsidian every day'): EditorProject => ({ version: 1, title: 'walk', aspect: '16:9', muted: false,
  clips: [{ id: 'c1', assetId: asset, inMs: 0, outMs: 60_000 }],
  captions: [{ id: 's1', clipId: 'c1', startMs: 9000, endMs: 12_000, text: obsidianText }, { id: 's2', clipId: 'c1', startMs: 30_000, endMs: 33_000, text: 'QMD finds the note again' }] } as EditorProject);
const opts = { projectId: pid, expectedRevision: 1, align: false, explain: true, style: false, language: 'en' };
const check = (i: number, term: string, status: TermCheck['status'], extra: Partial<TermCheck> = {}): TermCheck => ({ index: i, term, status, reason: 'r', from: 'left', faces: 3, frames: 3, framesWithFaces: 3, coverage: 'full', ...extra });
/** Scripted refiner: records calls; answers certified for the first card and partial (1 of 3 frames) for the second. */
const scripted = (): FaceRefiner & { calls: number } => {
  const f = (async (_r: string, _p: EditorProject, commands: readonly AddTermCommand[]) => {
    f.calls++;
    const checks = commands.map((c, i) => (i === 0 ? check(i, c.text, 'moved', { to: 'right', from: 'left' }) : check(i, c.text, 'partial', { framesWithFaces: 1, coverage: 'partial', faces: 1 })));
    return { commands: commands.map((c, i) => (i === 0 ? { ...c, place: 'right' as const } : c)), skipped: [], checks } satisfies RefineResult;
  }) as unknown as FaceRefiner & { calls: number };
  f.calls = 0; return f;
};
describe('finish pass + face-aware cards (synthetic)', () => {
  let root: string, app: FastifyInstance, store: ReturnType<typeof editorProjectStore>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'finish-face-')); mkdirSync(join(root, 'assets', asset), { recursive: true });
    writeFileSync(join(root, 'assets', asset, 'asset.json'), JSON.stringify({ id: asset, durationMs: 90_000, hasAudio: true })); writeFileSync(join(root, 'assets', asset, 'media.mp4'), 'fixture');
    store = editorProjectStore(root); store.write(pid, 1, proj());
    app = Fastify(); app.setErrorHandler((e, _, reply) => (e instanceof HttpError ? reply.status(e.status).send({ error: e.code }) : reply.status(500).send({ error: String(e) })));
  });
  afterEach(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
  const start = async (body: object = opts) => { const j = (await post('/editor/finish/jobs', body)).json(); for (let i = 0; i < 50; i++) { const g = (await app.inject(`/editor/finish/jobs/${j.id}`)).json(); if (g.phase !== 'running') return g; await new Promise((r) => setTimeout(r, 10)); } throw Error('timeout'); };

  it('preview shows each card with its face-check status; partial evidence is never shown as certified and counts frames vs detections', async () => {
    const refine = scripted(); registerFinishPass(app, root, vi.fn(), refine);
    const j = await start(); expect(j.phase).toBe('ready');
    expect(j.preview.terms.map((t: { name: string; place: string; check: { status: string; frames: number; framesWithFaces: number; sampled: boolean } }) => [t.name, t.place, t.check.status, t.check.frames, t.check.framesWithFaces, t.check.sampled]))
      .toEqual([['Obsidian', 'right', 'moved', 3, 3, true], ['QMD', 'left', 'partial', 3, 1, true]]);
    expect(JSON.stringify(j)).not.toMatch(/\/Users|\/tmp|media\.mp4|https?:/);
    expect(refine.calls).toBe(1); expect(store.list()).toHaveLength(1);
  });
  it('a skipped card is listed with its reason and is not saved; the original never changes', async () => {
    const refine: FaceRefiner = async (_r, _p, commands) => ({ commands: commands.slice(1), skipped: [{ index: 0, term: commands[0]!.text, reason: 'no_safe_position', detail: 'd', start_ms: commands[0]!.start_ms }], checks: [check(0, commands[0]!.text, 'skipped'), check(1, commands[1]!.text, 'certified')] });
    registerFinishPass(app, root, vi.fn(), refine);
    const j = await start(); expect(j.preview.skipped).toEqual([{ name: 'Obsidian', reason: 'no_safe_position' }]); expect(j.preview.terms.map((t: { name: string }) => t.name)).toEqual(['QMD']);
    const saved = (await post(`/editor/finish/jobs/${j.id}/save`, { title: 'copy', accepted: [], confirmed: true })).json();
    expect(store.read(saved.id).project.graphics?.map((g) => g.text)).toEqual(['QMD']); expect(saved.cardChecks).toEqual({ skipped: 1, certified: 1 }); expect(saved.cardsSkipped).toBe(1);
    expect(store.read(pid).project).toEqual(proj());
  });
  it('save reuses the preview measurement when the accepted patches leave the card plan identical', async () => {
    const refine = scripted(); registerFinishPass(app, root, vi.fn(), refine);
    const j = await start();
    const r = await post(`/editor/finish/jobs/${j.id}/save`, { title: 'copy', accepted: [], confirmed: true }); expect(r.statusCode, r.body).toBe(201);
    expect(refine.calls).toBe(1);
    const g = store.read(r.json().id).project.graphics!; expect(g.map((x) => [x.text, x.place])).toEqual([['Obsidian', 'right'], ['QMD', 'right']]);   // QMD keeps the planner's own place (partial evidence is not a move)
  });
  it('save measures again when an accepted patch changes what is planned, and saves exactly that new answer', async () => {
    store.write(pid, 2, proj('I keep notes in 옵시디언 every day'));
    const refine = scripted(); registerFinishPass(app, root, vi.fn(), refine);
    const j = await start({ ...opts, expectedRevision: 2 }); expect(refine.calls).toBe(1);
    const patch = { id: 's1', before: '노트', after: 'x', enBefore: null, enAfter: null };
    const j2 = await start({ ...opts, expectedRevision: 2, reviewedPatches: [{ id: 's1', before: 'I keep notes in 옵시디언 every day', after: 'Notes live in Obsidian all day, every day', enBefore: null, enAfter: null }] });
    expect(patch.id).toBe('s1'); expect(j.phase).toBe('ready'); expect(j2.phase).toBe('ready');
    const before = refine.calls;
    const r = await post(`/editor/finish/jobs/${j2.id}/save`, { title: 'copy', accepted: ['s1'], confirmed: true }); expect(r.statusCode, r.body).toBe(201);
    expect(refine.calls).toBe(before + 1);   // the mention moved inside the caption: a different question
    expect(store.read(r.json().id).project.captions[0]!.text).toContain('Obsidian');
  });
  it('a failing helper never blocks the pass: cards keep their planned place and are reported unknown', async () => {
    registerFinishPass(app, root, vi.fn(), async () => { throw Error('/Users/private/secret.mov'); });
    const j = await start(); expect(j.phase).toBe('ready'); expect(j.preview.terms.every((t: { check: { status: string } }) => t.check.status === 'unknown')).toBe(true); expect(JSON.stringify(j)).not.toContain('secret');
    const r = await post(`/editor/finish/jobs/${j.id}/save`, { title: 'copy', accepted: [], confirmed: true }); expect(r.statusCode).toBe(201); expect(r.json().cardChecks).toEqual({ unknown: 2 });
  });
  it('two concurrent saves of one job: one draft, the other is refused; no second measurement race', async () => {
    let gate!: () => void; const slow = new Promise<void>((r) => { gate = r; });
    let n = 0; const refine: FaceRefiner = async (_r, _p, commands) => { if (++n > 1) await slow; return { commands: [...commands], skipped: [], checks: commands.map((c, i) => check(i, c.text, 'certified')) }; };
    store.write(pid, 2, proj('I keep notes in 옵시디언 every day'));
    registerFinishPass(app, root, vi.fn(), refine);
    const j = await start({ ...opts, expectedRevision: 2, reviewedPatches: [{ id: 's1', before: 'I keep notes in 옵시디언 every day', after: 'Notes live in Obsidian all day, every day', enBefore: null, enAfter: null }] });
    const body = { title: 'copy', accepted: ['s1'], confirmed: true };
    const a = post(`/editor/finish/jobs/${j.id}/save`, body); await new Promise((r) => setTimeout(r, 20));
    const b = await post(`/editor/finish/jobs/${j.id}/save`, body); expect(b.statusCode).toBe(409);
    gate(); expect((await a).statusCode).toBe(201); expect(store.list()).toHaveLength(2);
  });
  it('a revision saved while the save is measuring is a 409 and creates no draft; the job can be retried only after re-analysis', async () => {
    let gate!: () => void; const slow = new Promise<void>((r) => { gate = r; }); let n = 0;
    const refine: FaceRefiner = async (_r, _p, commands) => { if (++n > 1) await slow; return { commands: [...commands], skipped: [], checks: commands.map((c, i) => check(i, c.text, 'certified')) }; };
    store.write(pid, 2, proj('I keep notes in 옵시디언 every day')); registerFinishPass(app, root, vi.fn(), refine);
    const j = await start({ ...opts, expectedRevision: 2, reviewedPatches: [{ id: 's1', before: 'I keep notes in 옵시디언 every day', after: 'Notes live in Obsidian all day, every day', enBefore: null, enAfter: null }] });
    const a = post(`/editor/finish/jobs/${j.id}/save`, { title: 'copy', accepted: ['s1'], confirmed: true }); await new Promise((r) => setTimeout(r, 20));
    store.write(pid, 3, { ...proj('I keep notes in 옵시디언 every day'), title: 'renamed meanwhile' }); gate();
    expect((await a).statusCode).toBe(409); expect(store.list()).toHaveLength(1);
    expect((await app.inject(`/editor/finish/jobs/${j.id}`)).json().phase).toBe('ready');
  });
  it('plan_glossary_graphics stays read-only; refine_faces adds face_check and the refined commands, and the project is unchanged', async () => {
    const [tool] = glossaryTools(root); const before = JSON.stringify(store.read(pid));
    const plain = await tool!.handler({ project_id: pid }); expect((plain as { face_check?: unknown }).face_check).toBeUndefined();
    const refined = await tool!.handler({ project_id: pid, refine_faces: true }) as { face_check: { checks: TermCheck[]; note: string }; commands: unknown[] };
    // Real helper path: no media bytes here, so nothing can be measured -> every card is unknown, never certified.
    expect(refined.face_check.checks.every((c) => c.status === 'unknown' || c.status === 'unchecked')).toBe(true); expect(refined.face_check.note).toMatch(/sampled/);
    expect(refined.commands).toHaveLength(2); expect(JSON.stringify(store.read(pid))).toBe(before);
    await expect(tool!.handler({ project_id: pid, refine_faces: 'yes' })).rejects.toMatchObject({ code: 'invalid_arguments' });
  });
});
