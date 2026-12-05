import { appendReceipt, type JobReceipt } from '../../../../contracts/editor-presence.ts';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '@studio/engine';
import { validateEditorProjectShape, type EditorProject } from '../../../../contracts/editor.ts';
import type { ClipColor, ClipLoudness, ClipSilence, ClipSpectrum } from './analysis.ts';
import type { CaptionLang } from '../../../../contracts/editor.ts';
import { assign, providerColor, isNativeProvider, isEffort, isModelId, parseAgentSettings, readAgentSettings, refuseDisconnected, settingsView, settingsForSave, updateAgentSettings, type AgentEffort, type SettingRole, type ProviderRow } from './agent-settings.ts';
import { registerConnections } from './connections.ts';
import { isRoleId, parseLanguages, planRole, role as roleSpec, requiresText, roleList, runRole, type RoleCalls, type RoleId } from './agents.ts';
import { registerCrew, type CrewJob } from './crew.ts';
import { AssistError, type Proposal } from './assist-edits.ts';
import { directorEvidence, directorSources, musicLengths, roleSources, type DirectorBrief } from './director-evidence.ts';
import { applyDirectorPlan, directorPlanSchema } from './director-plan.ts';
import { mediaError } from './media-errors.ts';
import { isBaseFingerprint, journalFailure, registerTheiaLedger } from '../theia-agent/ledger.ts';
import type { TheiaRequest } from '../theia-agent/host.ts';
import type { TheiaReadRegistry } from '../theia-agent/tools.ts';
import { getTheiaRuntime } from '../theia-agent/runtime.mjs';

type Stage='queued'|'analyzing'|'planning'|'ready'|'failed'|'cancelled';
/** `calls` is present on role jobs only: provider calls planned (one per window of a long timeline) and finished. */
export interface DirectorJob {id:string;projectId?:string;events?:JobReceipt[];status:Stage;message:string;proposal?:Proposal;error?:string;calls?:RoleCalls;
  /** Role jobs only: window numbers that were left out of a long-form result. The proposal holds the windows that worked. */
  partial?:{failedWindows:number[];of:number;reason:string}}
type Entry={ownerProjectId?:string;trace?:{role:RoleId;projectId?:string;events:JobReceipt[];provider:string;model:string};value:DirectorJob;created:number;abort:AbortController;done?:Promise<void>;timeout:boolean};
const active=(s:Stage)=>s==='queued'||s==='analyzing'||s==='planning';
const publicFail=(e:unknown)=>e instanceof HttpError || e instanceof AssistError || (e instanceof Error && ['DirectorProviderError','DirectorPlanError'].includes(e.name)) ? e.message : '편집을 마치지 못했습니다. 모델 연결과 원본 영상을 확인한 뒤 다시 실행해 주세요. 다른 제공자로 자동 전환하지 않았습니다.';
type Brief=Omit<DirectorBrief,'provider'>&{projectId?:string;provider?:string;nativeOnly?:true;role?:RoleId;model?:string;effort?:AgentEffort;languages?:CaptionLang[];contextTurns?:1|2;baseFingerprint?:string};
const requireNative=(required:boolean|undefined,id:string|undefined)=>{if(required && (!id||!isNativeProvider(id)))throw mediaError(409,'director_unavailable','이 작업은 직접 연결한 로컬 모델만 사용합니다. 설정의 기존 배정을 바꿔 주세요.');};
function parse(v:unknown):Brief {
  if(!v||typeof v!=='object'||Array.isArray(v))throw mediaError(400,'director_invalid','편집할 시퀀스와 지시를 보내 주세요.');
  let b=v as Record<string,unknown>;
  if(Object.keys(b).some(k=>!['project','projectId','instruction','provider','shareFrames','shareText','consent','role','model','effort','languages','contextTurns','baseFingerprint','nativeOnly'].includes(k)))throw mediaError(400,'director_invalid','지원하지 않는 자동 편집 설정입니다.');
  if(b.nativeOnly!==undefined && b.nativeOnly!==true)throw mediaError(400,'director_invalid','nativeOnly는 true만 허용합니다.');
  if(b.contextTurns!==undefined&&b.contextTurns!==1&&b.contextTurns!==2)throw mediaError(400,'director_invalid','편집 구간의 호출 한도는 1 또는 2입니다.');
  if(b.baseFingerprint!==undefined&&!isBaseFingerprint(b.baseFingerprint))throw mediaError(400,'director_invalid','원본 확인값이 올바르지 않습니다.');
  if(b.projectId!==undefined&&(typeof b.projectId!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(b.projectId)))throw mediaError(400,'director_invalid','프로젝트 번호가 올바르지 않습니다.');
  if(b.role!==undefined&&!isRoleId(b.role))throw mediaError(400,'director_invalid','지원하지 않는 담당 에이전트입니다. 컷, 음성, 자막, 모션, 번역, 색 가운데 고르세요.');
  if(b.consent!==true)throw mediaError(409,'director_consent','선택한 로컬 모델에 지시와 편집 자료를 보내도록 확인한 경우에만 실행할 수 있습니다.');
  // provider/model/effort are optional overrides of the saved agent mapping (agent-settings.json).
  if((b.model!==undefined&&!isModelId(b.model,typeof b.provider==='string'?b.provider:undefined))||(b.effort!==undefined&&!isEffort(b.effort)))throw mediaError(400,'director_invalid','허용된 모델 ID와 추론 옵션인지 확인하세요. 로컬 연결은 서버에 지정한 모델만 사용합니다.');
  if((b.provider!==undefined&&(typeof b.provider!=='string'||!b.provider||b.provider.length>64))||typeof b.shareFrames!=='boolean'||typeof b.shareText!=='boolean'||!validateEditorProjectShape(b.project)||typeof b.instruction!=='string'||!b.instruction.trim()||b.instruction.length>1600)
    throw mediaError(400,'director_invalid','프로젝트와 모델 연결, 공유 범위를 확인하고 편집 지시를 1~1,600자로 입력해 주세요.');
  if(b.languages!==undefined){
    if(b.role!=='translate')throw mediaError(400,'director_invalid','번역 언어는 번역 담당에만 쓸 수 있습니다.');
    const l=parseLanguages(b.languages);if(typeof l==='string')throw mediaError(400,'director_invalid',`${l}.`);
    b={...b,languages:l};
  }
  if(b.role&&requiresText(b.role as RoleId)&&b.shareText!==true)throw mediaError(409,'translate_needs_text','번역 담당은 자막 글자를 봐야 합니다. 자막 글자 공유를 켠 뒤 다시 실행하세요.');
  return {...b,instruction:(b.instruction as string).trim()} as Brief;
}
/** Single-flight slot shared by director jobs and crews: at most one model job runs at a time. */
export type Flight={current:{abort:AbortController;done?:Promise<void>}|null;closing:boolean};
/** A single mapped provider call for another module's role. `images(dir)` may write JPEG stills into the scratch folder and return their paths. */
export type MappedRun=(req:{role:SettingRole;prompt:string;schema:Record<string,unknown>;consent:true;theia?:{projectId?:string;shareText?:boolean;onEvent?:(e:import('../theia-agent/host.ts').TheiaEvent)=>void};images?:(dir:string,signal:AbortSignal)=>Promise<string[]>;signal?:AbortSignal;nativeOnly?:true;override?:{provider?:string;model?:string;effort?:AgentEffort}})=>Promise<{plan:unknown;engine:string;provider:string;model?:string}>;
/** Connection check for a role with NO provider call and no flight: throws 409 director_unavailable when the assigned connection cannot run. */
export type MappedReady=(role:SettingRole,override?:{provider?:string;model?:string;effort?:AgentEffort},nativeOnly?:true)=>Promise<void>;
export type DirectorProviderRow = ProviderRow;
export interface DirectorServices {
  providers:()=>Promise<{providers:DirectorProviderRow[];recommended:string|null}>;
  /** model/effort are present only when a request or the saved mapping names them; absent = the provider's own default. */
  run:(request:TheiaRequest)=>Promise<{plan:unknown;engine:string}>;
  /** Connections screen only: probe ONE provider again now (login/install status, never a model call) and when each was last probed (epoch ms). */
  probe?:(id:string)=>Promise<DirectorProviderRow&{installed?:boolean}|null>;checkedAt?:()=>Record<string,number>;
  evidence:typeof directorEvidence;deadlineMs?:number;
  /** Crew limits (crew.ts): whole run and one role. Defaults 8 and 4 minutes. */
  crewDeadlineMs?:number;crewRoleDeadlineMs?:number;
  /** Read-only local audio analysis for role agents (analysis.ts). Optional: loaded lazily when absent. */
  analysis?:{loudness:(root:string,project:EditorProject,signal?:AbortSignal)=>Promise<ClipLoudness[]>;silence:(root:string,project:EditorProject,opts?:{minMs?:number;thresholdDb?:number},signal?:AbortSignal)=>Promise<ClipSilence[]>;
    /** Audio role: noise floor, rumble, sibilance, tilt. Colour role: luma, contrast, cast, saturation. Absent = the row values are null. */
    spectrum?:(root:string,project:EditorProject,signal?:AbortSignal)=>Promise<ClipSpectrum[]>;color?:(root:string,project:EditorProject,signal?:AbortSignal)=>Promise<ClipColor[]>};
}
// Only the loopback model port is loaded on demand. Historical CLI launchers are not imported.
const loadTransport=async()=>(providerLayer??=await import('../theia-agent/native-provider.ts'));
async function runNativeEditor(req:TheiaRequest, registry?:TheiaReadRegistry){
  if(process.env.CUTROOM_DIRECTOR_OFF==='1')throw mediaError(409,'director_unavailable','로컬 모델 편집을 껐습니다.');
  const [{createTheiaRunner},{runNativeProvider}]=await Promise.all([import('../theia-agent/host.ts'),loadTransport()]);
  return createTheiaRunner(runNativeProvider,{registry})(req);
}
const defaults:DirectorServices={providers:async()=>(await loadTransport()).nativeProviders(),probe:async id=>process.env.CUTROOM_DIRECTOR_OFF==='1'?null:(await loadTransport()).probeNativeProvider(id),checkedAt:()=>providerLayer?.nativeProviderCheckedAt()??{},run:runNativeEditor,evidence:directorEvidence,analysis:{loudness:async(root,project,signal)=>(await import('./analysis.ts')).analyzeLoudness(root,project,signal),silence:async(root,project,opts,signal)=>(await import('./analysis.ts')).analyzeSilence(root,project,opts,signal),spectrum:async(root,project,signal)=>(await import('./analysis.ts')).analyzeSpectrum(root,project,signal),color:async(root,project,signal)=>(await import('./analysis.ts')).analyzeColor(root,project,signal)}};
// Set once the local transport has been loaded by a status read; reading probe times never loads it.
let providerLayer:typeof import('../theia-agent/native-provider.ts')|undefined;
export function registerEditorDirector(app:FastifyInstance,root:string,services:DirectorServices=defaults,readRegistry?:TheiaReadRegistry){
  const jobs=new Map<string,Entry>();
  const ledger=registerTheiaLedger(app,root);
  // A second, explicitly permitted decision must use the same, still-connected provider. No fallback.
  const runWithHost:DirectorServices['run']=services===defaults && readRegistry ? req=>runNativeEditor(req,readRegistry) : services.run;
  const runScoped:DirectorServices['run']=async req=>{
    if(!req.theia)throw mediaError(409,'theia_scope_required','현재 편집에 허용한 문맥이 필요합니다.');
    const upstream=req.theia.beforeProviderCall;
    return runWithHost({...req,theia:{...req.theia,beforeProviderCall:async()=>{
      req.signal.throwIfAborted();refuseDisconnected(await readAgentSettings(root),req.provider);req.signal.throwIfAborted();await upstream?.();
    }}});
  };
  // One flight for the whole server: a director job, a role job or a crew. The crew shares this object.
  const flight:Flight={current:null,closing:false};
  const viewJob=(e:Entry)=> e.trace?{...e.value,projectId:e.trace.projectId,events:e.trace.events}:e.value;
  const finishTrace=(e:Entry)=>{const t=e.trace;if(!t||t.events.at(-1)?.kind.startsWith('job.')&&t.events.at(-1)?.kind!=='job.start')return;const status=e.value.status;if(active(status))return;
    appendReceipt(t.events,{kind:status==='cancelled'?'job.cancelled':status==='failed'?'job.failed':e.value.partial?'job.partial':'job.ready',role:t.role,label:e.value.message});};
  const lookup=(id:string,projectId?:string):Entry=>{const row=jobs.get(id);
    const missing=()=>mediaError(404,'director_job_missing','이 Theia 편집 작업을 찾을 수 없습니다.');
    if(projectId!==undefined&&(!/^[a-zA-Z0-9_-]{1,100}$/.test(projectId)||(row&&row.ownerProjectId!==projectId)))throw missing();
    if(row)return row;
    if(/^[a-zA-Z0-9_-]{1,100}$/.test(id)){
      // An old job id is a status capability, not permission to open a saved proposal. Only the explicit fingerprint review loads it.
      const db=ledger.store(),prior=db.metadata(id,'role',projectId)??db.metadata(id,'director',projectId);
      if(prior){
        const status:Stage=prior.state==='running'?'planning':prior.state==='interrupted'?'cancelled':prior.state;
        const message=prior.state==='interrupted'?'서버가 중단되어 작업을 멈췄습니다. 모델 호출은 재시작하지 않았습니다.':status==='ready'?'완료된 작업입니다. 제안은 지난 작업에서 원본을 확인한 뒤 열 수 있습니다.':'이전 Theia 작업 기록입니다.';
        return {value:{id,status,message,...(prior.projectId?{projectId:prior.projectId}:{})},created:prior.createdAt,abort:new AbortController(),timeout:false};
      }
    }throw missing();};
  const clean=()=>{for(const [id,j] of jobs)if(!active(j.value.status) && (Date.now()-j.created>3600_000||jobs.size>=16))jobs.delete(id);};
  const available=async()=>{if(services!==defaults)return services.providers();const result=process.env.CUTROOM_DIRECTOR_OFF==='1'?{providers:[],recommended:null}:await services.providers();return {...result,runtime:getTheiaRuntime(),modelTransport:'local-http' as const};};
  registerConnections(app,root,{available,probe:services.probe,checkedAt:services.checkedAt});
  app.get('/editor/director/status',async(_q,r)=>r.header('Cache-Control','no-store').send(await available()));
  // Local role files only: listed even when the director is off or no provider is connected.
  app.get('/editor/director/roles',async(_q,r)=>r.header('Cache-Control','no-store').send(roleList()));
  app.get<{Params:{id:string};Querystring:{projectId?:string}}>('/editor/director/jobs/:id',async(q,r)=>r.header('Cache-Control','no-store').send(viewJob(lookup(q.params.id,q.query.projectId))));
  app.delete<{Params:{id:string};Querystring:{projectId?:string}}>('/editor/director/jobs/:id',async(q,r)=>{const e=lookup(q.params.id,q.query.projectId);if(active(e.value.status)){if(!jobs.has(q.params.id))throw mediaError(409,'director_job_other_instance','작업을 시작한 편집기에서 중단하세요.');e.abort.abort();e.value={id:e.value.id,status:'cancelled',message:'편집을 중단했습니다. 원본은 바뀌지 않았습니다.'};}finishTrace(e);return r.header('Cache-Control','no-store').send(viewJob(e));});
  app.post('/editor/director/jobs',{bodyLimit:1_048_576},async(q,r)=>{
    const {role,projectId,model,effort,languages,contextTurns=1,baseFingerprint,nativeOnly,...asked}=parse(q.body);const sources=role?roleSources(root,asked.project):directorSources(root,asked.project);clean();
    // Provider calls this role job will make (one per window of a long timeline), known before anything runs.
    const calls:RoleCalls|undefined=role?{role,planned:planRole(role,asked.project,{shareText:asked.shareText,languages}).length,done:0}:undefined;
    // No async gap before single-flight reservation: concurrent starts may never dispatch two model calls.
    if(flight.closing||flight.current)throw mediaError(429,'director_busy','이미 자동 편집이 진행 중입니다. 끝나거나 취소가 처리된 뒤 다시 실행하세요.');
    const id=randomUUID();const e:Entry={ownerProjectId:projectId,value:{id,status:'queued',message:'선택한 모델 연결을 확인합니다.',...(calls?{calls:{...calls}}:{})},abort:new AbortController(),created:Date.now(),timeout:false};flight.current=e;
    let brief:DirectorBrief,picked:{model?:string;effort?:string};
    try {
      const status=await available();
      // Request override first, then the saved mapping for this role, then the recommended connection. Never a second choice after a failure.
      const saved=await readAgentSettings(root),a=assign(saved,role??'director',status.recommended,{provider:asked.provider,model,effort});
      requireNative(nativeOnly,a?.provider);refuseDisconnected(saved,a?.provider); // owner switched it off: refused here, never replaced by another connection
      const provider=status.providers.find(p=>p.id===a?.provider);if(!a||!provider?.available)throw mediaError(409,'director_unavailable',provider?.detail||'선택한 모델 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.');
      brief={...asked,provider:a.provider};picked={...((a.model||provider.defaultModel)?{model:a.model??provider.defaultModel}:{}),...(a.effort?{effort:a.effort}:{})};
    }catch(err){flight.current=null;throw err;}
    try{ledger.store().begin({id,projectId,kind:role?'role':'director',role:role??'director',baseFingerprint});}catch{flight.current=null;throw journalFailure();}
    let left=(calls?.planned??1)*contextTurns;
    const run:DirectorServices['run']=req=>runScoped({...req,...picked,theia:{...(req.theia??{role:'director',brief,instruction:brief.instruction}),projectId,contextTurns,
      ...(req.theia?.evidence?{evidence:{...req.theia.evidence,projectId,role:req.theia.evidence.role??req.theia.role}}:{}),
      ...(contextTurns===2?{beforeProviderCall:()=>{if(left<=0)throw mediaError(409,'theia_turn_budget','이번 작업의 모델 호출 상한에 도달했습니다.');left--;}}:{}),onEvent:ev=>ledger.emit(id,ev)}});
    if(role){e.trace={role,projectId,events:[],provider:brief.provider,model:picked.model??''};appendReceipt(e.trace.events,{kind:'job.start',label:'담당 작업 시작'});}
    jobs.set(id,e);const first=structuredClone(viewJob(e));const signal=e.abort.signal;
    const withCalls=()=>(calls?{calls:{...calls}}:{});
    function stage(s:Stage,message:string){if(!signal.aborted)e.value={id,status:s,message,...withCalls()};}
    e.done=(async()=>{
      let dir:string|undefined,partial:DirectorJob['partial'];// Role jobs: every provider call has its own deadline (callMs); this timer is the net over them: calls x per-call + slack, re-armed when a retry adds calls.
      const callMs=services.deadlineMs??240_000,began=Date.now();let timer:NodeJS.Timeout|undefined;
      const arm=(planned:number)=>{clearTimeout(timer);timer=setTimeout(()=>{e.timeout=true;e.abort.abort();},role?Math.max(0,began+Math.max(1,planned)*callMs+60_000-Date.now()):callMs);timer.unref();};arm(calls?.planned??1);
      try{
        signal.throwIfAborted();dir=await mkdtemp(join(tmpdir(),'cutroom-director-'));
        if(role){
          const analysis=services.analysis??defaults.analysis!;
          const proposal=await runRole({role,event:receipt=>{if(!signal.aborted&&e.trace)appendReceipt(e.trace.events,receipt);},brief,sources,dir,signal,stage,run,languages,music:musicLengths(root,brief.project),callMs,outcome:out=>{if(out.failed.length)partial={failedWindows:[...new Set(out.failed.map(f=>f.index))].sort((x,y)=>x-y),of:out.failed[0]!.of,reason:out.failed[0]!.reason.slice(0,300)};},calls:c=>{arm(c.planned);if(calls){calls.planned=c.planned;calls.done=c.done;if(!signal.aborted&&active(e.value.status))e.value={...e.value,...withCalls()};}},analysis:{loudness:(project,s)=>analysis.loudness(root,project,s),silence:(project,s)=>analysis.silence(root,project,undefined,s),...(analysis.spectrum?{spectrum:(project,s)=>analysis.spectrum!(root,project,s)}:{}),...(analysis.color?{color:(project,s)=>analysis.color!(root,project,s)}:{})}});
          e.value={id,status:'ready',message:partial?`${proposal.summary.split(':')[0]}의 편집본이 준비됐습니다. 구간 ${partial.failedWindows.join(', ')}은 실패해 빠졌습니다.`:`${proposal.summary.split(':')[0]}의 편집본이 준비됐습니다.`,proposal,...withCalls(),...(partial?{partial}:{})};return;
        }
        stage('analyzing','원본은 이 컴퓨터에 두고 편집용 자료를 준비합니다.');
        const packet=await services.evidence(brief,sources,dir,signal,msg=>stage('analyzing',msg));signal.throwIfAborted();
        stage('planning','로컬 모델이 남길 구간과 모션 그래픽을 결정하고 있습니다.');
        const {plan,engine}=await run({provider:brief.provider,prompt:packet.prompt,images:packet.images,schema:directorPlanSchema,cwd:dir,signal});signal.throwIfAborted();
        const proposal=applyDirectorPlan(brief.project,plan,engine);if(!validateEditorProjectShape(proposal.project))throw mediaError(422,'director_plan_invalid','편집 결과의 시간 범위가 올바르지 않아 반영하지 않았습니다.');
        e.value={id,status:'ready',message:'로컬 모델의 편집본이 준비됐습니다.',proposal};
      }catch(err){if(e.timeout)e.value={id,status:'failed',message:'편집 시간 초과',error:'제한 시간 안에 응답하지 않아 모델 호출을 중지했습니다. 더 짧은 영상이나 지시로 다시 실행해 주세요.',...withCalls()};else if(signal.aborted)e.value={id,status:'cancelled',message:'편집을 취소했습니다. 원본은 바뀌지 않았습니다.',...withCalls()};else e.value={id,status:'failed',message:'자동 편집을 완료하지 못했습니다.',error:publicFail(err),...withCalls()};}
      finally{finishTrace(e);clearTimeout(timer);
        try{const state=e.value.status==='ready'?'ready':e.value.status==='cancelled'?'cancelled':'failed';ledger.store().finish(id,{state,...(state==='ready'&&projectId?{snapshot:{...viewJob(e),projectId}}:{})});}
        catch{e.value={id,status:'failed',message:journalFailure().message};}
        if(flight.current===e)flight.current=null;if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});} // flight first: a client that sees the final state may start the next job at once
    })();
    return r.code(202).header('Cache-Control','no-store').send(first);
  });
  // Agent mapping: one response carries the saved settings, every connection with its state and model suggestions.
  const view=async()=>{const status=await available();return {...settingsView(await readAgentSettings(root),status),...(services===defaults?{runtime:getTheiaRuntime(),modelTransport:'local-http'}:{})};};
  app.get('/editor/agents/settings',async(_q,r)=>r.header('Cache-Control','no-store').send(await view()));
  app.put('/editor/agents/settings',{bodyLimit:16_384},async(q,r)=>{
    const p=parseAgentSettings(q.body);if(!p.ok)throw mediaError(400,'agent_settings_invalid',`에이전트 설정을 저장하지 않았습니다: ${p.reason}.`);
    // Connections are changed only through /editor/agents/connections: a role save keeps what is on disk.
    const status=await available();await updateAgentSettings(root,cur=>settingsForSave(cur,p.settings,status.providers,{nativeOnly:services===defaults}));return r.header('Cache-Control','no-store').send(await view());
  });
  registerCrew(app,root,{flight,available,store:ledger.store,latestRole:projectId=>{const e=[...jobs.values()].reverse().find(e=>e.trace?.projectId===projectId&&(active(e.value.status)||Date.now()-e.created<3600_000)); if(!e?.trace){const prior=ledger.store().list(projectId,1,'role')[0];if(!prior||!isRoleId(prior.role))return;
      const status:CrewJob['status']=prior.state==='interrupted'?'cancelled':prior.state;const message=prior.state==='interrupted'?'중단된 이전 작업입니다. 모델을 다시 호출하지 않았습니다.':'이전 담당 작업 기록입니다. 세부 진행 상태는 여기서 복원하지 않습니다.';
      const value:CrewJob={id:prior.id,projectId,status,message,events:[],calls:[],agents:[]};return {created:prior.createdAt,value};}
    const t=e.trace,j=e.value,open=active(j.status),v:CrewJob={id:j.id,projectId,events:t.events,status:open?'running':j.status==='ready'?'ready':j.status==='failed'?'failed':'cancelled',message:j.message,error:j.error,calls:j.calls?[j.calls]:[],agents:[{role:t.role,title:roleSpec(t.role).title,provider:t.provider,model:t.model,color:providerColor(t.provider),state:open?'thinking':j.status!=='ready'?'failed':j.partial?'partial':'done',activity:j.message,calls:j.calls??{planned:0,done:0},steps:[]}]};return {value:v,created:e.created};},run:req=>runScoped(req),analysis:services.analysis??defaults.analysis!,deadlineMs:services.crewDeadlineMs,roleDeadlineMs:services.crewRoleDeadlineMs});
  /** One provider call for a role that lives outside this file (shorts): same flight, same mapping, same limits.
   * The CALLER owns consent and what goes into the prompt; this only refuses to run without `consent: true`. */
  const runMapped:MappedRun=async(req)=>{
    if(req.consent!==true)throw mediaError(409,'director_consent','선택한 로컬 모델에 지시와 편집 자료를 보내도록 확인한 경우에만 실행할 수 있습니다.');
    if(flight.closing||flight.current)throw mediaError(429,'director_busy','이미 자동 편집이 진행 중입니다. 끝나거나 취소가 처리된 뒤 다시 실행하세요.');
    const abort=new AbortController();let release!:()=>void;const slot={abort,done:new Promise<void>(res=>{release=res;})};flight.current=slot;
    const stop=()=>abort.abort();req.signal?.addEventListener('abort',stop,{once:true});if(req.signal?.aborted)abort.abort();
    let late=false;const timer=setTimeout(()=>{late=true;abort.abort();},services.deadlineMs??240_000);timer.unref();let dir:string|undefined;
    try{
      const status=await available();const saved=await readAgentSettings(root),a=assign(saved,req.role,status.recommended,req.override);
      requireNative(req.nativeOnly,a?.provider);refuseDisconnected(saved,a?.provider);
      const provider=status.providers.find(p=>p.id===a?.provider);if(!a||!provider?.available)throw mediaError(409,'director_unavailable',provider?.detail||'선택한 모델 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.');
      abort.signal.throwIfAborted();dir=await mkdtemp(join(tmpdir(),'cutroom-director-'));
      const images=req.images?await req.images(dir,abort.signal):[];
      const out=await runScoped({theia:{role:req.role,projectId:req.theia?.projectId,brief:{consent:true,shareText:req.theia?.shareText===true,shareFrames:!!req.images},onEvent:req.theia?.onEvent},provider:a.provider,prompt:req.prompt,images,schema:req.schema,cwd:dir,signal:abort.signal,...(a.model?{model:a.model}:{}),...(a.effort?{effort:a.effort}:{})});
      abort.signal.throwIfAborted();return {...out,provider:a.provider,...(a.model?{model:a.model}:{})};
    }catch(err){if(late)throw mediaError(504,'director_timeout','제한 시간 안에 응답하지 않아 모델 호출을 중지했습니다. 더 짧은 영상이나 지시로 다시 실행해 주세요.');if(abort.signal.aborted)throw mediaError(499,'director_cancelled','편집을 취소했습니다. 원본은 바뀌지 않았습니다.');throw err;}
    finally{clearTimeout(timer);req.signal?.removeEventListener('abort',stop);if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});if(flight.current===slot)flight.current=null;release();}
  };
  const ready:MappedReady=async(role,override,nativeOnly)=>{
    const status=await available();const saved=await readAgentSettings(root),a=assign(saved,role,status.recommended,override);
    requireNative(nativeOnly,a?.provider);refuseDisconnected(saved,a?.provider);
    const provider=status.providers.find(p=>p.id===a?.provider);if(!a||!provider?.available)throw mediaError(409,'director_unavailable',provider?.detail||'선택한 모델 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.');
  };
  app.addHook('onClose',async()=>{flight.closing=true;flight.current?.abort.abort();await flight.current?.done;ledger.close();});
  return {runMapped,ready,agentJournal:{store:ledger.store,emit:ledger.emit}};
}
