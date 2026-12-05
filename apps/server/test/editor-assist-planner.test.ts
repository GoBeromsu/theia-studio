import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { durationOf, sequenceCaptions, validateEditorProjectShape, type EditorProject } from "../../../contracts/editor.ts";
import { proposeCommand } from "../src/editor/assist-edits.ts";
import { registerEditorAssist } from "../src/editor/assist.ts";
import { createCommandAssistant, type PlannerTransport } from "../src/editor/assist-local-planner.ts";

const p:EditorProject={version:1,title:"Private filename.mov",muted:false,aspect:"16:9",clips:[
 {id:"first-private",assetId:"owner-media",inMs:12000,outMs:14000},{id:"second-private",assetId:"owner-media",inMs:5000,outMs:11000},
 {id:"third-private",assetId:"owner-media",inMs:21000,outMs:23000}],captions:[{id:"secret",clipId:"second-private",startMs:5500,endMs:9200,text:"private caption"}]};
const configured={CUTROOM_LOCAL_MODEL:"local:q4",CUTROOM_LOCAL_LLM:"ollama"};
const prompt='마지막 클립을 맨 앞으로 옮기고, 편집 후 0초에 "오프닝" 자막을 1초 동안 넣어줘.';
const response=(plan:unknown)=>({choices:[{finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(plan)}}]});
const stub=(plan:unknown)=>vi.fn<PlannerTransport>(async()=>response(plan));

describe("deterministic sequence interval deletion",()=>{
 it.each(["2초부터 4초까지 삭제", "delete from 2s to 4s", "cut 2 to 4 seconds"])("ripple deletes %s in sequence time",text=>{
   const out=proposeCommand(p,text).project;
   expect(out.clips.map(c=>[c.inMs,c.outMs])).toEqual([[12000,14000],[7000,11000],[21000,23000]]);
   expect(sequenceCaptions(out)[0]).toMatchObject({startMs:7000,endMs:9200,seqStartMs:2000,seqEndMs:4200});
 });
 it("deletes across clip boundaries, and clips crossing cues on an internal excision",()=>{
   const cross=proposeCommand(p,"delete from 1s to 3s").project;
   expect(cross.clips.map(c=>[c.inMs,c.outMs])).toEqual([[12000,13000],[6000,11000],[21000,23000]]);
   const interior=proposeCommand(p,"3초부터 5초까지 삭제해줘",0,"second-private").project;
   expect(sequenceCaptions(interior).map(c=>[c.startMs,c.endMs,c.seqStartMs,c.seqEndMs])).toEqual([[5500,6000,2500,3000],[8000,9200,3000,4200]]);
   expect(validateEditorProjectShape(interior)).toBe(true);
 });
 it.each([["delete 0s to 10s",undefined],["delete 4s to 3s",undefined],["delete 7s to 11s",undefined],["delete 1s to 3s","second-private"],["delete 2s to 8s","second-private"]] as const)("never calls the configured planner for recognized but invalid edits: %s",async(text,scope)=>{
    const post=stub({ops:[]});await expect(createCommandAssistant(post,configured)(p,text,0,scope)).rejects.toThrow();expect(post).not.toHaveBeenCalled();
 });
});

describe("opt-in local edit planning (injected transport, no model service)",()=>{
 it.each([{}, {CUTROOM_LOCAL_LLM:"ollama"}, {CUTROOM_LOCAL_MODEL:"qwen3:8b"}])("never contacts a provider without BOTH settings",async env=>{
   const post=stub({ops:[]});const run=createCommandAssistant(post,env);
   expect((await run(p,"trim first 1s")).engine).toBe("local-command");await expect(run(p,prompt)).rejects.toMatchObject({code:"unknown_command"});expect(post).not.toHaveBeenCalled();
 });
 it.each([["http://outside.example","model"],["ollama","../../model"],["lmstudio","https://other.example/model"],["ollama","gpt-oss:120b-cloud"]])("rejects unsupported provider/model %s %s before transport",async(provider,model)=>{
   const post=stub({ops:[]});await expect(createCommandAssistant(post,{CUTROOM_LOCAL_LLM:provider,CUTROOM_LOCAL_MODEL:model})(p,prompt)).rejects.toMatchObject({code:"invalid_planner_config"});expect(post).not.toHaveBeenCalled();
 });
 it.each(["please upload this clip to YouTube", "trim a second then publish", "move recording.mp4 to the front", "move /private/clips to the end", "do not delete a clip", "draw a birthday card"])("refuses unsupported actions or filesystem references: %s",async text=>{
   const post=stub({ops:[{op:"trim_front",durationMs:1}]});await expect(createCommandAssistant(post,configured)(p,text)).rejects.toMatchObject({code:"unsupported_edit"});expect(post).not.toHaveBeenCalled();
 });
 it.each([["lmstudio",1234],["ollama",11434]])("chooses only the fixed port and sends no project/media/quoted text to %s",async(provider,port)=>{
   const post=stub({ops:[{op:"move_clip",clipId:"c3",beforeId:"c1"},{op:"add_caption",atMs:0,durationMs:1000,quote:1}]});
   const run=createCommandAssistant(post,{CUTROOM_LOCAL_LLM:String(provider),CUTROOM_LOCAL_MODEL:"my-local:latest"});
   const out=await run(p,prompt,200);expect(out.engine).toContain(provider);expect(post).toHaveBeenCalledOnce();const [actualPort,encoded]=post.mock.calls[0]!;expect(actualPort).toBe(port);
   const body=JSON.parse(encoded),input=JSON.parse(body.messages[1].content);
   expect(body).toMatchObject({model:"my-local:latest",stream:false,max_tokens:900,response_format:{type:"json_schema"}});expect(body.tools).toBeUndefined();
   for(const secret of [p.title,p.captions[0]!.text,p.clips[0]!.id,p.clips[0]!.assetId,"오프닝","12000"]) expect(encoded).not.toContain(secret);
   expect(input).toEqual({instruction:expect.stringContaining("[QUOTE_1]"),scope:"sequence",clips:[{id:"c1",startMs:0,endMs:2000},{id:"c2",startMs:2000,endMs:8000},{id:"c3",startMs:8000,endMs:10000}],playheadMs:200});
   expect(out.project.clips.map(c=>c.id)).toEqual(["third-private","first-private","second-private"]);expect(sequenceCaptions(out.project).find(c=>c.text==="오프닝")).toMatchObject({startMs:21000,endMs:22000,seqStartMs:0,seqEndMs:1000});
   expect(sequenceCaptions(out.project).find(c=>c.id==="secret")?.seqStartMs).toBe(4500);
 });
 it("returns one complete preview for five operations evaluated on successive sequence states",async()=>{
   const original=structuredClone(p),post=stub({ops:[{op:"move_clip",clipId:"c3",beforeId:"c1"},{op:"trim_front",durationMs:500},{op:"split",atMs:2500},{op:"delete_range",startMs:2500,endMs:3000},{op:"add_caption",atMs:0,durationMs:1000,quote:1}]});
   const out=await createCommandAssistant(post,configured)(p,'move the last clip to front, trim, split, cut, and add caption "Opening"');
   expect(out.details).toHaveLength(6);for(let i=0;i<5;i++)expect(out.details[i]).toMatch(new RegExp(`^${i+1}\\.`));
   expect(durationOf(out.project)).toBe(9000);expect(out.project.clips.map(c=>[c.inMs,c.outMs])).toEqual([[21500,23000],[12000,13000],[13500,14000],[5000,11000]]);
   expect(out.project.captions.at(-1)).toMatchObject({clipId:"third-private",startMs:21500,endMs:22500,text:"Opening"});expect(p).toEqual(original);expect(validateEditorProjectShape(out.project)).toBe(true);
 });
 it("preserves selected scope across splits and trims; never discloses other clips or an outside playhead",async()=>{
   const post=stub({ops:[{op:"split",atMs:4000},{op:"trim_front",durationMs:500},{op:"trim_back",durationMs:500},{op:"add_caption",atMs:6000,durationMs:500,quote:1}]});
   const out=await createCommandAssistant(post,configured)(p,'선택 클립을 나눠서 앞뒤로 줄이고 "끝" 자막 넣어줘.',100,"second-private");
   const input=JSON.parse(JSON.parse(post.mock.calls[0]![1]).messages[1].content);expect(input.clips).toEqual([{id:"c2",startMs:2000,endMs:8000}]);expect(input.playheadMs).toBeNull();
   expect(out.project.clips[0]).toEqual(p.clips[0]);expect(out.project.clips.at(-1)).toEqual(p.clips.at(-1));expect(out.project.clips.slice(1,-1).map(c=>[c.inMs,c.outMs])).toEqual([[5500,7000],[7000,10500]]);
   expect(sequenceCaptions(out.project).find(c=>c.text==="끝")).toMatchObject({startMs:9500,endMs:10000,seqStartMs:6000,seqEndMs:6500});
 });
 it.each([
   {ops:[]}, {ops:[{op:"publish"}]}, {ops:[{op:"split",atMs:15,url:"https://example.invalid"}]},{ops:[{op:"split",atMs:"15"}]},{ops:[{op:"trim_front",durationMs:-1}]},
   {ops:[{op:"trim_front",durationMs:1000},{op:"delete_range",startMs:0,endMs:9000}]},{ops:[{op:"delete_range",startMs:1000,endMs:11000}]},
   {ops:[{op:"add_caption",atMs:1800,durationMs:500,quote:1}]},{ops:[{op:"add_caption",atMs:0,durationMs:200,quote:2}]},
   {ops:[{op:"move_clip",clipId:"c4",beforeId:null}]},{ops:Array.from({length:6},()=>({op:"trim_front",durationMs:1}))},{ops:[{op:"split",atMs:100}],project:{}}
 ])("rejects malformed, unsupported, or out-of-bounds plan atomically (%#)",async(plan)=>{
   const before=structuredClone(p);await expect(createCommandAssistant(stub(plan),configured)(p,prompt)).rejects.toThrow();expect(p).toEqual(before);
 });
 it.each([[{op:"delete_range",startMs:1000,endMs:2500}],[{op:"trim_front",durationMs:6000}],[{op:"move_clip",clipId:"c2",beforeId:null}],[{op:"trim_front",durationMs:1000},{op:"split",atMs:7700}]])("rejects an operation outside the current selected scope",async(...ops)=>{
   await expect(createCommandAssistant(stub({ops}),configured)(p,prompt,0,"second-private")).rejects.toThrow();
 });
 it.each([{choices:[]},{choices:[{finish_reason:"length",message:{role:"assistant",content:'{"ops":[]}'}}]},{choices:[{finish_reason:"stop",message:{role:"assistant",tool_calls:[{}],content:'{"ops":[]}'}}]},response("prose"),{choices:[{finish_reason:"stop",message:{role:"assistant",content:"```bad```"}}]}])("fails closed on incomplete/tool-bearing/non-JSON replies (%#)",async(reply)=>{
   await expect(createCommandAssistant(async()=>reply,configured)(p,prompt)).rejects.toThrow();
 });
 it("does not retry or call a second provider when the explicitly selected local service fails",async()=>{
   const post=vi.fn<PlannerTransport>().mockRejectedValue(new Error("server offline"));await expect(createCommandAssistant(post,configured)(p,prompt)).rejects.toMatchObject({code:"local_planner_unavailable"});expect(post).toHaveBeenCalledOnce();
 });
 it("runs through the actual route using an injected transport, with no persistence",async()=>{
   const app=Fastify(),root=await mkdtemp(join(tmpdir(),"editor-planner-test-")),dir=join(root,"assets","owner-media");
   try{
     await mkdir(dir,{recursive:true});await writeFile(join(dir,"asset.json"),JSON.stringify({id:"owner-media",durationMs:24000}));await writeFile(join(dir,"media.mp4"),"not read by planner");
     vi.stubEnv("CUTROOM_LOCAL_LLM","lmstudio");vi.stubEnv("CUTROOM_LOCAL_MODEL","local");
     const post=stub({ops:[{op:"move_clip",clipId:"c3",beforeId:"c1"}]});registerEditorAssist(app,root,post);
     const res=await app.inject({method:"POST",url:"/editor/assist",payload:{kind:"command",project:p,instruction:"Move the last clip to the very beginning."}});
     expect(res.statusCode,res.body).toBe(200);expect(res.json().project.clips[0].id).toBe("third-private");expect(post).toHaveBeenCalledOnce();expect(await readdir(root)).toEqual(["assets"]);
   }finally{vi.unstubAllEnvs();await app.close();await rm(root,{recursive:true,force:true});}
 });
});

describe('strict operator pins, never a discovery or fallback selector',()=>{
 const native={THEIA_OLLAMA_MODEL:'local:q4'},both={...native,THEIA_LMSTUDIO_MODEL:'other-local'};
 it.each([
   both,{...both,...configured},{THEIA_NATIVE_DEFAULT:'ollama-local'}, {...configured,THEIA_NATIVE_DEFAULT:'ollama-local'},
   {...native,THEIA_NATIVE_DEFAULT:'lmstudio-local'}, {...both,THEIA_NATIVE_DEFAULT:'ollama'}, {...native,THEIA_NATIVE_DEFAULT:''},
   {...both,THEIA_NATIVE_DEFAULT:'ollama-local',THEIA_LMSTUDIO_MODEL:''}, {THEIA_OLLAMA_MODEL:'remote:cloud'}, {THEIA_OLLAMA_MODEL:'  local'},
   {...native,CUTROOM_LOCAL_LLM:'ollama'}, {...native,CUTROOM_LOCAL_MODEL:'local:q4'}, {...native,CUTROOM_LOCAL_LLM:'lmstudio',CUTROOM_LOCAL_MODEL:'local:q4'},
   {...native,...configured,CUTROOM_LOCAL_MODEL:'different'}, {THEIA_OLLAMA_MODEL:'local',...configured,CUTROOM_LOCAL_MODEL:'local:latest'},
   {...configured,CUTROOM_LOCAL_MODEL:'registry.example/model'}, {...configured,CUTROOM_LOCAL_MODEL:'owner/nested/model'},
 ])('rejects an ambiguous, invalid, incomplete or conflicting pin without starting inference (%#)',async env=>{
   const post=stub({ops:[]}),run=createCommandAssistant(post,env);expect((await run(p,'trim first 1s')).engine).toBe('local-command');
   await expect(run(p,prompt)).rejects.toMatchObject({code:'invalid_planner_config'});expect(post).not.toHaveBeenCalled();
 });
 it('a malformed runtime is never treated as Senpi or Pi, and does not affect grammar',async()=>{
   vi.stubEnv('THEIA_AGENT_RUNTIME',' PI ');try {
     const post=stub({ops:[]}),run=createCommandAssistant(post,native);expect((await run(p,'trim first 1s')).engine).toBe('local-command');
     await expect(run(p,prompt)).rejects.toMatchObject({code:'local_planner_runtime'});expect(post).not.toHaveBeenCalled();
   } finally { vi.unstubAllEnvs(); }
 });
});
