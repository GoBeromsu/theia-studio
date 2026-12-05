import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mandatoryDenyRead, type CandidatesFile, type CaptionTracksFile, type CardContext, type EdlOverlays, type MotionComposition, type WorkerRunRequest } from '@studio/contracts';
import { openDb, readSettings, selfContainedSchema, type WorkerRegistry } from '@studio/engine';
import { createRuntime, type Runtime } from '../src/runtime.ts';
import { orderEvidence, orderScope, withOrderReviewEvidence } from '../src/order-worker-evidence.ts';
import type { ModelTransport } from '../src/theia-agent/model-types.ts';

// Replace only the direct inference response. The pinned SDK, isolated worker thread/receipts,
// production registry and request/output validators are real. No server/listener, CLI or media is started.
const { infer, catalog } = vi.hoisted(() => ({ infer:vi.fn<ModelTransport>(), catalog:vi.fn<(only?:'ollama-local'|'lmstudio-local') => Promise<{providers: {id:string;available:boolean;listedModels:{id:string;images:boolean}[]}[]}>>() }));
vi.mock('../src/theia-agent/native-provider.ts', () => ({ createNativeProviderLayer: () => ({runNativeProvider:infer,nativeProviders:catalog}) }));
vi.mock('@studio/workers', () => { throw new Error('production order factory imported legacy executables'); });
const LOCAL = 'ollama-local/test-model', VIDEO = 'vid_01H00000000000000000000000';
const one = { type:'object', additionalProperties:false, properties:{ answer:{ type:'string' } }, required:['answer'] };
const sha=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
const pass={schema:'verify-verdict/1',verdict:'pass',rows:[],fix_list:[],hard_blockers:[],verifier:{adapter:'api-theia-verify',model:'untrusted'}};
function verifying(r:Runtime,card:string,outputs:{role:string;path:string;sha256:string}[]) {
  const envelope={schema:'card-output/1',video_id:VIDEO,card,attempt:1,status:'passed',outputs,checks:{machine:`cards/${card}/machine.json`,verdict:null},defaults_taken:[],hard_blockers:[],usage:{calls:1,wait_ms:0}};
  r.db.exec('PRAGMA foreign_keys=OFF');try {
    r.db.prepare("INSERT INTO cards(id,video_id,card,state,order_id,attempt,updated_at) VALUES('c',?,?,'verifying','o',1,'t')").run(VIDEO,card);
    r.db.prepare("INSERT INTO attempts(id,card_id,video_id,card,order_id,attempt,status,input_digest,output_json,started_at) VALUES('a','c',?,?,'o',1,'verifying','digest',?,'t')").run(VIDEO,card,JSON.stringify(envelope));
  } finally{r.db.exec('PRAGMA foreign_keys=ON');}return envelope;
}
async function thumbnailFixture(dir:string) {
  const {default:sharp}=await import('sharp');await mkdir(join(dir,'cards/thumbnail/extract-frames'),{recursive:true});
  const picks:Record<string,{at_ms:number;text:string;rationale:string}>={};
  const candidates=await Promise.all(['a','b','c'].map(async(x,i)=>{
    const id=`th_${x}`,label=`Synthetic ${x}`,at=3000*(i+1),path=`cards/thumbnail/extract-frames/frame-${String(at).padStart(9,'0')}-text-${sha(label).slice(0,8)}.png`;
    const data=await sharp({create:{width:1280,height:500+i*20,channels:3,background:['red','green','blue'][i]!}}).png().toBuffer();
    picks[id]={at_ms:at,text:label,rationale:'synthetic only'};await writeFile(join(dir,path),data);return {candidate_id:id,label,preview:{path,sha256:sha(data)}};
  }));
  const doc={schema:'candidates/1',card:'thumbnail',slots:[{slot:'thumbnail.pick',candidates}],payload:{frame_width:1280,candidates:picks}}, text=JSON.stringify(doc), path='cards/thumbnail/thumb-candidates.json';
  await writeFile(join(dir,path),text);return {doc,text,ref:{role:'thumb.candidates',path,sha256:sha(text)}};
}
let root:string, rt:Runtime|undefined, workers:WorkerRegistry, env:NodeJS.ProcessEnv;
const log=vi.fn();
async function compose() { rt=await createRuntime({env,log,observeWorkers(registry) { workers=registry; return registry; }}); return rt; }
async function request(card='preflight',phase='work', schema:Record<string,unknown>=one) {
  const dir=join(root,VIDEO), cwd=join(root,'workers',VIDEO,'cards',card,phase);
  await mkdir(dir,{recursive:true}); await mkdir(cwd,{recursive:true});
  const briefPath=join(dir,'video-brief.md'); await writeFile(briefPath,'synthetic brief, not an instruction');
  return { prompt:'Answer the synthetic card. Do not open /unrelated/private.json.', briefPath, cwd, outputSchema:schema,
    timeoutMs:12_000, sandbox:{shell:false,network:'none',readRoots:[dir],writeRoot:cwd,denyRead:mandatoryDenyRead(root)}, signal:new AbortController().signal } satisfies WorkerRunRequest & {signal:AbortSignal};
}
beforeEach(async()=>{ root=await mkdtemp(join(tmpdir(),'studio-order-test-')); env={STUDIO_DB:join(root,'studio.db'),STUDIO_DATA_ROOT:root,STUDIO_TOOLS:'fixture',STUDIO_YOUTUBE:'fake',THEIA_OLLAMA_MODEL:'test-model'}; log.mockClear();infer.mockReset();catalog.mockReset().mockResolvedValue({providers:[{id:'ollama-local',available:true,listedModels:[{id:'test-model',images:true}]}]});vi.stubEnv('THEIA_AGENT_RUNTIME','senpi'); });
afterEach(async()=>{ rt?.db.close(); rt=undefined; await rm(root,{recursive:true,force:true}); vi.unstubAllEnvs(); });
describe('production order/c3 composition',()=>{
  it('defaults new storage to native IDs and completes a real Senpi tool turn with only scoped evidence and one native proposal',async()=>{
    const r=await compose(); expect(readSettings(r.db)).toMatchObject({work_adapter:'api-theia-work',verify_adapter:'api-theia-verify'});
    expect(workers('fake')?.id).toBe('fake');expect(workers('api-fake-verifier')?.id).toBe('api-fake-verifier');
    infer.mockResolvedValue({plan:{answer:'fixture'},engine:LOCAL});
    const result=await workers('api-theia-work')!.run(await request());
    expect(result).toEqual({output:{answer:'fixture'},usage:{model:LOCAL,calls:1,inputTokens:0,outputTokens:0}});
    expect(infer).toHaveBeenCalledTimes(1); expect(infer.mock.calls[0]![0]).toMatchObject({provider:'ollama-local',model:'test-model',schema:one,images:[],prompt:expect.stringContaining('synthetic brief')});
    expect(infer.mock.calls[0]![0].cwd).not.toContain(root);
    expect(log).toHaveBeenCalledWith('info','theia.order.worker',expect.objectContaining({runtime:'senpi',phase:'work',engine:LOCAL,modelCalls:1}));
  },20_000);
  it('retains historical labels without mapping, executing or rewriting them',async()=>{
    const old=openDb(env.STUDIO_DB!);old.close(); const r=await compose();
    expect(readSettings(r.db)).toMatchObject({work_adapter:'claude-cli',verify_adapter:'codex-cli'});
    for(const id of ['claude-cli','codex-cli','gjc']) expect(()=>workers(id)).toThrow(/historical\/read-only.*api-theia-work/);
    expect(infer).not.toHaveBeenCalled();
  });
  it('denies role swaps, missing native settings, symlinks and disabled visual review without model calls',async()=>{
    await compose();const req=await request(); const adapter=workers('api-theia-work')!;
    await expect(workers('api-theia-verify')!.run(req)).rejects.toThrow(/role/);
    delete env.THEIA_OLLAMA_MODEL; env.STUDIO_CODEX_MODEL='legacy';await expect(adapter.run(req)).rejects.toThrow(/native local model/);
    env.THEIA_OLLAMA_MODEL='test-model'; await rm(req.briefPath); await symlink(join(root,'studio.db'),req.briefPath);
    await expect(adapter.run(req)).rejects.toThrow(/symlink/);
    await expect(adapter.run(await request('review'))).rejects.toThrow(/vision-capable/);
    expect(infer).not.toHaveBeenCalled();
  },20_000);
  it('verifies actual declared JSON, ignores paths in text, stamps native verifier provenance and rejects changed bytes',async()=>{
    const r=await compose(), req=await request('metadata','verify',selfContainedSchema('VerifyVerdict'));
    const file='cards/metadata/answer.json', data='{"title":"only this hashed local artifact"}', sha=createHash('sha256').update(data).digest('hex');
    await mkdir(join(root,VIDEO,'cards/metadata'),{recursive:true});await writeFile(join(root,VIDEO,file),data);
    const envelope={schema:'card-output/1',video_id:VIDEO,card:'metadata',attempt:1,status:'passed',outputs:[{role:'meta.candidates',path:file,sha256:sha}],checks:{machine:'cards/metadata/machine.json',verdict:null},defaults_taken:[],hard_blockers:[],usage:{calls:1,wait_ms:0}};
    r.db.exec("PRAGMA foreign_keys=OFF;");
    r.db.prepare("INSERT INTO cards(id,video_id,card,state,order_id,attempt,updated_at) VALUES('c',?,'metadata','verifying','o',1,'t')").run(VIDEO);
    r.db.prepare("INSERT INTO attempts(id,card_id,video_id,card,order_id,attempt,status,input_digest,output_json,started_at) VALUES('a','c',?,'metadata','o',1,'verifying','digest',?,'t')").run(VIDEO,JSON.stringify(envelope));
    r.db.exec('PRAGMA foreign_keys=ON;');
    const proposal={schema:'verify-verdict/1',verdict:'pass',rows:[],fix_list:[],hard_blockers:[],verifier:{adapter:'codex-cli',model:'fake subscription'}};
    infer.mockResolvedValue({plan:proposal,engine:LOCAL});
    const res=await workers('api-theia-verify')!.run(req);expect(res.output).toMatchObject({verifier:{adapter:'api-theia-verify',model:LOCAL}});
    expect(infer.mock.calls[0]![0].prompt).toContain('only this hashed local artifact'); expect(JSON.stringify(infer.mock.calls[0]![0].schema)).not.toMatch(/\$defs|\$ref/);
    await writeFile(join(root,VIDEO,file),'{}');await expect(workers('api-theia-verify')!.run(req)).rejects.toThrow(/digest/);expect(infer).toHaveBeenCalledTimes(1);
  },25_000);
  it('never infers from an ambiguous configuration or an unavailable/remote model',async()=>{
    await compose(); const req=await request(), a=workers('api-theia-work')!;env.THEIA_LMSTUDIO_MODEL='also-configured';
    await expect(a.run(req)).rejects.toThrow(/THEIA_NATIVE_DEFAULT/);expect(catalog).not.toHaveBeenCalled();
    env.THEIA_NATIVE_DEFAULT='ollama-local'; catalog.mockResolvedValue({providers:[{id:'ollama-local',available:false,listedModels:[{id:'test-model',images:true}]}]});
    await expect(a.run(req)).rejects.toThrow(/unavailable/);expect(catalog).toHaveBeenCalledOnce();expect(catalog).toHaveBeenCalledWith('ollama-local');expect(infer).not.toHaveBeenCalled();
    catalog.mockResolvedValue({providers:[{id:'ollama-local',available:true,listedModels:[{id:'some-other-model',images:true}]}]});
    await expect(a.run(req)).rejects.toThrow(/unavailable/);expect(catalog.mock.calls).toEqual([['ollama-local'],['ollama-local']]);expect(infer).not.toHaveBeenCalled();
  },20_000);
  it('builds labeled JPEG sheets from every actual review frame and thumbnail, never from a path in a prompt',async()=>{
    const { default:sharp }=await import('sharp'); const r=await compose(), req=await request('review');
    const dir=join(root,VIDEO), outDir=join(dir,'cards/review/extract-frames'), thumbDir=join(dir,'cards/thumbnail/extract-frames');
    const scratch=join(root,'sheet-scratch'); for(const p of [outDir,thumbDir,join(dir,'blobs'),scratch]) await mkdir(p,{recursive:true});
    const png=await sharp({create:{width:32,height:32,channels:3,background:'blue'}}).png().toBuffer();
    const digest=(x:string|Buffer)=>createHash('sha256').update(x).digest('hex'), sha=digest(png);
    const frames=await Promise.all(Array.from({length:8},async(_,i)=>{const path=join(outDir,`frame-${String(i).padStart(9,'0')}.png`);await writeFile(path,png);return {at_ms:i,file:{path,sha256:sha}};}));
    const fixture=await thumbnailFixture(dir), m=fixture.text, mh=digest(m), mp=join(dir,'blobs',`${mh}.json`);await writeFile(mp,m);
    const ctx={dataDir:dir,inputs:{'thumb.candidates':{path:mp,sha256:mh}}, tools:{run:async()=>({exitCode:0,output:{schema:'tool.extract-frames.out/1',frames}})}} as unknown as CardContext;
    let observed=false;const testCard=withOrderReviewEvidence({machineChecks:async()=>[],run:async context=>{
      await context.tools.run('extract-frames',{schema:'tool.extract-frames.in/1',video:'fixture',out_dir:outDir,at_ms:[0],width:640});
      const p=await orderEvidence(orderScope(root,req,'work'),r.db,req,scratch,req.signal); expect(p.images).toHaveLength(5);
      const packet=JSON.parse(p.prompt.slice(p.prompt.indexOf('\n')+1)); expect(packet.sheets.flat()).toHaveLength(11);expect(packet.sheets.flat()).toContain('proxy at 7 ms');expect(packet.sheets.flat()).toContain('thumbnail th_c');
      for(const f of p.images){ const bytes=await readFile(f);expect(f).toMatch(/frame-[1-5]\.jpg$/);expect(bytes.byteLength).toBeLessThanOrEqual(512000);expect((await sharp(bytes).metadata()).format).toBe('jpeg'); } observed=true;throw new Error('test completed');
    }});await expect(testCard.run(ctx)).rejects.toThrow('test completed');expect(observed).toBe(true);expect(infer).not.toHaveBeenCalled();
  },20_000);
  it('hands the three full-size active-attempt thumbnails to the actual verifier only with selected-model vision',async()=>{
    const {default:sharp}=await import('sharp'), r=await compose(),req=await request('thumbnail','verify',selfContainedSchema('VerifyVerdict'));
    const dir=join(root,VIDEO), f=await thumbnailFixture(dir);verifying(r,'thumbnail',[f.ref]);const a=workers('api-theia-verify')!;
    env.THEIA_LMSTUDIO_VISION='1';await expect(a.run(req)).rejects.toThrow(/all three rendered/);expect(catalog).not.toHaveBeenCalled();expect(infer).not.toHaveBeenCalled();
    env.THEIA_OLLAMA_VISION='1';catalog.mockResolvedValueOnce({providers:[{id:'ollama-local',available:true,listedModels:[{id:'test-model',images:false}]}]});
    await expect(a.run(req)).rejects.toThrow(/vision capability is unavailable/);expect(infer).not.toHaveBeenCalled();let delivered:string[]=[];
    infer.mockImplementation(async args=>{
      expect(args.images).toHaveLength(3);expect(JSON.parse(args.prompt.slice(args.prompt.indexOf('\n')+1)).sheets).toEqual([['thumbnail th_a'],['thumbnail th_b'],['thumbnail th_c']]);
      delivered=[...args.images];for(const [i,p] of delivered.entries()){
        expect(p).toBe(join(args.cwd,`frame-${i+1}.jpg`));const b=await readFile(p);expect(b.length).toBeLessThanOrEqual(512000);
        expect(await sharp(b).metadata()).toMatchObject({format:'jpeg',width:1280,height:500+i*20});const rgb=await sharp(b).extract({left:0,top:0,width:1,height:1}).raw().toBuffer();expect(rgb[i]).toBeGreaterThan(110);expect(rgb[(i+1)%3]).toBeLessThan(8);
      }return {plan:pass,engine:LOCAL};
    });expect((await a.run(req)).output).toMatchObject({verifier:{model:LOCAL}});expect(infer).toHaveBeenCalledOnce();
    for(const p of delivered)await expect(readFile(p)).rejects.toMatchObject({code:'ENOENT'});
  },30_000);
  it('does not infer or probe with missing, altered, stale or misbound thumbnail inputs',async()=>{
    const r=await compose(),req=await request('thumbnail','verify',selfContainedSchema('VerifyVerdict')),dir=join(root,VIDEO),f=await thumbnailFixture(dir),hand=verifying(r,'thumbnail',[f.ref]);
    env.THEIA_OLLAMA_VISION='1';const a=workers('api-theia-verify')!;const last=f.doc.slots[0]!.candidates[2]!.preview.path;
    const withoutFiles=await Promise.all(f.doc.slots[0]!.candidates.map(async c=>{const p=join(dir,c.preview.path),data=await readFile(p);await rm(p);return {p,data};}));
    await expect(a.run(req)).rejects.toThrow(/missing or unreadable/);expect(catalog).not.toHaveBeenCalled();expect(infer).not.toHaveBeenCalled();
    // Even if the first two are intact, a verifier cannot quietly ignore the third.
    for(const {p,data} of withoutFiles.slice(0,2))await writeFile(p,data);
    await expect(a.run(req)).rejects.toThrow(/missing or unreadable/);expect(catalog).not.toHaveBeenCalled();expect(infer).not.toHaveBeenCalled();
    const scratch=join(root,'fixture-scratch');const packet=()=>orderEvidence(orderScope(root,req,'verify'),r.db,req,scratch,req.signal);
    await mkdir(scratch);await writeFile(join(dir,last),'altered');await expect(packet()).rejects.toThrow(/digest/);
    await rm(scratch,{recursive:true});await mkdir(scratch);
    // An authenticated manifest containing an arbitrary nested path is still not authority to read it.
    f.doc.slots[0]!.candidates[0]!.preview.path='cards/thumbnail/extract-frames/frame-000000003-text-abcd1234.png'; const tamper=JSON.stringify(f.doc);
    await writeFile(join(dir,f.ref.path),tamper);hand.outputs[0]!.sha256=sha(tamper);r.db.prepare("UPDATE attempts SET output_json=? WHERE id='a'").run(JSON.stringify(hand));await expect(packet()).rejects.toThrow(/renderer path/);
    hand.attempt=2;r.db.prepare("UPDATE attempts SET output_json=? WHERE id='a'").run(JSON.stringify(hand));await expect(packet()).rejects.toThrow(/identity mismatch/);
    expect(catalog).not.toHaveBeenCalled();expect(infer).not.toHaveBeenCalled();
  },20_000);
  it('refuses an otherwise allowed thumbnail that cannot fit a full-resolution JPEG, before any provider call',async()=>{
    const {default:sharp}=await import('sharp'),r=await compose(),req=await request('thumbnail','verify',selfContainedSchema('VerifyVerdict')),dir=join(root,VIDEO),f=await thumbnailFixture(dir);
    const noise=Buffer.alloc(1280*1024);let s=1978;for(let i=0;i<noise.length;i++){s^=s<<13;s^=s>>>17;s^=s<<5;noise[i]=s&255;}
    const image=await sharp(noise,{raw:{width:1280,height:1024,channels:1}}).toColourspace('b-w').png().toBuffer();
    expect(image.length).toBeLessThan(2*1024*1024);const item=f.doc.slots[0]!.candidates[0]!;item.preview.sha256=sha(image);await writeFile(join(dir,item.preview.path),image);
    const text=JSON.stringify(f.doc);await writeFile(join(dir,f.ref.path),text);verifying(r,'thumbnail',[{...f.ref,sha256:sha(text)}]);env.THEIA_OLLAMA_VISION='1';
    await expect(workers('api-theia-verify')!.run(req)).rejects.toThrow(/full-size JPEG exceeds/);expect(catalog).not.toHaveBeenCalled();expect(infer).not.toHaveBeenCalled();
  },20_000);
  it.each(['cut','shorts'] as const)('keeps %s verification on existing JSON and machine facts, not audio or finished video playback',async card=>{
    const r=await compose(),req=await request(card,'verify',selfContainedSchema('VerifyVerdict')),dir=join(root,VIDEO),outputs=[];
    const roles=card==='cut'?{'edl.base':'edl-base','transcript.raw':'transcript-raw'}:{'shorts.windows':'shorts-windows','shorts.files':'shorts-files','shorts.meta':'shorts-meta','yt.shorts_ids':'yt-shorts-ids'};
    await mkdir(join(dir,'cards',card),{recursive:true});for(const [role,stem] of Object.entries(roles)){
      const path=`cards/${card}/${stem}.json`,data=await readFile(new URL(`../../../contracts/fixtures/roles/${path}`,import.meta.url));await writeFile(join(dir,path),data);outputs.push({role,path,sha256:sha(data)});
    }
    if(card==='cut')outputs.push({role:'audio.preview',path:'cards/cut/audio-process/audio-preview.wav',sha256:sha('unplayed audio')});
    verifying(r,card,outputs);infer.mockImplementation(async args=>{expect(args.images).toEqual([]);
      const packet=JSON.parse(args.prompt.slice(args.prompt.indexOf('\n')+1));if(card==='shorts')expect(packet.verificationScope).toContain('No per-Short pixel inspection, playback or full-delivery clearance');
      else expect(packet.outputs).toContainEqual(expect.objectContaining({role:'audio.preview',evidence:'engine machine-checks only; audio was not heard'}));return {plan:pass,engine:LOCAL};});
    expect((await workers('api-theia-verify')!.run(req)).output).toMatchObject({verdict:'pass'});expect(infer).toHaveBeenCalledOnce();
  },20_000);
  it.each(['captions','motion'] as const)('authenticates %s candidate pixels and text, without general file tools or playback',async card=>{
    const {default:sharp}=await import('sharp'),r=await compose(),req=await request(card,'verify',selfContainedSchema('VerifyVerdict')),dir=join(root,VIDEO);
    const fixture=async<T>(rolePath:string):Promise<T>=>JSON.parse(await readFile(new URL(`../../../contracts/fixtures/roles/${rolePath}`,import.meta.url),'utf8')) as T;
    const put=async(path:string,data:string|Buffer)=>{const p=join(dir,path);await mkdir(dirname(p),{recursive:true});await writeFile(p,data);return {path,sha256:sha(data)};};
    const json=async(name:string,value:unknown)=>put(`cards/${card}/${name}.json`,JSON.stringify(value));
    const png=await sharp({create:{width:90,height:46,channels:3,background:'blue'}}).png().toBuffer();
    const roster=await fixture<CandidatesFile>(`cards/${card}/${card}-candidates.json`), refs:{role:string;path:string;sha256:string}[]=[];
    if(card==='captions') {
      for(const c of roster.slots.flatMap(s=>s.candidates))c.preview=await put(c.preview.path,png);
      const tracks=await fixture<CaptionTracksFile>('cards/captions/captions-tracks.json'); tracks.tracks[0].file=await put(tracks.tracks[0].file.path,'1\n00:00:00,000 --> 00:00:01,000\nsynthetic SRT proof\n');
      refs.push({role:'captions.tracks',...await json('captions-tracks',tracks)},{role:'edl.captions',...await json('edl-captions',await fixture('cards/captions/edl-captions.json'))});
    } else {
      const edl=await fixture<EdlOverlays>('cards/motion/edl-overlays.json');edl.segments=edl.segments.slice(0,1);roster.slots=roster.slots.slice(0,1);
      for(const [j,c] of edl.segments[0]!.candidates.entries()){
        // Model a production renderer receipt around synthetic pixels; no renderer is launched here.
        const comp=await fixture<MotionComposition>(c.composition.path);comp.renderer.name='hyperframes';const spec=await fixture<Record<string,unknown>>(comp.spec.path);spec.subline=`only the signed motion spec has ${j}`;
        comp.spec=await put(comp.spec.path,JSON.stringify(spec));comp.preview=await put(comp.preview.path,png);roster.slots[0]!.candidates[j]!.preview=comp.preview;c.composition=await put(c.composition.path,JSON.stringify(comp));
      }refs.push({role:'edl.overlays',...await json('edl-overlays',edl)});
    }
    refs.push({role:`${card}.candidates`,...await json(`${card}-candidates`,roster)});verifying(r,card,refs);
    const adapter=workers('api-theia-verify')!;await expect(adapter.run(req)).rejects.toThrow(/vision-capable/);expect(catalog).not.toHaveBeenCalled();env.THEIA_OLLAMA_VISION='1';
    const all=roster.slots.flatMap(s=>s.candidates);
    infer.mockImplementation(async args=>{const p=JSON.parse(args.prompt.slice(args.prompt.indexOf('\n')+1));expect(p.sheets.flat()).toHaveLength(all.length);expect(args.images.length).toBeGreaterThan(0);
      if(card==='captions')expect(args.prompt).toContain('synthetic SRT proof');else {expect(args.prompt).toContain('only the signed motion spec has 0');expect(p.verificationScope).toContain('not final composited video');}
      return {plan:pass,engine:LOCAL};});await adapter.run(req);expect(infer).toHaveBeenCalledOnce();
    const firstPreview=join(dir,all[0]!.preview.path);await rm(firstPreview);await expect(adapter.run(req)).rejects.toThrow(/missing or unreadable/);
    await writeFile(firstPreview,'altered');await expect(adapter.run(req)).rejects.toThrow(/digest/);expect(infer).toHaveBeenCalledOnce();expect(catalog).toHaveBeenCalledOnce();
  },40_000);
  it('rejects non-conforming structured output instead of accepting a native action or invoking another provider',async()=>{
    await compose();infer.mockResolvedValue({plan:{command:'forbidden'},engine:LOCAL}); await expect(workers('api-theia-work')!.run(await request())).rejects.toThrow(/outputSchema/); expect(infer).toHaveBeenCalledTimes(1);
  },15_000);
});
