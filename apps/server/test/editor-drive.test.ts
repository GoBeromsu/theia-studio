import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../contracts/editor.ts';
import { copyToDrive, driveStatus, localDriveMounts, maskAccount, safeDriveName } from '../src/editor/drive.ts';
import { libraryTools, registerEditorLibrary } from '../src/editor/library.ts';

describe('Google Drive through the local mount', () => {
  let root: string, home: string, two: string, none: string, cloud: string;
  const api = Fastify(); api.setErrorHandler((e, _q, r) => e instanceof HttpError ? r.code(e.status).send({ error: { code: e.code, message: e.message } }) : r.code(500).send({ error: { code: 'internal' } }));
  const project: EditorProject = { version: 1, title: '여름: 바다/브이로그?', aspect: '16:9', muted: false, clips: [], captions: [] };
  const projectId = '11111111-2222-3333-4444-555555555555', renderId = 'render-1';
  beforeAll(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'cutroom-drive-')));
    root = join(base, 'data'); home = join(base, 'home'); two = join(base, 'two'); none = join(base, 'none'); cloud = join(home, 'Library', 'CloudStorage');
    await mkdir(join(cloud, 'GoogleDrive-gildong@gmail.com', '내 드라이브'.normalize('NFD')), { recursive: true });
    await mkdir(join(cloud, 'GoogleDrive-offline@example.org'), { recursive: true }); // signed in but no visible root
    await mkdir(join(cloud, 'Dropbox'), { recursive: true }); await mkdir(join(cloud, 'OneDrive-Personal'), { recursive: true });
    for (const account of ['a@x.com', 'b@y.com']) await mkdir(join(two, 'Library', 'CloudStorage', `GoogleDrive-${account}`, 'My Drive'), { recursive: true });
    await mkdir(none, { recursive: true });
    await mkdir(join(root, 'projects'), { recursive: true }); await mkdir(join(root, 'renders', renderId), { recursive: true });
    await writeFile(join(root, 'projects', `${projectId}.json`), JSON.stringify({ id: projectId, revision: 3, updatedAt: '2026-01-01T00:00:00.000Z', project }));
    await writeFile(join(root, 'renders', renderId, 'job.json'), JSON.stringify({ id: renderId, status: 'ready', progress: 100 }));
    await writeFile(join(root, 'renders', renderId, 'project.json'), JSON.stringify(project));
    await writeFile(join(root, 'renders', renderId, 'video.mp4'), Buffer.alloc(70_000, 7)); await writeFile(join(root, 'renders', renderId, 'captions.srt'), '1\n00:00:00,000 --> 00:00:01,000\n안녕\n');
    registerEditorLibrary(api, root, { home });
  });
  afterAll(async () => { await api.close(); if (root) await rm(join(root, '..'), { recursive: true, force: true }); });
  const drive = () => join(cloud, 'GoogleDrive-gildong@gmail.com', readdirSync(join(cloud, 'GoogleDrive-gildong@gmail.com'))[0]!);

  it('detects mounts and the localized root without exposing the account or a path', async () => {
    expect(maskAccount('gildong@gmail.com')).toBe('g***@gmail.com'); expect(maskAccount('팀계정')).toBe('팀***'); expect(maskAccount('')).toBe('***');
    const status = await api.inject('/editor/drive/status');
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ mounts: [{ id: expect.stringMatching(/^[a-f0-9]{16}$/), label: 'g***@gmail.com', available: true }, { id: expect.stringMatching(/^[a-f0-9]{16}$/), label: 'o***@example.org', available: false }] });
    for (const secret of ['gildong', 'offline', home, 'CloudStorage', '드라이브']) expect(status.body).not.toContain(secret);
    expect(localDriveMounts(home)[0]!.root).toBe(drive());
    expect(localDriveMounts(two).map(m => [m.label, m.root?.endsWith('My Drive')])).toEqual([['a***@x.com', true], ['b***@y.com', true]]);
    expect(driveStatus(none)).toEqual({ mounts: [] });
    expect(driveStatus(home).mounts[0]!.id).toBe(driveStatus(home).mounts[0]!.id);
  });
  it('makes safe single-segment names', () => {
    expect(safeDriveName('여름: 바다/브이로그?')).toBe('여름 바다 브이로그'); expect(safeDriveName('  ..  ')).toBe('Cutroom'); expect(safeDriveName('../../etc')).toBe('etc');
    expect(safeDriveName('a'.repeat(200))).toHaveLength(80); expect(safeDriveName(undefined, 'file')).toBe('file'); expect(safeDriveName('x\u0000y\n')).toBe('x y');
  });
  it('copies a render (MP4 + SRT) into Cutroom/<title>/ and never overwrites', async () => {
    const copy = () => api.inject({ method: 'POST', url: '/editor/drive/copy', payload: { renderId } });
    const first = await copy(); expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ mount: { id: expect.any(String), label: 'g***@gmail.com' }, folder: 'Cutroom/여름 바다 브이로그',
      files: [{ name: '여름 바다 브이로그.mp4', path: 'Cutroom/여름 바다 브이로그/여름 바다 브이로그.mp4', bytes: 70_000 }, { name: '여름 바다 브이로그.srt', path: 'Cutroom/여름 바다 브이로그/여름 바다 브이로그.srt', bytes: expect.any(Number) }] });
    expect(first.body).not.toContain(home); expect(first.body).not.toContain('gildong');
    const dir = join(drive(), 'Cutroom', '여름 바다 브이로그');
    expect(readFileSync(join(dir, '여름 바다 브이로그.mp4')).equals(Buffer.alloc(70_000, 7))).toBe(true);
    await writeFile(join(dir, '여름 바다 브이로그.mp4'), 'user edited this'); // must survive the next copies
    const second = await copy(), third = await copy();
    expect(second.json().files.map((f: { name: string }) => f.name)).toEqual(['여름 바다 브이로그 (2).mp4', '여름 바다 브이로그 (2).srt']);
    expect(third.json().files.map((f: { path: string }) => f.path)).toEqual(['Cutroom/여름 바다 브이로그/여름 바다 브이로그 (3).mp4', 'Cutroom/여름 바다 브이로그/여름 바다 브이로그 (3).srt']);
    expect(readFileSync(join(dir, '여름 바다 브이로그.mp4'), 'utf8')).toBe('user edited this');
    expect(readFileSync(join(dir, '여름 바다 브이로그 (3).mp4')).length).toBe(70_000);
    expect(readdirSync(dir)).toHaveLength(6);
  });
  it('copies a project as JSON + OpenTimelineIO, into a chosen folder', async () => {
    const r = await api.inject({ method: 'POST', url: '/editor/drive/copy', payload: { projectId, folder: '보관/2026' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().files.map((f: { path: string }) => f.path)).toEqual(['Cutroom/보관 2026/여름 바다 브이로그.cutroom.json', 'Cutroom/보관 2026/여름 바다 브이로그.otio']);
    const dir = join(drive(), 'Cutroom', '보관 2026');
    expect(JSON.parse(readFileSync(join(dir, '여름 바다 브이로그.cutroom.json'), 'utf8'))).toMatchObject({ id: projectId, revision: 3, project: { title: project.title } });
    expect(JSON.parse(readFileSync(join(dir, '여름 바다 브이로그.otio'), 'utf8')).OTIO_SCHEMA).toBe('Timeline.1');
    const again = await api.inject({ method: 'POST', url: '/editor/drive/copy', payload: { projectId, folder: '보관/2026' } });
    expect(again.json().files.map((f: { name: string }) => f.name)).toEqual(['여름 바다 브이로그 (2).cutroom.json', '여름 바다 브이로그 (2).otio']);
  });
  it('refuses bad requests, unknown sources and unknown mounts with Korean guidance', async () => {
    const copy = async (payload: object) => { const r = await api.inject({ method: 'POST', url: '/editor/drive/copy', payload }); return [r.statusCode, r.json().error?.code]; };
    expect(await copy({})).toEqual([400, 'editor_drive_request']); expect(await copy({ renderId, projectId })).toEqual([400, 'editor_drive_request']);
    expect(await copy({ renderId: '../x' })).toEqual([404, 'editor_render_missing']); expect(await copy({ projectId: '../../etc/passwd' })).toEqual([404, 'editor_project_missing']);
    expect(await copy({ renderId, mountId: 'nope' })).toEqual([404, 'editor_drive_mount_unknown']);
    expect(await copy({ renderId, folder: '..' })).toEqual([400, 'editor_drive_folder_name']);
    const offline = driveStatus(home).mounts[1]!.id; expect(await copy({ renderId, mountId: offline })).toEqual([404, 'editor_drive_mount_unknown']);
  });
  it('requires a choice when several accounts are mounted, and reports a missing Drive', async () => {
    const source = { name: 'a.txt', data: 'hello' };
    await expect(copyToDrive({ home: none, folder: 't', sources: [source] })).rejects.toMatchObject({ code: 'editor_drive_missing' });
    await expect(copyToDrive({ home: two, folder: 't', sources: [source] })).rejects.toMatchObject({ code: 'editor_drive_choose', mounts: [{ label: 'a***@x.com' }, { label: 'b***@y.com' }] });
    const b = localDriveMounts(two)[1]!;
    const done = await copyToDrive({ home: two, mountId: b.id, folder: 't', sources: [source] });
    expect(done.files).toEqual([{ name: 'a.txt', path: 'Cutroom/t/a.txt', bytes: 5 }]);
    expect(existsSync(join(two, 'Library', 'CloudStorage', 'GoogleDrive-b@y.com', 'My Drive', 'Cutroom', 't', 'a.txt'))).toBe(true);
    expect(existsSync(join(two, 'Library', 'CloudStorage', 'GoogleDrive-a@x.com', 'My Drive', 'Cutroom'))).toBe(false);
    const multi = Fastify(); registerEditorLibrary(multi, root, { home: two });
    const r = await multi.inject({ method: 'POST', url: '/editor/drive/copy', payload: { renderId } }); await multi.close();
    expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject({ error: { code: 'editor_drive_choose' }, mounts: [{ label: 'a***@x.com' }, { label: 'b***@y.com' }] });
    expect(r.body).not.toContain('a@x.com');
    const tool = libraryTools(root, { home: two }).find(t => t.name === 'copy_to_drive')!;
    await expect(tool.handler({ render_id: renderId })).rejects.toMatchObject({ code: 'editor_drive_choose', message: expect.stringContaining(b.id) });
    expect(await tool.handler({ render_id: renderId, mount_id: b.id })).toMatchObject({ folder: 'Cutroom/여름 바다 브이로그' });
  });
  it('does not follow a Cutroom link out of the Drive folder', async () => {
    const outside = join(root, '..', 'outside'); await mkdir(outside, { recursive: true });
    const trap = join(two, 'Library', 'CloudStorage', 'GoogleDrive-a@x.com', 'My Drive', 'Cutroom'); await symlink(outside, trap);
    await expect(copyToDrive({ home: two, mountId: localDriveMounts(two)[0]!.id, folder: 't', sources: [{ name: 'a.txt', data: 'x' }] })).rejects.toMatchObject({ code: 'editor_drive_folder' });
    expect(existsSync(join(outside, 't', 'a.txt'))).toBe(false);
  });
});
