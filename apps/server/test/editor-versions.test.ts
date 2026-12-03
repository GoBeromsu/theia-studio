import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import {
  AUTO_MAX_GAP_MS, AUTO_MIN_GAP_MS, AUTO_SAVES, MAX_VERSIONS, canonicalJson, diffProjects, hashProject, koreanDuration, projectVersions,
  registerEditorVersions, shouldAutoSnapshot, snapshotProject, thinVersions, versionTools, type ProjectVersion, type VersionGetResponse,
  type VersionListResponse, type VersionRestoreResponse, type VersionSaveResponse,
} from '../src/editor/versions.ts';

const clip = (id: string, inMs = 0, outMs = 2000) => ({ id, assetId: 'shore-1', inMs, outMs });
const cap = (id: string, clipId: string, text: string, startMs = 0, endMs = 500) => ({ id, clipId, startMs, endMs, text });
const base = (over: Partial<EditorProject> = {}): EditorProject => ({ version: 1, title: '1차 컷', aspect: '16:9', muted: false, clips: [clip('c1'), clip('c2')], captions: [cap('k1', 'c1', '안녕하세요')], ...over }) as EditorProject;

describe('history: pure helpers', () => {
  it('hashes canonical JSON: key order never matters, content always does', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined, a: 'x' }] })).toBe('{"a":[{"a":"x","d":1}],"b":1}');
    const p = base(), shuffled = Object.fromEntries(Object.entries(p).reverse());
    expect(hashProject(shuffled)).toBe(hashProject(p));
    expect(hashProject({ ...p, title: '2차 컷' })).not.toBe(hashProject(p));
    expect(hashProject(p)).toBe(createHash('sha256').update(canonicalJson(p)).digest('hex'));
  });
  it('summarises a diff with counts, seconds and at most five Korean lines', () => {
    const a = base({ clips: [clip('c1'), clip('c2'), clip('c3', 0, 6000), clip('c4', 0, 7000), clip('c5', 0, 7000)], captions: Array.from({ length: 14 }, (_, i) => cap(`k${i}`, 'c1', `자막 ${i}`, i * 100, i * 100 + 50)) });
    const b = base({
      clips: [clip('c1'), clip('c2')],
      captions: a.captions.map((c, i) => (i < 12 ? { ...c, text: `${c.text}!` } : c)),
      graphics: ['g1', 'g2', 'g3', 'g4'].map((id) => ({ id, clipId: 'c1', kind: 'title', text: id, startMs: 0, endMs: 500 })),
    } as Partial<EditorProject>);
    const d = diffProjects(a, b);
    expect(d.clips).toEqual({ added: 0, removed: 3, changed: 0 });
    expect(d.captions).toEqual({ added: 0, removed: 0, changed: 12 });
    expect(d.graphics).toEqual({ added: 4, removed: 0, changed: 0 });
    expect(d.durationMs).toBe(-20_000);
    expect(d.seconds).toBe(-20);
    expect(d.lines).toEqual(['클립 3개 삭제', '길이 −20초', '자막 12개 수정', '그래픽 +4']);
    expect(d.same).toBe(false);
    expect(diffProjects(a, a)).toMatchObject({ same: true, lines: [], durationMs: 0 });
    expect(diffProjects(a, { ...a, title: '새 제목', aspect: '9:16' })).toMatchObject({ titleChanged: true, settingsChanged: true, lines: ['제목 변경', '설정 변경'] });
    expect(diffProjects(null, b).lines).toEqual(['클립 2개 추가', '길이 +4초', '자막 14개 추가', '그래픽 +4']);
    const many = diffProjects(a, { ...b, title: 'x', aspect: '1:1', clips: [clip('c1', 0, 1000), clip('n1')], markers: [{ id: 'm', clipId: 'c1', atMs: 0, label: 'a' }] } as EditorProject);
    expect(many.lines).toHaveLength(5);
    expect(koreanDuration(-72_000)).toBe('1분 12초');
    expect(koreanDuration(400)).toBe('0.4초');
    expect(koreanDuration(3_600_000)).toBe('1시간');
    expect(diffProjects(base(), base({ clips: [clip('c1'), clip('c2', 0, 74_000 - 2000 + 2000)] })).lines).toContain('길이 +1분 12초');
  });
  it('thins beyond the cap: labelled and the newest stay, then one per day, oldest ordinary entries go first', () => {
    const day = 86_400_000, t0 = Date.UTC(2026, 0, 1);
    // 30 days, 10 snapshots a day, fake clock: 300 entries, oldest first.
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `v${i}`, at: new Date(t0 + Math.floor(i / 10) * day + (i % 10) * 60_000).toISOString(), ...(i === 3 || i === 57 ? { label: '보관' } : {}) }));
    expect(thinVersions(rows.slice(0, MAX_VERSIONS))).toEqual([]);
    const drop = new Set(thinVersions(rows));
    expect(drop.size).toBe(100);
    const kept = rows.filter((r) => !drop.has(r.id));
    expect(kept).toHaveLength(MAX_VERSIONS);
    expect(kept.filter((r) => r.label).map((r) => r.id)).toEqual(['v3', 'v57']);
    for (const r of rows.slice(-100)) expect(drop.has(r.id)).toBe(false); // newest 100
    for (let d = 0; d < 30; d++) expect(drop.has(`v${d * 10 + 9}`), `last of day ${d}`).toBe(false); // daily
    expect(drop.has('v0')).toBe(true);
    // Only dailies left to drop: the oldest unlabelled daily goes, labelled never.
    const dailies = Array.from({ length: 12 }, (_, i) => ({ id: `d${i}`, at: new Date(t0 + i * day).toISOString(), ...(i === 0 ? { label: '첫날' } : {}) }));
    expect(thinVersions(dailies, 10, 5)).toEqual(['d1', 'd2']);
    expect(thinVersions(dailies.map((d) => ({ ...d, label: 'x' })), 10, 5)).toEqual([]);
  });
  it('debounces automatic snapshots by saves and time', () => {
    expect(shouldAutoSnapshot(AUTO_SAVES, AUTO_MIN_GAP_MS - 1)).toBe(false);
    expect(shouldAutoSnapshot(AUTO_SAVES - 1, AUTO_MIN_GAP_MS)).toBe(false);
    expect(shouldAutoSnapshot(AUTO_SAVES, AUTO_MIN_GAP_MS)).toBe(true);
    expect(shouldAutoSnapshot(1, AUTO_MAX_GAP_MS)).toBe(true);
  });
});

describe('history: store, routes, hook, tools', () => {
  let root: string, clock: number;
  const now = () => clock;
  function make() {
    const app = Fastify();
    app.setErrorHandler((err, _req, rep) => (err instanceof HttpError ? rep.status(err.status).send({ error: { code: err.code, message: err.message } }) : rep.status(500).send({})));
    registerEditorProjects(app, root);
    registerEditorVersions(app, root, { now });
    return app;
  }
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cutroom-versions-')); clock = Date.UTC(2026, 5, 1, 9); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const create = async (app: ReturnType<typeof make>, project = base()) => (await app.inject({ method: 'POST', url: '/editor/projects', payload: { project } })).json<ProjectFile>();
  const put = (app: ReturnType<typeof make>, f: { id: string }, revision: number, project: EditorProject) => app.inject({ method: 'PUT', url: `/editor/projects/${f.id}`, payload: { revision, project } });
  const list = async (app: ReturnType<typeof make>, id: string) => (await app.inject(`/editor/projects/${id}/versions`)).json<VersionListResponse>().versions;

  it('saves immutable content-addressed snapshots, dedupes, lists newest first with a diff, reads and deletes', async () => {
    const app = make(), f = await create(app);
    const save = (payload: object = {}) => app.inject({ method: 'POST', url: `/editor/projects/${f.id}/versions`, payload });
    const first = await save({ label: '  촬영 원본  ' });
    expect(first.statusCode).toBe(201);
    const v1 = first.json<VersionSaveResponse>();
    expect(v1).toMatchObject({ created: true, version: { reason: 'manual', label: '촬영 원본', revision: 1, title: '1차 컷', durationMs: 4000, counts: { clips: 2, captions: 1, graphics: 0, markers: 0, music: 0 }, at: '2026-06-01T09:00:00.000Z' } });
    expect(v1.version.hash).toBe(hashProject(base()));
    const dir = join(root, 'versions', f.id), snap = join(dir, `${v1.version.hash}.json`);
    expect(createHash('sha256').update(readFileSync(snap)).digest('hex')).toBe(v1.version.hash);
    // Same content again: no new entry, no new file.
    const again = await save();
    expect(again.statusCode).toBe(200);
    expect(again.json<VersionSaveResponse>()).toMatchObject({ created: false, version: { id: v1.version.id } });
    clock += 60_000;
    const edited = base({ clips: [clip('c1')], captions: [cap('k1', 'c1', '안녕하세요, 여러분')] });
    expect((await put(app, f, 1, edited)).json<ProjectFile>().revision).toBe(2);
    const second = (await save({ reason: 'agent' })).json<VersionSaveResponse>();
    expect(second.version).toMatchObject({ reason: 'agent', revision: 2, diff: { clips: { added: 0, removed: 1, changed: 0 }, captions: { changed: 1 }, durationMs: -2000, seconds: -2, lines: ['클립 1개 삭제', '길이 −2초', '자막 1개 수정'] } });
    const rows = await list(app, f.id);
    expect(rows.map((r) => r.id)).toEqual([second.version.id, v1.version.id]);
    expect(rows[1]!.diff.lines).toEqual(['클립 2개 추가', '길이 +4초', '자막 1개 추가']);
    const one = (await app.inject(`/editor/projects/${f.id}/versions/${v1.version.id}`)).json<VersionGetResponse>();
    expect(one.project).toEqual(base());
    expect(one.version.id).toBe(v1.version.id);
    // Deleting the older entry removes its snapshot file and re-bases the diff of the one after it.
    expect((await app.inject({ method: 'DELETE', url: `/editor/projects/${f.id}/versions/${v1.version.id}` })).json()).toEqual({ deleted: v1.version.id });
    expect(existsSync(snap)).toBe(false);
    const left = await list(app, f.id);
    expect(left).toHaveLength(1);
    expect(left[0]!.diff.lines).toEqual(['클립 1개 추가', '길이 +2초', '자막 1개 추가']);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    // Errors: Korean messages, existing style.
    for (const [res, status, code] of [
      [await app.inject(`/editor/projects/${f.id}/versions/${v1.version.id}`), 404, 'version_not_found'],
      [await app.inject('/editor/projects/nope/versions'), 404, 'not_found'],
      [await app.inject('/editor/projects/..%2F..%2Fetc/versions'), 404, 'not_found'],
      [await save({ reason: 'before-restore' }), 400, 'invalid_reason'],
      [await save({ label: 'x'.repeat(61) }), 400, 'invalid_label'],
      [await save({ label: 'a\nb' }), 400, 'invalid_label'],
    ] as const) {
      expect(res.statusCode).toBe(status);
      expect(res.json().error.code).toBe(code);
      expect(res.json().error.message).toMatch(/[가-힣]/);
    }
    await app.close();
  });

  it('restore never loses the current state and writes a new revision through the validated write path', async () => {
    const app = make(), f = await create(app);
    const old = (await app.inject({ method: 'POST', url: `/editor/projects/${f.id}/versions`, payload: { label: '원본' } })).json<VersionSaveResponse>().version;
    clock += 1000;
    const edited = base({ title: '망친 편집', clips: [clip('c2')], captions: [] });
    await put(app, f, 1, edited);
    const stale = await app.inject({ method: 'POST', url: `/editor/projects/${f.id}/versions/${old.id}/restore`, payload: { revision: 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('project_conflict');
    const res = await app.inject({ method: 'POST', url: `/editor/projects/${f.id}/versions/${old.id}/restore`, payload: { revision: 2 } });
    expect(res.statusCode).toBe(200);
    const out = res.json<VersionRestoreResponse>();
    expect(out.file.revision).toBe(3);
    expect(out.file.project).toEqual(base());
    expect(out.saved).toMatchObject({ reason: 'before-restore', revision: 2, title: '망친 편집' });
    expect(out.restored.id).toBe(old.id);
    expect((await app.inject(`/editor/projects/${f.id}`)).json<ProjectFile>()).toMatchObject({ revision: 3, project: { title: '1차 컷' } });
    // The state that was replaced is one click away.
    const back = (await app.inject({ method: 'POST', url: `/editor/projects/${f.id}/versions/${out.saved.id}/restore` })).json<VersionRestoreResponse>();
    expect(back.file).toMatchObject({ revision: 4, project: { title: '망친 편집', clips: [{ id: 'c2' }] } });
    expect((await list(app, f.id)).map((v) => v.reason)).toEqual(['before-restore', 'before-restore', 'manual']);
    // Validation applies: a snapshot whose clip now runs past its source cannot be restored, and nothing changes.
    const versions = projectVersions(root, { now });
    const bad = versions.snapshot(f.id, 'manual', { file: { ...back.file, project: base({ clips: [clip("c1", 0, 8000)], captions: [] }) } }).version;
    const refused = await app.inject({ method: 'POST', url: `/editor/projects/${f.id}/versions/${bad.id}/restore` });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('invalid_range');
    expect((await app.inject(`/editor/projects/${f.id}`)).json<ProjectFile>().revision).toBe(4);
    await app.close();
  });

  it('PUT keeps its behaviour and takes debounced automatic snapshots: a baseline first, then by saves and time', async () => {
    const app = make(), f = await create(app);
    let revision = 1;
    const save = async (title: string) => { const r = await put(app, f, revision, base({ title })); expect(r.statusCode).toBe(200); revision = r.json<ProjectFile>().revision; };
    await save('t1');
    let rows = await list(app, f.id);
    expect(rows.map((v) => [v.reason, v.title, v.revision])).toEqual([['auto', '1차 컷', 1]]); // the state BEFORE the first tracked edit
    for (let i = 0; i < AUTO_SAVES + 5; i++) await save(`fast ${i}`); // many saves, no time passed
    expect(await list(app, f.id)).toHaveLength(1);
    clock += AUTO_MIN_GAP_MS;
    await save('after two minutes');
    rows = await list(app, f.id);
    expect(rows.map((v) => v.title)).toEqual(['after two minutes', '1차 컷']);
    clock += AUTO_MIN_GAP_MS;
    await save('few saves'); // only one save since the last snapshot
    expect(await list(app, f.id)).toHaveLength(2);
    clock += AUTO_MAX_GAP_MS;
    await save('ten minutes later');
    expect((await list(app, f.id)).map((v) => v.title)).toEqual(['ten minutes later', 'after two minutes', '1차 컷']);
    // Route behaviour unchanged: stale writer refused, invalid project refused, neither snapshots.
    expect((await put(app, f, 1, base())).statusCode).toBe(409);
    expect((await put(app, f, revision, { ...base(), clips: 'x' } as unknown as EditorProject)).statusCode).toBe(400);
    expect(await list(app, f.id)).toHaveLength(3);
    await app.close();
    // After close the listener is gone: a second server on the same root does not double-snapshot.
    const again = make();
    clock += AUTO_MAX_GAP_MS;
    expect((await put(again, f, revision, base({ title: 'restart' }))).statusCode).toBe(200);
    expect(await list(again, f.id)).toHaveLength(4);
    await again.close();
  });

  it('a damaged index never fails a save, and snapshotProject is safe for other code to call', async () => {
    const app = make(), f = await create(app);
    expect(snapshotProject(root, f.id, 'render')?.version.reason).toBe('render');
    expect(snapshotProject(root, f.id, 'render')?.created).toBe(false);
    expect(snapshotProject(root, 'nope', 'agent')).toBeNull();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, 'versions', f.id, 'index.json'), '{broken');
    expect((await put(app, f, 1, base({ title: 'still saves' }))).statusCode).toBe(200);
    expect(snapshotProject(root, f.id, 'agent')).toBeNull();
    const res = await app.inject(`/editor/projects/${f.id}/versions`);
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('versions_unreadable');
    await app.close();
  });

  it('keeps 200 per project then thins, repairing diffs (fake clock)', async () => {
    const app = make(), f = await create(app);
    const versions = projectVersions(root, { now });
    const file = (i: number): ProjectFile => ({ id: f.id, revision: i + 1, updatedAt: '', project: base({ title: `t${i}` }) });
    let labelled: ProjectVersion | undefined;
    for (let i = 0; i < MAX_VERSIONS + 20; i++) {
      clock += 6 * 60 * 60_000; // four a day
      const v = versions.snapshot(f.id, 'auto', { file: file(i), ...(i === 2 ? { label: '기준' } : {}) }).version;
      if (i === 2) labelled = v;
    }
    const rows = versions.list(f.id);
    expect(rows).toHaveLength(MAX_VERSIONS);
    expect(rows.some((r) => r.id === labelled!.id)).toBe(true);
    expect(rows.at(-1)!.title).toBe(`t${MAX_VERSIONS + 19}`);
    expect(rows.some((r) => r.title === 't0')).toBe(false);
    for (const r of rows) expect(existsSync(join(root, 'versions', f.id, `${r.hash}.json`))).toBe(true);
    expect(readdirSync(join(root, 'versions', f.id))).toHaveLength(MAX_VERSIONS + 1); // snapshots + index, dropped files removed
    await app.close();
  });

  it('exposes list_versions, save_version and restore_version as tools', async () => {
    const app = make(), f = await create(app);
    const tools = Object.fromEntries(versionTools(root, { now }).map((t) => [t.name, t]));
    expect(Object.keys(tools)).toEqual(['list_versions', 'save_version', 'restore_version']);
    const saved = tools.save_version!.handler({ project_id: f.id, label: 'before intro' }) as { created: boolean; version: { version_id: string; reason: string } };
    expect(saved).toMatchObject({ created: true, version: { reason: 'agent', label: 'before intro' } });
    await put(app, f, 1, base({ clips: [clip('c1')], captions: [] }));
    expect(() => tools.restore_version!.handler({ project_id: f.id, version_id: saved.version.version_id, expected_revision: 1 })).toThrow(HttpError);
    const restored = tools.restore_version!.handler({ project_id: f.id, version_id: saved.version.version_id, expected_revision: 2 });
    expect(restored).toMatchObject({ revision: 3, saved_before: { reason: 'before-restore' } });
    const listed = tools.list_versions!.handler({ project_id: f.id, limit: 1 }) as { total: number; versions: { reason: string; changes: string[] }[] };
    expect(listed.total).toBeGreaterThanOrEqual(2);
    expect(listed.versions).toHaveLength(1);
    expect(listed.versions[0]!.reason).toBe('before-restore');
    expect(tools.restore_version!.destructive).toBe(true);
    await app.close();
  });
});
