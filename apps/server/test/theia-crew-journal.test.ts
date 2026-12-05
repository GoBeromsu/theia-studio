import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { registerCrew, type CrewJob } from '../src/editor/crew.ts';
import type { RoleRun } from '../src/editor/agents.ts';
import type { Flight } from '../src/editor/director.ts';
import { openTheiaStore, type TheiaStore } from '../src/theia-agent/store.ts';
import { buildContextTools, makeAgentContext } from '../src/theia-agent/context.ts';
import { registerTheiaLedger } from '../src/theia-agent/ledger.ts';
import { planDigest } from '../src/editor/standalone-plan.ts';

// All inputs are synthetic. The caption role only needs timing, not a decoder or a model.
const project: EditorProject = {version:1,title:'private fixture title',aspect:'16:9',muted:false,
  clips:[{id:'privateclip',assetId:'shore-1',inMs:0,outMs:3200}],
  captions:[{id:'privatecaption',clipId:'privateclip',startMs:800,endMs:1800,text:'PRIVATE CUE WORDS'}]};
const baseFingerprint=planDigest(project);
const body={project,projectId:'project_one',baseFingerprint,roles:['caption'],instruction:'Fix the timing',shareFrames:false,shareText:false,consent:true};
const result={plan:{summary:'합성 자막 타이밍',commands:[{op:'edit_caption',caption_id:'cap1',start_ms:700,end_ms:1800}]},engine:'fixture'};
const cleanup: (()=>Promise<void>)[]=[];
afterEach(async()=>{ for (const f of cleanup.splice(0).reverse()) await f(); });
async function rootDir() { const dir=await mkdtemp(join(tmpdir(),'theia-crew-journal-')); cleanup.push(()=>rm(dir,{recursive:true,force:true})); return dir; }
function server(root:string,store:TheiaStore,run:RoleRun, withReview=false) {
  const app=Fastify(), flight:Flight={current:null,closing:false};
  const review=withReview?registerTheiaLedger(app,root):undefined;
  const available=vi.fn(async()=>({providers:[{id:'mock',label:'mock',available:true,detail:'fixture'}],recommended:'mock'}));
  registerCrew(app,root,{flight,store:()=>store,available,run,analysis:{loudness:async()=>[],silence:async()=>[]}});
  let closed=false; const close=async()=>{ if(closed)return; closed=true;flight.closing=true;flight.current?.abort.abort();await flight.current?.done;await app.close();review?.close();store.close(); };
  cleanup.push(close);
  const post=(payload:Record<string,unknown>,url='/editor/crew/jobs')=>app.inject({method:'POST',url,payload});
  const get=(url:string)=>app.inject({method:'GET',url});
  const end=async(id:string)=>{ for(let i=0;i<400;i++){const j=(await get('/editor/crew/jobs/'+id)).json<CrewJob>();if(j.status !== 'running')return j;await new Promise(r=>setTimeout(r,10));}throw Error('fixture crew did not finish'); };
  return {app,available,close,post,get,end};
}

it('binds the approved window, persists the validated crew result, and recovers from a fresh server without spending or exposing another project',async()=>{
  const root=await rootDir(),store=openTheiaStore(root);
  const mock=vi.fn<RoleRun>(async req=>{
    const scope=req.theia!;
    expect(scope).toMatchObject({role:'caption',projectId:'project_one',contextTurns:2,brief:{consent:true,shareText:false,shareFrames:false},evidence:{projectId:'project_one'}});
    expect(scope.brief).not.toHaveProperty('project');
    const encoded=JSON.stringify(scope);for(const s of [baseFingerprint,project.title,'privatecaption','privateclip','PRIVATE CUE WORDS'])expect(encoded).not.toContain(s);
    // This fake transport reproduces host callbacks, not a provider or billing call.
    await scope.beforeProviderCall?.();scope.onEvent?.({type:'provider.call',turn:1});
    scope.onEvent?.({type:'tool.start',name:'read_timeline_summary'});scope.onEvent?.({type:'tool.end',name:'read_timeline_summary',ok:true});
    scope.onEvent?.({type:'tool.start',name:'untrusted user text'}); // inert, not a ledger string
    await scope.beforeProviderCall?.();scope.onEvent?.({type:'provider.call',turn:2});
    return result;
  });
  const s1=server(root,store,mock);
  const regular=await s1.post(body,'/editor/crew/plan');expect(regular.json().maxProviderCalls).toBeUndefined();
  const adaptive=await s1.post({...body,contextTurns:2},'/editor/crew/plan');expect(adaptive.json()).toMatchObject({total:1,contextTurns:2,maxProviderCalls:2});
  expect(s1.available).not.toHaveBeenCalled();expect(mock).not.toHaveBeenCalled();
  for(const invalid of [{contextTurns:3},{contextTurns:'2'},{baseFingerprint:baseFingerprint+'0'}])expect((await s1.post({...body,...invalid})).statusCode).toBe(400);
  const submitted=await s1.post({...body,contextTurns:2});expect(submitted.statusCode,submitted.body).toBe(202);const id:string=submitted.json().id;
  const live=await s1.end(id);expect(live).toMatchObject({status:'ready',providerCalls:2,maxProviderCalls:2});expect(JSON.stringify(live)).not.toContain(baseFingerprint);
  expect(live.proposal?.project.captions[0]?.startMs).toBe(700);expect(project.captions[0]?.startMs).toBe(800);
  const stored=store.read(id,'project_one');expect(stored?.state).toBe('ready');expect(stored?.baseFingerprint).toBe(baseFingerprint);
  expect(stored?.events.map(e=>e.type)).toEqual(['provider.call','tool.start','tool.end','provider.call']);expect(stored?.snapshot).toBeDefined();
  await s1.close();
  const restarted=openTheiaStore(root); restarted.interruptRunning();const read=vi.spyOn(restarted,'read');
  const noTransport=vi.fn<RoleRun>(async()=>{throw Error('a read must never buy a model call');});const s2=server(root,restarted,noTransport,true);
  const latest=(await s2.get('/editor/crew/jobs/latest?projectId=project_one')).json().job;
  expect(latest).toMatchObject({id,status:'ready'});expect(latest).not.toHaveProperty('proposal');expect(read).not.toHaveBeenCalled();
  expect((await s2.get('/editor/crew/jobs/latest?projectId=other')).json().job).toBeNull();
  // Guard both verbs and both unscoped and scoped legacy callers: no status request even reads the payload.
  for(const method of ['GET','DELETE'] as const) {
    for(const query of ['', '?projectId=project_one']) {
      const status=await s2.app.inject({method,url:'/editor/crew/jobs/'+id+query});
      expect(status.statusCode).toBe(200);expect(status.json()).toMatchObject({id,status:'ready',projectId:'project_one',agents:[],calls:[]});
      for(const value of ['proposal','snapshot',baseFingerprint,project.title,'PRIVATE CUE WORDS'])expect(status.body).not.toContain(value);
    }
    expect((await s2.app.inject({method,url:'/editor/crew/jobs/'+id+'?projectId=other'})).statusCode).toBe(404);
  }
  expect(read).not.toHaveBeenCalled();
  const review=(projectId:string,baseFingerprint:string)=>s2.post({projectId,baseFingerprint},'/editor/agent/runs/'+id+'/review');
  const wrongProject=await review('other',baseFingerprint);expect(wrongProject.statusCode).toBe(404);expect(wrongProject.json()).not.toHaveProperty('proposal');
  const changed=structuredClone(project);changed.captions[0]!.text='changed after restart';
  const stale=await review('project_one',planDigest(changed));expect(stale.statusCode).toBe(409);expect(stale.json()).not.toHaveProperty('proposal');
  const checked=await review('project_one',baseFingerprint);expect(checked.statusCode,checked.body).toBe(200);expect(checked.json()).toEqual({kind:'crew',proposal:live.proposal});
  expect(checked.body).not.toContain(baseFingerprint);expect(noTransport).not.toHaveBeenCalled();expect(s2.available).not.toHaveBeenCalled();
});

it('enforces the approved cumulative transport ceiling, survives ledger failures, and frees the flight without leaking native errors',async()=>{
  const root=await rootDir(),store=openTheiaStore(root);
  const badBegin=vi.spyOn(store,'begin').mockImplementationOnce(()=>{throw Error('/private/fixture-never-echo');});
  let charged=0;const run=vi.fn<RoleRun>(async req=>{for(let i=0;i<3;i++){await req.theia!.beforeProviderCall?.();charged++;}return result;});
  const s=server(root,store,run);const fail=await s.post(body);expect(fail.statusCode).toBe(503);expect(fail.body).not.toContain('/private/');expect(run).not.toHaveBeenCalled();
  badBegin.mockRestore();const after=await s.post({...body,contextTurns:2});expect(after.statusCode).toBe(202);const j=await s.end(after.json().id);
  expect(j).toMatchObject({status:'failed',providerCalls:2,maxProviderCalls:2});expect(charged).toBe(2);expect(j.proposal).toBeUndefined();expect(store.read(j.id)?.state).toBe('failed');
  const finish=vi.spyOn(store,'finish').mockImplementationOnce(()=>{throw Error('/private/must-not-leak');});
  const again=await s.post(body);expect(again.statusCode).toBe(202);const failedSave=await s.end(again.json().id);expect(failedSave.status).toBe('failed');expect(failedSave.proposal).toBeUndefined();expect(JSON.stringify(failedSave)).not.toContain('/private/');
  expect(store.read(failedSave.id)?.state).toBe('failed');finish.mockRestore();
});

it('presents separate caption windows to translate while audio in the same consented crew cannot see any caption words',async()=>{
  const root=await rootDir(), store=openTheiaStore(root), p=structuredClone(project);
  p.clips = Array.from({length:62},(_,i)=>({id:'privatec'+i,assetId:'shore-1',inMs:0,outMs:2000}));
  p.captions = p.clips.map((c,i)=>({id:'privateline'+i,clipId:c.id,startMs:200,endMs:1100,text:`fixture word ${i}.`}));
  const spans: {lo:number;hi:number;words:string[]}[]=[];let audioOnly=false;
  const mock=vi.fn<RoleRun>(async req=>{
    const s=req.theia!, ctx=makeAgentContext(s), readers=buildContextTools(ctx), read=readers.find(x=>x.name==='read_caption_window');
    expect(s.brief).not.toHaveProperty('project');expect(s.evidence?.projectId).toBe(body.projectId);
    const data=s.evidence?.data as {window?:{startMs:number;endMs:number};captions?:{startMs:number;endMs:number;text:string}[]};
    if(s.role==='audio') {audioOnly=true;expect(s.brief?.shareText).toBe(false);expect(read).toBeUndefined();expect(JSON.stringify(data)).not.toContain('fixture word');}
    else {
      expect(s.role).toBe('translate');expect(ctx.summary.scope).toBe('window');expect(read).toBeDefined();
      const segment=data.window!, cues=data.captions!;
      for(const c of cues)expect(c.startMs >= segment.startMs && c.endMs <= segment.endMs).toBe(true);
      spans.push({lo:segment.startMs,hi:segment.endMs,words:cues.map(c=>c.text)});
    }
    return {plan:{summary:'검토',commands:[]},engine:'fixture'};
  });
  const s=server(root,store,mock),job=await s.post({...body,roles:['translate','audio'],project:p,shareText:true,languages:['en']});expect(job.statusCode,job.body).toBe(202);
  const done=await s.end(job.json().id);expect(done.status).toBe('ready');expect(audioOnly).toBe(true);
  spans.sort((a,b)=>a.lo-b.lo);expect(spans.length).toBeGreaterThan(1);expect(spans[0]!.hi).toBe(spans[1]!.lo);
  expect(spans.flatMap(w=>w.words)).toEqual(p.captions.map(c=>c.text));
});

it('maps abandoned crew to cancellation without replay and never treats a director run as crew',async()=>{
  const root=await rootDir(),old=openTheiaStore(root);
  old.begin({id:'abandoned',kind:'crew',projectId:'recover'});old.begin({id:'not_crew',kind:'director',projectId:'recover'});old.close();
  const next=openTheiaStore(root);next.interruptRunning();const run=vi.fn<RoleRun>(async()=>result);const s=server(root,next,run);
  const read=vi.spyOn(next,'read');
  for(const method of ['GET','DELETE'] as const) expect((await s.app.inject({method,url:'/editor/crew/jobs/not_crew?projectId=recover'})).statusCode).toBe(404);
  const latest=await s.get('/editor/crew/jobs/latest?projectId=recover');expect(latest.json().job).toMatchObject({id:'abandoned',status:'cancelled'});
  expect((await s.get('/editor/crew/jobs/abandoned')).json().message).toContain('다시 호출하지');expect(read).not.toHaveBeenCalled();expect(run).not.toHaveBeenCalled();expect(s.available).not.toHaveBeenCalled();
});

it('refuses to cancel a live crew owned by another server without loading its payload or changing its state',async()=>{
  const root=await rootDir(),owner=openTheiaStore(root);cleanup.push(async()=>owner.close());
  owner.begin({id:'still_running',kind:'crew',projectId:'project_one'});
  const observer=openTheiaStore(root);observer.interruptRunning();const read=vi.spyOn(observer,'read');
  const run=vi.fn<RoleRun>(async()=>result),s=server(root,observer,run);
  expect((await s.get('/editor/crew/jobs/still_running?projectId=project_one')).json()).toMatchObject({status:'running'});
  expect((await s.app.inject({method:'DELETE',url:'/editor/crew/jobs/still_running?projectId=other'})).statusCode).toBe(404);
  const cancel=await s.app.inject({method:'DELETE',url:'/editor/crew/jobs/still_running?projectId=project_one'});
  expect(cancel.statusCode).toBe(409);expect(owner.metadata('still_running','crew','project_one')?.state).toBe('running');
  expect(read).not.toHaveBeenCalled();expect(run).not.toHaveBeenCalled();expect(s.available).not.toHaveBeenCalled();
});
