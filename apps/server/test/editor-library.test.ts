import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../contracts/editor.ts';
import { registerEditorMedia, resolveEditorAsset, resolveEditorMedia, type LibraryAsset } from '../src/editor/media.ts';
import { normalizeFolder } from '../src/editor/media-folders.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorRender } from '../src/editor/render.ts';
import { libraryTools, planFolderImport, registerEditorLibrary, resolveImportFolder, type ImportJob, type LibraryFolder } from '../src/editor/library.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 8_000_000 });
const streams = (path: string) => (JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path], { encoding: 'utf8' })) as { streams: { codec_type: string; codec_name: string; sample_rate?: string }[] }).streams;
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return e instanceof HttpError ? e.code : String(e); } return 'no error'; };

describe('media library: audio items, folders, local folder import', () => {
  const api = Fastify(); api.setErrorHandler((e, _q, r) => e instanceof HttpError ? r.code(e.status).send({ error: { code: e.code, message: e.message } }) : r.code(500).send({ error: { code: 'internal' } }));
  let root: string, home: string, video: LibraryAsset, song: LibraryAsset;
  const post = (url: string, payload: unknown) => api.inject({ method: 'POST', url, payload: payload as object });
  const upload = async (file: string, name: string, folder?: string) => {
    const r = await api.inject({ method: 'POST', url: `/editor/assets?name=${encodeURIComponent(name)}${folder === undefined ? '' : `&folder=${encodeURIComponent(folder)}`}`, headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(r.statusCode, r.body).toBe(201); return r.json<LibraryAsset>();
  };
  const folders = async () => (await api.inject('/editor/folders')).json<{ folders: LibraryFolder[] }>().folders;
  const assets = async () => (await api.inject('/editor/assets')).json<{ assets: LibraryAsset[] }>().assets.filter(a => existsSync(join(root, 'assets', a.id)));
  const clip = join(tmpdir(), `cutroom-lib-src-${process.pid}`);
  beforeAll(async () => {
    // realpath: macOS tmp is a link, and the import rules compare real paths.
    root = join(await realpath(await mkdtemp(join(tmpdir(), 'cutroom-lib-'))), 'editor'); home = await realpath(await mkdtemp(join(tmpdir(), 'cutroom-home-')));
    await mkdir(root, { recursive: true }); await mkdir(clip, { recursive: true });
    registerEditorMedia(api, root); registerEditorRender(api, root); registerEditorProjects(api, root); registerEditorLibrary(api, root, { home });
    ff('-f', 'lavfi', '-i', 'color=red:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', 'sine=f=440:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(clip, 'v.mp4'));
    ff('-f', 'lavfi', '-i', 'sine=f=330:d=1.5', '-c:a', 'libmp3lame', join(clip, 'song.mp3'));
    ff('-f', 'lavfi', '-i', 'sine=f=220:d=0.8', '-ar', '44100', '-ac', '1', join(clip, 'beep.wav'));
    ff('-f', 'lavfi', '-i', 'sine=f=550:d=0.7', '-c:a', 'flac', join(clip, 'tone.flac'));
    ff('-f', 'lavfi', '-i', 'sine=f=660:d=0.9', '-c:a', 'aac', join(clip, 'voice.m4a'));
    ff('-f', 'lavfi', '-i', 'sine=f=770:d=0.9', '-c:a', 'aac', '-f', 'adts', join(clip, 'raw.aac'));
    video = await upload(join(clip, 'v.mp4'), 'v.mp4'); song = await upload(join(clip, 'song.mp3'), '노래.mp3', '음악/배경');
  }, 120_000);
  afterAll(async () => { await api.close(); for (const d of [root && join(root, '..'), home, clip]) if (d) await rm(d, { recursive: true, force: true }); });

  it('imports mp3 as an audio item: AAC master, waveform, no picture, and video records are unchanged', async () => {
    expect(song).toMatchObject({ name: '노래.mp3', kind: 'audio', width: 0, height: 0, hasAudio: true, posterUrl: '', frames: [], folder: '음악/배경' });
    expect(Math.abs(song.durationMs - 1500)).toBeLessThan(80); expect(song.peaks).toHaveLength(120); expect(Math.max(...song.peaks!)).toBeGreaterThan(0.05);
    expect(video).not.toHaveProperty('kind'); expect(video).not.toHaveProperty('folder'); expect(video.width).toBe(160);
    const media = resolveEditorMedia(root, song.id);
    expect(media.path.endsWith('media.m4a')).toBe(true);
    expect(streams(media.path).map(s => [s.codec_type, s.codec_name, s.sample_rate])).toEqual([['audio', 'aac', '48000']]);
    expect(readFileSync(join(root, 'assets', song.id, 'source.original')).equals(await readFile(join(clip, 'song.mp3')))).toBe(true);
    const served = await api.inject(song.mediaUrl.replace(/^\/api/, ''));
    expect(served.statusCode).toBe(200); expect(served.headers['content-type']).toBe('audio/mp4'); expect(served.rawPayload.length).toBe(statSync(media.path).size);
    expect((await api.inject(`/editor/assets/${song.id}/poster`)).statusCode).toBe(404);
    expect((await api.inject(`/editor/assets/${song.id}/frames/0`)).statusCode).toBe(404);
    expect((await api.inject(video.posterUrl.replace(/^\/api/, ''))).statusCode).toBe(200);
  });
  it('imports wav, flac, m4a and raw aac', async () => {
    for (const [file, ms] of [['beep.wav', 800], ['tone.flac', 700], ['voice.m4a', 900], ['raw.aac', 900]] as const) {
      const a = await upload(join(clip, file), file);
      expect(a.kind, file).toBe('audio'); expect(Math.abs(a.durationMs - ms), file).toBeLessThan(120);
      expect(streams(resolveEditorMedia(root, a.id).path).map(s => s.codec_name), file).toEqual(['aac']);
    }
  }, 60_000);
  it('never lets an audio item reach video code: resolver, project save and render all refuse it', async () => {
    expect(code(() => resolveEditorAsset(root, song.id))).toBe('editor_asset_audio_only');
    expect(resolveEditorAsset(root, video.id).asset.id).toBe(video.id);
    const project: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'a', assetId: song.id, inMs: 0, outMs: 500 }], captions: [] };
    const saved = await post('/editor/projects', { project });
    expect(saved.statusCode).toBe(422); expect(saved.json().error.code).toBe('editor_asset_audio_only');
    const render = await post('/editor/renders', project);
    expect(render.statusCode).toBe(422); expect(render.json().error.code).toBe('editor_asset_audio_only');
    project.clips[0]!.assetId = video.id;
    expect((await post('/editor/projects', { project })).statusCode).toBe(201);
  });

  it('normalises folder paths and refuses unsafe ones', () => {
    expect(normalizeFolder('a/b')).toBe('a/b'); expect(normalizeFolder('')).toBe(''); expect(normalizeFolder(undefined)).toBe('');
    expect(normalizeFolder('한글'.normalize('NFD'))).toBe('한글'.normalize('NFC'));
    expect(normalizeFolder('가'.repeat(60))).toHaveLength(60);
    for (const bad of ['/a', 'a/', 'a//b', '..', 'a/../b', './a', ' a', 'a ', 'a\\b', 'a\nb', 'a/b/c/d/e', '가'.repeat(61), 7, {}])
      expect(code(() => normalizeFolder(bad)), String(bad)).toBe('editor_folder_invalid');
    expect(code(() => normalizeFolder('', false))).toBe('editor_folder_invalid');
  });
  it('lists implicit and explicit folders, creates, renames with contents, and deletes only empty ones', async () => {
    expect((await folders()).map(f => [f.path, f.count, f.total])).toEqual([['음악', 0, 1], ['음악/배경', 1, 1]]);
    expect((await post('/editor/folders', { path: '촬영/1일차' })).statusCode).toBe(201);
    expect((await post('/editor/folders', { path: '촬영/1일차' })).statusCode).toBe(200);
    expect((await post('/editor/folders', { path: '../x' })).json().error.code).toBe('editor_folder_invalid');
    expect(JSON.parse(readFileSync(join(root, 'folders.json'), 'utf8'))).toEqual({ version: 1, folders: ['촬영/1일차'], demo: {} });
    expect((await folders()).map(f => f.path)).toEqual(['음악', '음악/배경', '촬영', '촬영/1일차']);

    const bytes = statSync(resolveEditorMedia(root, video.id).path).mtimeMs;
    const moved = await post('/editor/assets/move', { assetIds: [video.id], folder: '촬영/1일차' });
    expect(moved.statusCode, moved.body).toBe(200); expect(moved.json().assets[0]).toMatchObject({ id: video.id, folder: '촬영/1일차', width: 160 });
    expect(statSync(resolveEditorMedia(root, video.id).path).mtimeMs).toBe(bytes); // a label change, not a file move
    expect((await post('/editor/assets/move', { assetIds: [video.id, 'nope'], folder: '' })).statusCode).toBe(404);
    expect((await assets()).find(a => a.id === video.id)!.folder).toBe('촬영/1일차'); // all-or-nothing
    expect((await post('/editor/assets/move', { assetIds: [], folder: '' })).json().error.code).toBe('editor_move_invalid');

    expect((await api.inject({ method: 'DELETE', url: `/editor/folders?path=${encodeURIComponent('촬영')}` })).json().error.code).toBe('editor_folder_not_empty');
    const patch = (from: string, to: string) => api.inject({ method: 'PATCH', url: '/editor/folders', payload: { from, to } });
    expect((await patch('촬영', '음악')).json().error.code).toBe('editor_folder_exists');
    expect((await patch('촬영', '촬영/안')).json().error.code).toBe('editor_folder_invalid');
    expect((await patch('없음', 'x')).statusCode).toBe(404);
  });
  it('renames a folder with everything beneath it and keeps the depth limit', async () => {
    const patch = (from: string, to: string) => api.inject({ method: 'PATCH', url: '/editor/folders', payload: { from, to } });
    expect((await patch('촬영', 'a/b/c/d')).json().error.code).toBe('editor_folder_invalid'); // child would be depth 5
    expect((await assets()).find(a => a.id === video.id)!.folder).toBe('촬영/1일차');
    const done = await patch('촬영', '원본');
    expect(done.statusCode, done.body).toBe(200); expect(done.json()).toMatchObject({ from: '촬영', to: '원본', moved: 1 });
    expect((await assets()).find(a => a.id === video.id)!.folder).toBe('원본/1일차');
    expect((await folders()).map(f => f.path)).toEqual(['원본', '원본/1일차', '음악', '음악/배경']);
    await post('/editor/assets/move', { assetIds: [video.id], folder: '' });
    expect((await assets()).find(a => a.id === video.id)).not.toHaveProperty('folder');
    expect(JSON.parse(readFileSync(join(root, 'assets', video.id, 'asset.json'), 'utf8'))).not.toHaveProperty('folder');
    expect((await api.inject({ method: 'DELETE', url: `/editor/folders?path=${encodeURIComponent('원본')}` })).json().error.code).toBe('editor_folder_not_empty'); // has a subfolder
    expect((await api.inject({ method: 'DELETE', url: `/editor/folders?path=${encodeURIComponent('원본/1일차')}` })).statusCode).toBe(200);
    expect((await api.inject({ method: 'DELETE', url: `/editor/folders?path=${encodeURIComponent('원본')}` })).statusCode).toBe(200);
    expect((await folders()).map(f => f.path)).toEqual(['음악', '음악/배경']);
  });
  it('exposes list_folders and move_media as tools', async () => {
    const tools = libraryTools(root, { home }); expect(tools.map(t => [t.name, t.readOnly])).toEqual([['list_folders', true], ['move_media', false], ['copy_to_drive', false]]);
    const call = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.handler(args);
    await call('move_media', { asset_ids: [video.id], folder: '도구' });
    const listed = await call('list_folders', {}) as { folders: { path: string; items: number }[]; media: { asset_id: string; kind: string; folder: string }[] };
    expect(listed.folders.find(f => f.path === '도구')).toMatchObject({ items: 1 });
    expect(listed.media.find(m => m.asset_id === song.id)).toMatchObject({ kind: 'audio', folder: '음악/배경' });
    await call('move_media', { asset_ids: [video.id], folder: '' });
    expect((await folders()).find(f => f.path === '도구')).toMatchObject({ count: 0, total: 0 }); // emptied, not gone
    expect((await api.inject({ method: 'DELETE', url: `/editor/folders?path=${encodeURIComponent('도구')}` })).statusCode).toBe(200);
    expect(code(() => call('move_media', { asset_ids: [video.id], folder: '/x' }))).toBe('editor_folder_invalid');
  });

  it('accepts only real folders inside the home directory', async () => {
    await mkdir(join(home, 'Movies', '촬영'), { recursive: true }); await mkdir(join(home, '.config', 'x'), { recursive: true });
    await mkdir(join(home, 'Library', 'Caches', 'x'), { recursive: true }); await mkdir(join(home, 'Library', 'CloudStorage', 'GoogleDrive-a@b.c', 'My Drive', 'in'), { recursive: true });
    await symlink(tmpdir(), join(home, 'escape')); await symlink(join(home, 'Library', 'Caches'), join(home, 'Movies', 'caches-link'));
    await writeFile(join(home, 'Movies', 'file.mp4'), 'x');
    expect(resolveImportFolder(join(home, 'Movies', '촬영'), root, home)).toBe(join(home, 'Movies', '촬영'));
    expect(resolveImportFolder(join(home, 'Library', 'CloudStorage', 'GoogleDrive-a@b.c', 'My Drive', 'in'), root, home)).toContain('My Drive');
    const refused = [home, join(home, '..'), '/', '/usr', tmpdir(), join(home, 'escape'), join(home, '.config', 'x'), join(home, 'Library'), join(home, 'Library', 'Caches', 'x'),
      join(home, 'Library', 'CloudStorage'), join(home, 'Movies', 'caches-link'), join(home, 'Movies', '..', '.config')];
    for (const p of refused) expect(code(() => resolveImportFolder(p, root, home)), p).toBe('editor_import_path_refused');
    for (const p of ['Movies', '', 7, 'file:///x', `${home}/Movies\0`]) expect(code(() => resolveImportFolder(p, root, home)), String(p)).toBe('editor_import_path_invalid');
    for (const p of [join(home, 'nope'), join(home, 'Movies', 'file.mp4')]) expect(code(() => resolveImportFolder(p, root, home)), p).toBe('editor_import_path_missing');
    // The data root itself, when it lives inside the home directory (as ~/StudioData does).
    const data = join(home, 'StudioData', 'editor'); await mkdir(join(data, 'assets'), { recursive: true });
    for (const p of [data, join(data, 'assets'), join(home, 'StudioData')]) expect(code(() => resolveImportFolder(p, data, home)), p).toBe('editor_import_path_refused');
  });
  it('plans a bounded, deterministic walk: depth 3, 200 files, allow-listed extensions, no links, no hidden files', async () => {
    const dir = join(home, 'Plan'); const deep = join(dir, 'a', 'b', 'c', 'd'); await mkdir(deep, { recursive: true }); const many = join(home, 'Many', 'sub'); await mkdir(many, { recursive: true });
    for (const f of ['x.MP4', 'notes.txt', '.hidden.mp4', 'a/y.mov', 'a/b/c/z.wav', 'a/b/c/d/too-deep.mp4']) await writeFile(join(dir, f), 'x');
    await symlink(join(clip, 'v.mp4'), join(dir, 'link.mp4')); await symlink(clip, join(dir, 'linked-dir'));
    for (let i = 0; i < 205; ++i) await writeFile(join(many, `${String(i).padStart(3, '0')}.mp3`), 'x');
    const plan = planFolderImport(dir, root, '가져옴');
    expect(plan.files.slice(0, 1).map(f => [f.rel, f.folder])).toEqual([['x.MP4', '가져옴']]);
    expect(plan.files.find(f => f.rel === 'a/y.mov')!.folder).toBe('가져옴/a');
    expect(plan.files.find(f => f.rel === 'a/b/c/z.wav')!.folder).toBe('가져옴/a/b/c'); // base + 3 levels = depth 4
    expect(plan.files.map(f => f.rel)).toEqual(['x.MP4', 'a/y.mov', 'a/b/c/z.wav']); expect(plan.files.some(f => f.rel.includes('hidden') || f.rel.includes('link') || f.rel.includes('too-deep'))).toBe(false);
    const reasons = Object.fromEntries(plan.skipped.map(s => [s.name, s.reason]));
    expect(reasons['notes.txt']).toMatch(/형식/); expect(reasons['link.mp4']).toMatch(/링크/); expect(reasons['linked-dir']).toMatch(/링크/); expect(reasons['a/b/c/d']).toMatch(/3단계/);
    const big = planFolderImport(join(home, 'Many'), root, '');
    expect(big.files).toHaveLength(200); expect(big.files[0]).toMatchObject({ rel: 'sub/000.mp3', folder: 'sub' }); expect(big.skipped.filter(s => /200개/.test(s.reason))).toHaveLength(5);
    expect(planFolderImport(dir, root, '가져옴')).toEqual(plan);
  });
  it('imports a linked folder as a job with progress, maps subfolders, and reports what it skipped', async () => {
    const dir = join(home, 'Movies', '촬영'); await mkdir(join(dir, '음악', '효과'), { recursive: true });
    for (const [from, to] of [['v.mp4', '장면 1.mp4'], ['song.mp3', '음악/bgm.mp3'], ['beep.wav', '음악/효과/beep.wav']] as const) await writeFile(join(dir, to), await readFile(join(clip, from)));
    await writeFile(join(dir, 'broken.mp4'), 'not media'); await writeFile(join(dir, 'empty.mov'), ''); await writeFile(join(dir, 'readme.md'), '#');
    const before = (await assets()).length;
    expect((await post('/editor/library/imports', { path: '../x' })).json().error.code).toBe('editor_import_path_invalid');
    expect((await post('/editor/library/imports', { path: join(home, 'Library') })).statusCode).toBe(403);
    const started = await post('/editor/library/imports', { path: dir });
    expect(started.statusCode, started.body).toBe(202); const first = started.json<ImportJob>();
    expect(first).toMatchObject({ status: 'running', total: 5, done: 0 }); expect(started.body).not.toContain(home);
    expect((await post('/editor/library/imports', { path: dir })).statusCode).toBe(429);
    let job = first;
    for (let i = 0; i < 600 && job.status === 'running'; ++i) { await new Promise(r => setTimeout(r, 25)); job = (await api.inject(`/editor/library/imports/${first.id}`)).json<ImportJob>(); }
    expect(job).toMatchObject({ status: 'done', total: 5, done: 5 }); expect(JSON.stringify(job)).not.toContain(home); expect(JSON.stringify(job)).not.toContain(root);
    expect(job.report.imported.map(a => [a.name, a.kind, a.folder]).sort()).toEqual([['beep.wav', 'audio', '촬영/음악/효과'], ['bgm.mp3', 'audio', '촬영/음악'], ['장면 1.mp4', 'video', '촬영']]);
    expect(Object.fromEntries(job.report.skipped.map(s => [s.name, s.reason]))).toEqual({ 'readme.md': expect.stringMatching(/형식/), 'broken.mp4': expect.stringMatching(/영상 트랙/), 'empty.mov': expect.stringMatching(/빈 파일/) });
    expect((await assets()).length).toBe(before + 3);
    expect((await folders()).map(f => f.path)).toEqual(expect.arrayContaining(['촬영', '촬영/음악', '촬영/음악/효과']));
    expect(readFileSync(join(dir, '장면 1.mp4')).equals(await readFile(join(clip, 'v.mp4')))).toBe(true); // source untouched
    const again = await post('/editor/library/imports', { path: dir, folder: '' }); expect(again.statusCode).toBe(202);
    let second = again.json<ImportJob>();
    for (let i = 0; i < 600 && second.status === 'running'; ++i) { await new Promise(r => setTimeout(r, 25)); second = (await api.inject(`/editor/library/imports/${second.id}`)).json<ImportJob>(); }
    expect(second.report.imported.map(a => a.folder).sort()).toEqual(['', '음악', '음악/효과']);
    expect((await api.inject('/editor/library/imports/unknown')).statusCode).toBe(404);
  }, 120_000);
});
