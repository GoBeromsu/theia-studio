import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { storageError, toolExitError } from '../src/editor/media-errors.ts';
import { registerEditorMedia, resolveEditorAsset } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-nostdin','-y', ...args], {maxBuffer:8_000_000});
const inspect = (path:string) => JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',path],{encoding:'utf8'}));
const colors = (path: string, t: number) => ff('-ss',String(t),'-i',path,'-frames:v','1','-vf','scale=108:108','-pix_fmt','rgb24','-f','rawvideo','pipe:1');
const pixel = (img: Buffer,x:number,y:number) => [...img.subarray((y*108+x)*3,(y*108+x)*3+3)];
// Count bright glyph pixels on the bottom letterbox at original resolution, not on a thumbnail.
const ink = (path: string, time: number) => ff('-ss',String(time),'-i',path,'-frames:v','1','-vf','crop=iw:140:0:ih-140','-pix_fmt','gray','-f','rawvideo','pipe:1').filter(x=>x>220).length;
const rms = (path: string,t:number) => {
  const data = ff('-ss',String(t),'-i',path,'-t','0.08','-vn','-ac','1','-ar','8000','-f','s16le','pipe:1');
  let sum=0; for(let i=0;i<data.length;i+=2) sum+=(data.readInt16LE(i)/32768)**2;
  return Math.sqrt(sum/(data.length/2));
};
const apiUrl = (s:string) => s.replace(/^\/api\//,'/');

describe('local media master and 30fps export',()=>{
  const api = Fastify(); let root:string, av:EditorAsset, silent:EditorAsset;
  const init = (root:string) => {registerEditorMedia(api,root); registerEditorRender(api,root);};
  async function upload(file:string,name:string) {
    const reply=await api.inject({method:'POST',url:`/editor/assets?name=${encodeURIComponent(name)}`,headers:{'content-type':'application/octet-stream'},payload:await readFile(file)});
    expect(reply.statusCode,reply.body).toBe(201); return reply.json<EditorAsset>();
  }
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'cutroom-test-')); init(root);
    const changing=join(root,'sample.mkv'), blue=join(root,'blue.mp4');
    ff('-f','lavfi','-i','color=red:s=160x90:r=30:d=1','-f','lavfi','-i','color=lime:s=160x90:r=30:d=1','-f','lavfi','-i','sine=f=440:d=2',
      '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]','-map','[v]','-map','2:a','-c:v','ffv1','-c:a','pcm_s16le',changing);
    ff('-f','lavfi','-i','color=blue:s=80x160:r=24:d=1.5','-c:v','libx264','-pix_fmt','yuv420p',blue);
    av=await upload(changing,'../한글 소스.mkv'); silent=await upload(blue,'blue.mp4');
  }, 120_000);
  afterAll(async()=>{await api.close(); if(root) await rm(root,{recursive:true,force:true});});
  async function render(p:EditorProject) {
    const response = await api.inject({method:'POST',url:'/editor/renders',payload:p});
    expect(response.statusCode, response.body).toBe(202); const job=response.json<EditorRender>();
    expect(job.status).toBe('queued'); expect(()=>resolveEditorRender(root,job.id)).toThrow();
    for(let i=0;i<800;i++) {
      const state=(await api.inject(`/editor/renders/${job.id}`)).json<EditorRender>();
      expect(state.progress).toBeGreaterThanOrEqual(0); expect(state.progress).toBeLessThanOrEqual(100);
      if(state.status==='failed') throw Error(state.error);
      if(state.status==='ready') {expect(state.progress).toBe(100); return state;}
      await new Promise(r=>setTimeout(r,25));
    } throw Error('export timed out');
  }
  const project = ():EditorProject=>({version:1,title:'시퀀스',aspect:'1:1',muted:false,
    clips:[{id:'a',assetId:av.id,inMs:1100,outMs:1500},{id:'b',assetId:silent.id,inMs:100,outMs:500}],
    captions:[{id:'second',clipId:'b',startMs:300,endMs:400,text:'파랑'},{id:'first',clipId:'a',startMs:1210,endMs:1399,text:"한글: 100% '[파도]' %{pts}"}]});
  it('imports video and non-browser codecs, returns real thumbnails, waveform and metadata',async()=>{
    expect(av).toMatchObject({name:'한글 소스.mkv',width:160,height:90,durationMs:2000,hasAudio:true});
    expect(silent).toMatchObject({width:80,height:160,durationMs:1500,hasAudio:false,peaks:[]});
    const local=resolveEditorAsset(root,av.id);
    // Archival bytes differ from the canonical edit master but match the original exactly.
    const archived=await readFile(join(root,'assets',av.id,'source.original'));
    expect(archived.equals(await readFile(join(root,'sample.mkv')))).toBe(true);
    expect(archived.equals(await readFile(local.path))).toBe(false);
    expect((await api.inject('/editor/assets/'+av.id+'/source.original')).statusCode).toBe(404);
    expect(inspect(local.path).streams.map((s:{codec_name:string})=>s.codec_name)).toEqual(['h264','aac']);
    expect(av.frames?.length).toBe(6); expect(Math.max(...av.peaks!)).toBeGreaterThan(.05);
    for(const url of [av.posterUrl,...av.frames!]) {
      const image=await api.inject(apiUrl(url)); expect(image.statusCode).toBe(200);expect(image.rawPayload.subarray(0,2)).toEqual(Buffer.from([255,216]));
    }
    expect((await api.inject('/editor/assets')).json<{assets:EditorAsset[]}>().assets.map(a=>a.id)).toEqual(expect.arrayContaining([av.id,silent.id]));
  });
  it('seeks precisely with normal, suffix and open ranges and rejects invalid ranges',async()=>{
    const url=apiUrl(av.mediaUrl), original=await readFile(resolveEditorAsset(root,av.id).path);
    for(const [range,start,end] of [['bytes=8-127',8,127],['bytes=-11',original.length-11,original.length-1],['bytes=120-',120,original.length-1]] as const) {
      const r=await api.inject({url,headers:{range}});expect(r.statusCode).toBe(206);expect(r.headers['content-range']).toBe(`bytes ${start}-${end}/${original.length}`);expect(r.rawPayload).toEqual(original.subarray(start,end+1));
    }
    const full=await api.inject({method:'HEAD',url});expect(full.headers['content-length']).toBe(String(original.length));expect(full.rawPayload.length).toBe(0);
    for(const range of ['bytes=999999999999-','bytes=10-1','bytes=-0','bytes=0-4,8-9'])expect((await api.inject({url,headers:{range}})).statusCode).toBe(416);
  });
  it('removes incomplete imports and refuses path or URL media references',async()=>{
    // A sound-only file is a valid AUDIO import now (editor-library.test.ts); subtitles alone are still not media.
    const textOnly=join(root,'text.mkv');
    await writeFile(join(root,'t.srt'),'1\n00:00:00,000 --> 00:00:01,000\nhello\n');
    ff('-i',join(root,'t.srt'),'-c:s','srt',textOnly);
    const before=(await readdir(join(root,'assets'))).sort();
    for(const payload of [Buffer.alloc(0),Buffer.from('not a video'),Buffer.from('{"example":true}'),await readFile(textOnly)]) {
      const bad=await api.inject({method:'POST',url:'/editor/assets?name=x.mp4',headers:{'content-type':'application/octet-stream'},payload});
      expect(bad.statusCode).toBe(422);expect(bad.json().error).toMatchObject({code:'editor_asset_unreadable',message:expect.stringMatching(/영상 트랙/)});
      expect(bad.body).not.toContain(root);
    }
    expect((await readdir(join(root,'assets'))).sort()).toEqual(before);
    expect(()=>resolveEditorAsset(root,'../project.json')).toThrow();
    const p=project();p.clips[0]!.assetId='https://invalid.invalid/test.mp4';expect((await api.inject({method:'POST',url:'/editor/renders',payload:p})).statusCode).toBe(400);
    p.clips[0]!.assetId=av.id;p.clips[0]!.outMs=2001;expect((await api.inject({method:'POST',url:'/editor/renders',payload:p})).statusCode).toBe(400);
  });
  it('keeps localized parser and storage guidance inside editor routes, without native details',async()=>{
    const app=Fastify();app.setErrorHandler((_e,_req,res)=>res.code(500).send({error:'global fallback'}));
    const parentFile=join(root,'not-a-folder');await writeFile(parentFile,'example');registerEditorMedia(app,parentFile);registerEditorRender(app,parentFile);
    try {
      const storage=await app.inject({method:'POST',url:'/editor/assets?name=clip.mp4',headers:{'content-type':'application/octet-stream'},payload:Buffer.from('example')});
      expect(storage.statusCode).toBe(503);expect(storage.json().error.code).toBe('editor_storage_config');expect(storage.json().error.message).toMatch(/폴더/);expect(storage.body).not.toContain(parentFile);
      const type=await app.inject({method:'POST',url:'/editor/assets?name=clip.mp4',headers:{'content-type':'example/unsupported'},payload:'example'});
      expect(type.statusCode).toBe(415);expect(type.json().error.message).toMatch(/파일을 직접 선택/);
      const invalid=await app.inject({method:'POST',url:'/editor/renders',headers:{'content-type':'application/json'},payload:'{'});
      expect(invalid.statusCode).toBe(400);expect(invalid.json().error.message).toMatch(/요청 형식/);
      const tooBig=await app.inject({method:'POST',url:'/editor/renders',payload:{title:'x'.repeat(1024*1024)}});
      expect(tooBig.statusCode).toBe(413);expect(tooBig.json().error.message).toMatch(/1 MiB/);
    } finally {await app.close();}
    const detail='example-local-diagnostic';
    for(const problem of [storageError(Object.assign(new Error(detail),{code:'ENOSPC'})),toolExitError('ffmpeg','No such filter: drawtext '+detail,true),toolExitError('ffprobe',detail,false)]) {
      expect(problem.message).toMatch(/[가-힣]/);expect(problem.message).not.toContain(detail);
    }
    expect(toolExitError('ffmpeg','Unknown encoder: libx264',true).code).toBe('editor_ffmpeg_features');
  });
  it('reports missing FFmpeg without revealing process arguments, including after a worker restart',async()=>{
    const missingBin=join(root,'empty-bin');await mkdir(missingBin);vi.stubEnv('PATH',missingBin);
    try {
      const upload=await api.inject({method:'POST',url:'/editor/assets?name=clip.mp4',headers:{'content-type':'application/octet-stream'},payload:await readFile(join(root,'blue.mp4'))});
      expect(upload.statusCode).toBe(503);expect(upload.json().error.code).toBe('editor_tool_missing');expect(upload.json().error.message).toMatch(/FFmpeg.*설치/);expect(upload.body).not.toContain(root);
      const start=await api.inject({method:'POST',url:'/editor/renders',payload:project()});expect(start.statusCode).toBe(202);const {id}=start.json();
      const url='/editor/renders/'+id;let job:EditorRender|undefined;
      for(let i=0;i<200;i++){job=(await api.inject(url)).json();if(job?.status==='failed')break;await new Promise(r=>setTimeout(r,10));}
      expect(job?.status).toBe('failed');expect(job?.error).toMatch(/FFmpeg.*설치/);expect(job?.error).not.toContain(root);
      expect((await api.inject(url+'/video')).statusCode).toBe(409);
      const diskRecord=await readFile(join(root,'renders',id,'job.json'),'utf8');expect(diskRecord).not.toContain(root);expect(JSON.parse(diskRecord).failureCode).toBe('editor_tool_missing');
      const reopened=Fastify();registerEditorRender(reopened,root);
      try {expect((await reopened.inject(url)).json().error).toBe(job?.error);} finally {await reopened.close();}
    } finally {vi.unstubAllEnvs();}
  });
  it('decodes actual cut frames, padding, Korean burn-in, original audio, silence and timeline SRT',async()=>{
    const p=project(),state=await render(p), {path,project:snapshot}=resolveEditorRender(root,state.id);
    expect(snapshot).toEqual(p);
    const info=inspect(path);expect(info.streams[0]).toMatchObject({codec_name:'h264',width:1080,height:1080,r_frame_rate:'30/1',nb_frames:'24'});
    expect(info.streams[1]).toMatchObject({codec_name:'aac',sample_rate:'48000',channels:2});expect(Number(info.format.duration)).toBeCloseTo(.8,2);
    const clean=colors(path,.04),next=colors(path,.48);
    expect(pixel(clean,50,50)[1]).toBeGreaterThan(235); expect(pixel(next,50,50)[2]).toBeGreaterThan(235);
    expect(Math.max(...pixel(clean,52,4),...pixel(next,4,52))).toBeLessThan(10);
    expect(ink(path,.04)).toBe(0);expect(ink(path,.16)).toBeGreaterThan(150);expect(ink(path,.48)).toBe(0);
    expect(rms(path,.1)).toBeGreaterThan(.04);expect(rms(path,.5)).toBeLessThan(.001);
    const srt=await api.inject(apiUrl(state.srtUrl!)); expect(srt.body).toBe("1\n00:00:00,110 --> 00:00:00,299\n한글: 100% '[파도]' %{pts}\n\n2\n00:00:00,600 --> 00:00:00,700\n파랑\n\n");
    const video=await api.inject({url:apiUrl(state.videoUrl!),headers:{range:'bytes=0-63'}});expect(video.statusCode).toBe(206);expect(video.rawPayload.toString('ascii')).toContain('ftyp');
  });
  it('preserves reordered snapshots, gives new render IDs, exports portrait/landscape and really mutes',async()=>{
    const p=project();p.clips.reverse();p.aspect='9:16';p.muted=true;
    const state=await render(p);const first=resolveEditorRender(root,state.id);
    expect(inspect(first.path).streams[0]).toMatchObject({width:1080,height:1920});expect(rms(first.path,.55)).toBeLessThan(.001);
    expect((await readFile(first.srtPath,'utf8')).startsWith('1\n00:00:00,200 --> 00:00:00,300\n파랑')).toBe(true);
    expect(pixel(colors(first.path,.08),50,50)[2]).toBeGreaterThan(230);
    p.aspect='16:9';p.clips=[{id:'tail',assetId:av.id,inMs:1980,outMs:2000}];p.captions=[];
    const next=await render(p);expect(state.id).not.toBe(next.id);expect(resolveEditorRender(root,state.id).project.aspect).toBe('9:16');
    expect(inspect(resolveEditorRender(root,next.id).path).streams[0]).toMatchObject({width:1920,height:1080,nb_frames:'1'});
  });
  it('is deterministic across fresh jobs and quantizes fractional cuts on the sequence clock',async()=>{
    const p=project();p.captions=[];p.clips=[
      {id:'one',assetId:av.id,inMs:1000,outMs:1040},
      {id:'two',assetId:silent.id,inMs:300,outMs:340},
      {id:'three',assetId:av.id,inMs:0,outMs:40},
    ];
    const first=await render(p),second=await render(p);expect(first.id).not.toBe(second.id);
    const a=resolveEditorRender(root,first.id),b=resolveEditorRender(root,second.id);
    expect(inspect(a.path).streams[0].nb_frames).toBe('4');
    expect((await readFile(a.path)).equals(await readFile(b.path))).toBe(true);
    const reopened=Fastify();registerEditorRender(reopened,root);
    try { expect((await reopened.inject('/editor/renders/'+first.id)).json()).toEqual(first); }
    finally { await reopened.close(); }
  });
});
