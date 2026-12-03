import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import Fastify,{type FastifyInstance} from 'fastify';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {HttpError} from '@studio/engine';import {FakeYouTube} from '@studio/youtube/fake';
import {registerEditorPublish} from '../src/editor/publish.ts';import {createRuntime,type Runtime} from '../src/runtime.ts';
vi.mock('node:child_process',async orig=>({...await orig<typeof import('node:child_process')>(),spawn:()=>{throw Error('no subprocess');}}));
let root:string,dir:string,app:FastifyInstance,rt:Runtime,yt:FakeYouTube;
const renderId='public-test',channelId='UCw0bOwner00000000000000',title='Reviewed title';
const body={renderId,title,description:'Exact description',confirmed:true};
async function setup(ic3=false){rt=await createRuntime({youtube:yt,env:{STUDIO_DB:join(root,'app.db'),STUDIO_DATA_ROOT:root,STUDIO_RUNTIME:'fake',STUDIO_YOUTUBE:'fake',STUDIO_IC3:ic3?'1':'0'}});app=Fastify();app.setErrorHandler((e,_r,res)=>e instanceof HttpError?res.code(e.status).send({error:e.code}):res.code(500).send({error:'internal'}));registerEditorPublish(app,root,rt,async()=>true);await app.ready();}
beforeEach(async()=>{vi.stubGlobal('fetch',()=>{throw Error('network forbidden');});root=mkdtempSync(join(tmpdir(),'public-review-'));dir=join(root,'renders',renderId);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'job.json'),JSON.stringify({id:renderId,status:'ready',progress:100}));writeFileSync(join(dir,'project.json'),JSON.stringify({version:1,title:'Local name',aspect:'16:9',muted:false,captions:[],clips:[{id:'c',assetId:'a',inMs:0,outMs:1000}]}));writeFileSync(join(dir,'video.mp4'),'fake bytes, never sent outside replayer');writeFileSync(join(dir,'captions.srt'),'');yt=new FakeYouTube();await setup();});
afterEach(async()=>{await app.close();rt.db.close();rmSync(root,{recursive:true,force:true});vi.restoreAllMocks();vi.unstubAllGlobals();});
const post=(where:string,payload:object,mode=rt.editorPublishMode!)=>app.inject({method:'POST',url:'/editor/publish'+where,headers:{'x-editor-publish-mode':mode,'x-editor-channel-id':channelId},payload});
async function upload(){const r=await post('',body);expect(r.statusCode,r.body).toBe(200);return {renderId,videoId:r.json().videoId as string};}
async function preview(t:object){const r=await post('/public/preview',t);expect(r.statusCode,r.body).toBe(200);return r.json().review;}
function confirm(r:Record<string,unknown>,overrides={}){const {expiresAt:_,mode:__,...data}=r;return post('/public/confirm',{...data,confirmPublic:true,...overrides});}
const updates=()=>yt.requests.filter(x=>x.endpoint==='videos.update').length;
it.each(['simulation','live'] as const)('publishes once in %s over FakeYouTube; reopening after externally privatizing returns history only',async mode=>{
 rt.editorPublishMode=mode;rt.ownerConfirm=async()=>true;const t=await upload(),r=await preview(t);expect(r).toMatchObject({...t,mode,title,channelId});expect(updates()).toBe(0);
 const accepted=await confirm(r);expect(accepted.statusCode,accepted.body).toBe(200);expect(accepted.json().receipt).toMatchObject({...t,simulated:mode==='simulation',action:'public_readback',digest:r.digest});expect(updates()).toBe(1);
 expect((await confirm(r)).statusCode).toBe(409);yt.setPrivacyExternally(t.videoId,'private');const before=yt.requests.length;
 await app.close();rt.db.close();await setup();rt.editorPublishMode=mode;
 for(const path of ['/public/preview','/public/receipt'])expect((await post(path,t)).json()).toEqual(accepted.json());expect(yt.requests).toHaveLength(before);expect((await post('',body)).json().privacy).toBe('private');expect(yt.video(t.videoId)?.privacyStatus).toBe('private');expect(updates()).toBe(1);
});
it('rejects unknown renders/videos, wrong mode, forged/replayed/mismatched intent, absent and reused consent',async()=>{
 const t=await upload();const n=yt.requests.length;for(const v of [{...t,videoId:'foreign'},{...t,renderId:'foreign'}])expect((await post('/public/preview',v)).statusCode).toBe(404);expect(yt.requests).toHaveLength(n);
 let r=await preview(t);expect((await confirm(r,{confirmPublic:false})).statusCode).toBe(409);expect((await confirm(r)).statusCode).toBe(409);
 for(const change of [{videoId:'alien'},{renderId:'alien'},{title:'other'},{channelId:'UC'+'Q'.repeat(22)},{channelTitle:'other'},{digest:'f'.repeat(64)},{nonce:'_'.repeat(43)}]){r=await preview(t);expect((await confirm(r,change)).statusCode).toBe(409);}
 r=await preview(t);expect((await post('/public/preview',t,'live')).statusCode).toBe(409);await preview(t);expect((await confirm(r)).statusCode).toBe(409);expect(updates()).toBe(0);
});
it('rejects differing channel, remote title, privacy and modified render bytes between review and consent',async()=>{
 const t=await upload();let r=await preview(t);const actual=yt.video(t.videoId)!;
 vi.spyOn(yt,'getChannel').mockResolvedValueOnce(null);expect((await confirm(r)).json().error).toBe('public_changed');r=await preview(t);vi.spyOn(yt,'getVideos').mockResolvedValueOnce([{...actual,title:'Changed'}]);expect((await confirm(r)).json().error).toBe('public_changed');
 r=await preview(t);yt.setPrivacyExternally(t.videoId,'unlisted');expect((await confirm(r)).json().error).toBe('public_not_private');yt.setPrivacyExternally(t.videoId,'private');r=await preview(t);writeFileSync(join(dir,'video.mp4'),'different');expect((await confirm(r)).json().error).toBe('public_changed');expect(updates()).toBe(0);
});
it('requires affirmative public readback; a failed or uncertain write cannot be attempted twice',async()=>{
 const t=await upload(),r=await preview(t);vi.spyOn(yt,'setPrivacy').mockResolvedValueOnce(undefined);expect((await confirm(r)).statusCode).toBe(502);expect((await post('/public/receipt',t)).json().error).toBe('public_uncertain');expect((await post('/public/preview',t)).json().error).toBe('public_uncertain');expect(yt.setPrivacy).toHaveBeenCalledTimes(1);
});
it('expired, process-lost, disabled, IC3 and closed gates never change a video',async()=>{
 const t=await upload();await app.close();rt.db.close();let clock=Date.now();vi.spyOn(Date,'now').mockImplementation(()=>clock);await setup();
 const expired=await preview(t);clock+=120_001;expect((await confirm(expired)).json().error).toBe('public_review');
 const r=await preview(t);await app.close();rt.db.close();await setup();expect((await confirm(r)).statusCode).toBe(409);
 rt.editorPublishMode='disabled';expect((await post('/public/preview',t,'simulation')).statusCode).toBe(409);rt.editorPublishMode='simulation';rt.publishing.writer.close('test');expect((await post('/public/preview',t)).statusCode).toBe(409);
 await app.close();rt.db.close();await setup(true);rt.editorPublishMode='simulation';expect((await post('/public/preview',t)).statusCode).toBe(409);expect(updates()).toBe(0);
});
it('a live public switch needs the native owner dialog: declined or absent leaves the video private and the review unspent',async()=>{
 rt.editorPublishMode='live';const t=await upload(),r=await preview(t);const asked=vi.fn(async()=>false);rt.ownerConfirm=asked;
 const no=await confirm(r);expect(no.statusCode).toBe(409);expect(no.json().error).toBe('public_owner');expect(asked).toHaveBeenCalledWith({title,channelTitle:r.channelTitle});expect(updates()).toBe(0);
 rt.ownerConfirm=undefined;expect((await confirm(r)).json().error).toBe('public_owner');expect(updates()).toBe(0);
 expect((await confirm(r,{confirmPublic:false})).statusCode).toBe(409);expect(asked).toHaveBeenCalledTimes(1);
 const again=await preview(t);rt.ownerConfirm=async()=>true;expect((await confirm(again)).statusCode).toBe(200);expect(updates()).toBe(1);
});
