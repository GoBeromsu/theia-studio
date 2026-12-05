import { captureCrewSource } from './standalone-plan.ts';
/** Crew: several role agents on one edit, as ONE flight.
 * Cut (when selected) runs first on the submitted project. The other selected roles then run CONCURRENTLY on the
 * cut result, at most three provider processes at a time, each with its own evidence (the same per-role privacy
 * rules as a single role job: runRoleWindows), its own mapped provider/model and its own scratch folder. Translate
 * waits for caption when both are selected, so it translates the corrected lines. A long timeline is processed in
 * windows: one provider call per window, sequentially INSIDE a role, while the roles still run side by side; the
 * job reports planned and finished calls per role. Replies are untrusted: every role's commands pass applyCommands
 * with that role's allow-list, and the results are merged in the fixed order audio -> color -> caption -> motion ->
 * translate. A role that fails is reported and left out; the others still merge.
 * The proposal and its status are local Theia work records, never a write to the editor project. Cancelling aborts every provider call. */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '@studio/engine';
import { applyCommands, type CommandOp } from '../../../../contracts/editor-commands.ts';
import { observedCommands } from './agents-events.ts';
export { stepTarget } from './agents-events.ts';
import { appendReceipt, type JobReceipt } from '../../../../contracts/editor-presence.ts';
import { validateEditorProjectShape, type CaptionLang, type EditorProject } from '../../../../contracts/editor.ts';
import { THEIA_CONTEXT_TOOL_NAMES } from '../theia-agent/tools.ts';
import { PROVIDER_CATALOG, assign, isNativeProvider, parseRoleSetting, providerColor, readAgentSettings, refuseDisconnected, type Assignment, type ProviderRow } from './agent-settings.ts';
import { ROLE_IDS, isRoleId, parseLanguages, planRole, requiresText, role, runRoleWindows, type RoleCalls, type RoleId, type RoleRun } from './agents.ts';
import { LONG_FORM, WINDOW_BUDGET } from './agents-windows.ts';
import { AssistError, type Proposal } from './assist-edits.ts';
import { musicLengths, roleSources, type RoleAnalysis } from './director-evidence.ts';
import type { ClipColor, ClipLoudness, ClipSilence, ClipSpectrum } from './analysis.ts';
import type { Flight } from './director.ts';
import { mediaError } from './media-errors.ts';
import type { openTheiaStore } from '../theia-agent/store.ts';
import type { TheiaScope } from '../theia-agent/host.ts';

/** `roleMs` is the deadline of ONE provider call. A role gets calls x roleMs + slackMs; the crew gets totalMs plus
 * roleMs for every call beyond the first of each role, never more than ceilingMs. */
export const CREW_LIMITS = { parallel: 3, totalMs: 480_000, roleMs: 240_000, slackMs: 120_000, ceilingMs: 45 * 60_000 } as const;
/** The whole-crew deadline for a plan: what the UI may show as the longest possible run. */
export const crewDeadline = (calls: readonly { planned: number }[], baseMs: number = CREW_LIMITS.totalMs, callMs: number = CREW_LIMITS.roleMs) =>
  Math.min(CREW_LIMITS.ceilingMs, baseMs + calls.reduce((n, c) => n + Math.max(0, c.planned - 1), 0) * callMs);
/** Merge order after cut. The domains are disjoint, so the order only fixes ids and the summary. */
const AFTER_CUT: RoleId[] = ['audio', 'color', 'caption', 'motion', 'translate'];
export type Lane = 'video' | 'audio' | 'caption' | 'graphic' | 'music' | 'marker';
export type StepTarget = { clipId?: string; seqStartMs?: number; seqEndMs?: number; lane: Lane };
export type CrewStep = { op: string; summary: string; target?: StepTarget };
/** `partial`: a long-form role whose windows did not all succeed; the windows that did are in the proposal. */
export type AgentState = 'waiting' | 'thinking' | 'acting' | 'done' | 'partial' | 'failed';
/** `calls`: provider calls this agent will make (one per window of a long timeline) and has finished. */
export interface CrewAgent { role: RoleId; title: string; provider: string; model: string; color: string; state: AgentState; activity: string; steps: CrewStep[]; error?: string; calls: { planned: number; done: number }; /** Window numbers left out, with state 'partial'. */ failedWindows?: number[] }
/** `calls` repeats the agents' counts as one list, in agent order, so a client can total the cost. */
export interface CrewJob { id: string; projectId?:string; contextTurns?: 2; maxProviderCalls?: number; providerCalls?: number; source?:ReturnType<typeof captureCrewSource>; events?:JobReceipt[]; status: 'running' | 'ready' | 'failed' | 'cancelled'; message: string; agents: CrewAgent[]; calls: RoleCalls[]; proposal?: Proposal; error?: string }
export interface CrewPlan { total: number; calls: RoleCalls[]; /** Adaptive opt-in only: total counts initial windows; this is the hard transport-attempt limit across all roles and split retries. */ contextTurns?: 2; maxProviderCalls?: number; /** Longest this crew may run before everything is stopped. */ deadlineMinutes: number; limits: { clips: number; minutes: number; windowMinutes: number; captionsPerCall: number; clipsPerCall: number; maxMinutes: number } }

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
type Ctx = { assets: Record<string, { durationMs: number }>; allow: readonly CommandOp[] };
/** One step per applied command. The summary is applyCommands' own Korean line; the target comes from the state
 * before that command (the same batch cut short, so ids match the full run exactly). */
export function crewSteps(project: EditorProject, commands: readonly unknown[], ctx: Ctx, summary: readonly string[]): CrewStep[] {
  const steps:CrewStep[]=[]; observedCommands(project,commands,ctx,(_before,cmd,target,i)=>steps.push({op:String(cmd.op),summary:summary[i]??'',...(target?{target:target as StepTarget}:{})})); return steps;
}

type Body = { nativeOnly?:true; projectId?:string; baseFingerprint?:string; contextTurns?: 1 | 2; project: EditorProject; roles: RoleId[]; instruction: string; shareFrames: boolean; shareText: boolean; overrides: Partial<Record<RoleId, Partial<Assignment>>>; languages?: CaptionLang[] };
const ROLE_NAMES = '컷, 음성, 자막, 모션, 번역, 색';
/** `providers` null = shape check only (before the live connection list is known). `planOnly` = the dry planning route: no consent, no instruction needed. */
function parse(v: unknown, providers: string[] | null, planOnly = false): Body {
  const bad = (m: string) => mediaError(400, 'crew_invalid', m);
  if (!plain(v)) throw bad('편집할 시퀀스와 담당, 지시를 보내 주세요.');
  if (Object.keys(v).some((k) => !['project', 'projectId', 'roles', 'instruction', 'shareFrames', 'shareText', 'consent', 'overrides', 'languages', 'contextTurns', 'baseFingerprint','nativeOnly'].includes(k))) throw bad('지원하지 않는 크루 설정입니다.');
  if (v.nativeOnly!==undefined && v.nativeOnly!==true)throw bad('nativeOnly는 true만 허용합니다.');
  if (v.contextTurns !== undefined && v.contextTurns !== 1 && v.contextTurns !== 2) throw bad('구간별 모델 호출 한도는 1 또는 2를 선택하세요.');
  if (v.baseFingerprint !== undefined && (typeof v.baseFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(v.baseFingerprint))) throw bad('원본 확인값이 올바르지 않습니다.');
  if (!planOnly && v.consent !== true) throw mediaError(409, 'director_consent', '선택한 로컬 모델에 지시와 편집 자료를 보내도록 확인한 경우에만 실행할 수 있습니다.');
  if(v.projectId!==undefined && (typeof v.projectId!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(v.projectId))) throw bad('프로젝트 번호가 올바르지 않습니다.');
  const roles = v.roles;
  if (!Array.isArray(roles) || !roles.length || roles.length > ROLE_IDS.length || !roles.every(isRoleId) || new Set(roles).size !== roles.length) throw bad(`담당은 ${ROLE_NAMES} 가운데 하나 이상을 겹치지 않게 고르세요.`);
  const said = planOnly && v.instruction === undefined ? '-' : v.instruction;
  if (typeof v.shareFrames !== 'boolean' || typeof v.shareText !== 'boolean' || !validateEditorProjectShape(v.project) || typeof said !== 'string' || (!planOnly && !said.trim()) || said.length > 1600)
    throw bad('프로젝트와 공유 범위를 확인하고 편집 지시를 1~1,600자로 입력해 주세요.');
  let languages: CaptionLang[] | undefined;
  if (v.languages !== undefined) {
    if (!roles.includes('translate')) throw bad('번역 언어는 번역 담당을 고른 경우에만 쓸 수 있습니다.');
    const l = parseLanguages(v.languages); if (typeof l === 'string') throw bad(`${l}.`); languages = l;
  }
  if (roles.some((id) => requiresText(id)) && !v.shareText) throw mediaError(409, 'translate_needs_text', '번역 담당은 자막 글자를 봐야 합니다. 자막 글자 공유를 켠 뒤 다시 실행하세요.');
  const overrides: Body['overrides'] = {};
  if (v.overrides !== undefined && !planOnly) {
    if (!plain(v.overrides) || !Object.keys(v.overrides).every((k) => isRoleId(k) && roles.includes(k))) throw bad('모델 바꾸기는 이번에 고른 담당에만 쓸 수 있습니다.');
    for (const [k, o] of Object.entries(v.overrides)) { const r = parseRoleSetting(o, providers ?? (plain(o) && typeof o.provider === 'string' && o.provider.length <= 64 ? [o.provider] : []), false); if (typeof r === 'string') throw bad(`${role(k as RoleId).title}: ${r}.`); overrides[k as RoleId] = r; }
  }
  return { ...(v.nativeOnly===true?{nativeOnly:true}:{}), ...(typeof v.projectId==='string'?{projectId:v.projectId}:{}), ...(v.contextTurns !== undefined ? {contextTurns:v.contextTurns} : {}), ...(typeof v.baseFingerprint==='string'?{baseFingerprint:v.baseFingerprint}:{}), project: v.project, roles: ROLE_IDS.filter((r) => roles.includes(r)), instruction: said.trim(), shareFrames: v.shareFrames, shareText: v.shareText, overrides, ...(languages ? { languages } : {}) };
}
const publicFail = (e: unknown) => e instanceof HttpError || e instanceof AssistError || (e instanceof Error && ['DirectorProviderError', 'DirectorPlanError'].includes(e.name)) ? e.message : '편집을 마치지 못했습니다. 모델 연결과 원본 영상을 확인한 뒤 다시 실행해 주세요. 다른 제공자로 자동 전환하지 않았습니다.';

type CrewStore = ReturnType<typeof openTheiaStore>;
export interface CrewOptions {
  flight: Flight;
  /** Local trust boundary: a single store owned/closed by the parent editor instance. */
  store?: () => CrewStore;
  latestRole?: (projectId:string)=>{created:number;value:CrewJob}|undefined;
  available: () => Promise<{ providers: ProviderRow[]; recommended: string | null }>;
  run: RoleRun;
  analysis: {
    loudness: (root: string, project: EditorProject, signal?: AbortSignal) => Promise<ClipLoudness[]>; silence: (root: string, project: EditorProject, opts?: { minMs?: number; thresholdDb?: number }, signal?: AbortSignal) => Promise<ClipSilence[]>;
    spectrum?: (root: string, project: EditorProject, signal?: AbortSignal) => Promise<ClipSpectrum[]>; color?: (root: string, project: EditorProject, signal?: AbortSignal) => Promise<ClipColor[]>;
  };
  deadlineMs?: number; roleDeadlineMs?: number;
}
type Entry = { value: CrewJob; abort: AbortController; done?: Promise<void>; created: number };
type Done = { role: RoleId; said: string; batches: { commands: unknown[]; lines: string[] }[]; ctx: Ctx; engine: string; lines: string[]; notes: string[] };
/** Planned provider calls per role for this request, from the project alone. */
export function crewPlan(body: { project: EditorProject; roles: RoleId[]; shareText: boolean; languages?: CaptionLang[]; contextTurns?: 1 | 2 }): CrewPlan {
  const calls = body.roles.map((id) => ({ role: id, planned: planRole(id, body.project, { shareText: body.shareText, languages: body.languages }).length, done: 0 }));
  const total = calls.reduce((n, c) => n + c.planned, 0);
  return { total, calls, ...(body.contextTurns === 2 ? { contextTurns: 2, maxProviderCalls: total * 2 } : {}), deadlineMinutes: Math.ceil(crewDeadline(calls) / 60_000), limits: { clips: LONG_FORM.clips, minutes: LONG_FORM.minutes, windowMinutes: WINDOW_BUDGET.maxMs / 60_000, captionsPerCall: WINDOW_BUDGET.captionsPerCall, clipsPerCall: WINDOW_BUDGET.clipsPerCall, maxMinutes: CREW_LIMITS.ceilingMs / 60_000 } };
}

export function registerCrew(app: FastifyInstance, root: string, o: CrewOptions) {
  const jobs = new Map<string, Entry>();
  const missing = () => mediaError(404, 'crew_job_missing', '이 크루 작업을 찾을 수 없습니다.');
  const ledgerUnavailable = () => mediaError(503, 'theia_store_unavailable', 'Theia의 로컬 작업 기록을 읽거나 쓸 수 없습니다. 저장 공간과 접근 권한을 확인하세요.');
  const fromLedger = <T>(f: () => T): T => { try { return f(); } catch { throw ledgerUnavailable(); } };
  // Historical status and cancellation must never deserialize a proposal. The fingerprint-bound
  // POST /editor/agent/runs/:id/review is the sole recovery path for a stored result.
  function recoveredStatus(row: ReturnType<CrewStore['list']>[number]): CrewJob {
    const status = row.state === 'interrupted' ? 'cancelled' : row.state;
    const message = row.state === 'interrupted' ? '서버가 중단되어 크루 작업을 멈췄습니다. 모델은 다시 호출하지 않았습니다.'
      : status === 'ready' ? '저장된 크루 작업이 완료됐습니다. 편집안은 작업 기록에서 원본을 확인한 뒤 검토하세요.'
      : status === 'failed' ? '크루 작업이 실패했습니다. 원본은 바뀌지 않았습니다.' : status === 'running' ? '크루가 작업 중입니다.' : '크루 작업이 취소됐습니다.';
    return {id:row.id,projectId:row.projectId,status,message,agents:[],calls:[]};
  }
  function lookup(id: string, projectId?: string): CrewJob {
    if (projectId !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId)) throw missing();
    const job = jobs.get(id)?.value;
    if (job) { if (projectId !== undefined && job.projectId !== projectId) throw missing(); return job; }
    const row = fromLedger(() => o.store?.().metadata(id,'crew',projectId));
    if (!row || row.kind !== 'crew' || (projectId !== undefined && row.projectId !== projectId)) throw missing();
    return recoveredStatus(row);
  }
  const clean = () => { for (const [id, e] of jobs) if (e.value.status !== 'running' && (Date.now() - e.created > 3600_000 || jobs.size >= 16)) jobs.delete(id); };
  const analysis: RoleAnalysis = {
    loudness: (p, s) => o.analysis.loudness(root, p, s), silence: (p, s) => o.analysis.silence(root, p, undefined, s),
    ...(o.analysis.spectrum ? { spectrum: (p, s) => o.analysis.spectrum!(root, p, s) } : {}), ...(o.analysis.color ? { color: (p, s) => o.analysis.color!(root, p, s) } : {}),
  };
  // Dry run: how many provider calls each role would make. No consent, no provider, no flight, no media read beyond the scope check.
  app.post('/editor/crew/plan', { bodyLimit: 1_048_576 }, async (q, r) => {
    const body = parse(q.body, null, true); roleSources(root, body.project);
    return r.header('Cache-Control', 'no-store').send(crewPlan(body));
  });

  app.get<{Querystring:{projectId?:string}}>('/editor/crew/jobs/latest',async(q,r)=>{const id=q.query.projectId;
    if(!id || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw mediaError(400,'crew_project_missing','프로젝트 번호가 필요합니다.');
    const entry=[...jobs.values()].reverse().find(e=>e.value.projectId===id && (e.value.status==='running'||Date.now()-e.created<3600_000));
    const candidate=o.latestRole?.(id), other=candidate?.value.projectId === id ? candidate : undefined;
    let last=other&&(!entry||other.created>entry.created)?other:entry;
    if (!last || last.value.status !== 'running') {
      // Metadata-only query, filtered by project AND kind before LIMIT. Never load a stored payload for polling.
      const row = fromLedger(() => o.store?.().list(id, 1, 'crew')[0]);
      if (row?.kind === 'crew' && row.projectId === id && (!last || (row.id !== last.value.id && row.createdAt > last.created))) last = {created:row.createdAt,value:recoveredStatus(row)};
    }
    const job=last?.value;
    // Observation only: do not download an entire proposed project on every discovery tick.
    return r.header('Cache-Control','no-store').send({job:job?{id:job.id,projectId:id,status:job.status,message:job.message,error:job.error,events:job.events,agents:job.agents.map(a=>({...a,steps:[]})),calls:job.calls}:null});
  });
  app.get<{ Params: { id: string }; Querystring: { projectId?: string } }>('/editor/crew/jobs/:id', async (q, r) => r.header('Cache-Control', 'no-store').send(lookup(q.params.id,q.query.projectId)));
  app.delete<{ Params: { id: string }; Querystring: { projectId?: string } }>('/editor/crew/jobs/:id', async (q, r) => {
    const job=lookup(q.params.id,q.query.projectId), e=jobs.get(q.params.id);
    if (job.status === 'running') {
      if (!e) throw mediaError(409, 'crew_job_other_instance', '이 크루 작업은 다른 편집기에서 실행 중입니다. 시작한 편집기에서 중단하세요.');
      e.abort.abort(); stopAll(job, 'cancelled', '크루 편집을 중단했습니다. 원본은 바뀌지 않았습니다.', '취소됨');
    }
    return r.header('Cache-Control', 'no-store').send(job);
  });
  function stopAll(job: CrewJob, status: 'cancelled' | 'failed', message: string, activity: string, error?: string) {
    appendReceipt(job.events??=[],{kind:status==='cancelled'?'job.cancelled':'job.failed',label:message});
    job.status = status; job.message = message; if (error) job.error = error; delete job.proposal;
    for (const a of job.agents) if (a.state !== 'done' && a.state !== 'failed' && a.state !== 'partial') { a.state = 'failed'; a.activity = activity; a.error = message; }
  }

  app.post('/editor/crew/jobs', { bodyLimit: 1_048_576 }, async (q, r) => {
    // Body shape first (overrides are checked against the live connection list after the reservation).
    const early = parse(q.body, null); roleSources(root, early.project); clean();
    // No async gap before the reservation: a crew and a director job can never both dispatch model calls.
    if (o.flight.closing || o.flight.current) throw mediaError(429, 'director_busy', '이미 자동 편집이 진행 중입니다. 끝나거나 취소가 처리된 뒤 다시 실행하세요.');
    const id = randomUUID();
    const e: Entry = { value: { id, status: 'running', message: '담당별 모델 연결을 확인합니다.', agents: [], calls: [] }, abort: new AbortController(), created: Date.now() };
    o.flight.current = e;
    let body: Body; const plan = new Map<RoleId, Assignment>();
    try {
      const status = await o.available();
      body = parse(q.body, status.providers.map((p) => p.id));
      const settings = await readAgentSettings(root);
      for (const id of body.roles) {
        // Request override, then the saved mapping, then the recommended connection. A role never falls to another one later.
        const a = assign(settings, id, status.recommended, body.overrides[id]);
        if (body.nativeOnly && (!a || !isNativeProvider(a.provider)))throw mediaError(409,'director_unavailable','이 크루는 로컬 모델만 사용합니다. 기존 담당 배정을 바꿔 주세요.');
        refuseDisconnected(settings, a?.provider, role(id).title); // switched off by the owner: no run, no other connection instead
        const p = status.providers.find((x) => x.id === a?.provider);
        if (!a || !p?.available) throw mediaError(409, 'director_unavailable', `${role(id).title} 담당의 모델 연결을 사용할 수 없습니다. ${p?.detail || '에이전트 설정에서 연결을 확인하세요.'}`);
        plan.set(id, !a.model && p.defaultModel ? {...a,model:p.defaultModel} : a);
      }
    } catch (err) { o.flight.current = null; throw err; }
    const job = e.value, signal = e.abort.signal;
    job.agents = body.roles.map((id) => { const a = plan.get(id)!; return { role: id, title: role(id).title, provider: a.provider, model: a.model ?? PROVIDER_CATALOG[a.provider]?.defaultModel ?? '', color: providerColor(a.provider), state: 'waiting', activity: id !== 'cut' && body.roles.includes('cut') ? '컷 기다리는 중' : '대기', steps: [], calls: { planned: 0, done: 0 } }; });
    const planned = crewPlan(body);
    if (planned.maxProviderCalls !== undefined) { job.contextTurns = 2; job.maxProviderCalls = planned.maxProviderCalls; job.providerCalls = 0; }
    for (const c of planned.calls) job.agents.find((a) => a.role === c.role)!.calls.planned = c.planned;
    const sync = () => { job.calls = job.agents.map((a) => ({ role: a.role, ...a.calls })); }; sync();
    job.message = '크루가 편집을 시작합니다.';
    job.projectId=body.projectId; job.source=captureCrewSource(root,body.projectId,body.project); job.events=[]; appendReceipt(job.events,{kind:'job.start',label:'크루 작업 시작'});
    // A failed journal preflight must never leave a reserved flight or start a model call.
    let ledger: CrewStore | undefined, journalFailed = false;
    try {
      if (e.abort.signal.aborted || o.flight.closing) throw mediaError(499, 'director_cancelled', '편집을 시작하기 전에 취소했습니다.');
      ledger = fromLedger(() => { const store = o.store?.(); store?.begin({id,kind:'crew',projectId:body.projectId,...(body.baseFingerprint?{baseFingerprint:body.baseFingerprint}:{}),...(job.source?{expectedRevision:job.source.revision}:{})}); return store; });
    } catch (err) { if (o.flight.current === e) o.flight.current = null; throw err; }
    jobs.set(id, e);
    const first = structuredClone(job);
    const agentOf = (id: RoleId) => job.agents.find((a) => a.role === id)!;
    const live = () => job.status === 'running' && !signal.aborted;

    const knownTools = new Set<string>([...THEIA_CONTEXT_TOOL_NAMES,'trusted_read','read_edit_evidence','submit_proposal']);
    const observe: NonNullable<TheiaScope['onEvent']> = (event) => {
      if (!ledger || !live() || !['provider.call','model.turn','tool.start','tool.end','runtime.completed'].includes(event.type)) return;
      // Names and counters only. Arguments, results, instructions, model strings and proof fingerprints stay out.
      if ((event.type === 'tool.start' || event.type === 'tool.end') && !knownTools.has(event.name ?? '')) return;
      try { ledger.event(id,{type:event.type, ...(event.name && (knownTools.has(event.name) || event.type==='runtime.completed' && ['pi','senpi'].includes(event.name))?{name:event.name}:{}), ...(Number.isSafeInteger(event.turn) && event.turn! > 0 && event.turn! <= 8 ? {count:event.turn}:{}), ...(typeof event.ok === 'boolean'?{ok:event.ok}:{})}); }
      catch { journalFailed = true; e.abort.abort(); throw ledgerUnavailable(); }
    };
    // Called by the model transport immediately before egress. Reserve in one synchronous section, even across parallel roles.
    const charge = () => {
      signal.throwIfAborted();
      if (job.maxProviderCalls !== undefined) {
        if ((job.providerCalls ?? 0) >= job.maxProviderCalls) throw new AssistError('승인한 모델 호출 한도에 도달했습니다. 추가 호출은 하지 않았습니다.', 'theia_context_budget');
        job.providerCalls = (job.providerCalls ?? 0) + 1;
      }
    };
    /** One role: own scratch folder and role/window evidence. Each reply is validated against `project`. */
    async function call(id: RoleId, project: EditorProject): Promise<Done | null> {
      const agent = agentOf(id), a = plan.get(id)!;
      const own = new AbortController(); let late = false;
      const stop = () => own.abort(); signal.addEventListener('abort', stop, { once: true });
      // Safety net over the per-call deadlines: calls x per-call + slack, re-armed when a retry adds calls.
      const callMs = o.roleDeadlineMs ?? CREW_LIMITS.roleMs, began = Date.now(); let timer: NodeJS.Timeout | undefined;
      const arm = (planned: number) => { clearTimeout(timer); timer = setTimeout(() => { late = true; own.abort(); }, Math.max(0, began + Math.max(1, planned) * callMs + CREW_LIMITS.slackMs - Date.now())); timer.unref(); };
      arm(planRole(id, project, { shareText: body.shareText, languages: body.languages }).length);
      let dir: string | undefined;
      try {
        own.signal.throwIfAborted();
        if (live()) { agent.state = 'thinking'; agent.activity = '자료 준비'; }
        dir = await mkdtemp(join(tmpdir(), `cutroom-crew-${id}-`));
        const out = await runRoleWindows({
          role: id, dir, signal: own.signal, analysis, sources: roleSources(root, project), music: musicLengths(root, project), languages: body.languages,
          brief: { project, instruction: body.instruction, provider: a.provider, shareFrames: body.shareFrames, shareText: body.shareText, consent: true },
          run: (req) => o.run({ ...req, ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}),
            theia: {...req.theia, projectId:body.projectId, ...(req.theia?.evidence?{evidence:{...req.theia.evidence,role:req.theia.evidence.role??req.theia.role,projectId:body.projectId}}:{}), contextTurns:body.contextTurns??1, beforeProviderCall:charge, onEvent:observe} }),
          stage: (s) => { if (live()) agent.activity = s === 'analyzing' ? '자료 준비' : agent.calls.planned > 1 ? `편집 구상 ${Math.min(agent.calls.planned, agent.calls.done + 1)}/${agent.calls.planned}` : '편집 구상'; },
          // The plan is recomputed on the project this role actually runs on (the cut result may need fewer windows).
          calls: (c) => { arm(c.planned); if (live()) { agent.calls = { ...c }; sync(); rearm(); } },
          event: receipt=>{if(live())appendReceipt(job.events!,receipt);}, callMs, gate,
        });
        own.signal.throwIfAborted();
        if (!live()) return null;
        agent.state = 'acting'; agent.activity = '편집 적용';
        const steps: CrewStep[] = []; let at = project; const count = out.batches.reduce((n, b) => n + b.commands.length, 0);
        for (const b of out.batches) {
          steps.push(...crewSteps(at, b.commands, out.ctx, b.lines));
          const r = applyCommands(at, b.commands, out.ctx); if (r.ok) at = r.project;
        }
        agent.steps = steps;
        if (out.failed.length) {
          // Some windows are missing: keep what applied, and say which windows did not.
          const windows = [...new Set(out.failed.map((f) => f.index))].sort((x, y) => x - y);
          agent.state = 'partial'; agent.failedWindows = windows;
          agent.activity = `편집 ${count}개 · 구간 ${windows.join(', ')} 실패`;
          agent.error = `구간 ${windows.join(', ')}/${out.failed[0]!.of}을 마치지 못해 그 부분은 빠졌습니다. ${out.failed[0]!.reason}`.slice(0, 400);
        } else { agent.state = 'done'; agent.activity = count ? `편집 ${count}개` : '변경 없음'; }
        appendReceipt(job.events!,{kind:out.failed.length?'role.partial':'role.done',role:id,label:agent.activity});
        return { role: id, said: out.said, batches: out.batches, ctx: out.ctx, engine: out.engine, lines: out.batches.flatMap((b) => b.lines), notes: out.notes };
      } catch (err) {
        if (err instanceof AssistError && err.code === 'call_timeout') late = true;
        if (live()) { agent.state = 'failed'; agent.activity = late ? '시간 초과' : '실패'; agent.steps = []; agent.error = late ? '이 담당이 제한 시간 안에 응답하지 않아 호출을 중지했습니다. 더 짧은 영상이나 지시로 다시 실행해 주세요.' : publicFail(err); }
        if(live())appendReceipt(job.events!,{kind:'role.failed',role:id,label:agent.activity});
        return null;
      } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {}); }
    }

    // At most CREW_LIMITS.parallel provider PROCESSES at once, counted over every role and every window.
    let running = 0; const waiting: (() => void)[] = [];
    const gate = async <T>(work: () => Promise<T>): Promise<T> => {
      if (running >= CREW_LIMITS.parallel) await new Promise<void>((go) => waiting.push(go)); else running++;
      try { return await work(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
    };
    const started = Date.now(); let total: NodeJS.Timeout | undefined, rearm = () => {};
    /** A role's batches on top of what the earlier roles produced. Null when they no longer fit. */
    const merge = (onto: EditorProject, d: Done): EditorProject | null => {
      let p = onto;
      for (const b of d.batches) { const r = applyCommands(p, b.commands, d.ctx); if (!r.ok || !validateEditorProjectShape(r.project)) return null; p = r.project; }
      return p;
    };
    e.done = (async () => {
      let late = false;
      // Translate waits for caption when both are selected.
      const phases: RoleId[][] = [body.roles.filter((id) => id === 'cut'), AFTER_CUT.filter((id) => body.roles.includes(id) && !(id === 'translate' && body.roles.includes('caption'))), body.roles.includes('caption') && body.roles.includes('translate') ? ['translate'] : []];
      rearm = () => { clearTimeout(total); total = setTimeout(() => { late = true; e.abort.abort(); }, Math.max(0, started + crewDeadline(job.agents.map((a) => a.calls), o.deadlineMs ?? CREW_LIMITS.totalMs, o.roleDeadlineMs ?? CREW_LIMITS.roleMs) - Date.now())); total.unref(); };
      rearm();
      try {
        let current = body.project; const done: Done[] = [];
        if (body.roles.includes('cut')) {
          job.message = '컷 담당이 먼저 편집합니다.';
          const cut = await call('cut', current);
          if (cut) { const p = merge(current, cut); if (p) { current = p; done.push(cut); } }
        }
        for (const rest of phases.slice(1)) {
          if (!rest.length || !live()) continue;
          job.message = rest.length > 1 ? `담당 ${rest.length}명이 동시에 편집합니다.` : `${role(rest[0]!).title} 담당이 편집합니다.`;
          for (const id of rest) agentOf(id).activity = '대기';
          // At most CREW_LIMITS.parallel provider processes at once.
          const out = new Map<RoleId, Done | null>(); let next = 0; const base = current;
          await Promise.all(Array.from({ length: Math.min(CREW_LIMITS.parallel, rest.length) }, async () => { while (next < rest.length) { const id = rest[next++]!; out.set(id, await call(id, base)); } }));
          // Fixed merge order, whatever order the replies arrived in.
          for (const id of rest) {
            const d = out.get(id); if (!d || !live()) continue;
            const p = merge(current, d);
            if (p) { current = p; done.push(d); }
            else { appendReceipt(job.events!,{kind:'role.failed',role:id,label:'편집 병합 실패'}); const a = agentOf(id); a.state = 'failed'; a.activity = '실패'; a.steps = []; a.error = '다른 담당의 편집과 합칠 수 없어 이 담당의 편집을 뺐습니다. 이 담당만 다시 실행해 주세요.'; }
          }
        }
        if (!live()) return;
        const failed = job.agents.filter((a) => a.state === 'failed');
        if (!done.length) { appendReceipt(job.events!,{kind:'job.failed',label:'검증된 편집안 없음'}); job.status = 'failed'; job.message = '크루 편집을 완료하지 못했습니다.'; job.error = failed[0]?.error ?? publicFail(null); return; }
        const title = (id: RoleId) => role(id).title;
        const changed = JSON.stringify(current) !== JSON.stringify(body.project);
        job.proposal = {
          project: current,
          summary: `크루 ${done.map((d) => title(d.role)).join(' · ')}: ${done.map((d) => d.said).filter(Boolean).join(' ') || (changed ? '편집을 적용했습니다' : '변경 없음')}`.slice(0, 600),
          details: [...(changed ? done.flatMap((d) => d.lines.map((l) => `${title(d.role)}: ${l}`)) : ['변경 없음: 담당들이 바꿀 것을 찾지 못했습니다']), ...done.flatMap((d) => d.notes.map((l) => `${title(d.role)}: ${l}`)), ...failed.map((a) => `${a.title}: 실패 · ${a.error}`)],
          engine: done.map((d) => `${d.engine} · ${title(d.role)}`).join(' + '),
        };
        job.status = 'ready';
        const partial = job.agents.filter((a) => a.state === 'partial');
        appendReceipt(job.events!,{kind:failed.length||partial.length?'job.partial':'job.ready',label:failed.length||partial.length?'일부 결과만 준비됨':'편집안 준비 완료'});
        job.message = ['크루 편집본이 준비됐습니다.', ...(failed.length ? [`${failed.map((a) => a.title).join(', ')} 담당은 실패해 빠졌습니다.`] : []), ...(partial.length ? [`${partial.map((a) => a.title).join(', ')} 담당은 일부 구간만 담았습니다.`] : [])].join(' ');
      } catch (err) {
        if (live()) stopAll(job, 'failed', '크루 편집을 완료하지 못했습니다.', '실패', publicFail(err));
      } finally {
        clearTimeout(total);
        if (job.status === 'running') {
          if (late) stopAll(job, 'failed', '크루 편집 시간 초과', '시간 초과', '제한 시간 안에 끝나지 않아 모든 모델 호출을 중지했습니다. 담당을 줄이거나 더 짧은 영상으로 다시 실행해 주세요.');
          else stopAll(job, 'cancelled', '크루 편집을 취소했습니다. 원본은 바뀌지 않았습니다.', '취소됨');
        }
        if (journalFailed) stopAll(job,'failed','작업 기록을 저장하지 못해 크루를 멈췄습니다. 원본은 그대로입니다.','저장 실패');
        if (ledger) {
          try {
            // The separate bounded local snapshot is the validated result only. The journal never receives the request.
            const {contextTurns:_t,maxProviderCalls:_m,providerCalls:_n,...snapshot}=job;
            if (job.status === 'running') throw ledgerUnavailable(); // a live job is not a terminal receipt
            ledger.finish(job.id,{state:job.status,...(job.status === 'ready' ? {snapshot} : {})});
          } catch {
            stopAll(job,'failed','작업 결과를 저장하지 못했습니다. 원본은 그대로입니다.','저장 실패');
            try { ledger.finish(job.id,{state:'failed'}); } catch { /* disk unavailable; next boot detects the interruption */ }
          }
        }
        if (o.flight.current === e) o.flight.current = null;
      }
    })();
    return r.code(202).header('Cache-Control', 'no-store').send(first);
  });
}
