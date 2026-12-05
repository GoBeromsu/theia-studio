import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, expect, it, vi } from 'vitest';
import { registerEditorDirector, type DirectorJob } from '../src/editor/director.ts';
import { openTheiaStore } from '../src/theia-agent/store.ts';
import type { ModelRequest as RunArgs } from '../src/theia-agent/model-types.ts';

// Mock only the local model port. Do NOT substitute DirectorServices.run, the SDK, its worker, role evidence, or the validator.
const port = vi.hoisted(()=>({run:vi.fn(),list:vi.fn()}));
vi.mock('../src/theia-agent/native-provider.ts',()=>({nativeProviders:port.list,runNativeProvider:port.run,nativeProviderCheckedAt:()=>({}),probeNativeProvider:()=>null}));
vi.mock('../src/editor/director-provider.ts',()=>{throw Error('Retired CLI transport must never load');});
beforeEach(()=>vi.clearAllMocks());
it('the real default role route dispatches on Senpi and validates the model-selected command, never the original',async()=>{
  const root=await mkdtemp(join(tmpdir(),'theia-default-'));const app=Fastify();vi.stubEnv('CUTROOM_DIRECTOR_OFF','0');
  const p={version:1,title:'PRIVATE_TITLE',aspect:'16:9',muted:false,clips:[{id:'privateclip',assetId:'shore-1',inMs:0,outMs:3200}],captions:[{id:'privatecue',clipId:'privateclip',startMs:800,endMs:1800,text:'PRIVATE WORDS'}]};
  port.list.mockResolvedValue({providers:[{id:'offline',label:'stub',available:true,detail:'fixture'}],recommended:'offline'});
  port.run.mockImplementation(async(q:RunArgs)=>{for(const forbidden of ['privateclip','privatecue','PRIVATE WORDS','PRIVATE_TITLE',root])expect(q.prompt).not.toContain(forbidden);expect(q.images).toEqual([]);expect(q).not.toHaveProperty('theia');return {plan:{summary:'자막 타이밍 조정',commands:[{op:'edit_caption',caption_id:'cap1',start_ms:700,end_ms:1800}]},engine:'stubbed-first-party-port'};});
  try{
    registerEditorDirector(app,root); // production defaults, not an injected services object
    const s=await app.inject({method:'POST',url:'/editor/director/jobs',payload:{project:p,projectId:'fixture-id',role:'caption',instruction:'타이밍 확인',shareText:false,shareFrames:false,consent:true}});
    expect(s.statusCode,s.body).toBe(202);const id=s.json().id;
    const j=await vi.waitFor(async()=>{const job=(await app.inject('/editor/director/jobs/'+id)).json<DirectorJob>();expect(['ready','failed','cancelled']).toContain(job.status);return job;},{timeout:45_000,interval:40});
    expect(j.status,j.error).toBe('ready');expect(j.proposal?.project.captions[0]?.startMs).toBe(700);expect(p.captions[0]!.startMs).toBe(800);expect(port.run).toHaveBeenCalledTimes(1);
    const db=openTheiaStore(root);try{const run=db.read(id,'fixture-id')!;expect(run.events.filter(e=>e.type==='tool.end'&&e.ok).map(e=>e.name)).toEqual(['read_edit_evidence','submit_proposal']);expect(run.events.filter(e=>e.type==='provider.call')).toHaveLength(1);expect(run.state).toBe('ready');}finally{db.close();}
  }finally{await app.close();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});

it('an opted-in caption specialist selects a single excerpt and uses its actual window alias to propose a targeted edit',async()=>{
  const root=await mkdtemp(join(tmpdir(),'theia-default-target-')),app=Fastify();vi.stubEnv('CUTROOM_DIRECTOR_OFF','0');
  const project={version:1,title:'unshared-title',aspect:'16:9',muted:false,clips:[{id:'original-clip-id',assetId:'shore-1',inMs:0,outMs:3200}],captions:[
    {id:'original-first-id',clipId:'original-clip-id',startMs:100,endMs:700,text:'UNSELECTED LINE'},
    {id:'original-second-id',clipId:'original-clip-id',startMs:900,endMs:1700,text:'SELECTED LINE'}]};
  port.list.mockResolvedValue({providers:[{id:'offline',label:'stub',available:true,detail:'fixture'}],recommended:'offline'});let n=0;
  port.run.mockImplementation(async(q:RunArgs)=>{n++;for(const s of ['unshared-title','original-clip-id','original-first-id','original-second-id','UNSELECTED LINE',root])expect(q.prompt).not.toContain(s);expect(q.images).toEqual([]);
    if(n===1){expect(q.prompt).not.toContain('SELECTED LINE');expect(JSON.stringify(q.schema)).toContain('read_caption_window');return {plan:{action:{name:'read_caption_window',args:{offset:1,limit:1}}},engine:'offline'};}
    expect(n).toBe(2);expect(q.prompt).toContain('SELECTED LINE');const selected=q.prompt.match(/"caption_id":"(cap[1-9]\d*)"/)?.[1];expect(selected).toBe('cap2');return {plan:{summary:'두 번째 자막 교정',commands:[{op:'edit_caption',caption_id:selected,text:'교정된 두 번째 줄'}]},engine:'offline'};});
  try{registerEditorDirector(app,root);const start=await app.inject({method:'POST',url:'/editor/director/jobs',payload:{project,projectId:'alias-fixture',role:'caption',instruction:'두 번째 문장만 교정',contextTurns:2,consent:true,shareText:true,shareFrames:false}});expect(start.statusCode,start.body).toBe(202);const id=start.json().id;
    const result=await vi.waitFor(async()=>{const j=(await app.inject('/editor/director/jobs/'+id+'?projectId=alias-fixture')).json<DirectorJob>();expect(['ready','failed','cancelled']).toContain(j.status);return j;},{timeout:45_000,interval:40});
    expect(result.status,result.error).toBe('ready');expect(result.proposal?.project.captions.map(c=>[c.id,c.text])).toEqual([['original-first-id','UNSELECTED LINE'],['original-second-id','교정된 두 번째 줄']]);expect(project.captions[1]!.text).toBe('SELECTED LINE');expect(port.run).toHaveBeenCalledTimes(2);
    const db=openTheiaStore(root);try{const events=db.read(id,'alias-fixture')!.events;expect(events.filter(e=>e.type==='tool.end'&&e.ok).map(e=>e.name)).toEqual(['read_caption_window','submit_proposal']);expect(events.filter(e=>e.type==='provider.call')).toHaveLength(2);}finally{db.close();}
  }finally{await app.close();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});

it.each(['senpi','pi'] as const)('on %s, lets the trusted host add a role-scoped read without replacing the native runner, SDK or review rules',async runtime=>{
  vi.stubEnv('THEIA_AGENT_RUNTIME',runtime);vi.stubEnv('CUTROOM_DIRECTOR_OFF','0');
  const {createTheiaReadRegistry}=await import('../src/theia-agent/tools.ts');
  const registry=createTheiaReadRegistry(),calls:string[]=[],root=await mkdtemp(join(tmpdir(),'theia-custom-read-')),app=Fastify();
  const p={version:1,title:'PRIVATE',aspect:'16:9',muted:false,clips:[{id:'owner-clip',assetId:'shore-1',inMs:0,outMs:3200}],captions:[{id:'owner-cue',clipId:'owner-clip',startMs:100,endMs:800,text:'unshared'}]};
  registry.register({name:'read_duration_band',description:'Return only the duration of the scoped window.',roles:['caption'],scopes:['sequence','window'],projection:'summary',args:{unit:{type:'string',enum:['seconds']}},read:({summary},args)=>{calls.push(args.unit);return {roundedSeconds:summary.durationSecondsCeil??0};}});
  port.list.mockResolvedValue({providers:[{id:'lmstudio-local',label:'LM Studio',available:true,detail:'synthetic'}],recommended:'lmstudio-local'});
  let n=0;port.run.mockImplementation(async(q:RunArgs)=>{n++;if(n===1){expect(JSON.stringify(q.schema)).toContain('"seconds"');return {plan:{action:{name:'read_duration_band',args:{unit:'seconds'}}},engine:'fixture'};}
    expect(q.prompt).toContain('roundedSeconds');expect(q.prompt).not.toContain('owner-cue');return {plan:{summary:'변경 없음',commands:[]},engine:'fixture'};});
  try {registerEditorDirector(app,root,undefined,registry);const body={project:p,projectId:'host-read',role:'caption',consent:true,contextTurns:2,shareFrames:false,shareText:false,instruction:'구간 확인',nativeOnly:true};
    expect((await app.inject({method:'POST',url:'/editor/director/jobs',payload:{...body,registry:{}}})).statusCode).toBe(400);
    const begin=await app.inject({method:'POST',url:'/editor/director/jobs',payload:body});expect(begin.statusCode,begin.body).toBe(202);const id=begin.json().id;
    const j=await vi.waitFor(async()=>{const v=(await app.inject('/editor/director/jobs/'+id)).json<DirectorJob>();expect(['ready','failed']).toContain(v.status);return v;},{timeout:45_000,interval:40});
    expect(j.status,j.error).toBe('ready');expect(calls).toEqual(['seconds']);expect(n).toBe(2);expect(p.clips[0]!.outMs).toBe(3200);
    const db=openTheiaStore(root);try{const ev=db.read(id,'host-read')!.events;expect(ev.filter(x=>x.type==='tool.end').map(x=>x.name)).toEqual(['trusted_read','submit_proposal']);expect(ev).toContainEqual(expect.objectContaining({type:'runtime.completed',name:runtime}));}finally{db.close();}
  }finally{await app.close();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
