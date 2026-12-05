import {it,expect} from 'vitest';
import Fastify from 'fastify';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {registerEditorTools} from '../src/editor/tools.ts';
import {registerEditorProjects,editorProjectStore} from '../src/editor/projects.ts';
import {captureCrewSource,planDigest} from '../src/editor/standalone-plan.ts';
import {registerEditorDirector} from '../src/editor/director.ts';
const cli=fileURLToPath(new URL('../../../scripts/cutroom.mjs',import.meta.url));
it('standalone app: preview with mock proposal, refuse missing consent, changed, forbidden and stale commands; save new draft only',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cutroom-standalone-')),app=Fastify();try{
 registerEditorProjects(app,root);const tools=registerEditorTools(app,root,{analyzeSilence:async()=>[{clipId:'a',ranges:[{startMs:1200,endMs:2200}]}],analyzeLoudness:async()=>[]});
 const url=await app.listen({host:'127.0.0.1',port:0}),store=editorProjectStore(root),src=store.write('coastline',1,{version:1,title:'Acceptance',aspect:'16:9',muted:false,clips:[{id:'a',assetId:'shore-1',inMs:0,outMs:7000}],captions:[]}),before=readFileSync(store.file(src.id)),file=join(root,'plan.json');
 const run=async(...a:string[])=>{try{return JSON.parse((await promisify(execFile)(process.execPath,[cli,'workflow',...a],{env:{...process.env,STUDIO_API_URL:url}})).stdout);}catch(e){return JSON.parse((e as {stdout:string}).stdout);}};
 const p=await run('preview',src.id,'--provider','mock','--out',file);expect(p.error).toBeUndefined();expect(p.preview).toMatchObject({saved:false,duration_ms_before:7000,duration_ms_after:6300});expect(p.calls.map((r:{name:string})=>r.name)).toEqual(['get_project','analyze_silence','preview_edit_plan']);expect(p.provider_proposal.external_calls).toBe(0);expect(store.list()).toHaveLength(1);
 expect((await run('save',file)).error.code).toBe('consent_required');const save={plan:p.plan,consent:true,confirm_plan_id:p.plan.plan_id};
 await expect(tools.call('save_edit_plan',{...save,plan:{...p.plan,commands:[{op:'ripple_delete',start_ms:1000,end_ms:1100}]}})).rejects.toMatchObject({failure:{code:'plan_changed'}});
 await expect(tools.call('preview_edit_plan',{project_id:src.id,expected_revision:1,commands:[{op:'set_audio',clip_id:'a',muted:true}]})).rejects.toMatchObject({failure:{code:'op_not_allowed'}});
 expect(store.list()).toHaveLength(1);const s=(await run('save',file,'--confirm',p.plan.plan_id)).saved;expect(s.draft_id).not.toBe(src.id);const draft=await tools.call('get_project',{project_id:s.draft_id});expect(draft).toMatchObject({is_draft:true,source_id:src.id,revision:1,duration_ms:6300,plan_provenance:{plan_id:p.plan.plan_id}});expect(planDigest(draft.project)).toBe(p.plan.result_sha256);expect((await run('save',file,'--confirm',p.plan.plan_id)).saved.draft_id).toBe(s.draft_id);expect(store.list()).toHaveLength(2);expect(readFileSync(store.file(src.id))).toEqual(before);
 store.write(src.id,2,src.project);expect((await run('save',file,'--confirm',p.plan.plan_id)).error.code).toBe('stale_revision');expect(store.list()).toHaveLength(2);
 }finally{await app.close();rmSync(root,{recursive:true,force:true});}
});
it('actual crew route + prompt + validation with fake provider: preflight costs zero, consent for one job, reviewed draft, unchanged source',async()=>{
 const root=mkdtempSync(join(tmpdir(),'cutroom-crew-workflow-')),app=Fastify();try{
 const store=editorProjectStore(root),source=store.write('coastline',1,{version:1,title:'Voice',aspect:'16:9',muted:false,clips:[{id:'a',assetId:'shore-1',inMs:0,outMs:4000}],captions:[]});let n=0;
 registerEditorDirector(app,root,{providers:async()=>({providers:[{id:'lmstudio-local',label:'test only',available:true,detail:'local mock',defaultModel:'fixture'}],recommended:'lmstudio-local'}),run:async(req)=>{expect(req.provider).toBe('lmstudio-local');expect(req.model).toBe('fixture');n++;return {plan:{summary:'클립 한 개의 음량을 낮추는 안입니다.',commands:[{op:'set_audio',clip_id:'c1',gain_db:-3}]},engine:'mock'};},evidence:async()=>({prompt:'',images:[]}),analysis:{loudness:async()=>[{clipId:'a',integratedLufs:-13,truePeakDb:-1}],silence:async()=>[]}});
 registerEditorProjects(app,root);registerEditorTools(app,root);const url=await app.listen({host:'127.0.0.1',port:0});const run=async(...a:string[])=>{try{return JSON.parse((await promisify(execFile)(process.execPath,[cli,'workflow',...a],{env:{...process.env,STUDIO_API_URL:url}})).stdout);}catch(e){return JSON.parse((e as {stdout:string}).stdout);}};
 const flags=['coastline','--roles','audio','--brief','-3dB','--share-text','no','--share-frames','no'];flags[4]='lower gain';
 expect((await run('crew-plan',...flags)).error).toBeUndefined();expect((await run('crew-start',...flags)).error.code).toBe('consent_required');expect(n).toBe(0);
 const started=await run('crew-start',...flags,'--consent-provider');expect(started.error).toBeUndefined();const id=started.result.job_id;let status=await run('crew-status',id);for(let i=0;i<60&&status.result.status==='running';i++){await new Promise(r=>setTimeout(r,30));status=await run('crew-status',id);}expect(status.result).toMatchObject({status:'ready',source:captureCrewSource(root,'coastline',source.project)});expect(n).toBe(1);
 const f=join(root,'crew.json'),p=await run('crew-preview',id,'--out',f);expect(p.error).toBeUndefined();expect(p.plan.role).toBe('crew');const s=await run('save',f,'--confirm',p.plan.plan_id);expect(s.saved).toBeTruthy();expect(store.read(s.saved.draft_id).project.clips[0]?.audio?.gainDb).toBe(-3);expect(store.read('coastline')).toEqual(source);
 }finally{await app.close();rmSync(root,{recursive:true,force:true});}
},30_000);
