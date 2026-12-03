import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { HttpError } from '@studio/engine';
import { COMMANDS } from '../../../contracts/editor-commands.ts';
import type { EditorProject } from '../../../contracts/editor.ts';
import { registerLocalGuard } from '../src/local-guard.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorRender } from '../src/editor/render.ts';
import { registerEditorTools, type ToolServices } from '../src/editor/tools.ts';

// shore-1 is the bundled 7 s demo asset, so no FFmpeg is needed here.
const base: EditorProject = {
  version: 1, title: '바닷가', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId: 'shore-1', inMs: 0, outMs: 4000 }, { id: 'b', assetId: 'shore-1', inMs: 4000, outMs: 7000 }],
  captions: [{ id: 'cap1', clipId: 'a', startMs: 500, endMs: 1500, text: '파도 소리' }],
  markers: [{ id: 'm1', clipId: 'b', atMs: 5000, label: '절벽' }],
};
const fakes: ToolServices = {
  analyzeSilence: async (_root, p, opts) => p.clips.map((c, i) => ({ clipId: c.id, ranges: i === 0 ? [{ startMs: 1000, endMs: 1000 + (opts?.minMs ?? 600) }] : [] })),
  analyzeLoudness: async (_root, p) => p.clips.map((c, i) => ({ clipId: c.id, integratedLufs: i === 0 ? -18.5 : null, truePeakDb: i === 0 ? -2.1 : null })),
};
let root: string; let home: string; let app: FastifyInstance;
const ALL = ['list_projects', 'get_project', 'list_media', 'get_captions', 'analyze_silence', 'analyze_loudness', 'list_commands', 'create_draft', 'apply_commands', 'render', 'render_status', 'list_folders', 'move_media', 'copy_to_drive', 'suggest_shorts', 'create_short', 'create_shorts', 'list_short_templates', 'make_thumbnail', 'thumbnail_candidates', 'recommend_shorts', 'recommend_thumbnails', 'use_thumbnail', 'list_versions', 'save_version', 'restore_version', 'search_moments', 'plan_glossary_graphics', 'search_icons', 'crew_capabilities', 'route_crew_prompt', 'list_crew_presets', 'apply_crew_preset', 'save_crew_preset', 'delete_crew_preset', 'run_crew_command', 'plan_graphic_placement', 'review_edit', 'preview_edit_plan', 'save_edit_plan', 'analyze_audio_quality', 'compare_audio', 'enhance_audio', 'plan_silence_cut', 'plan_captions', 'plan_cuts_external', 'list_tracks', 'place_clips', 'list_skills', 'run_skill', 'skill_status'];
const call = async (name: string, args: unknown = {}) => {
  const r = await app.inject({ method: 'POST', url: `/editor/tools/${name}`, payload: args as object });
  return { status: r.statusCode, body: r.json() };
};
const seed = async () => (await app.inject({ method: 'POST', url: '/editor/projects', payload: { project: base } })).json().id as string;
const fileOf = (id: string) => join(root, 'projects', `${id}.json`);
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cutroom-tools-'));
  // A fake home with one fake Google Drive for desktop mount: copy_to_drive must never see the real one.
  home = mkdtempSync(join(tmpdir(), 'cutroom-tools-home-'));
  mkdirSync(join(home, 'Library', 'CloudStorage', 'GoogleDrive-tester@example.com', 'My Drive'), { recursive: true });
  app = Fastify();
  app.setErrorHandler((err, _req, rep) => rep.status(err instanceof HttpError ? err.status : ((err as { statusCode?: number }).statusCode ?? 500)).send({ error: { code: (err as { code?: string }).code } }));
  registerEditorMedia(app, root); registerEditorRender(app, root); registerEditorProjects(app, root);
  registerEditorTools(app, root, { ...fakes, driveHome: home });
  await app.ready();
});
afterEach(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });

describe('Cutroom tool registry (REST)', () => {
  it('lists every tool with a strict schema and read-only / destructive flags', async () => {
    const { tools } = (await app.inject('/editor/tools')).json();
    expect(tools.map((t: { name: string }) => t.name)).toEqual(ALL);
    for (const t of tools) {
      expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(typeof t.title).toBe('string'); expect(t.handler).toBeUndefined();
    }
    expect(tools.filter((t: { readOnly: boolean }) => !t.readOnly).map((t: { name: string }) => t.name)).toEqual(['create_draft', 'apply_commands', 'render', 'move_media', 'copy_to_drive', 'create_short', 'create_shorts', 'make_thumbnail', 'thumbnail_candidates', 'recommend_thumbnails', 'use_thumbnail', 'save_version', 'restore_version', 'save_crew_preset', 'delete_crew_preset', 'run_crew_command', 'save_edit_plan', 'enhance_audio', 'run_skill']);
    expect(tools.filter((t: { destructive: boolean }) => t.destructive).map((t: { name: string }) => t.name)).toEqual(['apply_commands', 'restore_version', 'delete_crew_preset', 'run_crew_command']);
  });
  it('reads a project with sequence positions, captions, media and the command vocabulary', async () => {
    const id = await seed();
    const got = (await call('get_project', { project_id: id })).body;
    expect(got).toMatchObject({ project_id: id, revision: 1, is_draft: false, duration_ms: 7000, project: base });
    expect(got.sequence.clips).toEqual([
      { clip_id: 'a', index: 0, asset_id: 'shore-1', start_ms: 0, end_ms: 4000, in_ms: 0, out_ms: 4000 },
      { clip_id: 'b', index: 1, asset_id: 'shore-1', start_ms: 4000, end_ms: 7000, in_ms: 4000, out_ms: 7000 },
    ]);
    expect(got.sequence.markers).toEqual([{ marker_id: 'm1', clip_id: 'b', at_ms: 5000, label: '절벽' }]);
    expect(got.sequence.captions).toEqual([{ caption_id: 'cap1', clip_id: 'a', start_ms: 500, end_ms: 1500 }]);
    expect((await call('get_captions', { project_id: id })).body.captions).toEqual([{ caption_id: 'cap1', clip_id: 'a', start_ms: 500, end_ms: 1500, text: '파도 소리' }]);
    expect((await call('list_projects')).body.projects).toMatchObject([{ project_id: id, title: '바닷가', revision: 1, is_draft: false }]);
    const media = (await call('list_media')).body.media;
    expect(media.find((m: { asset_id: string }) => m.asset_id === 'shore-1')).toMatchObject({ kind: 'video', folder: '', duration_ms: 7000, has_audio: true });
    const all = (await call('list_commands')).body;
    expect(all.commands).toHaveLength(Object.keys(COMMANDS).length);
    expect(all.commands[0]).toMatchObject({ op: 'split_clip', domain: 'cut' });
    expect(all.error_codes).toContain('original_protected');
    const audio = (await call('list_commands', { domain: 'audio' })).body.commands;
    expect(audio.length).toBeGreaterThan(0);
    expect(audio.every((c: { domain: string }) => c.domain === 'audio')).toBe(true);
  });
  it('returns injected analysis as sequence-ms numbers only', async () => {
    const id = await seed();
    expect((await call('analyze_silence', { project_id: id, min_ms: 800 })).body).toMatchObject({
      revision: 1, total_silence_ms: 800, clips: [{ clip_id: 'a', ranges: [{ start_ms: 1000, end_ms: 1800 }] }, { clip_id: 'b', ranges: [] }],
    });
    expect((await call('analyze_loudness', { project_id: id })).body.clips).toEqual([
      { clip_id: 'a', integrated_lufs: -18.5, true_peak_db: -2.1 }, { clip_id: 'b', integrated_lufs: null, true_peak_db: null },
    ]);
  });
  it('protects originals: apply_commands needs a draft or allow_original', async () => {
    const id = await seed(); const before = readFileSync(fileOf(id));
    const refused = await call('apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'split_clip', at_ms: 2000 }] });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'original_protected', path: 'project_id' });
    expect(refused.body.error.hint).toContain('create_draft');
    expect((await call('apply_commands', { project_id: id, expected_revision: 1, dry_run: true, commands: [{ op: 'split_clip', at_ms: 2000 }] })).body.error.code).toBe('original_protected');
    expect(readFileSync(fileOf(id)).equals(before)).toBe(true);
    const allowed = await call('apply_commands', { project_id: id, expected_revision: 1, allow_original: true, commands: [{ op: 'split_clip', at_ms: 2000 }] });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toMatchObject({ revision: 2, saved: true });
  });
  it('versions: save, list and restore through tools; restore_version follows the draft rule like apply_commands', async () => {
    const id = await seed();
    const saved = (await call('save_version', { project_id: id, label: '처음' })).body;
    expect(saved).toMatchObject({ project_id: id, created: true, version: { label: '처음', revision: 1 } });
    const refused = await call('restore_version', { project_id: id, version_id: saved.version.version_id, expected_revision: 1 });
    expect(refused.status).toBe(403); expect(refused.body.error).toMatchObject({ code: 'original_protected', path: 'project_id' });
    expect(refused.body.error.hint).toContain('create_draft');
    const d = (await call('create_draft', { project_id: id })).body;
    const v1 = (await call('save_version', { project_id: d.project_id })).body.version.version_id;
    const cut = await call('apply_commands', { project_id: d.project_id, expected_revision: 1, commands: [{ op: 'delete_clips', clip_ids: ['b'] }] });
    expect(cut.body.revision).toBe(2);
    const listed = (await call('list_versions', { project_id: d.project_id })).body;
    expect(listed.versions.length).toBeGreaterThanOrEqual(1);
    expect((await call('restore_version', { project_id: d.project_id, version_id: v1, expected_revision: 1 })).body.error.code).toBe('project_conflict');
    const back = (await call('restore_version', { project_id: d.project_id, version_id: v1, expected_revision: 2 })).body;
    expect(back).toMatchObject({ project_id: d.project_id, revision: 3 });
    expect((await call('get_project', { project_id: d.project_id })).body.project.clips.map((c: { id: string }) => c.id)).toEqual(['a', 'b']);
    expect((await call('restore_version', { project_id: id, version_id: saved.version.version_id, expected_revision: 1, allow_original: true })).status).toBe(200);
    const found = (await call('search_moments', { query: '파도', scope: 'project', project_id: id })).body;
    expect(found.hits[0]).toMatchObject({ kind: 'caption', id: 'cap1', text: '파도 소리' });
    expect((await call('search_moments', { query: '파도' })).body).toMatchObject({ scope: 'said', hits: [] });
  });
  it('creates a draft copy, records it atomically in drafts.json, and leaves the source untouched', async () => {
    const id = await seed(); const before = readFileSync(fileOf(id));
    const d = (await call('create_draft', { project_id: id })).body;
    expect(d).toMatchObject({ source_id: id, revision: 1, title: '바닷가 · 초안' });
    expect(d.project_id).not.toBe(id);
    expect(JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8'))).toEqual({ drafts: [{ draftId: d.project_id, sourceId: id, createdAt: d.created_at }] });
    expect(readdirSync(root).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(readFileSync(fileOf(id)).equals(before)).toBe(true);
    const copy = (await call('get_project', { project_id: d.project_id })).body;
    expect(copy).toMatchObject({ is_draft: true, source_id: id, project: { ...base, title: '바닷가 · 초안' } });
    const named = (await call('create_draft', { project_id: id, title: '무음 제거 안' })).body;
    expect(named.title).toBe('무음 제거 안');
    expect(JSON.parse(readFileSync(join(root, 'drafts.json'), 'utf8')).drafts).toHaveLength(2);
    expect((await call('list_projects')).body.projects.filter((p: { is_draft: boolean }) => p.is_draft)).toHaveLength(2);
    // The plain REST project routes still serve the draft like any project.
    expect((await app.inject(`/editor/projects/${d.project_id}`)).json().project.title).toBe('바닷가 · 초안');
  });
  it('dry run writes nothing; a real run saves revision + 1 with the same summary', async () => {
    const id = (await call('create_draft', { project_id: await seed() })).body.project_id as string;
    const f = fileOf(id); const bytes = readFileSync(f); const mtime = statSync(f).mtimeMs;
    const commands = [{ op: 'ripple_delete', start_ms: 1000, end_ms: 1800 }, { op: 'set_marker', at_ms: 500, label: '시작' }];
    await new Promise((r) => setTimeout(r, 20));
    const dry = (await call('apply_commands', { project_id: id, expected_revision: 1, commands, dry_run: true })).body;
    expect(dry).toMatchObject({ revision: 1, dry_run: true, saved: false, duration_ms_before: 7000, duration_ms_after: 6200, counts_before: { clips: 2, markers: 1 }, counts_after: { clips: 3, markers: 2 } });
    expect(dry.summary).toHaveLength(2);
    expect(statSync(f).mtimeMs).toBe(mtime);
    expect(readFileSync(f).equals(bytes)).toBe(true);
    expect(readdirSync(join(root, 'projects'))).toHaveLength(2);
    const real = (await call('apply_commands', { project_id: id, expected_revision: 1, commands })).body;
    expect(real).toMatchObject({ revision: 2, dry_run: false, saved: true, summary: dry.summary, created: dry.created, duration_ms_after: 6200 });
    expect(real.created.length).toBeGreaterThan(0);
    const saved = (await call('get_project', { project_id: id })).body;
    expect(saved.revision).toBe(2); expect(saved.duration_ms).toBe(6200);
    // Same input, same ids: a second identical draft produces an identical project.
    const again = (await call('create_draft', { project_id: (await call('get_project', { project_id: id })).body.source_id })).body.project_id as string;
    await call('apply_commands', { project_id: again, expected_revision: 1, commands });
    expect((await call('get_project', { project_id: again })).body.project).toEqual(saved.project);
  });
  it('answers every failure as {error:{code,path,hint}} with a 4xx status and saves nothing', async () => {
    const id = (await call('create_draft', { project_id: await seed() })).body.project_id as string;
    const bytes = readFileSync(fileOf(id));
    const cases: [string, unknown, number, string, string][] = [
      ['apply_commands', { project_id: id, expected_revision: 7, commands: [{ op: 'split_clip', at_ms: 2000 }] }, 409, 'stale_revision', 'expected_revision'],
      ['apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'split_clip', at_ms: 2000 }, { op: 'delete_clips', clip_ids: ['ghost'] }] }, 422, 'unknown_clip', 'commands[1].clip_ids'],
      ['apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'add_clip', asset_id: 'nope' }] }, 422, 'unknown_asset', 'commands[0].asset_id'],
      ['apply_commands', { project_id: id, expected_revision: 1, commands: [] }, 400, 'invalid_arguments', 'commands'],
      ['apply_commands', { project_id: id, expected_revision: 1, commands: 'split' }, 400, 'invalid_arguments', 'commands'],
      ['apply_commands', { project_id: id, expected_revision: 1, commands: [], force: true }, 400, 'invalid_arguments', 'force'],
      ['apply_commands', { project_id: id, commands: [] }, 400, 'invalid_arguments', 'expected_revision'],
      ['get_project', { project_id: '../../etc/passwd' }, 404, 'unknown_project', 'project_id'],
      ['get_project', { project_id: '00000000-0000-4000-8000-000000000000' }, 404, 'unknown_project', 'project_id'],
      ['analyze_silence', { project_id: id, min_ms: 1 }, 400, 'invalid_arguments', 'min_ms'],
      ['list_commands', { domain: 'colour' }, 400, 'invalid_arguments', 'domain'],
      ['render_status', { render_id: '00000000-0000-4000-8000-000000000000' }, 404, 'editor_file_missing', 'render_id'],
      ['import_media', { path: '/tmp/a.mp4' }, 404, 'unknown_tool', 'name'],
    ];
    for (const [name, args, status, code, path] of cases) {
      const r = await call(name, args);
      expect([name, r.status, r.body.error?.code, r.body.error?.path], JSON.stringify(r.body)).toEqual([name, status, code, path.startsWith('commands[') ? r.body.error.path : path]);
      if (path.startsWith('commands[')) expect(r.body.error.path.startsWith(path.split('.')[0]!)).toBe(true);
      expect(typeof r.body.error.hint).toBe('string'); expect(r.body.error.hint.length).toBeGreaterThan(10);
    }
    const stale = (await call('apply_commands', { project_id: id, expected_revision: 7, commands: [{ op: 'split_clip', at_ms: 2000 }] })).body.error;
    expect(stale.current_revision).toBe(1);
    const bad = (await call('apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'split_clip', at_ms: 2000 }, { op: 'delete_clips', clip_ids: ['ghost'] }] })).body.error;
    expect(bad).toMatchObject({ index: 1, op: 'delete_clips' });
    expect(readFileSync(fileOf(id)).equals(bytes)).toBe(true);
  });
  it('queues a render of the saved project through the shared render queue', async () => {
    const id = await seed();
    const empty = (await app.inject({ method: 'POST', url: '/editor/projects', payload: { project: { ...base, clips: [], captions: [], markers: undefined } } })).json().id;
    const refused = await call('render', { project_id: empty });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: 'editor_invalid_project', path: 'project_id' });
    const r = (await call('render', { project_id: id })).body;
    expect(r).toMatchObject({ status: 'queued', project_id: id, revision: 1 });
    const s = (await call('render_status', { render_id: r.render_id })).body;
    expect(['queued', 'rendering', 'ready', 'failed']).toContain(s.status);
    expect(s.render_id).toBe(r.render_id);
  });
});

describe('library, Drive and shorts tools', () => {
  const drive = () => join(home, 'Library', 'CloudStorage', 'GoogleDrive-tester@example.com', 'My Drive');
  it('add_music places an audio-only library item on a draft; the same item is refused as a clip', async () => {
    const mp3 = join(root, 'song.mp3');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-c:a', 'libmp3lame', mp3]);
    const up = await app.inject({ method: 'POST', url: '/editor/assets?name=song.mp3', headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(mp3) });
    expect(up.statusCode, up.body).toBe(201);
    const song = up.json() as { id: string; durationMs: number };
    expect((await call('list_media')).body.media.find((m: { asset_id: string }) => m.asset_id === song.id)).toMatchObject({ kind: 'audio', folder: '', has_audio: true });
    const id = (await call('create_draft', { project_id: await seed() })).body.project_id as string;
    const asClip = await call('apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'add_clip', asset_id: song.id }] });
    expect([asClip.status, asClip.body.error.code, asClip.body.error.path]).toEqual([422, 'unknown_asset', 'commands[0].asset_id']);
    expect(asClip.body.error.hint).toContain('add_music');
    const long = await call('apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'add_music', asset_id: song.id, start_ms: 0, out_ms: song.durationMs + 5000 }] });
    expect(long.status).toBe(422);
    const dry = await call('apply_commands', { project_id: id, expected_revision: 1, dry_run: true, commands: [{ op: 'add_music', asset_id: song.id, start_ms: 1000, gain_db: -12, duck: true }] });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body).toMatchObject({ saved: false, counts_before: { music: 0 }, counts_after: { music: 1 } });
    const done = await call('apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'add_music', asset_id: song.id, start_ms: 1000, gain_db: -12, duck: true }] });
    expect(done.body).toMatchObject({ revision: 2, saved: true });
    const music = (await call('get_project', { project_id: id })).body.project.music;
    expect(music).toHaveLength(1);
    expect(music[0]).toMatchObject({ assetId: song.id, startMs: 1000, inMs: 0, outMs: song.durationMs, gainDb: -12, duck: true });
    // A later batch can tune the placed track: its length comes from the same audio item.
    const tuned = await call('apply_commands', { project_id: id, expected_revision: 2, commands: [{ op: 'set_music', music_id: music[0].id, gain_db: -18, out_ms: song.durationMs - 500 }] });
    expect(tuned.status, JSON.stringify(tuned.body)).toBe(200);
    expect((await call('get_project', { project_id: id })).body.project.music[0]).toMatchObject({ gainDb: -18, outMs: song.durationMs - 500 });
  });
  it('list_folders and move_media file library items without touching projects', async () => {
    const moved = await call('move_media', { asset_ids: ['shore-1'], folder: '바다/원본' });
    if (moved.status === 200) {
      expect(moved.body.moved).toEqual([expect.objectContaining({ asset_id: 'shore-1', folder: '바다/원본' })]);
      const listed = (await call('list_folders')).body;
      expect(listed.media.find((m: { asset_id: string }) => m.asset_id === 'shore-1')).toMatchObject({ kind: 'video', folder: '바다/원본' });
      expect(listed.folders.some((f: { path: string }) => f.path === '바다/원본')).toBe(true);
    } else {
      // The bundled demo asset is not a library record: the refusal must still be a clean tool error.
      expect(moved.status).toBeGreaterThanOrEqual(400); expect(moved.status).toBeLessThan(500);
      expect(typeof moved.body.error.code).toBe('string'); expect(typeof moved.body.error.hint).toBe('string');
      expect(Array.isArray((await call('list_folders')).body.folders)).toBe(true);
    }
    expect((await call('move_media', { asset_ids: ['shore-1'], folder: 'a/b/c/d/e' })).status).toBe(400);
    expect((await call('move_media', { folder: 'x' })).body.error).toMatchObject({ code: 'invalid_arguments', path: 'asset_ids' });
  });
  it('copy_to_drive copies a project into the injected Drive mount only', async () => {
    const id = await seed();
    const r = await call('copy_to_drive', { project_id: id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ mount: { label: 't***@example.com' }, folder: 'Cutroom/바닷가' });
    expect(r.body.files.length).toBe(2);
    for (const f of r.body.files as { name: string; path: string; bytes: number }[]) {
      expect(f.path.startsWith('/')).toBe(false); expect(f.path).not.toContain(home);
      expect(statSync(join(drive(), f.path)).size).toBe(f.bytes);
    }
    expect(readdirSync(join(drive(), 'Cutroom', '바닷가')).sort()).toEqual((r.body.files as { name: string }[]).map((f) => f.name).sort());
    expect(JSON.stringify(r.body)).not.toContain('tester@');
    const again = await call('copy_to_drive', { project_id: id });
    expect(again.status).toBe(200);
    expect(readdirSync(join(drive(), 'Cutroom', '바닷가'))).toHaveLength(4); // nothing overwritten
    const both = await call('copy_to_drive', { project_id: id, render_id: '00000000-0000-4000-8000-000000000000' });
    expect([both.status, both.body.error.code]).toEqual([400, 'editor_drive_request']);
    expect((await call('copy_to_drive', { project_id: id, mount_id: 'nope' })).body.error.code).toBe('editor_drive_mount_unknown');
    // Two accounts: the tool error names the mount ids to choose from (masked labels only).
    mkdirSync(join(home, 'Library', 'CloudStorage', 'GoogleDrive-other@example.org', 'My Drive'), { recursive: true });
    const choose = await call('copy_to_drive', { project_id: id });
    expect([choose.status, choose.body.error.code]).toEqual([409, 'editor_drive_choose']);
    expect(choose.body.error.hint).toMatch(/[a-f0-9]{16} \(o\*\*\*@example\.org\)/);
    expect(existsSync(join(home, 'Library', 'CloudStorage', 'GoogleDrive-other@example.org', 'My Drive', 'Cutroom'))).toBe(false);
  });
  it('suggest_shorts ranks ranges and create_short saves a 9:16 draft that apply_commands edits', async () => {
    const long: EditorProject = {
      version: 1, title: '긴 바다', aspect: '16:9', muted: false,
      clips: [0, 1, 2, 3, 4].map((i) => ({ id: `c${i}`, assetId: 'shore-1', inMs: 0, outMs: 7000 })),
      captions: [0, 1, 2, 3, 4].flatMap((i) => [{ id: `k${i}a`, clipId: `c${i}`, startMs: 200, endMs: 3200, text: `문장 ${i} 왜 그럴까요?` }, { id: `k${i}b`, clipId: `c${i}`, startMs: 3600, endMs: 6600, text: `문장 ${i} 3배 빨라집니다.` }]),
    };
    const id = (await app.inject({ method: 'POST', url: '/editor/projects', payload: { project: long } })).json().id as string;
    const before = readFileSync(fileOf(id));
    const found = await call('suggest_shorts', { project_id: id, count: 2 });
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expect(found.body).toMatchObject({ project_id: id, revision: 1, duration_ms: 35_000, score_max: 60, measured: { silence: true, loudness: true } });
    expect(found.body.candidates.length).toBeGreaterThanOrEqual(1);
    const top = found.body.candidates[0] as { id: string; start_ms: number; end_ms: number; score: number; reasons: string[] };
    expect(top.id).toBe('s1'); expect(top.end_ms - top.start_ms).toBeGreaterThanOrEqual(15_000); expect(top.end_ms - top.start_ms).toBeLessThanOrEqual(60_000);
    expect(JSON.stringify((await call('suggest_shorts', { project_id: id, count: 2 })).body)).toBe(JSON.stringify(found.body));
    const made = await call('create_short', { project_id: id, start_ms: top.start_ms, end_ms: top.end_ms, title: '첫 쇼츠' });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body).toMatchObject({ source_id: id, revision: 1, aspect: '9:16', title: '첫 쇼츠 · 쇼츠', duration_ms: top.end_ms - top.start_ms });
    expect(readFileSync(fileOf(id)).equals(before)).toBe(true);
    const short = made.body.project_id as string;
    expect((await call('get_project', { project_id: short })).body).toMatchObject({ is_draft: true, source_id: id, project: { aspect: '9:16' } });
    // A short is a draft: no allow_original needed.
    const edit = await call('apply_commands', { project_id: short, expected_revision: 1, commands: [{ op: 'set_marker', at_ms: 500, label: '훅' }] });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body).toMatchObject({ revision: 2, saved: true });
    // Failures are tool errors with a hint.
    const bad = await call('create_short', { project_id: id, start_ms: 0, end_ms: 99_000_000 });
    expect([bad.status, bad.body.error.code]).toEqual([422, 'shorts_range_invalid']);
    expect((await call('create_short', { project_id: id, start_ms: 0, end_ms: 20_000, zoom: 9 })).body.error).toMatchObject({ code: 'invalid_arguments', path: 'zoom' });
    expect((await call('suggest_shorts', { project_id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
  });
  it('a short cut from an unsaved project through the web route is a draft too', async () => {
    const long: EditorProject = { ...base, clips: [0, 1, 2].map((i) => ({ id: `c${i}`, assetId: 'shore-1', inMs: 0, outMs: 7000 })), captions: [], markers: undefined };
    const { registerEditorShorts } = await import('../src/editor/shorts.ts');
    const web = Fastify(); registerEditorShorts(web, root, fakes); await web.ready();
    const made = await web.inject({ method: 'POST', url: '/editor/shorts/create', payload: { project: long, startMs: 0, endMs: 16_000 } });
    await web.close();
    expect(made.statusCode, made.body).toBe(201);
    const short = made.json().id as string;
    const got = (await call('get_project', { project_id: short })).body;
    expect(got.is_draft).toBe(true); expect(got).not.toHaveProperty('source_id');
    expect((await call('apply_commands', { project_id: short, expected_revision: 1, commands: [{ op: 'split_clip', at_ms: 2000 }] })).status).toBe(200);
  });
});

describe('Cutroom CLI against a listening server behind the local guard', () => {
  const cli = fileURLToPath(new URL('../../../scripts/cutroom.mjs', import.meta.url));
  const run = async (url: string, ...args: string[]) => {
    try { const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, STUDIO_API_URL: url } }); return { code: 0, stdout }; }
    catch (e) { const x = e as { code: number; stdout: string }; return { code: x.code, stdout: x.stdout }; }
  };
  it('lists tools, calls them, exits non-zero on a tool error, and only prints MCP config', async () => {
    const guarded = Fastify(); registerLocalGuard(guarded);
    registerEditorMedia(guarded, root); registerEditorRender(guarded, root); registerEditorProjects(guarded, root); registerEditorTools(guarded, root, { ...fakes, driveHome: home });
    await guarded.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${(guarded.server.address() as { port: number }).port}`;
    try {
      const id = await seed();
      const tools = await run(url, 'tools');
      expect(tools.code).toBe(0); expect(JSON.parse(tools.stdout).tools.map((t: { name: string }) => t.name)).toEqual(ALL);
      const media = await run(url, 'call', 'list_media'); // goes through the server's own HTTP route (self call)
      expect(media.code).toBe(0); expect(JSON.parse(media.stdout).media.length).toBeGreaterThan(0);
      const draft = await run(url, 'call', 'create_draft', JSON.stringify({ project_id: id }));
      expect(draft.code).toBe(0); expect(JSON.parse(draft.stdout).title).toBe('바닷가 · 초안');
      const refused = await run(url, 'call', 'apply_commands', JSON.stringify({ project_id: id, expected_revision: 1, commands: [{ op: 'split_clip', at_ms: 2000 }] }));
      expect(refused.code).toBe(1); expect(JSON.parse(refused.stdout).error.code).toBe('original_protected');
      expect((await run(url, 'call', 'get_project', '{not json')).code).toBe(2);
      expect((await run('http://127.0.0.1:1', 'tools')).code).toBe(2);
      const before = readdirSync(root).sort();
      const config = await run(url, 'mcp-config');
      expect(config.code).toBe(0);
      expect(config.stdout).toContain(`claude mcp add --transport http cutroom ${url}/mcp`);
      expect(config.stdout).toContain('[mcp_servers.cutroom]');
      expect(readdirSync(root).sort()).toEqual(before);
    } finally { await guarded.close(); }
  });
});
