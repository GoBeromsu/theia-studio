import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, it, expect, vi } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { createTheiaRunner, type TheiaEvent, type TheiaRequest } from '../src/theia-agent/host.ts';
import type { ModelTransport as SubscriptionTransport } from '../src/theia-agent/model-types.ts';
import { registerEditorDirector, type DirectorJob } from '../src/editor/director.ts';
import { editorProjectStore } from '../src/editor/projects.ts';
import { planDigest } from '../src/editor/standalone-plan.ts';
import { openTheiaStore } from '../src/theia-agent/store.ts';
import { updateAgentSettings } from '../src/editor/agent-settings.ts';

const p:EditorProject={version:1,title:'UNSHARED_TITLE',aspect:'16:9',muted:false,clips:[{id:'privateclip',assetId:'shore-1',inMs:1000,outMs:6500}],captions:[{id:'privatecue',clipId:'privateclip',startMs:1600,endMs:2400,text:'검토할 문장입니다.'}]};
const example={summary:'짧은 도입부',segments:[{clip:0,inMs:1100,outMs:5500,reason:'도입부 검토'}],graphics:[],captions:[]};
const provider='test-offline';
const answer={plan:example,engine:'offline-transport'};
const states=async()=>({providers:[{id:provider,label:'offline',available:true,detail:'mock'}],recommended:provider});
const packet='APPROVED WINDOW ONLY';
const baseReq=(scope:Partial<NonNullable<TheiaRequest['theia']>>={}):TheiaRequest=>({provider,prompt:packet,images:[],schema:{type:'object',properties:{summary:{type:'string'}},required:['summary'],additionalProperties:false},cwd:'/tmp',signal:new AbortController().signal,theia:{role:'director',projectId:'project-1',instruction:'편집안을 제안해 주세요',brief:{project:p,consent:true,shareText:false,shareFrames:false},...scope}});
async function waitForJob(app:FastifyInstance,id:string) {return vi.waitFor(async()=>{const job=(await app.inject('/editor/director/jobs/'+id)).json<DirectorJob>();expect(['ready','cancelled','failed']).toContain(job.status);return job;},{timeout:45_000,interval:40});}

describe('Theia production host with a real, pinned Senpi SDK and a synthetic subscription',()=>{
  it('single-call compatibility: local evidence and terminal proposal via SDK, one metered call, no CLI paths/IDs in the prompt',async()=>{
    const calls:TheiaEvent[]=[];const transport=vi.fn<SubscriptionTransport>(async q=>{expect(q.prompt).toBe(packet);expect(q.images).toEqual([]);expect(q).not.toHaveProperty('theia');return answer;});
    expect(await createTheiaRunner(transport)(baseReq({onEvent:e=>calls.push(e)}))).toEqual(answer);
    expect(transport).toHaveBeenCalledTimes(1);expect(calls.filter(e=>e.type==='provider.call')).toHaveLength(1);
    expect(calls.filter(e=>e.type==='tool.end' && e.ok).map(e=>e.name)).toEqual(['read_edit_evidence','submit_proposal']);
  });
  it('with separate consent, asks for a bounded caption page and sends only the selected text on the final decision',async()=>{
    const capture:TheiaEvent[]=[];let n=0;
    const run=createTheiaRunner(async q=>{n++;expect(q.images).toEqual([]);for(const word of ['UNSHARED_TITLE','privateclip','privatecue','shore-1','project-1',packet,'/Users/'])expect(q.prompt).not.toContain(word);
      if(n===1){expect(q.prompt).not.toContain(p.captions[0]!.text);expect(JSON.stringify(q.schema)).toContain('read_caption_window');return {plan:{action:{name:'read_caption_window',args:{offset:0,limit:1}}},engine:'offline'};}
      expect(q.prompt).toContain(p.captions[0]!.text);return answer;});
    const result=await run(baseReq({contextTurns:2,brief:{consent:true,shareText:true,shareFrames:false,project:p},onEvent:e=>capture.push(e)}));
    expect(result).toEqual(answer);expect(n).toBe(2);expect(capture.filter(e=>e.type==='tool.end').map(e=>e.name)).toEqual(['read_caption_window','submit_proposal']);
  });
  it('does not spend the optional second call when the first decision submits; unauthorised writes/reads never dispatch',async()=>{
    const immediate=vi.fn<SubscriptionTransport>(async()=>({plan:{action:{name:'submit_proposal',args:example}},engine:'offline'}));
    expect((await createTheiaRunner(immediate)(baseReq({contextTurns:2}))).plan).toEqual(example);expect(immediate).toHaveBeenCalledTimes(1);
    const denied=vi.fn<SubscriptionTransport>(async()=>({plan:{action:{name:'save_edit_plan',args:{}}},engine:'offline'}));
    await expect(createTheiaRunner(denied)(baseReq({contextTurns:2}))).rejects.toMatchObject({code:'theia_invalid_decision'});expect(denied).toHaveBeenCalledTimes(1);
    const never=vi.fn<SubscriptionTransport>();const safe=createTheiaRunner(never);
    await expect(safe(baseReq({brief:{consent:false}}))).rejects.toMatchObject({code:'director_consent'});
    await expect(safe(baseReq({evidence:{projectId:'another-project',data:{}}}))).rejects.toMatchObject({code:'theia_invalid_decision'});
    await expect(safe({...baseReq(),images:['/not-a-consented-frame']})).rejects.toMatchObject({code:'theia_invalid_decision'});expect(never).not.toHaveBeenCalled();
  });
  it('reopens a validated proposal after server restart with the exact base only, without spending, editing, or persisting a request',async()=>{
    const root=await mkdtemp(join(tmpdir(),'theia-production-host-'));const id=randomUUID();const transport=vi.fn<SubscriptionTransport>(async()=>answer);
    const setup=()=>{const app=Fastify();registerEditorDirector(app,root,{providers:states,run:createTheiaRunner(transport),evidence:async()=>({prompt:packet,images:[]})});return app;};let app=setup();
    try{
      const source=editorProjectStore(root),file=source.write(id,1,p),before=await readFile(source.file(id));const fingerprint=planDigest(p);const jobBody={project:p,projectId:id,provider,instruction:'PRIVATE TASK NEVER JOURNAL',shareText:false,shareFrames:false,consent:true,baseFingerprint:fingerprint};
      expect((await app.inject({method:'POST',url:'/editor/director/jobs',payload:{...jobBody,consent:false}})).statusCode).toBe(409);
      const start=await app.inject({method:'POST',url:'/editor/director/jobs',payload:jobBody});expect(start.statusCode,start.body).toBe(202);const job=start.json<{id:string}>().id;
      expect(await waitForJob(app,job)).toMatchObject({status:'ready',proposal:{project:{clips:[{inMs:1100,outMs:5500}]}}});expect(transport).toHaveBeenCalledTimes(1);
      const listing=(await app.inject('/editor/agent/runs?projectId='+id)).json();expect(listing).toMatchObject({runtime:'senpi',agent:{name:'Theia'},runs:[{id:job,kind:'director',state:'ready'}]});expect(JSON.stringify(listing)).not.toContain('proposal');expect(JSON.stringify(listing)).not.toContain(fingerprint);
      await app.close();app=setup();expect((await app.inject('/editor/agent/runs?projectId='+id)).json().agent).toEqual(listing.agent);expect((await app.inject('/editor/agent/runs?projectId=other')).json().runs).toEqual([]);
      const byId='/editor/director/jobs/'+job;
      for(const method of ['GET','DELETE'] as const){const good=await app.inject({method,url:byId+'?projectId='+id});expect(good.statusCode).toBe(200);expect(good.json()).toMatchObject({id:job,status:'ready'});expect(good.json()).not.toHaveProperty('proposal');expect((await app.inject({method,url:byId+'?projectId=other'})).statusCode).toBe(404);}
      expect((await app.inject(byId)).json()).not.toHaveProperty('proposal');
      const inspect=(projectId:string,baseFingerprint:string)=>app.inject({method:'POST',url:'/editor/agent/runs/'+job+'/review',payload:{projectId,baseFingerprint}});
      const recovered=await inspect(id,fingerprint);expect(recovered.statusCode,recovered.body).toBe(200);expect(recovered.json()).toMatchObject({kind:'director',proposal:{engine:answer.engine,project:{clips:[{inMs:1100}]}}});
      expect((await inspect('other',fingerprint)).statusCode).toBe(404);expect((await inspect(id,planDigest({...p,captions:[{...p.captions[0]!,text:'사람이 바꾼 내용'}]}))).statusCode).toBe(409);
      expect(await readFile(source.file(id))).toEqual(before);expect(source.list()).toHaveLength(1);expect(source.read(id)).toEqual(file);expect(transport).toHaveBeenCalledTimes(1);
      const ledger=openTheiaStore(root);try{const read=ledger.read(job,id)!;expect(read.events.filter(e=>e.type==='provider.call')).toHaveLength(1);expect(read.events.filter(e=>e.type==='tool.end').map(e=>e.name)).toEqual(['read_edit_evidence','submit_proposal']);expect(JSON.stringify(read)).not.toContain('PRIVATE TASK NEVER JOURNAL');}finally{ledger.close();}
      expect(await readdir(root)).not.toContain('renders');
    }finally{await app.close();await rm(root,{recursive:true,force:true});}
  });
  it('creates an empty editor root lazily; polling and cancelling a job on a different project or server never touches the owner',async()=>{
    const parent=await mkdtemp(join(tmpdir(),'theia-two-editors-'));const root=join(parent,'fresh','editor');
    const app=Fastify(),observer=Fastify();let entered=false,aborted=false;
    const run:SubscriptionTransport=async({signal})=>{entered=true;return new Promise((_ok,no)=>signal.addEventListener('abort',()=>{aborted=true;no(Error('cancelled'));},{once:true}));};
    const services={providers:states,run,evidence:async()=>({prompt:packet,images:[]})};registerEditorDirector(app,root,services);registerEditorDirector(observer,root,services);
    try{await expect(stat(root)).rejects.toMatchObject({code:'ENOENT'});const list=await app.inject('/editor/agent/runs?projectId=p');expect(list.statusCode).toBe(200);expect(list.json().runs).toEqual([]);expect((await stat(join(root,'agent','agent.db'))).isFile()).toBe(true);
      const s=await app.inject({method:'POST',url:'/editor/director/jobs',payload:{project:p,projectId:'p',provider,consent:true,shareText:false,shareFrames:false,instruction:'fixture'}});expect(s.statusCode,s.body).toBe(202);await vi.waitFor(()=>expect(entered).toBe(true));const byId='/editor/director/jobs/'+s.json().id;
      for(const instance of [app,observer])for(const method of ['GET','DELETE'] as const)expect((await instance.inject({method,url:byId+'?projectId=other'})).statusCode).toBe(404);
      expect((await observer.inject({method:'DELETE',url:byId+'?projectId=p'})).statusCode).toBe(409);expect(aborted).toBe(false);expect((await app.inject({method:'DELETE',url:byId+'?projectId=p'})).json().status).toBe('cancelled');await vi.waitFor(()=>expect(aborted).toBe(true));
    }finally{await observer.close();await app.close();await rm(parent,{recursive:true,force:true});}
  });
  it('revoking the selected subscription between decisions prevents the second call, with no fallback',async()=>{
    const root=await mkdtemp(join(tmpdir(),'theia-revoked-'));const app=Fastify();let n=0;
    const run=createTheiaRunner(async()=>{n++;await updateAgentSettings(root,s=>({...s,connections:{inbound:true,disconnected:[provider]}}));return {plan:{action:{name:'read_edit_evidence',args:{}}},engine:'offline'};});
    registerEditorDirector(app,root,{providers:states,run,evidence:async()=>({prompt:packet,images:[]})});
    try{const j=await app.inject({method:'POST',url:'/editor/director/jobs',payload:{project:p,provider,contextTurns:2,consent:true,shareText:false,shareFrames:false,instruction:'fixture'}});expect(j.statusCode).toBe(202);expect(await waitForJob(app,j.json().id)).toMatchObject({status:'failed'});expect(n).toBe(1);}finally{await app.close();await rm(root,{recursive:true,force:true});}
  });
});
