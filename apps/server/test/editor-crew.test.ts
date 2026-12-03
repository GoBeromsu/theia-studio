import Fastify from 'fastify';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyCommands } from '../../../contracts/editor-commands.ts';
import { validateEditorProjectShape, type EditorProject } from '../../../contracts/editor.ts';
import { crewSteps, stepTarget, type CrewJob } from '../src/editor/crew.ts';
import { registerEditorDirector, type DirectorServices } from '../src/editor/director.ts';

// Never a real provider: `run` is a fake that answers by the role named in the prompt.
const DEMO = fileURLToPath(new URL('../demo/', import.meta.url));
const CUE = 'SECRET_CUE_WORDS_4Z', TITLE = 'SECRET_TITLE_9Q', ASSET = 'privateassetid';
const project = (): EditorProject => ({
  version: 1, title: TITLE, aspect: '16:9', muted: false,
  clips: [{ id: 'first', assetId: ASSET, inMs: 1000, outMs: 5000 }, { id: 'second', assetId: ASSET, inMs: 0, outMs: 2000 }],
  captions: [{ id: 'capA', clipId: 'first', startMs: 2200, endMs: 3200, text: CUE }],
  graphics: [{ id: 'gA', clipId: 'second', kind: 'lower-third', text: 'LOWER', startMs: 200, endMs: 1500 }],
  markers: [{ id: 'm1', clipId: 'first', atMs: 1500, label: 'mark' }],
});
type Role = 'cut' | 'audio' | 'caption' | 'motion';
type Reply = { summary: string; commands: unknown[] } | Error;
const REPLIES: Record<Role, Reply> = {
  cut: { summary: '앞을 줄였습니다', commands: [{ op: 'trim_clip', clip_id: 'c1', in_ms: 1500, out_ms: 5000 }] },
  audio: { summary: '소리를 낮췄습니다', commands: [{ op: 'set_audio', clip_id: 'c2', gain_db: -3 }] },
  caption: { summary: '자막을 맞췄습니다', commands: [{ op: 'edit_caption', caption_id: 'cap1', start_ms: 800, end_ms: 1600 }] },
  motion: { summary: '타이틀을 넣었습니다', commands: [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 1000, text: 'HELLO' }] },
};
const roleOf = (prompt: string) => /^You are the (\w+) specialist/.exec(prompt)![1] as Role;
const clean: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });

type Call = { role: Role; provider: string; prompt: string; images: string[]; model?: string; effort?: string; signal: AbortSignal };
async function setup(o: { replies?: Partial<Record<Role, Reply>>; hold?: Role[]; services?: Partial<DirectorServices>; providers?: { id: string; available: boolean }[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cutroom-crew-test-'));
  clean.push(() => rm(root, { recursive: true, force: true }));
  const demo = JSON.parse(await readFile(join(DEMO, 'manifest.json'), 'utf8')) as { id: string }[] | { assets: { id: string }[] };
  const row = (Array.isArray(demo) ? demo : demo.assets).find((a) => a.id === 'shore-1')!;
  await mkdir(join(root, 'assets', ASSET), { recursive: true });
  await copyFile(join(DEMO, 'shore-1.mp4'), join(root, 'assets', ASSET, 'media.mp4'));
  await writeFile(join(root, 'assets', ASSET, 'asset.json'), JSON.stringify({ ...row, id: ASSET, name: 'SECRET_FILE.mov' }));
  const calls: Call[] = []; let now = 0, peak = 0; const order: string[] = [];
  const gates = new Map<Role, () => void>();
  const run = vi.fn(async (req: Parameters<DirectorServices['run']>[0]) => {
    const role = roleOf(req.prompt);
    calls.push({ role, provider: req.provider, prompt: req.prompt, images: [...req.images], model: req.model, effort: req.effort, signal: req.signal });
    now++; peak = Math.max(peak, now); order.push(`start:${role}`);
    try {
      if (o.hold?.includes(role)) await new Promise<void>((res, rej) => { gates.set(role, res); req.signal.addEventListener('abort', () => rej(new Error('aborted'))); });
      else await new Promise((r) => setTimeout(r, 20));
      const reply = { ...REPLIES, ...o.replies }[role];
      if (reply instanceof Error) throw reply;
      return { plan: structuredClone(reply), engine: `fake/${req.provider}` };
    } finally { now--; order.push(`end:${role}`); }
  });
  const list = o.providers ?? [{ id: 'gjc-openai-codex', available: true }, { id: 'claude-code', available: true }];
  const services: DirectorServices = {
    providers: vi.fn(async () => ({ providers: list.map((p) => ({ ...p, label: p.id, detail: p.available ? 'ok' : '로그인 필요' })), recommended: list.find((p) => p.available)?.id ?? null })),
    run, evidence: vi.fn(async () => ({ prompt: 'NO_ROLE', images: [] })),
    analysis: { loudness: async (_r, p) => p.clips.map((c) => ({ clipId: c.id, integratedLufs: -20, truePeakDb: -3 })), silence: async (_r, p) => p.clips.map((c) => ({ clipId: c.id, ranges: [] })) },
    ...o.services,
  };
  const app = Fastify(); registerEditorDirector(app, root, services); clean.push(() => app.close());
  const url = '/editor/crew/jobs';
  const body = (roles: Role[], extra: Record<string, unknown> = {}) => ({ project: project(), roles, instruction: '정리해 줘', shareFrames: false, shareText: false, consent: true, ...extra });
  const post = (b: unknown) => app.inject({ method: 'POST', url, payload: b as Record<string, unknown> });
  const get = async (id: string) => (await app.inject({ method: 'GET', url: `${url}/${id}` })).json<CrewJob>();
  const end = async (id: string) => { for (const until = Date.now() + 150_000; Date.now() < until;) { const j = await get(id); if (j.status !== 'running') return j; await new Promise((r) => setTimeout(r, 15)); } throw Error('crew never finished'); };
  const until = async (f: () => boolean) => { for (const until = Date.now() + 150_000; Date.now() < until && !f();) await new Promise((r) => setTimeout(r, 10)); expect(f()).toBe(true); };
  const finish = async (b: unknown) => { const r = await post(b); expect(r.statusCode, r.body).toBe(202); return end(r.json().id); };
  return { app, root, run, calls, order, gates, peak: () => peak, body, post, get, end, until, finish, services };
}

describe('stepTarget: where a command lands, read before it runs', () => {
  const p = project(); // first = 0..4000, second = 4000..6000
  it.each([
    [{ op: 'split_clip', at_ms: 4500 }, { clipId: 'second', seqStartMs: 4500, seqEndMs: 4500, lane: 'video' }],
    [{ op: 'ripple_delete', start_ms: 500, end_ms: 4200 }, { clipId: 'first', seqStartMs: 500, seqEndMs: 4200, lane: 'video' }],
    [{ op: 'ripple_trim', edge: 'start', at_ms: 4500 }, { clipId: 'second', seqStartMs: 4000, seqEndMs: 4500, lane: 'video' }],
    [{ op: 'ripple_trim', edge: 'end', at_ms: 1000 }, { clipId: 'first', seqStartMs: 1000, seqEndMs: 4000, lane: 'video' }],
    [{ op: 'trim_clip', clip_id: 'second', in_ms: 0, out_ms: 1000 }, { clipId: 'second', seqStartMs: 4000, seqEndMs: 6000, lane: 'video' }],
    [{ op: 'delete_clips', clip_ids: ['second', 'first'] }, { clipId: 'second', seqStartMs: 0, seqEndMs: 6000, lane: 'video' }],
    [{ op: 'add_clip', asset_id: ASSET, index: 1 }, { seqStartMs: 4000, seqEndMs: 4000, lane: 'video' }],
    [{ op: 'add_clip', asset_id: ASSET }, { seqStartMs: 6000, seqEndMs: 6000, lane: 'video' }],
    [{ op: 'set_audio', clip_id: 'first', muted: true }, { clipId: 'first', seqStartMs: 0, seqEndMs: 4000, lane: 'audio' }],
    [{ op: 'add_caption', start_ms: 4100, end_ms: 4900, text: 'x' }, { clipId: 'second', seqStartMs: 4100, seqEndMs: 4900, lane: 'caption' }],
    [{ op: 'edit_caption', caption_id: 'capA', text: 'x' }, { clipId: 'first', seqStartMs: 1200, seqEndMs: 2200, lane: 'caption' }],
    [{ op: 'delete_captions', caption_ids: ['capA'] }, { clipId: 'first', seqStartMs: 1200, seqEndMs: 2200, lane: 'caption' }],
    [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 900, text: 'x' }, { clipId: 'first', seqStartMs: 0, seqEndMs: 900, lane: 'graphic' }],
    [{ op: 'delete_graphics', graphic_ids: ['gA'] }, { clipId: 'second', seqStartMs: 4200, seqEndMs: 5500, lane: 'graphic' }],
    [{ op: 'set_marker', at_ms: 300, label: 'x' }, { clipId: 'first', seqStartMs: 300, seqEndMs: 300, lane: 'marker' }],
    [{ op: 'delete_markers', marker_ids: ['m1'] }, { clipId: 'first', seqStartMs: 500, seqEndMs: 500, lane: 'marker' }],
    [{ op: 'add_music', asset_id: ASSET, start_ms: 700 }, { seqStartMs: 700, seqEndMs: 700, lane: 'music' }],
  ])('%j', (cmd, target) => { expect(stepTarget(p, cmd)).toEqual(target); });
  it('is undefined for sequence-wide, unknown or unplaceable commands', () => {
    for (const cmd of [{ op: 'set_sequence', title: 'x' }, { op: 'nope' }, null, 'x', { op: 'set_audio', clip_id: 'ghost' }, { op: 'delete_captions', caption_ids: ['ghost'] }, { op: 'split_clip' }])
      expect(stepTarget(p, cmd)).toBeUndefined();
  });
  it('crewSteps reads each target from the state BEFORE that command and keeps applyCommands lines', () => {
    const cmds = [{ op: 'ripple_delete', start_ms: 0, end_ms: 1000 }, { op: 'split_clip', at_ms: 3500 }];
    const ctx = { assets: { [ASSET]: { durationMs: 7000 } }, allow: ['ripple_delete', 'split_clip'] as const };
    const full = applyCommands(p, cmds, ctx); if (!full.ok) throw Error(full.error.hint);
    const steps = crewSteps(p, cmds, ctx, full.summary);
    expect(steps.map((s) => s.summary)).toEqual(full.summary);
    expect(steps[0]!.target).toMatchObject({ clipId: 'first', seqStartMs: 0, seqEndMs: 1000 });
    // After the ripple the first clip is 3000 long, so 3500 is inside the second clip.
    expect(steps[1]!.target).toMatchObject({ clipId: 'second', seqStartMs: 3500, lane: 'video' });
    expect(JSON.stringify(p)).toBe(JSON.stringify(project()));
  });
});

describe('POST /editor/crew/jobs', { timeout: 90_000 }, () => {
  it('cut first, then the rest together on the cut result; merged audio -> caption -> motion into one proposal', async () => {
    const c = await setup({ hold: ['audio', 'caption', 'motion'] });
    const r = await c.post(c.body(['motion', 'caption', 'audio', 'cut'])); expect(r.statusCode, r.body).toBe(202);
    expect(r.json<CrewJob>().agents.map((a) => [a.role, a.state, a.activity])).toEqual([['cut', 'waiting', '대기'], ['audio', 'waiting', '컷 기다리는 중'], ['caption', 'waiting', '컷 기다리는 중'], ['motion', 'waiting', '컷 기다리는 중']]);
    // All three provider calls are open at the same time, and only after cut has finished.
    await c.until(() => c.gates.size === 3);
    expect(c.order).toEqual(['start:cut', 'end:cut', expect.stringMatching(/^start:/), expect.stringMatching(/^start:/), expect.stringMatching(/^start:/)]);
    const mid = await c.get(r.json().id);
    expect(mid.status).toBe('running'); expect(mid.proposal).toBeUndefined();
    expect(mid.agents.map((a) => a.state)).toEqual(['done', 'thinking', 'thinking', 'thinking']); expect(mid.agents[0]!.steps).toHaveLength(1);
    for (const role of ['motion', 'audio', 'caption'] as const) c.gates.get(role)!(); // replies arrive in another order than the merge
    const j = await c.end(r.json().id);
    expect(j.status, JSON.stringify(j)).toBe('ready');
    expect(c.peak()).toBe(3); expect(c.run).toHaveBeenCalledTimes(4);
    expect(j.agents.map((a) => [a.role, a.title, a.state])).toEqual([['cut', '컷', 'done'], ['audio', '음성', 'done'], ['caption', '자막', 'done'], ['motion', '모션', 'done']]);
    const p = j.proposal!.project;
    expect(validateEditorProjectShape(p)).toBe(true);
    expect(p.clips[0]).toMatchObject({ id: 'first', inMs: 1500 });
    expect(p.clips[1]!.audio).toEqual({ gainDb: -3 });
    expect(p.captions[0]).toMatchObject({ id: 'capA', startMs: 2300, endMs: 3100 });
    expect(p.graphics!.some((g) => g.text === 'HELLO' && g.clipId === 'first')).toBe(true);
    expect(j.proposal!.summary).toMatch(/^크루 컷 · 음성 · 자막 · 모션: /);
    expect(j.proposal!.details.map((d) => d.split(':')[0])).toEqual(['컷', '음성', '자막', '모션']);
    expect(j.proposal!.engine.split(' + ')).toHaveLength(4);
    // Steps: one per command, the Korean line of applyCommands, target from the state before the command.
    const steps = Object.fromEntries(j.agents.map((a) => [a.role, a.steps]));
    expect(steps.cut).toEqual([{ op: 'trim_clip', summary: expect.stringMatching(/[가-힣]/), target: { clipId: 'first', seqStartMs: 0, seqEndMs: 4000, lane: 'video' } }]);
    expect(steps.audio![0]!.target).toEqual({ clipId: 'second', seqStartMs: 3500, seqEndMs: 5500, lane: 'audio' });
    expect(steps.caption![0]!.target).toEqual({ clipId: 'first', seqStartMs: 700, seqEndMs: 1700, lane: 'caption' });
    expect(steps.motion![0]!.target).toEqual({ clipId: 'first', seqStartMs: 0, seqEndMs: 1000, lane: 'graphic' });
    // Nothing is saved and the flight is free again.
    expect((await c.post(c.body(['audio']))).statusCode).toBe(202);
  });

  it('each role gets only its own evidence; words and stills follow the same rules as a single role job', async () => {
    const c = await setup();
    await c.finish(c.body(['cut', 'audio', 'caption', 'motion'], { shareText: true, shareFrames: true }));
    const by = Object.fromEntries(c.calls.map((x) => [x.role, x]));
    expect(by.caption!.prompt).toContain(CUE);
    expect(by.audio!.prompt).not.toContain(CUE);
    expect(by.audio!.images).toEqual([]); expect(by.caption!.images).toEqual([]);
    expect(by.cut!.images.length).toBeGreaterThan(0); expect(by.motion!.images.length).toBeGreaterThan(0);
    expect(by.audio!.prompt).toContain('integratedLufs'); expect(by.caption!.prompt).not.toContain('integratedLufs');
    for (const x of c.calls) { for (const s of [TITLE, 'SECRET_FILE', ASSET, 'capA', 'gA', c.root]) expect(x.prompt).not.toContain(s); expect(x.prompt).toContain(`You can ONLY use these`); }
    expect(by.audio!.prompt).not.toContain('ripple_delete'); expect(by.cut!.prompt).not.toContain('set_audio');
    // The roles after cut saw the cut result (first clip now starts 500 ms later), not the submitted project.
    expect(by.audio!.prompt).toContain('"endMs":3500');
    const quiet = await setup();
    await quiet.finish(quiet.body(['caption', 'motion', 'cut']));
    for (const x of quiet.calls) { expect(x.prompt).not.toContain(CUE); expect(x.images).toEqual([]); }
  });

  it('a failing role fails alone: the others still merge and the failure is reported', async () => {
    const c = await setup({ replies: { audio: new Error('raw provider text secret@example.com'), motion: { summary: '컷을 지웠습니다', commands: [{ op: 'delete_clips', clip_ids: ['c1'] }] } } });
    const j = await c.finish(c.body(['cut', 'audio', 'caption', 'motion']));
    expect(j.status).toBe('ready');
    expect(j.agents.map((a) => a.state)).toEqual(['done', 'failed', 'done', 'failed']);
    expect(j.agents[1]!.error).toMatch(/[가-힣]/); expect(JSON.stringify(j)).not.toMatch(/example\.com|raw provider/);
    expect(j.agents[3]!.error).toMatch(/op_not_allowed/); expect(j.agents[3]!.steps).toEqual([]);
    expect(j.proposal!.project.clips).toHaveLength(2); expect(j.proposal!.project.clips[1]!.audio).toBeUndefined();
    expect(j.proposal!.project.captions[0]).toMatchObject({ startMs: 2300 });
    expect(j.message).toMatch(/음성, 모션/);
    expect(j.proposal!.details.filter((d) => d.includes('실패'))).toHaveLength(2);
  });
  it('a failed cut does not stop the others (they work on the submitted project); all failed = failed, nothing proposed', async () => {
    const c = await setup({ replies: { cut: { summary: 'x', commands: [{ op: 'trim_clip', clip_id: 'c9', in_ms: 0, out_ms: 10 }] } } });
    const j = await c.finish(c.body(['cut', 'audio']));
    expect(j.status).toBe('ready'); expect(j.agents.map((a) => a.state)).toEqual(['failed', 'done']);
    expect(j.agents[0]!.error).toMatch(/unknown_id/);
    expect(j.proposal!.project.clips[0]!.inMs).toBe(1000);
    const all = await setup({ replies: { audio: new Error('x'), caption: { summary: 1 as unknown as string, commands: [] } } });
    const f = await all.finish(all.body(['audio', 'caption']));
    expect(f.status).toBe('failed'); expect(f.proposal).toBeUndefined(); expect(f.error).toMatch(/[가-힣]/);
  });

  it('uses the saved mapping per role, lets the request override it, and never switches provider', async () => {
    const c = await setup();
    const put = await c.app.inject({ method: 'PUT', url: '/editor/agents/settings', payload: { roles: { audio: { provider: 'gjc-openai-codex', model: 'gpt-6-astra', effort: 'low' }, motion: { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high' } }, showAgentsAtWork: true } });
    expect(put.statusCode, put.body).toBe(200);
    const j = await c.finish(c.body(['audio', 'caption', 'motion'], { overrides: { caption: { provider: 'claude-code', model: 'sonnet' } } }));
    const by = Object.fromEntries(c.calls.map((x) => [x.role, [x.provider, x.model, x.effort]]));
    expect(by).toEqual({ audio: ['gjc-openai-codex', 'gpt-6-astra', 'low'], caption: ['claude-code', 'sonnet', undefined], motion: ['claude-code', 'claude-opus-5-5', 'high'] });
    expect(j.agents.map((a) => [a.role, a.provider, a.model, a.color])).toEqual([['audio', 'gjc-openai-codex', 'gpt-6-astra', '#0FA37F'], ['caption', 'claude-code', 'sonnet', '#D97757'], ['motion', 'claude-code', 'claude-opus-5-5', '#D97757']]);
    // Unmapped role: recommended connection, the provider's own default model (no model sent).
    const d = await setup();
    const k = await d.finish(d.body(['cut']));
    expect([d.calls[0]!.provider, d.calls[0]!.model, d.calls[0]!.effort]).toEqual(['gjc-openai-codex', undefined, undefined]);
    expect(k.agents[0]).toMatchObject({ model: 'gpt-6-sol', color: '#0FA37F' });
  });
  it('an unavailable mapped connection stops the crew before any call, with no fallback', async () => {
    const c = await setup({ providers: [{ id: 'gjc-openai-codex', available: true }, { id: 'claude-code', available: false }] });
    const r = await c.post(c.body(['audio', 'motion'], { overrides: { motion: { provider: 'claude-code' } } }));
    expect(r.statusCode).toBe(409); expect(r.json().error?.message ?? r.body).toMatch(/모션|로그인/);
    expect(c.run).not.toHaveBeenCalled();
    expect((await c.post(c.body(['audio']))).statusCode).toBe(202);
  });

  it('validates the request: consent, roles, overrides, unknown keys', async () => {
    const c = await setup();
    expect((await c.post({ ...c.body(['cut']), consent: false })).statusCode).toBe(409);
    for (const bad of [c.body([]), c.body(['cut', 'cut']), c.body(['shorts' as Role]), c.body(['director' as Role]), { ...c.body(['cut']), extra: 1 }, { ...c.body(['cut']), instruction: ' ' }, { ...c.body(['cut']), project: {} },
      c.body(['cut'], { overrides: { audio: { model: 'x' } } }), c.body(['cut'], { overrides: { cut: { model: 'bad model!' } } }), c.body(['cut'], { overrides: { cut: { provider: 'openai-api' } } }), c.body(['cut'], { overrides: { cut: { effort: 'ultra' } } }), c.body(['cut'], { overrides: { cut: { apiKey: 'x' } } })])
      expect((await c.post(bad)).statusCode, JSON.stringify(bad).slice(0, 200)).toBe(400);
    expect(c.run).not.toHaveBeenCalled();
    expect((await c.app.inject({ method: 'GET', url: '/editor/crew/jobs/nope' })).statusCode).toBe(404);
  });

  it('one flight: a second crew or a director job is refused while a crew runs, and the reverse', async () => {
    const c = await setup({ hold: ['audio'] });
    const r = await c.post(c.body(['audio'])); expect(r.statusCode).toBe(202);
    await c.until(() => c.gates.has('audio'));
    expect((await c.post(c.body(['caption']))).statusCode).toBe(429);
    const director = { project: project(), instruction: 'x', provider: 'gjc-openai-codex', shareFrames: false, shareText: false, consent: true };
    expect((await c.app.inject({ method: 'POST', url: '/editor/director/jobs', payload: director })).statusCode).toBe(429);
    expect((await c.get(r.json().id)).agents[0]).toMatchObject({ state: 'thinking', activity: '편집 구상' });
    c.gates.get('audio')!();
    expect((await c.end(r.json().id)).status).toBe('ready');
    expect(c.run).toHaveBeenCalledTimes(1);
  });

  it('DELETE cancels every running role at once and frees the flight', async () => {
    const c = await setup({ hold: ['audio', 'caption', 'motion'] });
    const r = await c.post(c.body(['audio', 'caption', 'motion']));
    await c.until(() => c.gates.size === 3);
    expect(c.calls.every((x) => !x.signal.aborted)).toBe(true);
    const d = await c.app.inject({ method: 'DELETE', url: `/editor/crew/jobs/${r.json().id}` });
    expect(d.json<CrewJob>()).toMatchObject({ status: 'cancelled' });
    expect(c.calls).toHaveLength(3); expect(c.calls.every((x) => x.signal.aborted)).toBe(true);
    await c.until(() => c.order.filter((x) => x.startsWith('end:')).length === 3);
    const j = await c.get(r.json().id);
    expect(j.status).toBe('cancelled'); expect(j.proposal).toBeUndefined(); expect(j.agents.every((a) => a.state === 'failed' && a.steps.length === 0)).toBe(true);
    await c.until(() => true); await new Promise((res) => setTimeout(res, 30));
    expect((await c.post(c.body(['cut']))).statusCode).toBe(202);
  });

  it('per-role deadline fails only the slow role; the total deadline stops everything', async () => {
    const c = await setup({ hold: ['caption'], services: { crewRoleDeadlineMs: 1500 } });
    const j = await c.finish(c.body(['audio', 'caption']));
    expect(j.status).toBe('ready'); expect(j.agents.map((a) => [a.state, a.activity])).toEqual([['done', '편집 1개'], ['failed', '시간 초과']]);
    expect(c.calls.find((x) => x.role === 'caption')!.signal.aborted).toBe(true);
    const t = await setup({ hold: ['audio', 'motion'], services: { crewDeadlineMs: 250 } });
    const f = await t.finish(t.body(['audio', 'motion']));
    expect(f.status).toBe('failed'); expect(f.message).toMatch(/시간 초과/); expect(f.proposal).toBeUndefined();
    expect(t.calls.every((x) => x.signal.aborted)).toBe(true);
  });

  it('closing the server aborts a running crew', async () => {
    const c = await setup({ hold: ['audio'] });
    await c.post(c.body(['audio'])); await c.until(() => c.gates.has('audio'));
    await c.app.close();
    expect(c.calls[0]!.signal.aborted).toBe(true);
  });
});

it('discovers only the matching project; evidence precedes provider reply, commands only follow validation',async()=>{
 const c=await setup({hold:['audio']});const res=await c.post(c.body(['audio'],{projectId:'fixture'}));expect(res.statusCode).toBe(202);const id=res.json().id;await c.until(()=>c.gates.has('audio'));
 const latest=async(k:string)=>(await c.app.inject({method:'GET',url:'/editor/crew/jobs/latest?projectId='+k})).json().job;
 expect(await latest('unrelated')).toBe(null);const seen=await latest('fixture');expect(seen.id).toBe(id);expect(seen.events.map((e:{kind:string})=>e.kind)).toEqual(['job.start','role.start','evidence.read']);
 c.gates.get('audio')!();const end=await c.end(id);expect(end.events?.find(e=>e.kind==='command.validated')).toMatchObject({role:'audio',op:'set_audio',target:{lane:'audio',control:'audio-gain',seqStartMs:4000,source:{clipId:'second',atMs:0}}});expect(end.events?.at(-1)?.kind).toBe('job.ready');
});
