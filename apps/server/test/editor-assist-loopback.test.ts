import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { it, expect, vi } from "vitest";
import { createCommandAssistant } from "../src/editor/assist-local-planner.ts";
import type { EditorProject } from "../../../contracts/editor.ts";

/** No calls to existing services. A request is made ONLY after this test owns the exact destination socket. */
async function listen(s:Server,port:number) {
  s.listen({host:"127.0.0.1",port,exclusive:true});await once(s,"listening");
  const a=s.address();if(!a || typeof a==="string")throw new Error("expected loopback port");return a.port;
}
async function close(s:Server) {if(s.listening)await new Promise<void>((resolve,reject)=>s.close(e=>e?reject(e):resolve()));}
it("posts to the fixed local completion path, bypasses proxy env, and does not follow redirects (stub servers only)",async t=>{
  let redirected=0,mode="ok"; const received:{url?:string;method?:string;body:string;auth?:string}[]=[];
  const sink=createServer((_req,res)=>{redirected++;res.writeHead(418);res.end();}); let sinkPort=0;
  const stub=createServer(async(req,res)=>{
    let body="";for await(const b of req)body+=b.toString();received.push({method:req.method,url:req.url,body,auth:req.headers.authorization});
    const list=req.method==="GET"&&(req.url==="/v1/models"||req.url==="/api/tags");
    const chat=req.method==="POST"&&(req.url==="/v1/chat/completions"||req.url==="/api/chat");
    if((list&&mode==="redirect-list")||(chat&&mode==="redirect-chat")) {res.writeHead(307,{Location:`http://127.0.0.1:${sinkPort}/never`});res.end();return;}
    if(!list&&!chat){res.writeHead(404);res.end();return;}
    const model="stub-local",message={role:"assistant",tool_calls:[],content:JSON.stringify({ops:[{op:"trim_front",durationMs:100}]})};
    const reply=list?(req.url==="/v1/models"?{data:[{id:model}]}:{models:[{name:model,model}]})
      :(req.url==="/v1/chat/completions"?{model,choices:[{finish_reason:"stop",message}]}:{model,done:true,done_reason:"stop",message});
    res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(reply));
  });
  try {
    let provider:string|undefined;
    for(const [port,id] of [[1234,"lmstudio"],[11434,"ollama"]] as const) {
      try {await listen(stub,port);provider=id;break;}
      catch (e) {if((e as NodeJS.ErrnoException).code!=="EADDRINUSE")throw e;}
    }
    if(!provider) {t.skip("Both local service ports are occupied; never contact a user's model.");return;}
    sinkPort=await listen(sink,0);
    vi.stubEnv("HTTP_PROXY",`http://127.0.0.1:${sinkPort}`);vi.stubEnv("NODE_USE_ENV_PROXY","1");vi.stubEnv("NO_PROXY","");
    const run=createCommandAssistant(undefined,{CUTROOM_LOCAL_LLM:provider,CUTROOM_LOCAL_MODEL:"stub-local"});
    const p:EditorProject={version:1,title:"private",aspect:"16:9",muted:false,clips:[{id:"c",assetId:"never-read",inMs:500,outMs:2000}],captions:[]};
    const prompt="Shave one tenth of a second from the intro, please.";
    const out=await run(p,prompt);expect(out.project.clips[0]?.inMs).toBe(600);
    const list=provider==="lmstudio"?"/v1/models":"/api/tags",chat=provider==="lmstudio"?"/v1/chat/completions":"/api/chat";
    expect(received[0]).toMatchObject({url:list,method:"GET",body:"",auth:undefined});
    expect(received[1]).toMatchObject({url:chat,method:"POST",auth:undefined});expect(JSON.parse(received[1]!.body).model).toBe("stub-local");
    mode="redirect-chat";await expect(run(p,prompt)).rejects.toMatchObject({code:"local_planner_unavailable"});
    mode="redirect-list";await expect(run(p,prompt)).rejects.toMatchObject({code:"local_planner_unavailable"});
    expect(received.map(r=>r.url)).toEqual([list,chat,list,chat,list]);expect(redirected).toBe(0);expect(p.clips[0]?.inMs).toBe(500);
  } finally {vi.unstubAllEnvs();await Promise.all([close(stub),close(sink)]);}
});
