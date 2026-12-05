import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { durationOf, sequenceCaptions, validateEditorProjectShape, type EditorAsset, type EditorProject } from "../../../contracts/editor.ts";
import { registerEditorAssist } from "../src/editor/assist.ts";
import { ffmpegBinary, findLocalAsr } from "../src/editor/assist-audio.ts";
import type { Proposal } from "../src/editor/assist-edits.ts";

const run=promisify(execFile), ff=await ffmpegBinary();
// Opt in with the original IC1 MP4 path and trusted THEIA_TEST_IC1_SHA256; a local English ASR model is required.
const reference=process.env.THEIA_TEST_IC1_SPEECH;
const p: EditorProject={version:1,title:"분석",aspect:"16:9",muted:false,clips:[{id:"prefix",assetId:"picture",inMs:0,outMs:500},{id:"target",assetId:"tone",inMs:1000,outMs:5000}],captions:[{id:"c1",clipId:"target",startMs:1900,endMs:4100,text:"양쪽에 걸친 자막"}]};
const app=Fastify(); let root="";
const url="/editor/assist";
const call=(project:EditorProject, options: Record<string,unknown>)=>app.inject({method:"POST",url,payload:{project,...options}});
async function register(id:string,durationMs:number,hasAudio:boolean) {
  const dir=join(root,"assets",id); await mkdir(dir,{recursive:true});
  const asset:EditorAsset={id,name:id,width:64,height:64,durationMs,hasAudio,mediaUrl:"",posterUrl:""};
  await writeFile(join(dir,"asset.json"),JSON.stringify(asset)); return join(dir,"media.mp4");
}
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),"test-editor-assist-")); registerEditorAssist(app,root);
  const pic=await register("picture",1000,false), tone=await register("tone",6000,true);
  await run(ff,["-nostdin","-v","error","-f","lavfi","-i","color=black:s=64x64:d=1","-an","-c:v","libx264","-threads","1",pic]);
  await run(ff,["-nostdin","-v","error","-f","lavfi","-i","color=black:s=64x64:d=6","-f","lavfi","-i","aevalsrc=if(between(t\\,2\\,4)\\,0\\,0.15*sin(2*PI*440*t)):s=48000:d=6","-c:v","libx264","-threads","1","-c:a","aac",tone]);
});
afterAll(async()=>{await app.close(); if(root)await rm(root,{recursive:true,force:true});});

describe("POST /editor/assist (registered local media)",()=>{
  it("returns a proposal without persisting a project, and rejects invalid source ranges/targets",async()=>{
    const before=await readdir(root), response=await call(p,{kind:"command",instruction:"split here",timeMs:1000});
    expect(response.statusCode).toBe(200); expect(response.json().engine).toBe("local-command"); expect(await readdir(root)).toEqual(before);
    const outside=structuredClone(p); outside.clips[1]!.outMs=6001;
    expect((await call(outside,{kind:"command",instruction:"split here",timeMs:1000})).json().error.code).toBe("asset_bounds");
    expect((await call(p,{kind:"silence",clipId:"missing"})).statusCode).toBe(400);
    const invalid=structuredClone(p); invalid.clips[1]!.assetId="../escape";
    expect((await call(invalid,{kind:"silence"})).json().error.code).toBe("invalid_project");
    const missing=structuredClone(p); missing.clips[1]!.assetId="unknown";
    expect((await call(missing,{kind:"command",instruction:"trim first 1s"})).statusCode).toBe(404);
    expect((await call(p,{kind:"captions",clipId:"prefix"})).json().error.code).toBe("no_audio");
  });
  it("runs FFmpeg on only the trimmed source window, ripples sequence time, and keeps both crossing caption fragments",async()=>{
    const response=await call(p,{kind:"silence"}); expect(response.statusCode,response.body).toBe(200);
    const body=response.json<Proposal>(),out=body.project; expect(body.engine).toContain("silencedetect"); expect(out.clips).toHaveLength(3);
    expect(out.clips[0]).toEqual(p.clips[0]); expect(out.clips[1]!.inMs).toBe(1000); expect(out.clips[1]!.outMs).toBeCloseTo(2180,-2); expect(out.clips[2]!.inMs).toBeCloseTo(3820,-2); expect(out.clips[2]!.outMs).toBe(5000);
    const [a,b]=sequenceCaptions(out); expect(a!.seqStartMs).toBe(1400); expect(a!.endMs).toBe(out.clips[1]!.outMs); expect(b!.startMs).toBe(out.clips[2]!.inMs); expect(b!.endMs).toBe(4100); expect(b!.seqStartMs).toBe(a!.seqEndMs);
    expect(durationOf(out)).toBeCloseTo(2860,-2); expect(validateEditorProjectShape(out)).toBe(true);
  });
  it("does not remove a whole silent shot",async()=>{
    const silent={...p,clips:[{id:"target",assetId:"tone",inMs:2200,outMs:3800}],captions:[]};
    const response=await call(silent,{kind:"silence"}); expect(response.statusCode,response.body).toBe(200); expect(response.json().project).toEqual(silent);
  });
  it("returns an explicit model-unavailable error without fabricating a transcript",async()=>{
    vi.stubEnv("EDITOR_ASR","off"); try {
      const response=await call(p,{kind:"captions"}); expect(response.statusCode).toBe(503); expect(response.json()).toEqual({error:{code:"asr_unavailable",message:expect.stringContaining("자동으로 내려받지")}});
    } finally {vi.unstubAllEnvs();}
  });
  it.skipIf(!reference)("transcribes the opt-in IC1 speech reference offline, preserves manual captions, and maps repeated trimmed media onto each clip clock",async()=>{
    // Supply the original LibriVox IC1 clip and its independently verified digest; never synthesize these words.
    const bytes=await readFile(reference!), digest=process.env.THEIA_TEST_IC1_SHA256;
    expect(digest,"set THEIA_TEST_IC1_SHA256 to the trusted original SHA-256").toMatch(/^[0-9a-f]{64}$/);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest);
    const asr=await findLocalAsr("en"); expect(asr,"opt-in reference test requires a local English ASR model").not.toBeNull();
    await writeFile(await register("speech",60000,true),bytes);
    const speech:EditorProject={...p,clips:[p.clips[0]!,{id:"manual",assetId:"speech",inMs:1000,outMs:9000},{id:"repeat",assetId:"speech",inMs:1000,outMs:9000}],
      captions:[{id:"human",clipId:"manual",startMs:1000,endMs:9000,text:"내 자막"}]};
    const response=await call(speech,{kind:"captions",language:"en"}); expect(response.statusCode,response.body).toBe(200);
    const body=response.json<Proposal>(); expect(body.engine).toContain(asr!.kind); expect(body.project.captions.filter(c=>c.clipId==="manual")).toEqual(speech.captions);
    const actual=sequenceCaptions(body.project).filter(c=>c.clipId==="repeat"); expect(actual.map(c=>c.text).join(" ")).toMatch(/pooh|eeyore|suddenly|said|owl/i);
    expect(actual.length).toBeGreaterThan(0); for(const c of actual){expect(c.startMs).toBeGreaterThanOrEqual(1000); expect(c.endMs).toBeLessThanOrEqual(9000); expect(c.seqStartMs).toBe(8500+c.startMs-1000);}
    expect(validateEditorProjectShape(body.project)).toBe(true); expect(await readdir(root)).toEqual(["assets"]);
  },300000);
});
