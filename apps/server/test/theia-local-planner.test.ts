import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingHttpHeaders, type RequestOptions, type Server } from 'node:http';
import type { createNativeProviderLayer } from '../src/theia-agent/native-provider.ts';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { createCommandAssistant, type PlannerTransport } from '../src/editor/assist-local-planner.ts';
import { registerEditorAssist } from '../src/editor/assist.ts';
import * as sdk from '../src/theia-agent/runtime.mjs';

// Synthetic timeline, no actual footage, inference, credentials or user services.
const p:EditorProject={version:1,aspect:'16:9',muted:false,title:'private-original',clips:[{id:'private-clip',assetId:'fake-media',inMs:1000,outMs:6000}],captions:[]};
const instruction='Shave one tenth of a second from the intro, please.';
const settings={CUTROOM_LOCAL_LLM:'lmstudio',CUTROOM_LOCAL_MODEL:'fake-local'};
const reply=(ops:unknown)=>({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({ops})}}]});
const trim=reply([{op:'trim_front',durationMs:100}]);
type NativeIO = NonNullable<NonNullable<Parameters<typeof createNativeProviderLayer>[0]>['request']>;
// Fail closed even if a fixture is not installed. Never bind to or send to either real model port.
const { socket } = vi.hoisted(() => ({ socket: vi.fn<NativeIO>(() => { throw new Error('Unrouted test request'); }) }));
vi.mock('node:http',async original => ({...await original<typeof import('node:http')>(),request:socket}));
const servers: Server[] = [];
beforeEach(() => {
  for (const key of ['THEIA_AGENT_RUNTIME','THEIA_LMSTUDIO_MODEL','THEIA_OLLAMA_MODEL','THEIA_NATIVE_DEFAULT','CUTROOM_LOCAL_LLM','CUTROOM_LOCAL_MODEL']) vi.stubEnv(key,undefined);
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s=>new Promise<void>(r=>{s.close(()=>r());s.closeAllConnections();})));
  socket.mockReset();vi.restoreAllMocks();vi.unstubAllEnvs();
});

it('uses the actual credential-free SDK tool loop and just one anonymized local decision',async()=>{
  const runSDK=vi.spyOn(sdk,'runTheiaSession'); // call through to the real worker, not a fixture engine
  const post=vi.fn<PlannerTransport>(async(port,data,signal)=>{
    expect(port).toBe(1234);expect(signal?.aborted).toBe(false);
    const wire=JSON.parse(data);expect(wire).not.toHaveProperty('tools');expect(wire).not.toHaveProperty('images');
    for(const secret of [p.title,p.clips[0]!.id,p.clips[0]!.assetId])expect(data).not.toContain(secret);
    expect(JSON.parse(wire.messages[1].content).clips).toEqual([{id:'c1',startMs:0,endMs:5000}]);return trim;
  });
  const result=await createCommandAssistant(post,settings)(p,instruction);
  expect(result).toMatchObject({engine:'local-llm/lmstudio/fake-local',project:{clips:[{inMs:1100}]}});expect(p.clips[0]!.inMs).toBe(1000);
  expect(post).toHaveBeenCalledTimes(1);expect(runSDK).toHaveBeenCalledTimes(1);
  expect(await runSDK.mock.results[0]!.value).toMatchObject({runtime:'senpi',modelTurns:2,toolCalls:['read_edit_evidence','submit_proposal']});
  expect(runSDK.mock.calls[0]![0].tools.map(t=>t.name)).toEqual(['read_edit_evidence','submit_proposal']);
});

it('grammar, missing consent and invalid commands do not start the SDK; an unusable SDK cannot trigger fallback',async()=>{
  vi.stubEnv('THEIA_SENPI_SDK_ENTRY','/nonexistent-theia-test/no-sdk/dist/index.js');
  const runSDK=vi.spyOn(sdk,'runTheiaSession'), post=vi.fn<PlannerTransport>();const run=createCommandAssistant(post,settings);
  expect((await run(p,'trim first 1s')).engine).toBe('local-command');
  await expect(run(p,'delete 0s to 10s')).rejects.toThrow();
  await expect(createCommandAssistant(post,{})(p,instruction)).rejects.toMatchObject({code:'unknown_command'});
  await expect(run(p,'upload the project')).rejects.toMatchObject({code:'unsupported_edit'});
  const abort=new AbortController();abort.abort();await expect(run(p,instruction,undefined,undefined,abort.signal)).rejects.toMatchObject({code:'local_planner_cancelled'});
  const direct=createCommandAssistant(undefined,{THEIA_LMSTUDIO_MODEL:'test-only'});
  expect((await direct(p,'trim first 1s')).engine).toBe('local-command');await expect(direct(p,'delete 0s to 10s')).rejects.toThrow();
  expect(runSDK).not.toHaveBeenCalled();expect(socket).not.toHaveBeenCalled();
  for(const planner of [run,direct])await expect(planner(p,instruction)).rejects.toMatchObject({code:'local_planner_runtime'});
  expect(post).not.toHaveBeenCalled();expect(socket).not.toHaveBeenCalled();
});

it('keeps typed domain errors and cannot save the valid prefix of an invalid plan',async()=>{
  const original=structuredClone(p);const post=vi.fn<PlannerTransport>(async()=>reply([{op:'trim_front',durationMs:100},{op:'split',atMs:5500}]));
  await expect(createCommandAssistant(post,settings)(p,instruction)).rejects.toMatchObject({code:'outside_edit_scope'});
  expect(p).toEqual(original);expect(post).toHaveBeenCalledTimes(1);
});

it('serves an ordinary HTTP request and cancels only the disconnected client’s in-flight local decision',async()=>{
  // An ephemeral stub API and an injected function are the only destinations in this test.
  const root=await mkdtemp(join(tmpdir(),'theia-local-cancel-')), dir=join(root,'assets','fake-media');const app=Fastify();
  let started:()=>void=()=>{},stopped:()=>void=()=>{},hold=false;
  const began=new Promise<void>(r=>{started=r;}),ended=new Promise<void>(r=>{stopped=r;});
  const post=vi.fn<PlannerTransport>(async(_port,_payload,signal)=>{
    if(!hold)return trim;started();return new Promise((_r,reject)=>{
      const stop=()=>{stopped();reject(new Error('test transport cancelled'));};
      if(signal?.aborted)stop();else signal?.addEventListener('abort',stop,{once:true});
    });
  });
  try{
    await mkdir(dir,{recursive:true});await writeFile(join(dir,'asset.json'),JSON.stringify({id:'fake-media',durationMs:8000}));await writeFile(join(dir,'media.mp4'),'not video, never read');
    vi.stubEnv('CUTROOM_LOCAL_LLM',settings.CUTROOM_LOCAL_LLM);vi.stubEnv('CUTROOM_LOCAL_MODEL',settings.CUTROOM_LOCAL_MODEL);registerEditorAssist(app,root,post);
    const url=(await app.listen({host:'127.0.0.1',port:0}))+'/editor/assist',body=JSON.stringify({project:p,kind:'command',instruction});
    const send=(signal?:AbortSignal)=>fetch(url,{method:'POST',body,headers:{'content-type':'application/json'},signal});
    const ok=await send();expect(ok.status,await ok.text()).toBe(200);
    hold=true;const stop=new AbortController(),waiting=send(stop.signal).then(()=>false,()=>true);
    await began;stop.abort();expect(await waiting).toBe(true);await ended;
    expect(post).toHaveBeenCalledTimes(2);expect(await readdir(root)).toEqual(['assets']);
  }finally{await app.close();await rm(root,{recursive:true,force:true});}
});

type Sample = { path: string; method?: string; headers: IncomingHttpHeaders; body: string };
async function nativeFixture(answer: (r: Sample) => unknown) {
  const { request } = await vi.importActual<typeof import('node:http')>('node:http');
  const seen: Sample[] = [], targets: RequestOptions[] = [];
  const server=createServer(async (req,res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
    const sample={path:req.url!,method:req.method,headers:req.headers,body:Buffer.concat(chunks).toString()}; seen.push(sample);
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(answer(sample)));
  });
  servers.push(server);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const address=server.address();if(!address || typeof address==='string')throw Error('Missing ephemeral test listener');
  socket.mockImplementation((opts,cb) => {
    expect(opts).toMatchObject({protocol:'http:',hostname:'127.0.0.1',family:4});expect([1234,11434]).toContain(opts.port);
    targets.push(opts);return request({...opts,hostname:'127.0.0.1',port:address.port},cb);
  });
  return {seen,targets};
}
const modelA='test/nested/local@Q4', modelB='test-local:q4';
const cases = [
  { runtime:undefined, expected:'senpi', provider:'lmstudio', model:modelA, env:{THEIA_LMSTUDIO_MODEL:modelA} },
  { runtime:'pi', expected:'pi', provider:'ollama', model:modelB, env:{THEIA_LMSTUDIO_MODEL:modelA,THEIA_OLLAMA_MODEL:modelB,THEIA_NATIVE_DEFAULT:'ollama-local'} },
  { runtime:'senpi', expected:'senpi', provider:'ollama', model:modelB, env:{CUTROOM_LOCAL_LLM:'ollama',CUTROOM_LOCAL_MODEL:modelB} },
  { runtime:'pi', expected:'pi', provider:'lmstudio', model:'test/q4', env:{THEIA_LMSTUDIO_MODEL:'test/q4',CUTROOM_LOCAL_LLM:'lmstudio',CUTROOM_LOCAL_MODEL:'test/q4'} },
] as const;
it.each(cases)('direct production call: $expected SDK and native $provider, a fresh local listing then a single private 900-token proposal',async ({runtime,expected,provider,model,env})=>{
  vi.stubEnv('THEIA_AGENT_RUNTIME',runtime);
  const lm=provider==='lmstudio',secret='private-quoted-caption',plan={ops:[{op:'trim_front',durationMs:100},{op:'add_caption',atMs:0,durationMs:1000,quote:1}]};
  const message={role:'assistant',content:JSON.stringify(plan)};
  const f=await nativeFixture(q=>q.method==='GET'?(lm?{data:[{id:model}]}:{models:[{name:model,model}]}):lm?{model,choices:[{finish_reason:'stop',message}]}:{model,done:true,done_reason:'stop',message});
  const session=vi.spyOn(sdk,'runTheiaSession'),privateProject:EditorProject={...p,captions:[{id:'private-caption-id',clipId:p.clips[0]!.id,startMs:2250,endMs:2800,text:'original-caption-private'}]};
  const before=structuredClone(privateProject),cfg={...env,OPENAI_API_KEY:'test-canary',OLLAMA_HOST:'external.invalid',THEIA_OLLAMA_VISION:'1'},oldCfg={...cfg};
  const result=await createCommandAssistant(undefined,cfg)(privateProject,`Shave one tenth from the intro then add the caption "${secret}" at the start for one second.`,0,p.clips[0]!.id);
  expect(result.engine).toBe(`local-llm/${provider}/${model}`);expect(result.project.captions.at(-1)?.text).toBe(secret);expect(privateProject).toEqual(before);expect(cfg).toEqual(oldCfg);
  expect(session).toHaveBeenCalledOnce();expect(session.mock.calls[0]![0].runtime).toBe(expected);
  expect(await session.mock.results[0]!.value).toMatchObject({runtime:expected,version:expected==='senpi'?'2026.11.21-2':'1.8.0',modelTurns:2,toolCalls:['read_edit_evidence','submit_proposal']});
  expect(f.targets.map(q=>q.port)).toEqual(lm?[1234,1234]:[11434,11434]);
  expect(f.seen.map(q=>[q.method,q.path])).toEqual([['GET',lm?'/v1/models':'/api/tags'],['POST',lm?'/v1/chat/completions':'/api/chat']]);
  expect(f.seen[0]!.body).toBe('');const {body,headers}=f.seen[1]!;const wire=JSON.parse(body);
  expect(wire).toMatchObject({model,stream:false});expect(lm?wire.max_tokens:wire.options.num_predict).toBe(900);
  expect(lm?wire.response_format.json_schema.schema.properties.ops.maxItems:wire.format.properties.ops.maxItems).toBe(5);
  expect(wire.tools).toBeUndefined();expect(headers.authorization).toBeUndefined();expect(headers.cookie).toBeUndefined();
  expect(wire.messages[1].content).toContain('[QUOTE_1]');expect(wire.messages[1].content).toContain('"id":"c1"');
  for(const value of [privateProject.title,p.clips[0]!.id,p.clips[0]!.assetId,secret,'original-caption-private','private-caption-id','test-canary','external.invalid','image_url'])expect(body).not.toContain(value);
});

it.each(['not-listed','remote-manifest','changed-pin','cancelled','wrong-echo','remote-reply','oversized'] as const)('fails closed on %s, without a second provider or partial edits',async mode=>{
  const cfg={THEIA_OLLAMA_MODEL:modelB,THEIA_LMSTUDIO_MODEL:modelA,THEIA_NATIVE_DEFAULT:'ollama-local'},abort=new AbortController(),before=structuredClone(p);
  const f=await nativeFixture(({method})=>{
    if(method==='GET'){
      if(mode==='changed-pin')cfg.THEIA_OLLAMA_MODEL='replacement';if(mode==='cancelled')abort.abort();
      return {models:mode==='not-listed'?[]:[{name:modelB,...(mode==='remote-manifest'?{details:{remote_host:'synthetic.invalid'}}:{})}]};
    }
    return {model:mode==='wrong-echo'?'different':modelB,done:true,done_reason:'stop',message:{role:'assistant',content:JSON.stringify({ops:[{op:'trim_front',durationMs:100}]})},
      ...(mode==='remote-reply'?{remote_model:'remote'}:{}),...(mode==='oversized'?{padding:'x'.repeat(32*1024)}:{})};
  });
  const preflightOnly=['not-listed','remote-manifest','changed-pin','cancelled'].includes(mode);
  const code=mode==='changed-pin'?'local_planner_config_changed':mode==='cancelled'?'local_planner_cancelled':preflightOnly?'local_planner_unavailable':'invalid_planner_reply';
  await expect(createCommandAssistant(undefined,cfg)(p,instruction,undefined,undefined,abort.signal)).rejects.toMatchObject({code});
  expect(f.seen.map(r=>r.path)).toEqual(preflightOnly?['/api/tags']:['/api/tags','/api/chat']);expect(f.targets.every(q=>q.port===11434)).toBe(true);expect(p).toEqual(before);
});

it('refuses a mismatched runtime receipt even after validation, with no retry or saved preview',async()=>{
  vi.stubEnv('THEIA_AGENT_RUNTIME','pi');const real=sdk.runTheiaSession;
  vi.spyOn(sdk,'runTheiaSession').mockImplementation(async opts=>({...await real(opts),runtime:'senpi'}));
  const original=structuredClone(p),post=vi.fn<PlannerTransport>(async()=>trim);
  await expect(createCommandAssistant(post,settings)(p,instruction)).rejects.toMatchObject({code:'local_planner_runtime'});
  expect(post).toHaveBeenCalledOnce();expect(p).toEqual(original);
});
