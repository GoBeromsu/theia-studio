// Skills: recipes that only call registered tools, recorded step by step. Synthetic media, no model, no ports of the dev servers.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyzeSilence } from '../src/editor/analysis.ts';
import { registerConnections } from '../src/editor/connections.ts';
import { refuseNonLocal } from '../src/local-guard.ts';
import { SKILLS } from '../src/editor/skills.ts';
import { createSkillRunner, summarizeArgs, type RunView } from '../src/editor/skill-runs.ts';
import { ToolError } from '../src/editor/tools.ts';
import { skillStudio, type Studio } from './editor-skill-fixture.ts';

const env = { ...process.env };
let s: Studio; let assetId: string; let base = '';
// The silence measurement can be made to fail or to hang, to test a failing step and a cancel.
let silenceMode: 'real' | 'fail' | 'hang' = 'real';
const silence: typeof analyzeSilence = (root, p, opts, signal) => {
  if (silenceMode === 'fail') throw new Error('measurement broke');
  if (silenceMode === 'hang') return new Promise((_ok, fail) => { signal?.addEventListener('abort', () => fail(new Error('aborted'))); });
  return analyzeSilence(root, p, opts, signal);
};
beforeAll(async () => {
  process.env.EDITOR_ASR = 'none'; // no speech model in tests, whatever this Mac has
  s = await skillStudio({ analyzeSilence: silence }, (app, root) => {
    // The real guard for real requests; the fixture's in-process inject calls (no socket) pass, as in the other editor tests.
    app.addHook('onRequest', async (req, reply) => {
      if (req.headers.host === 'localhost:80') return;
      const refusal = refuseNonLocal(req);
      if (refusal) return reply.code(refusal.status).send({ error: { code: refusal.code, message: refusal.message } });
    });
    registerConnections(app, root, { available: async () => ({ providers: [], recommended: null }) });
  });
  base = await s.app.listen({ host: '127.0.0.1', port: 0 });
  assetId = (await s.media('talk.mkv', 6, `sine=f=220:r=48000:d=6,volume='2*(1-between(t,2,4))':eval=frame,pan=stereo|c0=c0|c1=c0[a]`)).id;
});
afterEach(() => { silenceMode = 'real'; });
afterAll(async () => { process.env = env; await s.close(); });

const http = async (method: string, path: string, body?: unknown, client = 'web') => {
  const r = await fetch(base + path, { method, headers: { 'x-studio-client': client, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() as any };
};
const newProject = () => s.project({ clips: [{ id: 'c1', assetId, inMs: 0, outMs: 6000 }] });
const finish = async (id: string): Promise<RunView> => { await s.toolset.skills.done(id); return (await http('GET', `/editor/skills/runs/${id}`)).body; };
const start = async (skill: string, project_id: string, args?: unknown, client = 'web') => http('POST', '/editor/skills/runs', { skill, project_id, ...(args === undefined ? {} : { args }) }, client);
const projectFile = (id: string) => readFileSync(join(s.root, 'projects', `${id}.json`));
const waitFor = async (id: string, tool: string) => { for (let i = 0; i < 400; i++) { const v = (await http('GET', `/editor/skills/runs/${id}`)).body as RunView; if (v.steps.some((x) => x.tool === tool && x.status === 'running')) return v; await new Promise((ok) => setTimeout(ok, 10)); } throw new Error(`${tool} never started`); };

describe('skill catalogue', () => {
  it('GET /editor/skills lists every skill with slash names, both languages, its tools and an args schema', async () => {
    const { status, body } = await http('GET', '/editor/skills');
    expect(status).toBe(200);
    expect(body.skills.map((k: { id: string }) => k.id)).toEqual(['auto-edit', 'silence', 'captions', 'loudness', 'glossary', 'motion', 'review', 'shorts', 'thumbnails', 'audio-check', 'arrange']);
    const by = Object.fromEntries(body.skills.map((k: { id: string }) => [k.id, k]));
    expect(by['auto-edit']).toMatchObject({ slash: ['/자동편집', '/auto'], local: true, read_only: false, title: { ko: '자동 편집', en: 'Auto edit' },
      steps: ['create_draft', 'analyze_audio_quality', 'plan_silence_cut', 'apply_commands', 'plan_captions', 'apply_commands', 'get_project', 'apply_commands', 'plan_glossary_graphics', 'apply_commands', 'plan_graphic_placement', 'apply_commands', 'review_edit'] });
    expect(by.motion).toMatchObject({ slash: ['/모션', '/motion'], read_only: false, steps: ['create_draft', 'plan_graphic_placement', 'apply_commands', 'review_edit'] });
    expect(by.silence.slash[0]).toBe('/무음'); expect(by.captions.slash[0]).toBe('/자막'); expect(by.loudness.slash[0]).toBe('/음량'); expect(by.glossary.slash[0]).toBe('/용어');
    expect(by.review).toMatchObject({ slash: ['/검수', '/review'], read_only: true, steps: ['review_edit'] });
    expect(by.shorts).toMatchObject({ slash: ['/쇼츠', '/shorts'], steps: ['recommend_shorts', 'create_short'] });
    expect(by.thumbnails.steps).toEqual(['recommend_thumbnails']); expect(by['audio-check']).toMatchObject({ slash: ['/소리점검', '/audio'], read_only: true, steps: ['analyze_audio_quality', 'compare_audio'] });
    const registered = new Set(s.toolset.tools.map((t) => t.name));
    for (const k of body.skills) {
      expect(k.args).toMatchObject({ type: 'object', additionalProperties: false });
      expect(k.description.ko.length).toBeGreaterThan(10); expect(k.description.en.length).toBeGreaterThan(10);
      for (const tool of k.steps) expect(registered.has(tool), `${k.id}: ${tool}`).toBe(true); // a skill can only name registered tools
    }
    // Nothing a skill calls can reach a model, an upload or publishing.
    const used = new Set(SKILLS.flatMap((k) => k.steps.map((x) => x.tool)));
    for (const banned of ['run_crew_command', 'copy_to_drive', 'render', 'save_edit_plan', 'enhance_audio']) expect(used.has(banned), banned).toBe(false);
  });
});

describe('skill runs', () => {
  it('auto-edit: runs the steps in order on a NEW draft and leaves the source byte-identical', async () => {
    const id = await newProject(), before = projectFile(id);
    const made = await start('auto-edit', id);
    expect(made.status).toBe(202); expect(Object.keys(made.body)).toEqual(['id']);
    const run = await finish(made.body.id);
    expect(run, JSON.stringify(run.steps)).toMatchObject({ id: made.body.id, skill: 'auto-edit', project_id: id, status: 'ready' });
    expect(run.steps.map((x) => [x.n, x.tool, x.status])).toEqual([
      [1, 'create_draft', 'done'], [2, 'analyze_audio_quality', 'done'], [3, 'plan_silence_cut', 'done'], [4, 'apply_commands', 'done'],
      [5, 'plan_captions', 'skipped'], [6, 'apply_commands', 'skipped'], [7, 'get_project', 'done'], [8, 'apply_commands', 'done'],
      [9, 'plan_glossary_graphics', 'done'], [10, 'apply_commands', 'skipped'], [11, 'plan_graphic_placement', 'done'], [12, 'apply_commands', 'skipped'], [13, 'review_edit', 'done']]);
    for (const x of run.steps) { expect(typeof x.summary!.ko).toBe('string'); expect(typeof x.summary!.en).toBe('string'); expect(x.title.ko && x.title.en).toBeTruthy(); }
    expect(run.steps[4]!.summary!.en).toMatch(/^skipped: no local speech model/); expect(run.steps[4]!.error).toMatchObject({ code: 'asr_unavailable' });
    expect(run.steps[5]!.summary!.en).toBe('no caption plan to apply');
    expect(run.steps[3]!.args_summary).toMatch(/expected_revision: 1, commands: 1 item$/); expect(run.steps[3]!.ms).toBeGreaterThanOrEqual(0);
    expect(run.steps[0]!.args_summary).toBe(`project_id: ${id}`);
    expect(run.ended_at).not.toBeNull();
    expect(run.result!.review).toEqual({ errors: expect.any(Number), warnings: expect.any(Number), notes: expect.any(Number) });
    expect(run.result!.summary.ko).toMatch(/^초안 완성: 무음 1곳, 자막 건너뜀/);
    // The source: same bytes, same revision. The draft: a different project with the edits.
    expect(projectFile(id).equals(before)).toBe(true);
    expect(run.draft_id).toBeTruthy(); expect(run.draft_id).not.toBe(id);
    const draft = (await s.call('get_project', { project_id: run.draft_id })).body;
    expect(draft).toMatchObject({ is_draft: true, source_id: id, revision: 3 });
    expect(draft.duration_ms).toBeLessThan(4500); expect(draft.duration_ms).toBeGreaterThan(4000);
    expect(draft.project.loudness).toEqual({ targetLufs: -14 }); expect(draft.project.master).toMatchObject({ limiterDb: -1 });
    // Reconnect: the latest run is found by the source id and by the draft id.
    expect((await http('GET', `/editor/skills/runs/latest?projectId=${id}`)).body.run.id).toBe(run.id);
    expect((await http('GET', `/editor/skills/runs/latest?projectId=${run.draft_id}`)).body.run.id).toBe(run.id);
    expect((await http('GET', '/editor/skills/runs/latest?projectId=nobody')).body).toEqual({ run: null });
  });
  it('a failing step stops the run as failed, keeps the draft and the finished steps', async () => {
    const id = await newProject(), before = projectFile(id);
    silenceMode = 'fail';
    const run = await finish((await start('silence', id)).body.id);
    expect(run.status).toBe('failed');
    expect(run.steps.map((x) => x.status)).toEqual(['done', 'failed', 'skipped']);
    expect(run.steps[1]!.error).toMatchObject({ code: 'internal' }); expect(run.steps[2]!.summary!.en).toBe('not run: an earlier step stopped the run');
    expect(run.result!.summary.en).toMatch(/^Stopped at step 2 \(Find long pauses\).*The draft and the finished steps are kept\.$/);
    expect((await s.call('get_project', { project_id: run.draft_id })).body).toMatchObject({ is_draft: true, source_id: id, revision: 1 });
    expect(projectFile(id).equals(before)).toBe(true);
    // The project is free again for the next run.
    silenceMode = 'real';
    expect((await finish((await start('silence', id, { padding_ms: 300 })).body.id)).status).toBe('ready');
  });
  it('one run per project; DELETE aborts the running tool and the run ends cancelled with its draft kept', async () => {
    const id = await newProject(), other = await newProject();
    silenceMode = 'hang';
    const first = (await start('silence', id)).body.id;
    await waitFor(first, 'plan_silence_cut');
    const second = await start('loudness', id);
    expect(second.status).toBe(409); expect(second.body.error).toMatchObject({ code: 'skill_busy', path: 'project_id', run_id: first }); expect(second.body.error.message).toBe(second.body.error.hint);
    const elsewhere = await start('review', other); expect(elsewhere.status).toBe(202); // another project is not blocked
    const stopped = await http('DELETE', `/editor/skills/runs/${first}`); expect(stopped.status).toBe(200);
    const run = await finish(first);
    expect(run.status).toBe('cancelled');
    expect(run.steps.map((x) => x.status)).toEqual(['done', 'skipped', 'skipped']);
    expect(run.steps[1]!.summary!.en).toBe('cancelled'); expect(run.result!.summary.en).toBe('Cancelled. The draft so far is kept.');
    expect((await s.call('get_project', { project_id: run.draft_id })).body.is_draft).toBe(true);
    expect((await http('DELETE', `/editor/skills/runs/${first}`)).body.status).toBe('cancelled'); // cancelling a finished run changes nothing
    silenceMode = 'real';
    expect((await start('loudness', id)).status).toBe(202);
  });
  it('loudness, review and audio-check: forced targets, read-only skills make no draft, a skipped step says why', async () => {
    const id = await newProject();
    const loud = await finish((await start('loudness', id)).body.id);
    expect(loud.steps.map((x) => [x.tool, x.status])).toEqual([['create_draft', 'done'], ['get_project', 'done'], ['apply_commands', 'done']]);
    expect(loud.steps[2]!.summary!.en).toBe('2 edits applied');
    const drafts = (await s.call('list_projects')).body.projects.length;
    const review = await finish((await start('review', id)).body.id);
    expect(review).toMatchObject({ status: 'ready', steps: [{ tool: 'review_edit', status: 'done' }] }); expect(review.draft_id).toBeUndefined();
    expect(review.result!.review!.warnings).toBeGreaterThanOrEqual(1); // no loudness target on the source
    const audio = await finish((await start('audio-check', id)).body.id);
    expect(audio.steps.map((x) => x.status)).toEqual(['done', 'skipped']); expect(audio.steps[1]!.summary!.en).toBe('no previous export of this project'); expect(audio.draft_id).toBeUndefined();
    expect((audio.result as any).quality.duration_ms).toBe(6000);
    expect((await s.call('list_projects')).body.projects.length).toBe(drafts);
  });
  it('refuses unknown skills, unknown projects and arguments outside the skill schema', async () => {
    const id = await newProject();
    expect((await start('nope', id)).body.error).toMatchObject({ code: 'unknown_skill', path: 'skill' });
    expect((await start('silence', 'missing')).status).toBe(404);
    expect((await start('silence', id, { padding_ms: 99999 })).body.error).toMatchObject({ code: 'invalid_arguments', path: 'args.padding_ms' });
    expect((await start('review', id, { extra: true })).status).toBe(400);
    expect((await http('POST', '/editor/skills/runs', { skill: 'review', project_id: id, more: 1 })).body.error.path).toBe('more');
    expect((await http('GET', '/editor/skills/runs/none')).body.error.code).toBe('unknown_run');
    expect((await http('DELETE', '/editor/skills/runs/none')).status).toBe(404);
    expect((await start('/검수', id)).status).toBe(202); // a slash name works as the skill id
  });
  it('the agent identity may run skills, and is refused when the owner switches inbound off', async () => {
    const id = await newProject();
    const made = await start('review', id, undefined, 'agent'); expect(made.status).toBe(202);
    expect((await http('GET', `/editor/skills/runs/${made.body.id}`, undefined, 'agent')).status).toBe(200);
    await finish(made.body.id);
    expect((await fetch(`${base}/editor/skills/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403); // no identity: the local guard
    expect((await http('PUT', '/editor/agents/connections/inbound', { enabled: false })).status).toBe(200);
    try {
      for (const [method, path, body] of [['POST', '/editor/skills/runs', { skill: 'review', project_id: id }], ['GET', '/editor/skills', undefined], ['GET', `/editor/skills/runs/${made.body.id}`, undefined], ['DELETE', `/editor/skills/runs/${made.body.id}`, undefined]] as const) {
        const r = await http(method, path, body, 'agent');
        expect(r.status, `${method} ${path}`).toBe(403); expect(r.body.error.code).toBe('agents_disconnected');
      }
      expect((await start('review', id)).status).toBe(202); // the editor itself is not affected
    } finally { await http('PUT', '/editor/agents/connections/inbound', { enabled: true }); }
  });
  it('list_skills, run_skill and skill_status are the same runner as tools; pnpm theia skill prints the steps', async () => {
    const id = await newProject();
    expect((await s.call('list_skills')).body.skills).toHaveLength(11);
    const waited = (await s.call('run_skill', { skill: 'review', project_id: id, wait: true })).body;
    expect(waited).toMatchObject({ skill: 'review', status: 'ready' });
    const queued = (await s.call('run_skill', { skill: 'silence', project_id: id, args: { padding_ms: 200 } })).body;
    expect(queued).toMatchObject({ skill: 'silence', status: 'running', steps: ['create_draft', 'plan_silence_cut', 'apply_commands'] });
    await s.toolset.skills.done(queued.run_id);
    expect((await s.call('skill_status', { run_id: queued.run_id })).body).toMatchObject({ status: 'ready', steps: [{ status: 'done' }, { status: 'done' }, { status: 'done' }] });
    expect((await s.call('run_skill', { skill: 'silence', project_id: id, args: { padding_ms: 'x' } })).body.error.code).toBe('invalid_arguments');
    expect((await s.call('skill_status', { run_id: 'none' })).status).toBe(404);
    const cli = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../../scripts/theia.mjs', import.meta.url)), 'skill', 'loudness', id], { env: { ...process.env, STUDIO_API_URL: base }, encoding: 'utf8' });
    expect(cli.stdout).toMatch(/1\/3 .*create_draft/); expect(cli.stdout).toMatch(/3\/3 .*apply_commands/); expect(cli.stdout).toMatch(/ready/);
  });
});

describe('runner unit', () => {
  it('records every tool call, keeps history bounded, and summarises arguments without dumping them', async () => {
    const calls: string[] = [];
    const runner = createSkillRunner({
      call: async (name, args) => { calls.push(name); if (name === 'review_edit') return { errors: 1, warnings: 2, notes: 3, findings: [], echo: args }; throw new ToolError(400, 'x', '', 'no'); },
      check: () => {}, projectExists: () => {},
    });
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) { const v = runner.start('review', `p${i}`); ids.push(v.id); await runner.done(v.id); }
    expect(calls).toHaveLength(55); expect(calls.every((c) => c === 'review_edit')).toBe(true);
    expect(() => runner.get(ids[0]!)).toThrow(ToolError); expect(runner.get(ids[54]!).result).toMatchObject({ review: { errors: 1, warnings: 2, notes: 3 } });
    expect(summarizeArgs({ project_id: 'p', commands: [1, 2, 3], a: { x: 1 }, long: 'y'.repeat(100) })).toBe(`project_id: p, commands: 3 items, a: {x}, long: ${'y'.repeat(37)}...`);
  });
});

describe('fittedThreshold', () => {
  it('sits 6 dB above the measured noise floor, at least 10 dB under speech, and is absent when the two are too close', async () => {
    const { fittedThreshold } = await import('../src/editor/skills.ts');
    expect(fittedThreshold({ noise_floor_db: -60, speech_level_db: -18 })).toBe(-54);
    expect(fittedThreshold({ noise_floor_db: -33.8, speech_level_db: -16.8 })).toBe(-27.8);
    expect(fittedThreshold({ noise_floor_db: -30, speech_level_db: -17 })).toBe(-27);
    expect(fittedThreshold({ noise_floor_db: -25, speech_level_db: -18 })).toBeUndefined();
    expect(fittedThreshold(null)).toBeUndefined();
  });
});
