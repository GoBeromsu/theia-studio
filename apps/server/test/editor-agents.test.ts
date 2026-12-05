import Fastify from 'fastify';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandsForDomain } from '../../../contracts/editor-commands.ts';
import { validateEditorProjectShape, type EditorProject } from '../../../contracts/editor.ts';
import { GRAPHIC_STYLES, GRAPHIC_TEMPLATES } from '../../../contracts/editor-motion.ts';
import { ROLE_IDS, graphicTemplateLines, parseRole, role, roleList, roleOps, roleProposal, rolePrompt, roleSchema, type RoleId } from '../src/editor/agents.ts';
import { directorSources, roleEvidence, type DirectorBrief, type RoleAliases } from '../src/editor/director-evidence.ts';
import { directorPlanSchema } from '../src/editor/director-plan.ts';
import { registerEditorDirector, type DirectorJob, type DirectorServices } from '../src/editor/director.ts';

// Runs use canned replies. Observe even a swallowed attempt to load a model transport while OFF.
const unexpectedTransport = vi.hoisted(() => vi.fn((name: string): never => { throw Error(`Unexpected model transport: ${name}`); }));
vi.mock('../src/theia-agent/native-provider.ts', () => unexpectedTransport('local-http'));
vi.mock('../src/editor/director-provider.ts', () => unexpectedTransport('retired CLI'));
const DEMO = fileURLToPath(new URL('../demo/', import.meta.url));
const SECRET = { title: 'SECRET_TITLE_9Q', file: 'SECRET_FILE_NAME_7X.mov', cue: 'SECRET_CUE_WORDS_4Z', graphic: 'SECRET_LOWER_3K', marker: 'SECRET_MARKER_5V', clip: 'privateclipid', caption: 'privatecaptionid', asset: 'privateassetid', graphicId: 'privategraphicid' };
const project = (): EditorProject => ({
  version: 1, title: SECRET.title, aspect: '16:9', muted: false,
  clips: [{ id: SECRET.clip, assetId: SECRET.asset, inMs: 1000, outMs: 5000 }, { id: 'second', assetId: SECRET.asset, inMs: 0, outMs: 2000 }],
  captions: [{ id: SECRET.caption, clipId: SECRET.clip, startMs: 2200, endMs: 3200, text: SECRET.cue }],
  graphics: [{ id: SECRET.graphicId, clipId: 'second', kind: 'lower-third', text: SECRET.graphic, startMs: 200, endMs: 1500 }],
  markers: [{ id: 'm1', clipId: SECRET.clip, atMs: 1500, label: SECRET.marker }],
});
const body = (role: RoleId | undefined, o: Partial<DirectorBrief> = {}) => ({ project: project(), instruction: '무음을 줄여줘', provider: 'test-verified', shareText: false, shareFrames: false, consent: true, ...(role ? { role } : {}), ...o });
const states = () => Promise.resolve({ providers: [{ id: 'test-verified', available: true, label: 'TEST', detail: 'mock' }], recommended: 'test-verified' });
const analysis = (): NonNullable<DirectorServices['analysis']> => ({
  loudness: vi.fn(async (_root: string, p: EditorProject) => p.clips.map((c, i) => ({ clipId: c.id, integratedLufs: i ? null : -23.4, truePeakDb: i ? null : -6.1 }))),
  silence: vi.fn(async (_root: string, p: EditorProject) => p.clips.map((c, i) => ({ clipId: c.id, ranges: i ? [] : [{ startMs: 1200, endMs: 1900 }] }))),
});
const clean: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of clean.splice(0)) await f(); });
async function dataRoot() {
  const root = await mkdtemp(join(tmpdir(), 'cutroom-agents-test-'));
  clean.push(() => rm(root, { recursive: true, force: true }));
  const demo = (JSON.parse(await readFile(join(DEMO, 'manifest.json'), 'utf8')) as { id: string }[] | { assets: { id: string }[] });
  const row = (Array.isArray(demo) ? demo : demo.assets).find((a) => a.id === 'shore-1')!;
  await mkdir(join(root, 'assets', SECRET.asset), { recursive: true });
  await copyFile(join(DEMO, 'shore-1.mp4'), join(root, 'assets', SECRET.asset, 'media.mp4'));
  await writeFile(join(root, 'assets', SECRET.asset, 'asset.json'), JSON.stringify({ ...row, id: SECRET.asset, name: SECRET.file }));
  return root;
}
type Reply = { summary: string; commands: unknown[] };
async function setup(reply: Reply | (() => Promise<{ plan: unknown; engine: string }>) = { summary: '바꾸지 않았습니다', commands: [] }, overrides: Partial<DirectorServices> = {}) {
  const root = await dataRoot();
  const app = Fastify();
  const calls: { prompt: string; images: string[]; schema: Record<string, unknown>; provider: string }[] = [];
  const run = vi.fn(async (req: { prompt: string; images: string[]; schema: Record<string, unknown>; provider: string }) => {
    calls.push({ prompt: req.prompt, images: [...req.images], schema: req.schema, provider: req.provider });
    return typeof reply === 'function' ? reply() : { plan: structuredClone(reply), engine: 'fake/engine' };
  });
  const evidence = vi.fn<DirectorServices['evidence']>(async () => ({ prompt: 'NO_ROLE_PROMPT', images: [] }));
  const services: DirectorServices = { providers: vi.fn(states), run, evidence, analysis: analysis(), ...overrides };
  registerEditorDirector(app, root, services);
  clean.push(() => app.close());
  const url = '/editor/director/jobs';
  const post = (b: unknown) => app.inject({ method: 'POST', url, payload: b as Record<string, unknown> });
  const end = async (id: string) => {
    // Cut and motion jobs sample real frames with FFmpeg. When the whole editor suite runs, other test files render
    // at the same time and those samples take seconds, so wait by the clock (the job has its own deadline), not by a
    // fixed number of polls: a 6-second poll budget was the cross-file failure.
    for (const until = Date.now() + 150_000; Date.now() < until;) { const j = (await app.inject({ method: 'GET', url: `${url}/${id}` })).json<DirectorJob>(); if (['failed', 'ready', 'cancelled'].includes(j.status)) return j; await new Promise((r) => setTimeout(r, 15)); }
    throw Error('fake never finished');
  };
  const finish = async (b: unknown) => { const r = await post(b); expect(r.statusCode, r.body).toBe(202); return end(r.json().id); };
  return { app, root, post, end, finish, run, calls, services, evidence, url };
}
const OPS: Record<RoleId, string[]> = {
  cut: ['split_clip', 'ripple_delete', 'ripple_trim', 'trim_clip', 'delete_clips', 'move_clip', 'duplicate_clip', 'add_clip'],
  audio: ['set_audio', 'set_music', 'set_audio_fx', 'set_master'], caption: ['add_caption', 'edit_caption', 'delete_captions'],
  motion: ['set_transform', 'add_graphic', 'delete_graphics', 'set_graphic'], translate: ['set_translations'], color: ['set_grade', 'set_look', 'set_video_fade'],
};
const NONE: RoleAliases = { clips: new Map(), captions: new Map(), graphics: new Map(), assets: new Map(), music: new Map() };
const opsIn = (schema: Record<string, unknown>) => ((schema as any).properties.commands.items.anyOf as any[]).map((s) => s.properties.op.enum[0]);

describe('role files and GET /editor/director/roles', () => {
  it('each role file parses, maps to exactly its own command domain and keeps the four sections', () => {
    for (const id of ROLE_IDS) {
      const r = role(id);
      // A role may use less than its domain: no overlays for cut, no adding or deleting music for audio, no restyling for caption.
      expect(r.ops).toEqual(OPS[id]);
      for (const op of r.ops) expect(commandsForDomain(r.domain)).toContain(op);
      expect(r.body).toMatch(/^## Role\n[\s\S]+\n## Success criteria\n[\s\S]+\n## Constraints\n[\s\S]+\n## Output\n/);
      expect(r.description).not.toMatch(/—/);
    }
    expect(role('motion').ops).toEqual(['set_transform', 'add_graphic', 'delete_graphics', 'set_graphic']);
    expect(role('cut').ops).not.toContain('set_marker');
    expect(ROLE_IDS.filter((id) => role(id).usesFrames)).toEqual(['cut', 'motion']);
    expect(ROLE_IDS.filter((id) => role(id).needsText)).toEqual(['caption', 'translate']);
    expect(() => parseRole('cut', '---\nname: cut\n---\nbody')).toThrow(/frontmatter keys/);
    expect(() => parseRole('cut', '## Role\nno frontmatter')).toThrow(/frontmatter is missing/);
  });
  it('lists the roles with no provider at all and with the director switched off', async () => {
    const boom = vi.fn(async () => { throw Error('no provider may be asked'); });
    const c = await setup(undefined, { providers: boom });
    const res = await c.app.inject('/editor/director/roles');
    expect(res.statusCode).toBe(200);
    const rows = res.json() as Record<string, unknown>[];
    expect(rows).toEqual(roleList());
    expect(rows.map((r) => r.id)).toEqual(['cut', 'audio', 'caption', 'motion', 'translate', 'color']);
    expect(rows.map((r) => r.title)).toEqual(['컷', '음성', '자막', '모션', '번역', '색']);
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(['description', 'id', 'longForm', 'needsText', 'ops', 'requiresText', 'title', 'usesFrames']);
    expect(rows.filter((r) => r.requiresText).map((r) => r.id)).toEqual(['translate']);
    expect(rows[0]!.longForm).toEqual({ clips: 500, minutes: 60 });
    expect(boom).not.toHaveBeenCalled(); expect(c.run).not.toHaveBeenCalled();
    vi.stubEnv('CUTROOM_DIRECTOR_OFF', '1');
    try {
      const app = Fastify(); registerEditorDirector(app, c.root); clean.push(() => app.close());
      for (const selector of [undefined, 'pi'] as const) {
        vi.stubEnv('THEIA_AGENT_RUNTIME', selector);
        const status = await app.inject('/editor/director/status');
        expect(status.statusCode).toBe(200);
        expect(status.json()).toEqual({ providers: [], recommended: null, runtime: selector ?? 'senpi', modelTransport: 'local-http' });
      }
      expect((await app.inject('/editor/director/roles')).json()).toEqual(roleList());
      expect(unexpectedTransport).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('role jobs with a fake provider', () => {
  it('cut: asks only for cut commands, applies them to the submitted project and reports each command', async () => {
    const c = await setup({ summary: '앞쪽 무음을 걷어냈습니다', commands: [{ op: 'ripple_delete', start_ms: 200, end_ms: 900 }, { op: 'move_clip', clip_id: 'c2', to_index: 0 }] });
    const sent = body('cut'), before = structuredClone(sent.project);
    const job = await c.finish(sent);
    expect(job, JSON.stringify(job)).toMatchObject({ status: 'ready', proposal: { engine: 'fake/engine · 컷', summary: '컷 에이전트: 앞쪽 무음을 걷어냈습니다' } });
    const p = job.proposal!.project as EditorProject;
    expect(validateEditorProjectShape(p)).toBe(true);
    expect(p.clips.map((x) => [x.id, x.inMs, x.outMs])).toEqual([['second', 0, 2000], [SECRET.clip, 1000, 1200], [`${SECRET.clip}_c1900`, 1900, 5000]]);
    expect(job.proposal!.details).toHaveLength(2);
    expect(job.message).toBe('컷 에이전트의 편집본이 준비됐습니다.');
    expect(sent.project).toEqual(before);
    expect(c.run).toHaveBeenCalledTimes(1); expect(c.evidence).not.toHaveBeenCalled();
    expect(opsIn(c.calls[0]!.schema)).toEqual(OPS.cut);
    expect(c.calls[0]!.prompt).toContain('You are the cut specialist');
    expect(c.calls[0]!.prompt).toContain('"silence":[{"startMs":1200,"endMs":1900}]'); // sequence ms as measured, inside clip c1 (0..4000)
    for (const op of ['set_audio', 'add_caption', 'add_graphic', 'set_marker', 'set_sequence']) expect(c.calls[0]!.prompt).not.toContain(op);
    expect((await readdir(c.root)).sort()).toEqual(['agent','assets']); // the ledger is allowed; no project or render was saved
  });
  it('audio: numbers only, audio commands only', async () => {
    const c = await setup({ summary: '음량을 -16 LUFS에 맞췄습니다', commands: [{ op: 'set_audio', clip_id: 'c1', gain_db: 5, muted: null, fade_in_ms: 200, fade_out_ms: null }] });
    const job = await c.finish(body('audio', { shareFrames: true, shareText: true }));
    expect(job.status, JSON.stringify(job)).toBe('ready');
    expect((job.proposal!.project as EditorProject).clips[0]!.audio).toEqual({ gainDb: 5, fadeInMs: 200 });
    expect(job.proposal!.engine).toBe('fake/engine · 음성');
    expect(opsIn(c.calls[0]!.schema)).toEqual(['set_audio', 'set_music', 'set_audio_fx', 'set_master']);
    expect(c.calls[0]!.images).toEqual([]); // the audio role never gets stills, even when allowed
    expect(c.calls[0]!.prompt).toContain('"integratedLufs":-23.4'); expect(c.calls[0]!.prompt).toContain('"truePeakDb":-6.1');
    expect(c.calls[0]!.prompt).not.toContain(SECRET.cue); // and never caption words
    expect(c.services.analysis!.loudness).toHaveBeenCalledTimes(1);
  });
  it('audio: music tracks are evidence under aliases m1.. and set_music on an alias applies; real ids never leave', async () => {
    const MUSIC = { late: 'privatemusicid_late', early: 'privatemusicid_early' };
    const withMusic = () => ({ ...project(), music: [
      { id: MUSIC.late, assetId: SECRET.asset, startMs: 3000, inMs: 0, outMs: 2500, gainDb: -6, duck: true },
      { id: MUSIC.early, assetId: SECRET.asset, startMs: 0, inMs: 1000, outMs: 3000, fadeInMs: 300 },
    ] });
    expect(validateEditorProjectShape(withMusic())).toBe(true);
    const c = await setup({ summary: '음악을 말소리 아래로 내렸습니다', commands: [
      { op: 'set_audio', clip_id: 'c1', gain_db: 2, muted: null, fade_in_ms: null, fade_out_ms: null, clean: null },
      { op: 'set_music', music_id: 'm1', start_ms: null, in_ms: null, out_ms: 3500, gain_db: -20, fade_in_ms: null, fade_out_ms: 500, duck: true },
      { op: 'set_music', music_id: 'm2', start_ms: null, in_ms: null, out_ms: null, gain_db: -18, fade_in_ms: null, fade_out_ms: null, duck: false },
    ] });
    const job = await c.finish(body('audio', { project: withMusic() }));
    expect(job.status, JSON.stringify(job)).toBe('ready');
    const prompt = c.calls[0]!.prompt;
    // m1 is the track that starts first, whatever its place in the stored list.
    expect(prompt).toContain('"music":[{"music_id":"m1","startMs":0,"lengthMs":2000,"audibleEndMs":2000,"sourceInMs":1000,"sourceOutMs":3000,"assetDurationMs":7000,"gainDb":0,"fadeInMs":300,"fadeOutMs":0,"duck":false},{"music_id":"m2","startMs":3000,"lengthMs":2500,"audibleEndMs":5500,"sourceInMs":0,"sourceOutMs":2500,"assetDurationMs":7000,"gainDb":-6,"fadeInMs":0,"fadeOutMs":0,"duck":true}]');
    for (const secret of [MUSIC.late, MUSIC.early, 'privatemusicid', SECRET.asset, SECRET.file, SECRET.title]) expect(prompt).not.toContain(secret);
    expect(prompt).toContain('- set_music ('); expect(prompt).toContain('music_id m1');
    expect(prompt).not.toContain('- add_music ('); expect(prompt).not.toContain('- delete_music (');
    const p = job.proposal!.project as EditorProject;
    expect(p.music).toEqual([
      { id: MUSIC.late, assetId: SECRET.asset, startMs: 3000, inMs: 0, outMs: 2500, gainDb: -18 },
      { id: MUSIC.early, assetId: SECRET.asset, startMs: 0, inMs: 1000, outMs: 3500, gainDb: -20, fadeInMs: 300, fadeOutMs: 500, duck: true }, // lengthened: the asset length was known
    ]);
    expect(p.clips[0]!.audio).toEqual({ gainDb: 2 });
    expect(job.proposal!.details).toHaveLength(3);

    // A real id, an unknown alias, a track past the media, add_music and delete_music all fail the whole job.
    for (const [commands, code] of [
      [[{ op: 'set_music', music_id: MUSIC.early, gain_db: -20 }], 'unknown_id'],
      [[{ op: 'set_music', music_id: 'm3', gain_db: -20 }], 'unknown_id'],
      [[{ op: 'set_music', music_id: 'm1', out_ms: 7001 }], 'outside_source'],
      [[{ op: 'delete_music', music_ids: ['m1'] }], 'op_not_allowed'],
      [[{ op: 'add_music', asset_id: 'a1', start_ms: 5600 }], 'op_not_allowed'],
    ] as const) {
      const bad = await setup({ summary: 'x', commands: [...commands] });
      const failed = await bad.finish(body('audio', { project: withMusic() }));
      expect(failed.status, JSON.stringify(commands)).toBe('failed'); expect(failed.proposal).toBeUndefined();
      expect(failed.error, JSON.stringify(commands)).toContain(`[${code}]`);
      expect(failed.error).not.toContain('privatemusicid');
    }
    // No music: an empty list, no alias to address.
    const none = await setup();
    await none.finish(body('audio'));
    expect(none.calls[0]!.prompt).toContain('"music":[]');
    // Other roles are not shown the music at all.
    const cut = await setup();
    await cut.finish(body('cut', { project: withMusic() }));
    expect(cut.calls[0]!.prompt).not.toContain('"music"'); expect(cut.calls[0]!.prompt).not.toContain('privatemusicid');
  });
  it('motion: the prompt lists every template and look from the catalogue, and a hook in the bold look applies', async () => {
    const c = await setup({ summary: '훅 카드를 넣었습니다', commands: [
      { op: 'add_graphic', kind: 'hook', start_ms: 0, end_ms: 2500, text: '3초 안에 끝냅니다', style: 'bold' },
      { op: 'add_graphic', kind: 'cta', start_ms: 4200, end_ms: 6000, text: '구독', style: null },
      { op: 'add_graphic', kind: 'chapter', start_ms: 2600, end_ms: 3900, text: '1. 시작', style: 'clean' },
    ] });
    const job = await c.finish(body('motion'));
    expect(job.status, JSON.stringify(job)).toBe('ready');
    const p = job.proposal!.project as EditorProject;
    expect(validateEditorProjectShape(p)).toBe(true);
    const made = p.graphics!.filter((g) => g.id !== SECRET.graphicId);
    expect(made.map((g) => [g.kind, g.style, g.text, g.clipId])).toEqual([['hook', 'bold', '3초 안에 끝냅니다', SECRET.clip], ['cta', undefined, '구독', 'second'], ['chapter', 'clean', '1. 시작', SECRET.clip]]);
    const prompt = c.calls[0]!.prompt;
    expect(prompt).toContain('## Graphic templates');
    const ordinary = Object.keys(GRAPHIC_TEMPLATES).filter(k => k !== 'term');
    for (const kind of ordinary) expect(prompt).toContain(`\n- ${kind}: `);
    expect(ordinary).toHaveLength(7);
    expect(prompt).not.toContain('\n- term: '); // requires a reviewed definition, not free-form motion copy
    for (const style of GRAPHIC_STYLES) expect(prompt).toContain(`\n- ${style}: `);
    expect(GRAPHIC_STYLES).toHaveLength(3);
    expect(graphicTemplateLines().join('\n')).toContain(`typically ${GRAPHIC_TEMPLATES.hook.defaultMs} ms on screen, text up to about ${GRAPHIC_TEMPLATES.hook.maxChars} characters`);
    for (const t of Object.values(GRAPHIC_TEMPLATES)) expect(prompt).not.toContain(t.sample); // sample copy is UI filler, not material
    expect(prompt).toContain('"graphics":[{"graphic_id":"g1","clip_id":"c2","kind":"lower-third","style":"clean"');
    // Other roles do not get the list.
    const audio = await setup();
    await audio.finish(body('audio'));
    expect(audio.calls[0]!.prompt).not.toContain('Graphic templates');
    // An unknown look or template fails the whole job.
    for (const bad of [{ kind: 'hook', style: 'neon' }, { kind: 'sticker', style: 'bold' }]) {
      const f = await setup({ summary: 'x', commands: [{ op: 'add_graphic', start_ms: 0, end_ms: 2500, text: 'A', ...bad }] });
      const failed = await f.finish(body('motion'));
      expect(failed.status, JSON.stringify(bad)).toBe('failed'); expect(failed.proposal).toBeUndefined();
    }
  });
  it('caption: without shared text it may only retime or delete; with it, it may rewrite', async () => {
    const locked = await setup({ summary: '자막을 늘렸습니다', commands: [{ op: 'edit_caption', caption_id: 'cap1', text: null, start_ms: 1000, end_ms: 2600 }] });
    const job = await locked.finish(body('caption'));
    expect(job.status, JSON.stringify(job)).toBe('ready');
    expect((job.proposal!.project as EditorProject).captions[0]).toMatchObject({ id: SECRET.caption, startMs: 2000, endMs: 3600, text: SECRET.cue });
    expect(opsIn(locked.calls[0]!.schema)).toEqual(['edit_caption', 'delete_captions']);
    expect(JSON.stringify(locked.calls[0]!.schema)).not.toContain('"text"');
    expect(locked.calls[0]!.prompt).not.toContain(SECRET.cue); expect(locked.calls[0]!.prompt).not.toContain('add_caption (');
    expect(locked.calls[0]!.prompt).toContain('"textLength":' + SECRET.cue.length);

    for (const commands of [[{ op: 'edit_caption', caption_id: 'cap1', text: '몰래 고침' }], [{ op: 'add_caption', start_ms: 3000, end_ms: 3900, text: '지어낸 말' }]]) {
      const c = await setup({ summary: 'x', commands });
      const failed = await c.finish(body('caption'));
      expect(failed.status).toBe('failed'); expect(failed.proposal).toBeUndefined();
      expect(failed.error).toMatch(/\[(text_not_shared|op_not_allowed)\]/);
    }
    const open = await setup({ summary: '오타를 고쳤습니다', commands: [{ op: 'edit_caption', caption_id: 'cap1', text: '고친 자막' }, { op: 'add_caption', start_ms: 3000, end_ms: 3900, text: '새 줄' }] });
    const done = await open.finish(body('caption', { shareText: true }));
    expect(done.status, JSON.stringify(done)).toBe('ready');
    expect((done.proposal!.project as EditorProject).captions.map((x) => x.text)).toEqual(['고친 자막', '새 줄']);
    expect(opsIn(open.calls[0]!.schema)).toEqual(OPS.caption);
    expect(open.calls[0]!.prompt).toContain(SECRET.cue);
  });
  it('motion: graphics and punch-in only, stills only when allowed', async () => {
    const c = await setup({ summary: '타이틀을 넣었습니다', commands: [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 1500, text: 'COAST' }, { op: 'set_transform', clip_id: 'c2', zoom: 1.3, x: 0.5, y: 0.4 }, { op: 'delete_graphics', graphic_ids: ['g1'] }] });
    const job = await c.finish(body('motion', { shareFrames: true }));
    expect(job.status, JSON.stringify(job)).toBe('ready');
    const p = job.proposal!.project as EditorProject;
    expect(p.graphics).toMatchObject([{ kind: 'title', text: 'COAST', clipId: SECRET.clip, startMs: 1000, endMs: 2500 }]);
    expect(p.clips[1]!.framing).toEqual({ zoom: 1.3, x: 0.5, y: 0.4 });
    expect(job.proposal!.details).toHaveLength(3);
    expect(opsIn(c.calls[0]!.schema)).toEqual(['set_transform', 'add_graphic', 'delete_graphics', 'set_graphic']);
    expect(c.calls[0]!.images).toHaveLength(2); // two clips, both pictured
    expect(c.services.analysis!.loudness).not.toHaveBeenCalled(); expect(c.services.analysis!.silence).not.toHaveBeenCalled();
    const off = await setup();
    await off.finish(body('motion'));
    expect(off.calls[0]!.images).toEqual([]);
  });
  it.each(ROLE_IDS.map((id) => [id] as const))('%s: a command from another domain is refused by code and nothing is applied', async (id) => {
    const foreign = { cut: { op: 'set_audio', clip_id: 'c1', muted: true }, audio: { op: 'ripple_delete', start_ms: 0, end_ms: 500 }, caption: { op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 1500, text: 'X' }, motion: { op: 'delete_clips', clip_ids: ['c1'] }, translate: { op: 'edit_caption', caption_id: 'cap1', text: 'rewritten' }, color: { op: 'set_audio', clip_id: 'c1', muted: true } }[id];
    const own = { cut: { op: 'split_clip', at_ms: 2000 }, audio: { op: 'set_audio', clip_id: 'c1', muted: true }, caption: { op: 'delete_captions', caption_ids: ['cap1'] }, motion: { op: 'set_transform', clip_id: 'c1', zoom: 1.2, x: 0.5, y: 0.5 }, translate: { op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'Hello' }] }, color: { op: 'set_grade', clip_id: 'c1', exposure: 0.3 } }[id];
    const c = await setup({ summary: '범위를 넘었습니다', commands: [own, foreign] });
    const job = await c.finish(body(id, { shareText: true }));
    expect(job.status).toBe('failed'); expect(job.proposal).toBeUndefined();
    expect(job.error).toContain('[op_not_allowed]'); expect(job.error).toContain('명령 2번'); expect(job.error).toContain(`${foreign.op} is not allowed here`);
    expect(job.error).toContain(role(id).title); expect(job.error).toContain('적용된 변경은 없습니다');
    for (const marker of [{ op: 'set_marker', at_ms: 100, label: 'x' }, { op: 'set_sequence', title: 'x' }, { op: 'set_caption_lang', lang: 'en' }, { op: 'set_caption_style', preset: 'creator-bold' }, { op: 'delete_overlays', overlay_ids: ['x'] }, { op: 'set_style', density: 'rich' }])
      expect(() => roleProposal(role(id), project(), { summary: 'x', commands: [marker] }, 'e', NONE, {}, true)).toThrow(/\[op_not_allowed\]/);
  });
  it('a bad command fails the job in Korean with its code and hint, and an earlier valid command is not kept', async () => {
    const c = await setup({ summary: 'x', commands: [{ op: 'split_clip', at_ms: 2000 }, { op: 'ripple_delete', start_ms: 900, end_ms: 100 }] });
    const job = await c.finish(body('cut'));
    expect(job).toMatchObject({ status: 'failed', message: '자동 편집을 완료하지 못했습니다.' });
    expect(job.proposal).toBeUndefined();
    expect(job.error).toMatch(/^담당 에이전트의 편집을 적용할 수 없습니다: 명령 2번\(ripple_delete\)을 실행할 수 없습니다\. \[invalid_range\] .+\. 적용된 변경은 없습니다\.$/);
    const ids = await setup({ summary: 'x', commands: [{ op: 'duplicate_clip', clip_id: SECRET.clip }] }); // a real id is not an alias the model was given
    expect((await ids.finish(body('cut'))).error).toContain('[unknown_id] clip_id must be one of: c1, c2');
    for (const plan of [null, 'text', [], { summary: 'x' }, { summary: 1, commands: [] }, { summary: 'x', commands: [], shell: 'rm -rf' }, { summary: 'x', commands: ['split'] }]) {
      expect(() => roleProposal(role('cut'), project(), plan, 'e', NONE, {}, false)).toThrow(/\[(invalid_reply|not_object)\].*적용된 변경은 없습니다/);
    }
    const bad = await setup(async () => ({ plan: 'not json', engine: 'fake/engine' }));
    const out = await bad.finish(body('audio'));
    expect(out.status).toBe('failed'); expect(out.proposal).toBeUndefined(); expect(out.error).toContain('[invalid_reply]');
  });
  it('caps the reply: more than 200 commands fail, a long summary is cut to 300 characters on one line', async () => {
    const many = await setup({ summary: 'x', commands: Array.from({ length: 201 }, () => ({ op: 'split_clip', at_ms: 2000 })) });
    expect((await many.finish(body('cut'))).error).toContain('[too_many_commands]');
    const long = await setup({ summary: `${'가'.repeat(400)}\n<script>`, commands: [] });
    const job = await long.finish(body('cut'));
    expect(job.status).toBe('ready');
    expect(job.proposal!.summary).toBe(`컷 에이전트: ${'가'.repeat(300)}`);
  });
  it('zero commands: ready, the proposal is the submitted project and is flagged 변경 없음', async () => {
    const c = await setup({ summary: '음량은 제 담당이 아니라 그대로 두었습니다', commands: [] });
    const sent = body('cut', { instruction: '소리를 키워줘' });
    const job = await c.finish(sent);
    expect(job.status).toBe('ready');
    expect(job.proposal!.project).toEqual(sent.project);
    expect(job.proposal!.details).toEqual(['변경 없음: 에이전트가 바꿀 것을 찾지 못했습니다']);
    expect(job.proposal!.summary).toBe('컷 에이전트: 음량은 제 담당이 아니라 그대로 두었습니다');
  });
  it('same gate as the director: consent, known role, pinned provider, single flight, cancel, no native error text', async () => {
    const c = await setup();
    expect((await c.post({ ...body('cut'), consent: false })).statusCode).toBe(409);
    expect((await c.post({ ...body(undefined), role: 'colour' })).statusCode).toBe(400);
    expect((await c.post({ ...body(undefined), role: 'all' })).statusCode).toBe(400);
    expect((await c.post({ ...body('cut'), provider: 'some-paid-fallback' })).statusCode).toBe(409);
    expect(c.run).not.toHaveBeenCalled();
    let started = false;
    const slow = await setup(undefined, { run: async ({ signal }) => { started = true; return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true })); } });
    const first = (await slow.post(body('audio'))).json();
    await vi.waitFor(() => expect(started).toBe(true));
    expect((await slow.post(body('cut'))).statusCode).toBe(429);
    expect((await slow.post(body(undefined))).statusCode).toBe(429);
    await slow.app.inject({ method: 'DELETE', url: `${slow.url}/${first.id}` });
    expect((await slow.end(first.id)).status).toBe('cancelled');
    const late = await setup(undefined, { deadlineMs: 40, run: async ({ signal }) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(Error('timeout')), { once: true })) });
    expect((await late.finish(body('audio'))).error).toContain('제한 시간');
    const broken = await setup(async () => { throw Error('sensitive-machine-path-not-to-display'); });
    const out = await broken.finish(body('audio'));
    expect(out.status).toBe('failed'); expect(JSON.stringify(out)).not.toContain('sensitive-machine-path');
    expect(broken.calls[0]!.provider).toBe('test-verified'); expect(broken.run).toHaveBeenCalledTimes(1); // no retry, no other provider
  });
  it('without a role the director uses its own source evidence and plan schema, not role analysis', async () => {
    const plan = { summary: '짧게', segments: [{ clip: 0, inMs: 1100, outMs: 4100, reason: 'r' }], graphics: [], captions: [] };
    const c = await setup(async () => ({ plan, engine: 'mock-only' }));
    const sent = body(undefined), job = await c.finish(sent);
    expect(job).toMatchObject({ status: 'ready', message: '로컬 모델의 편집본이 준비됐습니다.', proposal: { engine: 'mock-only', summary: '편집 계획: 짧게' } });
    expect(job.proposal!.project.clips.map(({ assetId, inMs, outMs }) => [assetId, inMs, outMs])).toEqual([[SECRET.asset, 1100, 4100]]);
    expect(c.evidence).toHaveBeenCalledTimes(1);
    const [brief, sources] = c.evidence.mock.calls[0]!;
    expect(brief).toEqual(sent);
    expect(sources.map(({ asset }) => asset.id)).toEqual(sent.project.clips.map(clip => clip.assetId));
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toMatchObject({ provider: sent.provider, prompt: 'NO_ROLE_PROMPT', images: [] });
    expect(c.calls[0]!.schema).toBe(directorPlanSchema);
    expect(c.services.analysis!.loudness).not.toHaveBeenCalled(); expect(c.services.analysis!.silence).not.toHaveBeenCalled();
  });
});

describe('what a role prompt contains', () => {
  const never = (root: string) => [SECRET.title, SECRET.file, SECRET.marker, SECRET.clip, SECRET.caption, SECRET.asset, SECRET.graphicId, root, '/Users/', 'media.mp4', 'shore'];
  it.each(ROLE_IDS.map((id) => [id] as const))('%s: never the title, file name, path, marker label or real ids; words and stills only by consent and role', async (id) => {
    const c = await setup();
    if (id === 'translate') { // refused before anything runs: translation needs the words
      const refused = await c.post(body(id));
      expect(refused.statusCode).toBe(409); expect(refused.json().code).toBe('translate_needs_text'); expect(c.run).not.toHaveBeenCalled();
      await c.finish(body(id, { shareText: true, shareFrames: true }));
      for (const s of never(c.root)) expect(c.calls[0]!.prompt).not.toContain(s);
      expect(c.calls[0]!.prompt).toContain(SECRET.cue); expect(c.calls[0]!.prompt).not.toContain(SECRET.graphic); expect(c.calls[0]!.images).toEqual([]);
      expect(c.calls[0]!.prompt).not.toContain('"clips"'); // captions only
      return;
    }
    await c.finish(body(id));
    await c.finish(body(id, { shareText: true, shareFrames: true }));
    const [closed, open] = c.calls;
    for (const s of never(c.root)) { expect(closed!.prompt).not.toContain(s); expect(open!.prompt).not.toContain(s); }
    expect(closed!.prompt).not.toContain(SECRET.cue); expect(closed!.prompt).not.toContain(SECRET.graphic); expect(closed!.images).toEqual([]);
    expect(open!.prompt.includes(SECRET.cue)).toBe(id !== 'audio' && id !== 'color');
    expect(open!.prompt.includes(SECRET.graphic)).toBe(id === 'motion');
    expect(open!.images.length > 0).toBe(role(id).usesFrames);
    for (const p of open!.images) expect(p).toMatch(/cutroom-director-.+\/frame-\d\.jpg$/);
    expect(closed!.prompt).toContain('"request":"무음을 줄여줘"'); // what the user typed is sent, as documented
    expect(closed!.prompt).toContain(`You can ONLY use these ${roleOps(role(id), false).length} commands`);
    expect(closed!.prompt).toContain('If the brief asks for something outside your role, do nothing for that part and say so in the summary.');
    expect(closed!.prompt).toContain('OUTPUT timeline'); expect(closed!.prompt).toContain('Prefer the smallest change');
    for (const op of roleOps(role(id), false)) expect(closed!.prompt).toContain(`- ${op} (`);
    for (const op of commandsForDomain('all').filter((o) => !role(id).ops.includes(o))) expect(open!.prompt).not.toContain(`- ${op} (`);
  });
  it('the provider schema is strict in shape and carries no value-limit keywords; the prompt carries the limits', () => {
    for (const id of ROLE_IDS) for (const shareText of [true, false]) {
      const schema = roleSchema(role(id), shareText);
      const walk = (s: any): void => {
        if (s?.type === 'object') { expect(s.additionalProperties).toBe(false); expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort()); }
        for (const v of Object.values(s ?? {})) if (v && typeof v === 'object') walk(v);
      };
      walk(schema);
      expect(JSON.stringify(schema)).not.toMatch(/"(maxLength|minLength|pattern|minimum|maximum|multipleOf|maxItems|minItems|oneOf|\$ref|format)"/);
      expect(opsIn(schema)).toEqual(roleOps(role(id), shareText));
    }
    expect(rolePrompt(role('audio'), {}, false)).toContain('"multipleOf":0.5');
  });
  it('evidence is built from aliases and sequence times, and the reply is mapped back before applying', async () => {
    const root = await dataRoot(), dir = await mkdtemp(join(tmpdir(), 'cutroom-agents-dir-'));
    clean.push(() => rm(dir, { recursive: true, force: true }));
    const brief = body(undefined, { shareText: true }) as DirectorBrief, a = analysis();
    const ev = await roleEvidence(brief, role('cut').evidence, directorSources(root, brief.project), dir, new AbortController().signal, () => {}, { loudness: (p, s) => a.loudness(root, p, s), silence: (p, s) => a.silence(root, p, undefined, s) });
    expect((ev.data.clips as any[]).map((c) => [c.clip_id, c.startMs, c.endMs, c.sourceInMs, c.sourceOutMs, c.asset_id])).toEqual([['c1', 0, 4000, 1000, 5000, 'a1'], ['c2', 4000, 6000, 0, 2000, 'a1']]);
    expect(ev.data.captions).toEqual([{ caption_id: 'cap1', clip_id: 'c1', startMs: 1200, endMs: 2200, text: SECRET.cue }]);
    expect((ev.data.clips as any[]).map((c) => c.silence)).toEqual([[{ startMs: 1200, endMs: 1900 }], []]);
    expect(Object.fromEntries(ev.aliases.clips)).toEqual({ c1: SECRET.clip, c2: 'second' });
    const out = roleProposal(role('cut'), brief.project, { summary: 's', commands: [{ op: 'delete_clips', clip_ids: ['c2'] }] }, 'e', ev.aliases as RoleAliases, { [SECRET.asset]: { durationMs: 7000 } }, true);
    expect(out.project.clips.map((c) => c.id)).toEqual([SECRET.clip]);
  });
});
