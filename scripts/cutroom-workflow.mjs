// A local client of the actual server, not a provider tool loop. Never GETs or prints credentials.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
const fail=(code,hint)=>Object.assign(new Error(hint),{failure:{code,path:'workflow',hint}});
const crewProviders = ['lmstudio-local', 'ollama-local'];
export const workflowUsage=`pnpm theia workflow preview PROJECT [--provider local|mock] [--out plan.json]
pnpm theia workflow crew-plan PROJECT --roles cut,audio --brief '...' --share-text no --share-frames no
pnpm theia workflow crew-start PROJECT [same flags] --consent-provider [--provider ${crewProviders.join('|')}] [--model CONFIGURED_MODEL_ID]
pnpm theia workflow crew-status JOB
pnpm theia workflow crew-preview JOB [--out plan.json]
pnpm theia workflow save plan.json --confirm FULL_PLAN_ID
preview and crew-plan do not run a model. crew-start uses the server's native Theia agent and local model configuration.
The pnpm cutroom workflow alias accepts the same commands.`;
function proposal(project,measured,maxOps){
  const cs=project.sequence.clips,caps=project.sequence.captions;let budget=Math.floor(project.duration_ms/5),last=Infinity;
  const ranges=measured.clips.flatMap(x=>x.ranges.map(r=>({...r,clip:cs.find(c=>c.clip_id===x.clip_id)}))).sort((a,b)=>b.start_ms-a.start_ms),commands=[];
  for(const {clip,start_ms,end_ms} of ranges){if(!clip||!Number.isSafeInteger(start_ms)||!Number.isSafeInteger(end_ms)||start_ms>=end_ms)continue;
    const start=Math.max(start_ms+150,clip.start_ms+300),end=Math.min(end_ms-150,clip.end_ms-300,start+budget);
    if(end-start<250||end>last||caps.some(c=>c.start_ms<end&&c.end_ms>start))continue;
    commands.push({op:'ripple_delete',start_ms:start,end_ms:end});budget-=end-start;last=start;if(commands.length>=maxOps)break;
  }
  return {summary:commands.length?`측정된 무음 ${commands.length}곳의 일부를 줄이는 안입니다.`:'충분한 무음 근거가 없어 그대로 둡니다.',commands};
}
export async function runWorkflow(argv,base){
  const calls=[];let proposed;
  try{
    const u=new URL(base);if(!['http:','https:'].includes(u.protocol)||!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||u.username||u.password)throw fail('local_only','Set STUDIO_API_URL to a loopback Cutroom server.');
    if(['help','--help','-h'].includes(argv[0])||!argv.length)return {help:workflowUsage};
    const [action,id,...tail]=argv;if(!id||id.startsWith('--'))throw fail('usage',workflowUsage);
    const {values:v}=parseArgs({args:tail,options:{provider:{type:'string'},model:{type:'string'},roles:{type:'string'},brief:{type:'string'},'share-text':{type:'string'},'share-frames':{type:'string'},'consent-provider':{type:'boolean'},out:{type:'string'},confirm:{type:'string'}}});
    const allowed={preview:['provider','out'],'crew-plan':['roles','brief','share-text','share-frames','provider','model'],'crew-start':['roles','brief','share-text','share-frames','consent-provider','provider','model'],'crew-status':[],'crew-preview':['out'],save:['confirm']};
    if(!Object.hasOwn(allowed,action)||Object.keys(v).some(k=>!allowed[action].includes(k)))throw fail('usage',workflowUsage);
    async function request(kind,name,route,data,view=x=>x,args={}){
      const row={kind,name,arguments:args};calls.push(row);
      try{const res=await fetch(base+route,{method:data===undefined?'GET':'POST',redirect:'error',headers:{'x-studio-client':'agent',...(data===undefined?{}:{'content-type':'application/json'})},...(data===undefined?{}:{body:JSON.stringify(data)})});const body=await res.json();row.status=res.status;if(!res.ok||body.error){const e=body.error??{};throw fail(e.code??'route_failed',e.hint??e.message??'The server refused the request.');}row.result=view(body);return body;}
      catch(e){row.error=e.failure??{code:'request_failed',hint:'No usable response from the local Cutroom server.'};throw Object.assign(e,{failure:row.error});}
    }
    const tool=(n,a,view,args=a)=>request('tool',n,'/editor/tools/'+n,a,view,args);
    const get=()=>tool('get_project',{project_id:id},b=>({revision:b.revision,duration_ms:b.duration_ms,clips:b.sequence.clips.length}));
    const jobView=j=>({job_id:j.id,status:j.status,source:j.source,calls:j.calls,agents:j.agents?.map(a=>({role:a.role,provider:a.provider,model:a.model,state:a.state,steps:a.steps?.length,error:a.error})),error:j.error});
    const getJob=()=>request('route','crew_status','/editor/crew/jobs/'+encodeURIComponent(id),undefined,jobView,{job_id:id});
    const preview=async args=>{
      const body=await tool('preview_edit_plan',args,b=>({plan_id:b.plan.plan_id,...b.preview}));
      if(v.out){try{writeFileSync(v.out,JSON.stringify(body,null,2)+'\n',{flag:'wx',mode:0o600});}catch{throw fail('plan_file','Cannot create the plan file. Choose a new writable path; existing files are not overwritten.');}}
      return {...body,...(v.out?{plan_file:v.out}:{}),...(proposed?{provider_proposal:proposed}:{}),calls};
    };
    if(action==='preview'){
      const provider=v.provider??'local';if(!['local','mock'].includes(provider))throw fail('unknown_provider','Use local or mock for zero-usage previews, or crew-plan for configured providers.');
      const p=await get();const m=await tool('analyze_silence',{project_id:id,min_ms:700},b=>({revision:b.revision,total_silence_ms:b.total_silence_ms}));
      if(p.revision!==m.revision)throw fail('stale_revision','The project changed during evidence collection. Preview again.');
      proposed={provider,external_calls:0,output:proposal(p,m,provider==='mock'?1:12)};return await preview({project_id:id,expected_revision:p.revision,commands:proposed.output.commands});
    }
    if(action==='crew-plan'||action==='crew-start'){
      if(!v.roles||!v.brief||!['yes','no'].includes(v['share-text'])||!['yes','no'].includes(v['share-frames']))throw fail('sharing_required','Provide --roles, --brief, --share-text yes|no and --share-frames yes|no.');
      if(v.provider!==undefined&&!crewProviders.includes(v.provider))throw fail('unknown_provider',`Native Theia crews support ${crewProviders.join(' or ')}. Omit --provider to use the server configuration.`);
      if(action==='crew-start'&&!v['consent-provider'])throw fail('consent_required','Read crew-plan, then use --consent-provider to share the selected inputs with the configured local model. This does not authorize a save.');
      const p=await get(),roles=v.roles.split(','),shared={roles,shareText:v['share-text']==='yes',shareFrames:v['share-frames']==='yes',projectId:id};
      const overrides=v.provider||v.model?Object.fromEntries(roles.map(r=>[r,{...(v.provider?{provider:v.provider}:{}),...(v.model?{model:v.model}:{})}])):undefined;
      // Older crew servers reject this unknown body key before probing a provider. Never retry without it:
      // consent for local inference is not consent for a subscription on a stale server.
      const data={...shared,nativeOnly:true,project:p.project,instruction:v.brief,consent:action==='crew-start',...(overrides?{overrides}:{})};const start=action==='crew-start';
      const body=await request('route',action,'/editor/crew/'+(start?'jobs':'plan'),data,start?jobView:b=>b,shared);return {result:start?jobView(body):body,calls};
    }
    if(action==='crew-status')return {result:jobView(await getJob()),calls};
    if(action==='crew-preview'){const j=await getJob();if(j.status!=='ready'||!j.source)throw fail('crew_not_ready','Check crew-status for role errors and saved source. A source-bound ready job is required.');return await preview({project_id:j.source.project_id,expected_revision:j.source.revision,crew_job_id:id});}
    const file=JSON.parse(readFileSync(id,'utf8')),plan=file.plan;
    if(!plan||plan.schema!=='plan/v1')throw fail('invalid_plan','Read a JSON document produced by workflow preview or crew-preview.');
    // Send the entered digest, never synthesize approval from the file.
    const saved=await tool('save_edit_plan',{plan,consent:Boolean(v.confirm),...(v.confirm?{confirm_plan_id:v.confirm}:{})},b=>b,{plan_id:plan.plan_id,consent:Boolean(v.confirm)});return {saved,calls};
  }catch(e){return {error:e.failure??{code:'invalid_workflow',path:'workflow',hint:e.message},...(proposed?{provider_proposal:proposed}:{}),calls};}
}
