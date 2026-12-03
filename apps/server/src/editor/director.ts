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
import { assign, providerColor, isEffort, isModelId, parseAgentSettings, readAgentSettings, refuseDisconnected, settingsView, updateAgentSettings, type AgentEffort, type SettingRole } from './agent-settings.ts';
import { registerConnections } from './connections.ts';
import { isRoleId, parseLanguages, planRole, role as roleSpec, requiresText, roleList, runRole, type RoleCalls, type RoleId } from './agents.ts';
import { registerCrew, type CrewJob } from './crew.ts';
import { AssistError, type Proposal } from './assist-edits.ts';
import { directorEvidence, directorSources, musicLengths, roleSources, type DirectorBrief } from './director-evidence.ts';
import { applyDirectorPlan, directorPlanSchema } from './director-plan.ts';
import { mediaError } from './media-errors.ts';

type Stage='queued'|'analyzing'|'planning'|'ready'|'failed'|'cancelled';
/** `calls` is present on role jobs only: provider calls planned (one per window of a long timeline) and finished. */
export interface DirectorJob {id:string;projectId?:string;events?:JobReceipt[];status:Stage;message:string;proposal?:Proposal;error?:string;calls?:RoleCalls;
  /** Role jobs only: window numbers that were left out of a long-form result. The proposal holds the windows that worked. */
  partial?:{failedWindows:number[];of:number;reason:string}}
type Entry={trace?:{role:RoleId;projectId?:string;events:JobReceipt[];provider:string;model:string};value:DirectorJob;created:number;abort:AbortController;done?:Promise<void>;timeout:boolean};
const active=(s:Stage)=>s==='queued'||s==='analyzing'||s==='planning';
const publicFail=(e:unknown)=>e instanceof HttpError || e instanceof AssistError || (e instanceof Error && ['DirectorProviderError','DirectorPlanError'].includes(e.name)) ? e.message : '편집을 마치지 못했습니다. 구독 연결과 원본 영상을 확인한 뒤 다시 실행해 주세요. 다른 제공자로 자동 전환하지 않았습니다.';
type Brief=Omit<DirectorBrief,'provider'>&{projectId?:string;provider?:string;role?:RoleId;model?:string;effort?:AgentEffort;languages?:CaptionLang[]};
function parse(v:unknown):Brief {
  if(!v||typeof v!=='object'||Array.isArray(v))throw mediaError(400,'director_invalid','편집할 시퀀스와 지시를 보내 주세요.');
  let b=v as Record<string,unknown>;
  if(Object.keys(b).some(k=>!['project','projectId','instruction','provider','shareFrames','shareText','consent','role','model','effort','languages'].includes(k)))throw mediaError(400,'director_invalid','지원하지 않는 자동 편집 설정입니다.');
  if(b.projectId!==undefined&&(typeof b.projectId!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(b.projectId)))throw mediaError(400,'director_invalid','프로젝트 번호가 올바르지 않습니다.');
  if(b.role!==undefined&&!isRoleId(b.role))throw mediaError(400,'director_invalid','지원하지 않는 담당 에이전트입니다. 컷, 음성, 자막, 모션, 번역, 색 가운데 고르세요.');
  if(b.consent!==true)throw mediaError(409,'director_consent','선택한 구독 에이전트에 지시와 편집 자료를 보내도록 확인한 경우에만 실행할 수 있습니다.');
  // provider/model/effort are optional overrides of the saved agent mapping (agent-settings.json).
  if((b.model!==undefined&&!isModelId(b.model))||(b.effort!==undefined&&!isEffort(b.effort)))throw mediaError(400,'director_invalid','모델 이름은 영문, 숫자와 . _ : / - 로 된 1~80자, 추론 강도는 low, medium, high, xhigh, max 가운데 하나여야 합니다.');
  if((b.provider!==undefined&&(typeof b.provider!=='string'||!b.provider||b.provider.length>64))||typeof b.shareFrames!=='boolean'||typeof b.shareText!=='boolean'||!validateEditorProjectShape(b.project)||typeof b.instruction!=='string'||!b.instruction.trim()||b.instruction.length>1600)
    throw mediaError(400,'director_invalid','프로젝트와 구독 연결, 공유 범위를 확인하고 편집 지시를 1~1,600자로 입력해 주세요.');
  if(b.languages!==undefined){
    if(b.role!=='translate')throw mediaError(400,'director_invalid','번역 언어는 번역 담당에만 쓸 수 있습니다.');
    const l=parseLanguages(b.languages);if(typeof l==='string')throw mediaError(400,'director_invalid',`${l}.`);
    b={...b,languages:l};
  }
  if(b.role&&requiresText(b.role as RoleId)&&b.shareText!==true)throw mediaError(409,'translate_needs_text','번역 담당은 자막 글자를 봐야 합니다. 자막 글자 공유를 켠 뒤 다시 실행하세요.');
  return {...b,instruction:(b.instruction as string).trim()} as Brief;
}
/** Single-flight slot shared by director jobs and crews: at most one subscription job runs at a time. */
export type Flight={current:{abort:AbortController;done?:Promise<void>}|null;closing:boolean};
/** A single mapped provider call for another module's role. `images(dir)` may write JPEG stills into the scratch folder and return their paths. */
export type MappedRun=(req:{role:SettingRole;prompt:string;schema:Record<string,unknown>;consent:true;images?:(dir:string,signal:AbortSignal)=>Promise<string[]>;signal?:AbortSignal;override?:{provider?:string;model?:string;effort?:AgentEffort}})=>Promise<{plan:unknown;engine:string;provider:string;model?:string}>;
/** Connection check for a role with NO provider call and no flight: throws 409 director_unavailable when the assigned connection cannot run. */
export type MappedReady=(role:SettingRole,override?:{provider?:string;model?:string;effort?:AgentEffort})=>Promise<void>;
export type DirectorProviderRow={id:string;label:string;available:boolean;detail:string};
export interface DirectorServices {
  providers:()=>Promise<{providers:DirectorProviderRow[];recommended:string|null}>;
  /** model/effort are present only when a request or the saved mapping names them; absent = the provider's own default. */
  run:(request:{provider:string;prompt:string;images:string[];schema:Record<string,unknown>;cwd:string;signal:AbortSignal;model?:string;effort?:string})=>Promise<{plan:unknown;engine:string}>;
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
// Lazy adapters: offline editor use, ordinary render/transport and test isolation never load any CLI launcher.
const defaults:DirectorServices={providers:async()=>(await import('./director-provider.ts')).agentProviders(),probe:async id=>(await import('./director-provider.ts')).probeAgentProvider(id),checkedAt:()=>providerLayer?.agentProviderCheckedAt()??{},run:async(req)=>(await import('./director-provider.ts')).runDirectorProvider(req),evidence:directorEvidence,analysis:{loudness:async(root,project,signal)=>(await import('./analysis.ts')).analyzeLoudness(root,project,signal),silence:async(root,project,opts,signal)=>(await import('./analysis.ts')).analyzeSilence(root,project,opts,signal),spectrum:async(root,project,signal)=>(await import('./analysis.ts')).analyzeSpectrum(root,project,signal),color:async(root,project,signal)=>(await import('./analysis.ts')).analyzeColor(root,project,signal)}};
// Set once the launcher module has been loaded by a status read; reading probe times never loads it.
let providerLayer:typeof import('./director-provider.ts')|undefined;
export function registerEditorDirector(app:FastifyInstance,root:string,services:DirectorServices=defaults){
  const jobs=new Map<string,Entry>();
  // One flight for the whole server: a director job, a role job or a crew. The crew shares this object.
  const flight:Flight={current:null,closing:false};
  const viewJob=(e:Entry)=> e.trace?{...e.value,projectId:e.trace.projectId,events:e.trace.events}:e.value;
  const finishTrace=(e:Entry)=>{const t=e.trace;if(!t||t.events.at(-1)?.kind.startsWith('job.')&&t.events.at(-1)?.kind!=='job.start')return;const status=e.value.status;if(active(status))return;
    appendReceipt(t.events,{kind:status==='cancelled'?'job.cancelled':status==='failed'?'job.failed':e.value.partial?'job.partial':'job.ready',role:t.role,label:e.value.message});};
  const lookup=(id:string)=>{const row=jobs.get(id);if(!row)throw mediaError(404,'director_job_missing','편집 작업을 찾을 수 없습니다. 서버를 재시작했다면 프로젝트 메뉴에서 저장된 편집본을 확인하세요.');return row;};
  const clean=()=>{for(const [id,j] of jobs)if(!active(j.value.status) && (Date.now()-j.created>3600_000||jobs.size>=16))jobs.delete(id);};
  const available=async()=>{if(process.env.CUTROOM_DIRECTOR_OFF==='1' && services===defaults)return {providers:[],recommended:null};if(services===defaults)providerLayer??=await import('./director-provider.ts');return services.providers();};
  registerConnections(app,root,{available,probe:services.probe,checkedAt:services.checkedAt});
  app.get('/editor/director/status',async(_q,r)=>r.header('Cache-Control','no-store').send(await available()));
  // Local role files only: listed even when the director is off or no provider is connected.
  app.get('/editor/director/roles',async(_q,r)=>r.header('Cache-Control','no-store').send(roleList()));
  app.get<{Params:{id:string}}>('/editor/director/jobs/:id',async(q,r)=>r.header('Cache-Control','no-store').send(viewJob(lookup(q.params.id))));
  app.delete<{Params:{id:string}}>('/editor/director/jobs/:id',async(q,r)=>{const e=lookup(q.params.id);if(active(e.value.status)){e.abort.abort();e.value={id:e.value.id,status:'cancelled',message:'편집을 중단했습니다. 원본은 바뀌지 않았습니다.'};}finishTrace(e);return r.header('Cache-Control','no-store').send(viewJob(e));});
  app.post('/editor/director/jobs',{bodyLimit:1_048_576},async(q,r)=>{
    const {role,projectId,model,effort,languages,...asked}=parse(q.body);const sources=role?roleSources(root,asked.project):directorSources(root,asked.project);clean();
    // Provider calls this role job will make (one per window of a long timeline), known before anything runs.
    const calls:RoleCalls|undefined=role?{role,planned:planRole(role,asked.project,{shareText:asked.shareText,languages}).length,done:0}:undefined;
    // No async gap before single-flight reservation: concurrent starts may never spend two subscription calls.
    if(flight.closing||flight.current)throw mediaError(429,'director_busy','이미 자동 편집이 진행 중입니다. 끝나거나 취소가 처리된 뒤 다시 실행하세요.');
    const id=randomUUID();const e:Entry={value:{id,status:'queued',message:'선택한 구독 연결을 확인합니다.',...(calls?{calls:{...calls}}:{})},abort:new AbortController(),created:Date.now(),timeout:false};flight.current=e;
    let brief:DirectorBrief,picked:{model?:string;effort?:string};
    try {
      const status=await available();
      // Request override first, then the saved mapping for this role, then the recommended connection. Never a second choice after a failure.
      const saved=await readAgentSettings(root),a=assign(saved,role??'director',status.recommended,{provider:asked.provider,model,effort});
      refuseDisconnected(saved,a?.provider); // owner switched it off: refused here, never replaced by another connection
      const provider=status.providers.find(p=>p.id===a?.provider);if(!a||!provider?.available)throw mediaError(409,'director_unavailable',provider?.detail||'선택한 구독 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.');
      brief={...asked,provider:a.provider};picked={...(a.model?{model:a.model}:{}),...(a.effort?{effort:a.effort}:{})};
    }catch(err){flight.current=null;throw err;}
    const run:DirectorServices['run']=req=>services.run({...req,...picked});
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
        stage('planning','구독 에이전트가 남길 구간과 모션 그래픽을 결정하고 있습니다.');
        const {plan,engine}=await run({provider:brief.provider,prompt:packet.prompt,images:packet.images,schema:directorPlanSchema,cwd:dir,signal});signal.throwIfAborted();
        const proposal=applyDirectorPlan(brief.project,plan,engine);if(!validateEditorProjectShape(proposal.project))throw mediaError(422,'director_plan_invalid','편집 결과의 시간 범위가 올바르지 않아 반영하지 않았습니다.');
        e.value={id,status:'ready',message:'구독 에이전트의 편집본이 준비됐습니다.',proposal};
      }catch(err){if(e.timeout)e.value={id,status:'failed',message:'편집 시간 초과',error:'제한 시간 안에 응답하지 않아 구독 호출을 중지했습니다. 더 짧은 영상이나 지시로 다시 실행해 주세요.',...withCalls()};else if(signal.aborted)e.value={id,status:'cancelled',message:'편집을 취소했습니다. 원본은 바뀌지 않았습니다.',...withCalls()};else e.value={id,status:'failed',message:'자동 편집을 완료하지 못했습니다.',error:publicFail(err),...withCalls()};}
      finally{finishTrace(e);clearTimeout(timer);if(flight.current===e)flight.current=null;if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});} // flight first: a client that sees the final state may start the next job at once
    })();
    return r.code(202).header('Cache-Control','no-store').send(first);
  });
  // Agent mapping: one response carries the saved settings, every connection with its state and model suggestions.
  const view=async()=>settingsView(await readAgentSettings(root),await available());
  app.get('/editor/agents/settings',async(_q,r)=>r.header('Cache-Control','no-store').send(await view()));
  app.put('/editor/agents/settings',{bodyLimit:16_384},async(q,r)=>{
    const p=parseAgentSettings(q.body);if(!p.ok)throw mediaError(400,'agent_settings_invalid',`에이전트 설정을 저장하지 않았습니다: ${p.reason}.`);
    // Connections are changed only through /editor/agents/connections: a role save keeps what is on disk.
    await updateAgentSettings(root,cur=>{const {connections:_ignored,...next}=p.settings;return {...next,...(cur.connections?{connections:cur.connections}:{})};});return r.header('Cache-Control','no-store').send(await view());
  });
  registerCrew(app,root,{flight,available,latestRole:projectId=>{const e=[...jobs.values()].reverse().find(e=>e.trace?.projectId===projectId&&(active(e.value.status)||Date.now()-e.created<3600_000)); if(!e?.trace)return;
    const t=e.trace,j=e.value,open=active(j.status),v:CrewJob={id:j.id,projectId,events:t.events,status:open?'running':j.status==='ready'?'ready':j.status==='failed'?'failed':'cancelled',message:j.message,error:j.error,calls:j.calls?[j.calls]:[],agents:[{role:t.role,title:roleSpec(t.role).title,provider:t.provider,model:t.model,color:providerColor(t.provider),state:open?'thinking':j.status!=='ready'?'failed':j.partial?'partial':'done',activity:j.message,calls:j.calls??{planned:0,done:0},steps:[]}]};return {value:v,created:e.created};},run:req=>services.run(req),analysis:services.analysis??defaults.analysis!,deadlineMs:services.crewDeadlineMs,roleDeadlineMs:services.crewRoleDeadlineMs});
  /** One provider call for a role that lives outside this file (shorts): same flight, same mapping, same limits.
   * The CALLER owns consent and what goes into the prompt; this only refuses to run without `consent: true`. */
  const runMapped:MappedRun=async(req)=>{
    if(req.consent!==true)throw mediaError(409,'director_consent','선택한 구독 에이전트에 지시와 편집 자료를 보내도록 확인한 경우에만 실행할 수 있습니다.');
    if(flight.closing||flight.current)throw mediaError(429,'director_busy','이미 자동 편집이 진행 중입니다. 끝나거나 취소가 처리된 뒤 다시 실행하세요.');
    const abort=new AbortController();let release!:()=>void;const slot={abort,done:new Promise<void>(res=>{release=res;})};flight.current=slot;
    const stop=()=>abort.abort();req.signal?.addEventListener('abort',stop,{once:true});if(req.signal?.aborted)abort.abort();
    let late=false;const timer=setTimeout(()=>{late=true;abort.abort();},services.deadlineMs??240_000);timer.unref();let dir:string|undefined;
    try{
      const status=await available();const saved=await readAgentSettings(root),a=assign(saved,req.role,status.recommended,req.override);
      refuseDisconnected(saved,a?.provider);
      const provider=status.providers.find(p=>p.id===a?.provider);if(!a||!provider?.available)throw mediaError(409,'director_unavailable',provider?.detail||'선택한 구독 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.');
      abort.signal.throwIfAborted();dir=await mkdtemp(join(tmpdir(),'cutroom-director-'));
      const images=req.images?await req.images(dir,abort.signal):[];
      const out=await services.run({provider:a.provider,prompt:req.prompt,images,schema:req.schema,cwd:dir,signal:abort.signal,...(a.model?{model:a.model}:{}),...(a.effort?{effort:a.effort}:{})});
      abort.signal.throwIfAborted();return {...out,provider:a.provider,...(a.model?{model:a.model}:{})};
    }catch(err){if(late)throw mediaError(504,'director_timeout','제한 시간 안에 응답하지 않아 구독 호출을 중지했습니다. 더 짧은 영상이나 지시로 다시 실행해 주세요.');if(abort.signal.aborted)throw mediaError(499,'director_cancelled','편집을 취소했습니다. 원본은 바뀌지 않았습니다.');throw err;}
    finally{clearTimeout(timer);req.signal?.removeEventListener('abort',stop);if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});if(flight.current===slot)flight.current=null;release();}
  };
  const ready:MappedReady=async(role,override)=>{
    const status=await available();const saved=await readAgentSettings(root),a=assign(saved,role,status.recommended,override);
    refuseDisconnected(saved,a?.provider);
    const provider=status.providers.find(p=>p.id===a?.provider);if(!a||!provider?.available)throw mediaError(409,'director_unavailable',provider?.detail||'선택한 구독 연결을 사용할 수 없습니다. 연결 상태를 새로 확인하세요.');
  };
  app.addHook('onClose',async()=>{flight.closing=true;flight.current?.abort.abort();await flight.current?.done;});
  return {runMapped,ready};
}
