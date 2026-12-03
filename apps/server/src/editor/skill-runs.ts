/** Skill runs: one recorded run of a skill (skills.ts). Every step is a call into the tool registry, with its arguments
 * summarised, its result summarised, its time and its failure kept. A failed step stops the run but keeps the draft and the
 * finished steps. One run per project at a time; a bounded history lives in memory (runs do not survive a server restart;
 * the drafts they made do). Routes accept the web and the agent identity; the inbound switch (connections.ts) refuses the
 * agent identity on every route when it is off. */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { JsonSchema } from '../../../../contracts/editor-commands.ts';
import { SKILLS, listSkills, skillById, type Result, type SkillContext, type SkillOutcome, type Text } from './skills.ts';
import { ToolError, type EditorTool, type ToolContext } from './tools.ts';

export type RunStatus = 'running' | 'ready' | 'failed' | 'cancelled';
export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';
export interface RunStep { n: number; tool: string; title: Text; args_summary: string; status: StepStatus; summary: Text | null; error?: { code: string; hint: string }; ms: number | null }
export interface RunView { id: string; skill: string; project_id: string; status: RunStatus; started_at: string; ended_at: string | null; steps: RunStep[]; draft_id?: string; result: SkillOutcome | null }
export interface SkillRunnerDeps {
  call: (name: string, args: unknown, ctx?: ToolContext) => Promise<Result>;
  /** Validates run arguments against the skill's schema; throws ToolError(invalid_arguments). */
  check: (schema: JsonSchema, value: unknown) => void;
  /** Throws ToolError(unknown_project) when the id is not a saved project. */
  projectExists: (id: string) => void;
}
export interface SkillRunner {
  list: typeof listSkills;
  start: (skill: unknown, projectId: unknown, args?: unknown) => RunView;
  get: (id: string) => RunView;
  cancel: (id: string) => RunView;
  latest: (projectId: string) => RunView | null;
  /** Resolves when the run has ended (tests, run_skill wait). */
  done: (id: string) => Promise<RunView>;
}
export const MAX_RUNS = 50;
class Cancelled extends Error {}
class StepFailed extends Error {}

/** Short, safe description of a tool call: scalars as they are, lists as counts. */
export function summarizeArgs(args: Result): string {
  return Object.entries(args).map(([k, v]) => {
    if (Array.isArray(v)) return `${k}: ${v.length} item${v.length === 1 ? '' : 's'}`;
    if (v !== null && typeof v === 'object') return `${k}: {${Object.keys(v).join(', ')}}`;
    const s = String(v); return `${k}: ${s.length > 40 ? `${s.slice(0, 37)}...` : s}`;
  }).join(', ').slice(0, 240);
}

export function createSkillRunner(deps: SkillRunnerDeps): SkillRunner {
  interface Run { view: RunView; stop: AbortController; finished: Promise<void> }
  const runs = new Map<string, Run>(), active = new Map<string, string>();
  const copy = (v: RunView): RunView => structuredClone(v);
  const find = (id: string) => { const r = runs.get(id); if (!r) throw new ToolError(404, 'unknown_run', 'id', 'no skill run with this id (runs are kept in memory: the last 50, until the server restarts); start one with run_skill'); return r; };

  async function execute(run: Run, args: Record<string, unknown>) {
    const view = run.view, skill = skillById(view.skill)!, signal = run.stop.signal;
    const step = (n: number) => view.steps[n]!;
    const invoke = async (n: number, a: Result, summarize: ((r: Result) => Text) | undefined, skipOn: readonly string[]) => {
      if (signal.aborted) throw new Cancelled();
      const s = step(n), started = Date.now();
      s.status = 'running'; s.args_summary = summarizeArgs(a);
      try {
        const r = await deps.call(s.tool, a, { signal });
        s.ms = (s.ms ?? 0) + Date.now() - started;
        if (signal.aborted) throw new Cancelled();
        s.status = 'done'; s.summary = summarize ? summarize(r) : { ko: '완료', en: 'done' };
        return r;
      } catch (e) {
        if (e instanceof Cancelled) { s.status = 'skipped'; s.summary = { ko: '취소됨', en: 'cancelled' }; throw e; }
        s.ms = (s.ms ?? 0) + Date.now() - started;
        if (signal.aborted) { s.status = 'skipped'; s.summary = { ko: '취소됨', en: 'cancelled' }; throw new Cancelled(); }
        const f: { code: string; hint: string; message_ko?: unknown } = e instanceof ToolError ? e.failure : { code: 'internal', hint: 'the tool failed unexpectedly; check the server log' };
        if (skipOn.includes(f.code)) { s.status = 'skipped'; s.summary = { ko: `건너뜀: ${typeof f.message_ko === 'string' ? f.message_ko : f.hint}`, en: `skipped: ${f.hint}` }; s.error = { code: f.code, hint: f.hint }; return null; }
        s.status = 'failed'; s.error = { code: f.code, hint: f.hint }; s.summary = { ko: `실패: ${f.hint}`, en: `failed: ${f.hint}` };
        throw new StepFailed();
      }
    };
    const ctx: SkillContext = {
      projectId: view.project_id, args,
      call: async (n, a, summarize) => (await invoke(n, a, summarize, []))!,
      attempt: (n, a, skipOn, summarize) => invoke(n, a, summarize, skipOn),
      skip: (n, why) => { const s = step(n); if (s.status === 'pending') { s.status = 'skipped'; s.summary = why; } },
      draft: (id) => { view.draft_id = id; },
    };
    try {
      view.result = await skill.run(ctx);
      view.status = 'ready';
    } catch (e) {
      const failed = view.steps.find((s) => s.status === 'failed');
      if (e instanceof Cancelled) { view.status = 'cancelled'; view.result = { summary: { ko: `취소했습니다.${view.draft_id ? ' 지금까지의 초안은 남아 있습니다.' : ''}`, en: `Cancelled.${view.draft_id ? ' The draft so far is kept.' : ''}` } }; }
      else {
        view.status = 'failed';
        const hint = failed?.error?.hint ?? 'the skill stopped unexpectedly';
        view.result = { summary: { ko: `${failed ? `${failed.n}단계(${failed.title.ko})에서` : ''} 멈췄습니다: ${hint}${view.draft_id ? ' 완료된 단계와 초안은 남아 있습니다.' : ''}`, en: `Stopped${failed ? ` at step ${failed.n} (${failed.title.en})` : ''}: ${hint}${view.draft_id ? ' The draft and the finished steps are kept.' : ''}` } };
      }
    } finally {
      const end = view.status === 'cancelled' ? { ko: '취소되어 실행하지 않음', en: 'not run: cancelled' } : { ko: '앞 단계가 멈춰 실행하지 않음', en: 'not run: an earlier step stopped the run' };
      for (const s of view.steps) if (s.status === 'pending' || s.status === 'running') { s.status = 'skipped'; s.summary = end; }
      view.ended_at = new Date().toISOString();
      if (active.get(view.project_id) === view.id) active.delete(view.project_id);
    }
  }

  return {
    list: listSkills,
    start: (skillId, projectId, args) => {
      const skill = skillById(skillId);
      if (!skill) throw new ToolError(404, 'unknown_skill', 'skill', `skill must be one of: ${SKILLS.map((s) => s.id).join(', ')}`);
      if (typeof projectId !== 'string' || !projectId || projectId.length > 64) throw new ToolError(400, 'invalid_arguments', 'project_id', 'project_id must be a project id from list_projects');
      const given = args ?? {};
      deps.check(skill.args, given);
      deps.projectExists(projectId);
      const busy = active.get(projectId);
      if (busy) throw new ToolError(409, 'skill_busy', 'project_id', `skill "${runs.get(busy)!.view.skill}" is still running on this project; wait for it (skill_status) or cancel it first`, { run_id: busy });
      const view: RunView = {
        id: randomUUID(), skill: skill.id, project_id: projectId, status: 'running', started_at: new Date().toISOString(), ended_at: null,
        steps: skill.steps.map((s, i) => ({ n: i + 1, tool: s.tool, title: s.title, args_summary: '', status: 'pending', summary: null, ms: null })), result: null,
      };
      const run: Run = { view, stop: new AbortController(), finished: Promise.resolve() };
      runs.set(view.id, run); active.set(projectId, view.id);
      for (const [id, r] of runs) { if (runs.size <= MAX_RUNS) break; if (r.view.status !== 'running') runs.delete(id); }
      // Deferred so the caller gets its id before the first tool starts.
      run.finished = new Promise<void>((ok) => setImmediate(() => { void execute(run, given as Record<string, unknown>).finally(ok); }));
      return copy(view);
    },
    get: (id) => copy(find(id).view),
    cancel: (id) => { const r = find(id); if (r.view.status === 'running') r.stop.abort(); return copy(r.view); },
    latest: (projectId) => { let hit: RunView | null = null; for (const r of runs.values()) if (r.view.project_id === projectId || r.view.draft_id === projectId) hit = r.view; return hit && copy(hit); },
    done: async (id) => { const r = find(id); await r.finished; return copy(r.view); },
  };
}

/** list_skills / run_skill / skill_status: the same runner as the routes, for MCP and CLI agents. */
export function skillTools(runner: () => SkillRunner): EditorTool[] {
  return [{
    name: 'list_skills', title: '스킬 목록', readOnly: true, destructive: false,
    description: 'List the skills: named recipes that run a fixed sequence of these same tools on a NEW draft (auto-edit, silence, captions, loudness, glossary, review, shorts, thumbnails, audio-check). Each has slash names, the tools it calls in order, and an args schema. No skill calls a model, uploads, or changes publishing.',
    inputSchema: { type: 'object', additionalProperties: false, required: [], properties: {} },
    handler: () => ({ skills: runner().list() }),
  }, {
    name: 'run_skill', title: '스킬 실행', readOnly: false, destructive: false,
    description: 'Start a skill on a project and return its run id at once (wait: true waits for the end instead). Editing skills work on a new draft made by create_draft; the project you name is never changed. Poll skill_status until status is ready, failed or cancelled: it lists every step with its tool, result summary and time. One run per project at a time (skill_busy).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['skill', 'project_id'], properties: {
      skill: { enum: SKILLS.map((s) => s.id), description: 'Skill id from list_skills.' },
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects.' },
      args: { type: 'object', description: 'Optional object of skill arguments; checked against the args schema of that skill in list_skills.' },
      wait: { type: 'boolean', description: 'true = return the finished run instead of the id. Default false.' } } },
    handler: async (a) => {
      const started = runner().start(a.skill, a.project_id, a.args);
      if (a.wait === true) return { ...(await runner().done(started.id)) };
      return { run_id: started.id, skill: started.skill, project_id: started.project_id, status: started.status, steps: started.steps.map((s) => s.tool), next: 'skill_status {"run_id": "..."} until status is ready, failed or cancelled' };
    },
  }, {
    name: 'skill_status', title: '스킬 진행 상태', readOnly: true, destructive: false,
    description: 'Read a skill run: status (running, ready, failed, cancelled), every step (tool, arguments summary, status pending|running|done|skipped|failed, result summary in Korean and English, error, ms), the draft it works on (draft_id) and the final result.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['run_id'], properties: { run_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Run id from run_skill.' } } },
    handler: (a) => { try { return { ...runner().get(String(a.run_id)) }; } catch (e) { if (e instanceof ToolError && e.failure.path === 'id') throw new ToolError(e.status, e.failure.code, 'run_id', e.failure.hint); throw e; } },
  }];
}

export function registerSkillRoutes(app: FastifyInstance, runner: SkillRunner): void {
  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, e: unknown) => {
    if (!(e instanceof ToolError)) throw e;
    return reply.code(e.status).send({ error: { ...e.failure, message: e.failure.hint } });
  };
  app.get('/editor/skills', async (_q, r) => r.header('Cache-Control', 'no-store').send({ skills: runner.list() }));
  app.post('/editor/skills/runs', { bodyLimit: 65_536 }, async (q, r) => {
    r.header('Cache-Control', 'no-store');
    const b = q.body;
    try {
      if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new ToolError(400, 'invalid_arguments', '', 'send a JSON object: { skill, project_id, args? }');
      const body = b as Record<string, unknown>;
      for (const k of Object.keys(body)) if (!['skill', 'project_id', 'args'].includes(k)) throw new ToolError(400, 'invalid_arguments', k, `unknown key "${k.slice(0, 40)}"; allowed keys: skill, project_id, args`);
      return r.code(202).send({ id: runner.start(body.skill, body.project_id, body.args).id });
    } catch (e) { return fail(r, e); }
  });
  app.get<{ Querystring: { projectId?: string } }>('/editor/skills/runs/latest', async (q, r) => {
    r.header('Cache-Control', 'no-store');
    return { run: typeof q.query.projectId === 'string' && q.query.projectId ? runner.latest(q.query.projectId) : null };
  });
  app.get<{ Params: { id: string } }>('/editor/skills/runs/:id', async (q, r) => { r.header('Cache-Control', 'no-store'); try { return runner.get(q.params.id); } catch (e) { return fail(r, e); } });
  app.delete<{ Params: { id: string } }>('/editor/skills/runs/:id', async (q, r) => { r.header('Cache-Control', 'no-store'); try { return runner.cancel(q.params.id); } catch (e) { return fail(r, e); } });
}
