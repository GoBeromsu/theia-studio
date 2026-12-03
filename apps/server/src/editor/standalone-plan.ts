/** Durable wire format, not provider output. Preview never writes; save reopens and revalidates the reviewed result. */
import { createHash } from 'node:crypto';
import { applyCommands, commandListSchema, type JsonSchema } from '../../../../contracts/editor-commands.ts';
import { durationOf, sequenceCaptions, validateEditorProjectShape, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { editorProjectStore } from './projects.ts';
import { ToolError, type EditorTool, type ToolResult } from './tools.ts';

const obj = (properties: Record<string,JsonSchema>, required = Object.keys(properties)): JsonSchema => ({type:'object',properties,required,additionalProperties:false});
const text = (description:string, maxLength=64):JsonSchema => ({type:'string',minLength:1,maxLength,description});
const revision = {type:'integer',minimum:1,maximum:1_000_000,description:'Exact saved source revision, from get_project.'};
const commands = {...commandListSchema(['ripple_delete']),maxItems:12,description:'Cut-only: 0..12 nonoverlapping ripple_delete commands, latest first; no caption overlap, at most 20% of the sequence.'};
const input = {project_id:text('Saved source project id.'),expected_revision:revision,commands,crew_job_id:text('Ready, source-bound local crew job id; mutually exclusive with commands.')};
const planFields = {...input,schema:{enum:['plan/v1']},role:{enum:['cut','crew']},source_sha256:text('Hash of saved source.'),result_sha256:text('Hash of the exact new draft project including its title.'),plan_id:text('SHA-256 digest printed by preview_edit_plan.')};
const planSchema = obj(planFields,Object.keys(planFields).filter(k=>!['commands','crew_job_id'].includes(k)));
const plain = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function planDigest(value:unknown):string {
  return createHash('sha256').update(JSON.stringify(value,(_k,v:unknown)=>plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex');
}
export function captureCrewSource(root:string,id:string|undefined,p:EditorProject) {
  if(!id) return;
  try {const f=editorProjectStore(root).read(id),sha256=planDigest(f.project); if(sha256===planDigest(p))return {project_id:id,revision:f.revision,sha256};} catch { /* unsaved local project: may preview in Studio, not save as this source */ }
}
export type PlanProvenance={schema:'plan/v1';plan_id:string;source_revision:number;source_sha256:string;result_sha256:string;role:string;crew_job_id?:string};
type Deps={open:(id:unknown)=>ProjectFile; crew:(id:string)=>Promise<unknown>; writeNewDraft:(source:ProjectFile,project:EditorProject,provenance:PlanProvenance)=>ToolResult};
const error=(code:string,path:string,hint:string,status=422)=>new ToolError(status,code,path,hint);
const stale=()=>error('stale_revision','expected_revision','The reviewed source is no longer current. Read the project and preview a new plan.',409);
const counts=(p:EditorProject)=>({clips:p.clips.length,captions:p.captions.length,graphics:p.graphics?.length??0,music:p.music?.length??0,markers:p.markers?.length??0});
export function standalonePlanTools(deps:Deps):EditorTool[] {
  async function compile(a:Record<string,unknown>) {
    const isCrew=typeof a.crew_job_id==='string';
    if(isCrew===Array.isArray(a.commands)) throw error('invalid_plan','commands','Provide exactly one of commands (cut) or crew_job_id (ready crew).');
    const j=isCrew?await deps.crew(a.crew_job_id as string):undefined;
    const source=deps.open(a.project_id); if(source.revision!==a.expected_revision) throw stale();
    const sha=planDigest(source.project); let after:EditorProject,details:unknown[], roles:unknown[]=[];
    if(isCrew){
      if(!plain(j)||j.status!=='ready'||!plain(j.proposal)||!validateEditorProjectShape(j.proposal.project))throw error('crew_not_ready','crew_job_id','Use a completed, unexpired crew job.');
      if(!plain(j.source)||j.source.project_id!==source.id||j.source.revision!==source.revision||j.source.sha256!==sha)throw error('stale_project_state','crew_job_id','Save the source first, then start a new crew job from that exact revision.',409);
      if(!Array.isArray(j.agents)||!j.agents.length||!j.agents.every(r=>plain(r)&&r.state==='done'))throw error('partial_crew','crew_job_id','Not every chosen role finished. Inspect role errors; do not silently accept a partial crew.');
      roles=j.agents.map(r=>({role:r.role,provider:r.provider,model:r.model,validated_steps:r.steps?.length??0}));
      after=j.proposal.project; details=Array.isArray(j.proposal.details)?j.proposal.details:[];
    } else {
      const batch=a.commands as unknown[];
      if(batch.length>12)throw error('plan_limit','commands','Use at most 12 cut commands per preview.');
      const out=applyCommands(source.project,batch,{assets:{},allow:['ripple_delete']});
      if(!out.ok){const e=out.error;throw error(e.code,e.index<0?'commands':`commands[${e.index}]${e.path?'.'+e.path:''}`,e.hint);}
      const caps=sequenceCaptions(source.project);let last=Infinity;
      for(const [i,c] of (batch as {start_ms:number;end_ms:number}[]).entries()){
        if(c.end_ms>last) throw error('range_order',`commands[${i}]`,'Use disjoint ranges on the source sequence in descending order.');
        if(caps.some(x=>x.seqStartMs<c.end_ms&&x.seqEndMs>c.start_ms))throw error('caption_overlap',`commands[${i}]`,'Keep captioned time; shorten or omit this cut.');
        last=c.start_ms;
      }
      if(durationOf(out.project)<durationOf(source.project)*0.8)throw error('plan_limit','commands','At most 20% of the source duration may be removed in this workflow.');
      after=out.project;details=out.summary;
    }
    const changed=sha!==planDigest(after),suffix=' · 초안';
    const draft={...after,title:source.project.title.slice(0,160-suffix.length)+suffix};
    const core={schema:'plan/v1' as const,role:isCrew?'crew':'cut',project_id:source.id,expected_revision:source.revision,source_sha256:sha,result_sha256:planDigest(draft),...(isCrew?{crew_job_id:a.crew_job_id as string}:{commands:a.commands as unknown[]})};
    return {source,draft,plan:{...core,plan_id:planDigest(core)},preview:{dry_run:true,saved:false,changed,duration_ms_before:durationOf(source.project),duration_ms_after:durationOf(after),counts_before:counts(source.project),counts_after:counts(after),details,roles}};
  }
  return [{name:'preview_edit_plan',title:'편집안 검토',description:'Validate a cut-only command batch or a complete role-validated local crew job against a saved source. Returns plan/v1, reviewable changes, before/after and digest. Never saves or starts a provider.',readOnly:true,destructive:false,inputSchema:obj(input,['project_id','expected_revision']),handler:async a=>{const {plan,preview}=await compile(a);return {plan,preview};}},
    {name:'save_edit_plan',title:'검토한 새 초안 저장',description:'After the user reviews the preview, save its exact result as a NEW draft. Requires explicit consent and its matching plan digest. Stale, changed, partial and no-op plans are refused. Never edits a source, uploads or invokes a provider.',readOnly:false,destructive:false,inputSchema:obj({plan:{...planSchema,description:'The plan object exactly as preview_edit_plan returned it.'},consent:{type:'boolean',description:'True only after user approved saving this specific preview.'},confirm_plan_id:text('Digest explicitly confirmed by the user, not inferred from the plan.')},['plan']),handler:async a=>{
      const p=a.plan as Record<string,unknown>;
      if(a.consent!==true||a.confirm_plan_id!==p.plan_id)throw error('consent_required','confirm_plan_id','Review the preview and explicitly confirm its full plan_id.',403);
      const {source,draft,plan,preview}=await compile(p);
      if(planDigest(p)!==planDigest(plan))throw error('plan_changed','plan','The plan or result differs from the reviewed preview. Preview again.',409);
      if(!preview.changed)throw error('no_change','plan','No edits to save. Keep the original and do not create an empty draft.');
      // No await between this final read and the write. Crew lookup can yield; this final check cannot.
      const now=deps.open(source.id);if(now.revision!==source.revision||planDigest(now.project)!==plan.source_sha256)throw stale();
      const provenance:PlanProvenance={schema:'plan/v1',plan_id:plan.plan_id,source_revision:source.revision,source_sha256:plan.source_sha256,result_sha256:plan.result_sha256,role:plan.role,...('crew_job_id' in plan?{crew_job_id:plan.crew_job_id}:{})};
      return {...deps.writeNewDraft(source,draft,provenance),saved:true,provenance};
    }}];
}
