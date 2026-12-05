// A real runtime service over the repository's FakeYouTube only. Neither the old engine, Chrome, the Keychain,
// nor any real Google API is started. A fresh app/dependency graph can re-open the same temporary DB and channel.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { FakeYouTube, FakeYouTubeError } from '@studio/youtube/fake';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../contracts/editor.ts';
import { recordingFixture } from './recording-fixture.ts';
import { createRuntime, type Runtime } from '../src/runtime.ts';
import { registerEditorPublish, editorPublishStatus } from '../src/editor/publish.ts';
import { privateExport } from '../src/editor/publish-journal.ts';
import { resolveEditorRender } from '../src/editor/render.ts';

// Fail if a stale simulation confirmation ever reaches a Keychain/subprocess call. All channel
// operations use the existing FakeYouTube, including while exercising stale mode rejection.
vi.mock('node:child_process', async (loadOriginal) => ({
  ...await loadOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(() => { throw new Error('Unexpected subprocess in isolated publishing test'); }),
}));

const recording = recordingFixture("upload");
const ownerId = 'UCw0bOwner00000000000000'; // checked-in replayer fixture only
const otherId = 'UC'+'b'.repeat(22);
const liveHeaders = { 'x-editor-publish-mode':'live', 'x-editor-channel-id':ownerId };
const renderId = 'test-export';
const body = { renderId, title: 'Shipping the first cut', description: 'My exact English listing.\n한 줄도 보존.', confirmed: true };
const project: EditorProject = {version:1,title:'Working project title',aspect:'16:9',muted:false,captions:[],clips:[{id:'c',assetId:'fixture',inMs:0,outMs:1000}]};
let root: string, dir: string, rt: Runtime, channel: FakeYouTube, app: FastifyInstance;
async function start(ic3 = false) {
  rt = await createRuntime({ youtube: channel, env: { STUDIO_DB: join(root,'app.db'), STUDIO_DATA_ROOT: root, STUDIO_RUNTIME:'fake', STUDIO_YOUTUBE:'fake', STUDIO_IC3:ic3?'1':'0' } });
  app = Fastify();
  app.setErrorHandler((e,_r,reply) => e instanceof HttpError ? reply.code(e.status).send({error:{code:e.code,message:e.message}}) : reply.code(500).send({error:{code:'internal'}}));
  registerEditorPublish(app,root,rt,async()=>true); await app.ready();
}
async function restart(ic3 = false) { await app.close(); rt.db.close(); await start(ic3); }
function journal() { return new DatabaseSync(join(root,'publishing/ledger.sqlite'),{readOnly:true}); }
const post = (values = {}, headers: Record<string, string> = {'x-editor-publish-mode':'simulation'}) => app.inject({method:'POST',url:'/editor/publish',payload:{...body,...values}, headers});
function requests() { return channel.requests.map(r=>r.endpoint); }
beforeEach(async()=>{
  root = mkdtempSync(join(tmpdir(),'editor-upload-')); dir = join(root,'renders',renderId); mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'job.json'), JSON.stringify({ id:renderId,status:'ready',progress:100 })); writeFileSync(join(dir,'project.json'), JSON.stringify(project));
  writeFileSync(join(dir,'captions.srt'),''); copyFileSync(recording(),join(dir,'video.mp4'));
  channel = new FakeYouTube(); await start();
});
afterEach(async()=>{ await app.close(); rt.db.close(); rmSync(root,{recursive:true,force:true}); vi.restoreAllMocks(); });

describe('editor private upload boundary',()=>{
  it('discloses only a metered explicitly requested own channel, never a raw provider error',async()=>{
    const lookup=(headers:Record<string,string>={})=>app.inject({method:'POST',url:'/editor/publish/channel',headers});
    expect((await lookup()).json().error.code).toBe('upload_mode_required');
    expect((await lookup(liveHeaders)).json().error.code).toBe('upload_mode_changed'); expect(requests()).toEqual([]);
    const sim={'x-editor-publish-mode':'simulation'};
    const bad=await app.inject({method:'POST',url:'/editor/publish/channel',headers:{...sim,'content-type':'application/json'},payload:'hidden malformed body'});
    expect(bad.statusCode).toBe(400); expect(bad.body).not.toContain('hidden malformed body'); expect(requests()).toEqual([]);
    const fixture=await lookup(sim); expect(fixture.json()).toEqual({mode:'simulation',channelId:ownerId,title:expect.any(String)});
    expect(requests()).toEqual(['channels.list']); expect(rt.publishing.ledger.daily().requests).toBe(1);
    rt.editorPublishMode='live'; // Pinned replayer and local presence stub; no actual credentials/HTTP.
    expect((await app.inject('/editor/publish/status')).json().mode).toBe('live'); expect(requests()).toHaveLength(1);
    expect((await lookup(liveHeaders)).json()).toEqual({...fixture.json(),mode:'live'});
    const get=vi.spyOn(channel,'getChannel'); get.mockResolvedValueOnce(null);
    expect((await lookup(liveHeaders)).json().error.code).toBe('channel_missing');
    get.mockRejectedValueOnce(new Error('provider detail must stay private')); const failed=await lookup(liveHeaders);
    expect(failed.json().error.code).toBe('channel_lookup_failed'); expect(failed.body).not.toContain('provider detail');
    expect(spawn).not.toHaveBeenCalled(); expect(existsSync(join(root,'publishing'))).toBe(false);
  });
  it('requires an exact fresh live channel on upload, resume and receipt replay; legacy unbound approvals cannot be adopted',async()=>{
    rt.editorPublishMode='live'; const h={'x-editor-publish-mode':'live'};
    for(const headers of [h,{...h,'x-editor-channel-id':' '},{...h,'x-editor-channel-id':'invalid'}])
      expect((await post({},headers)).json().error.code).toBe('channel_required');
    expect(requests()).toEqual([]);
    expect((await post({},{...h,'x-editor-channel-id':otherId})).json().error.code).toBe('channel_changed');
    expect(requests()).toEqual(['channels.list']);
    const get=vi.spyOn(channel,'getChannel'); get.mockRejectedValueOnce(new Error('secret provider response'));
    const blocked=await post({},liveHeaders); expect(blocked.json().error.code).toBe('channel_lookup_failed'); expect(blocked.body).not.toContain('secret provider response');
    channel.faults.interruptUpload=1; expect((await post({},liveHeaders)).statusCode).toBe(502);
    get.mockResolvedValueOnce({id:otherId,title:'other',handle:'@other',uploadsPlaylistId:'UUfixture',subscriberCount:0});
    expect((await post({},liveHeaders)).json().error.code).toBe('channel_changed');
    expect(requests().filter(x=>x==='videos.insert.resume')).toHaveLength(0);
    const resumed=await post({},liveHeaders); expect(resumed.statusCode).toBe(200);
    expect(requests().filter(x=>x==='videos.insert')).toHaveLength(1); expect(requests().filter(x=>x==='videos.insert.resume')).toHaveLength(1);
    get.mockResolvedValueOnce(null); expect((await post({},liveHeaders)).json().error.code).toBe('channel_missing');
    let before=requests().length; expect((await post({},liveHeaders)).json()).toEqual(resumed.json()); expect(requests().slice(before)).toEqual(['channels.list']);
    before=requests().length; expect((await post({},{...h,'x-editor-channel-id':otherId})).json().error.code).toBe('approval_channel_changed');
    const db=new DatabaseSync(join(root,'publishing/ledger.sqlite')); expect(db.prepare('SELECT channel_id FROM editor_upload_approvals').get()?.channel_id).toBe(ownerId);
    db.exec('ALTER TABLE editor_upload_approvals DROP COLUMN channel_id'); db.close();
    expect((await post({},liveHeaders)).json().error.code).toBe('approval_channel_changed'); expect(requests().length).toBe(before);
    const migrated=journal(); expect(migrated.prepare('SELECT channel_id FROM editor_upload_approvals').get()?.channel_id).toBeNull(); migrated.close();
  });
  it('reports local mode honestly; status never requests a channel or proves auth',async()=>{
    expect((await app.inject('/editor/publish/status')).json()).toMatchObject({mode:'simulation',message:expect.stringContaining('실제 YouTube 채널에는 영상을 보내지 않습니다')});
    const present = vi.fn(async()=>false);
    expect(await editorPublishStatus(rt,present)).toMatchObject({mode:'simulation'}); expect(present).not.toHaveBeenCalled();
    expect(await editorPublishStatus({...rt, editorPublishMode:undefined},present)).toMatchObject({mode:'disabled'});
    const setup = await editorPublishStatus({...rt,editorPublishMode:'live'},present);
    expect(setup.mode).toBe('disabled');
    for (const field of ['키체인 접근','서비스: youtube-agent-studio','계정: youtube-oauth','인증 정보는 편집기에 입력하지 마세요']) expect(setup.message).toContain(field);
    expect(await editorPublishStatus({...rt,editorPublishMode:'live'},async()=>true)).toMatchObject({mode:'live',message:expect.stringContaining('대상 채널과 업로드 권한은 아직 확인하지 않았습니다')});
    expect(requests()).toEqual([]); expect(existsSync(join(root,'publishing'))).toBe(false);
  });
  it('requires the displayed mode and refuses a stale simulation confirmation even if it has a completed receipt',async()=>{
    const invalid: Record<string,string>[] = [{}, {'x-editor-publish-mode':'disabled'}, {'x-editor-publish-mode':'live,simulation'}];
    for (const headers of invalid) {
      const rejected=await post({},headers); expect(rejected.statusCode).toBe(409);
      expect(rejected.json().error).toMatchObject({code:'upload_mode_required',message:expect.stringContaining('실제 업로드인지 시뮬레이션인지')});
    }
    expect((await post({},{'x-editor-publish-mode':'live'})).json().error.code).toBe('upload_mode_changed');
    expect(existsSync(join(root,'publishing'))).toBe(false); expect(requests()).toEqual([]);
    const simulated=await post(); expect(simulated.json()).toMatchObject({simulated:true,url:null});
    rt.editorPublishMode='live'; // Only the server mode label changes: refuse before any probe or write.
    const stale=await post(); expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({code:'upload_mode_changed',message:expect.stringContaining('업로드 모드가 달라')});
    expect((await post({},{})).json().error.code).toBe('upload_mode_required');
    expect(spawn).not.toHaveBeenCalled(); expect(requests()).toEqual(['videos.insert','videos.list']);
  });
  it('rejects paths, unknown fields, nonboolean consent, oversized metadata, missing/unfinished exports and malformed snapshots before a journal or request',async()=>{
    for(const [change,status] of [ [{path:'/tmp/raw.mp4'},400], [{privacy:'public'},400], [{confirmed:'true'},409], [{confirmed:false},409], [{renderId:'../asset'},400], [{renderId:'no-such-export'},404], [{title:'  '},400], [{title:'x'.repeat(101)},400], [{description:'한'.repeat(1667)},400] ] as const)
      expect((await post(change)).statusCode).toBe(status);
    expect((await post({renderId:'no-such-export'})).json().error).toMatchObject({code:'editor_file_missing',message:expect.stringContaining('다시 내보내')});
    writeFileSync(join(dir,'job.json'),JSON.stringify({id:renderId,status:'rendering',progress:25})); expect((await post()).json().error).toMatchObject({code:'editor_render_not_ready',message:expect.stringContaining('내보내기')});
    writeFileSync(join(dir,'job.json'),JSON.stringify({id:renderId,status:'ready',progress:100})); writeFileSync(join(dir,'project.json'),'{}'); expect((await post()).json().error.code).toBe('invalid_snapshot');
    const invalid=await app.inject({method:'POST',url:'/editor/publish',headers:{'content-type':'application/json'},payload:'not JSON, never reflect this'});
    expect(invalid.statusCode).toBe(400); expect(invalid.json().error.message).toContain('JSON 형식'); expect(invalid.body).not.toContain('never reflect');
    const large=await post({description:'x'.repeat(32000)}); expect(large.statusCode).toBe(413); expect(large.json().error.code).toBe('listing_too_large');
    expect(requests()).toEqual([]); expect(existsSync(join(root,'publishing'))).toBe(false);
  });
  it('uploads only the completed export private, preserves the listing, meters the real service, and replays one receipt after restart',async()=>{
    const reply=await post(); expect(reply.statusCode).toBe(200); const receipt=reply.json();
    expect(receipt).toEqual({videoId:expect.any(String),url:null,privacy:'private',simulated:true});
    expect(channel.video(receipt.videoId)).toMatchObject({privacyStatus:'private',title:body.title,description:body.description});
    expect(requests()).toEqual(['videos.insert','videos.list']);
    // realpath resolves macOS's /var alias; no path or asset id came from the request.
    expect(channel.requests[0]?.args.file).toBe(resolveEditorRender(root,renderId).path);
    expect(rt.publishing.ledger.daily()).toMatchObject({buckets:{upload:1,shared:1},requests:2});
    for(const table of ['videos','orders','cards','publish_actions']) expect(rt.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(0);
    const db=journal(); try {
      const a=db.prepare('SELECT * FROM publish_actions').get()!; expect(a).toMatchObject({status:'done',kind:'insert_video',target_youtube_id:receipt.videoId});
      expect(JSON.parse(String(a.readback_json))).toMatchObject({privacyStatus:'private',marker:true});
      expect(JSON.parse(String(a.request_json)).meta).toMatchObject({title:body.title,description:body.description,defaultLanguage:'en'});
      expect(db.prepare('SELECT COUNT(*) AS n FROM quota_ledger WHERE publish_action_id=?').get(a.id!)?.n).toBe(2);
    } finally {db.close();}
    await restart(); expect(await rt.publishing.recoverPending()).toEqual([]); expect((await post()).json()).toEqual(receipt);
    expect((await post({description:body.description+' '})).statusCode).toBe(409); expect((await post({title:'New listing'})).statusCode).toBe(409);
    await expect(privateExport(root,rt.publishing,'live',body,resolveEditorRender(root,renderId),ownerId)).rejects.toMatchObject({code:'approval_changed'});
    writeFileSync(join(dir,'project.json'),JSON.stringify({...project,muted:true})); expect((await post()).statusCode).toBe(409);
    writeFileSync(join(dir,'project.json'),JSON.stringify(project)); writeFileSync(join(dir,'video.mp4'),'different bytes'); expect((await post()).statusCode).toBe(409);
    expect(requests()).toEqual(['videos.insert','videos.list']);
  });
  it('does not accept a private readback of a different listing or insert again after a known target',async()=>{
    const read=channel.getVideos.bind(channel);
    vi.spyOn(channel,'getVideos').mockImplementationOnce(async ids=>(await read(ids)).map(v=>({...v,title:'unconfirmed title',tags:[]})));
    expect((await post()).statusCode).toBe(502);
    expect((await post()).json().error.code).toBe('verify_upload'); expect(requests()).toEqual(['videos.insert','videos.list']);
  });
  it.each(['interruptUpload','crashAfterUpload'] as const)('resumes the SAME upload after %s and a fresh runtime',async fault=>{
    channel.faults[fault]=1; const failed=await post(); expect(failed.statusCode).toBe(502); expect(failed.body).not.toContain('session-');
    await restart(); expect(await rt.publishing.recoverPending()).toEqual([]);
    expect((await post({title:'Wrong listing'})).statusCode).toBe(409);
    const receipt=await post(); expect(receipt.statusCode).toBe(200); expect(requests()).toEqual(['videos.insert','videos.insert.resume','videos.list']);
    expect((await post()).json()).toEqual(receipt.json());
  });
  it.each([true,false])('expired resumable session: adopts marker or refuses ambiguous replacement (complete: %s)',async completed=>{
    channel.faults[completed?'crashAfterUpload':'interruptUpload']=1; expect((await post()).statusCode).toBe(502);
    channel.expireSession(String(channel.requests[0]?.args.uri)); await restart(); const again=await post();
    expect(again.statusCode).toBe(completed?200:409); if(!completed)expect(again.json().error.code).toBe('verify_upload');
    expect(requests()).toContain('channels.list'); expect(requests().filter(m=>m==='videos.insert')).toHaveLength(1);
  });
  it('a second caller cannot start or resume an active upload; runtime settle/close includes the editor writer',async()=>{
    let entered!:()=>void, release!:()=>void; const started=new Promise<void>(r=>entered=r), hold=new Promise<void>(r=>release=r);
    const original=channel.insertVideoPrivate.bind(channel); vi.spyOn(channel,'insertVideoPrivate').mockImplementationOnce(async(...args)=>{entered(); await hold; return original(...args);});
    const inflight=post().then(x=>x); await started;
    try {
      expect((await post()).json().error.code).toBe('upload_in_progress');
      expect((await rt.publishing.writer.settle(0)).unsettled).toHaveLength(1);
      rt.publishing.writer.close('isolated test'); expect((await post()).json().error.code).toBe('upload_disabled');
    } finally {release();}
    expect((await inflight).statusCode).toBe(200); expect(requests()).toEqual(['videos.insert','videos.list']);
  });
  it('IC3 never creates, completes or recovers editor writes',async()=>{
    channel.faults.interruptUpload=1; expect((await post()).statusCode).toBe(502); await restart(true);
    expect((await app.inject('/editor/publish/status')).json()).toMatchObject({mode:'disabled',message:expect.stringContaining('IC3')});
    expect((await post()).statusCode).toBe(409); expect(await rt.publishing.recoverPending()).toEqual([]); expect(requests()).toEqual(['videos.insert']);
  });
  it('explains simulated errors in Korean without provider secrets or instructions to change real channel credentials',async()=>{
    vi.spyOn(channel,'insertVideoPrivate').mockRejectedValueOnce(Object.assign(new Error('private provider text'),{name:'CredentialError'}));
    const auth=await post(); expect(auth.statusCode).toBe(503); expect(auth.json().error).toMatchObject({code:'youtube_auth',message:expect.stringContaining('실제 채널이나 키체인 설정을 변경할 필요는 없습니다')}); expect(auth.body).not.toContain('private provider text');
    vi.spyOn(channel,'insertVideoPrivate').mockRejectedValueOnce(new FakeYouTubeError(403,'quotaExceeded','private provider text'));
    const quota=await post(); expect(quota.statusCode).toBe(429); expect(quota.json().error).toMatchObject({code:'youtube_quota',message:expect.stringContaining('실제 채널의 할당량은 사용하지 않았습니다')}); expect(quota.body).not.toContain('private provider text');
  });
});
