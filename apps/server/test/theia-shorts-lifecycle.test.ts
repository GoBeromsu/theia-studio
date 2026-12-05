import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { HttpError } from '@studio/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { registerEditorDirector, type DirectorServices } from '../src/editor/director.ts';
import { registerEditorShorts, wireShortsRunner, type ShortsRankJob } from '../src/editor/shorts.ts';
import { createTheiaRunner, type TheiaRequest } from '../src/theia-agent/host.ts';
import { openTheiaStore } from '../src/theia-agent/store.ts';

// The only audio/video data are timeline numbers and synthetic caption markers. No file imports, probes or network.
const project: EditorProject = {
  version: 1, title: 'LOCAL_TITLE_ONLY', aspect: '16:9', muted: false,
  clips: [{ id:'clip-a', assetId:'asset-local-only', inMs:0, outMs:60_000 }],
  captions: Array.from({ length:12 }, (_, i) => ({ id:`c${i}`, clipId:'clip-a', startMs:i*5_000, endMs:i*5_000+4_500, text:`SYNTH_PRIVATE_CAPTION ${i}.` })),
};
const pid = 'local-project-rank-1';
const body = { projectId:pid, project, count:1, instruction:'SYNTH_OWNER_BRIEF', consent:true, shareText:false };
const plan = (candidate = 's1') => ({ summary:'Synthetic ranking', picks:[{ candidate, title:'SYNTH_RANK_TITLE', shiftStartMs:0, shiftEndMs:0 }] });
let root:string;
const apps = new Set<FastifyInstance>();
const close = async (app:FastifyInstance) => { await app.close(); apps.delete(app); };
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'theia-rank-local-')); });
afterEach(async () => { for (const a of apps) await close(a); rmSync(root, { recursive:true, force:true }); });
function create(run:DirectorServices['run'], available = true) {
  const a = Fastify(); apps.add(a);
  a.setErrorHandler((e, _q, r) => r.code(e instanceof HttpError ? e.status : 500).send({ error:{ code:e instanceof HttpError ? e.code : 'unexpected' } }));
  const director = registerEditorDirector(a,root,{
    async providers() { return { providers:[{ id:'gjc-openai-codex', label:'mock', available, detail:'synthetic' }], recommended:'gjc-openai-codex' }; },
    run, evidence:async()=>({ prompt:'No director media', images:[] }),
  });
  const localAnalysis = vi.fn(async()=>[]);
  registerEditorShorts(a,root,{ analyzeLoudness:localAnalysis, analyzeSilence:localAnalysis }); wireShortsRunner(a,director);
  return { a, db:director.agentJournal.store, localAnalysis };
}
const start = (a:FastifyInstance,payload:object = body) => a.inject({ method:'POST',url:'/editor/shorts/rank',payload });
const get = (a:FastifyInstance,id:string,projectId?:string) => a.inject({ method:'GET',url:`/editor/shorts/rank/${id}`,query:projectId ? {projectId} : {} });
const untilDone = async (a:FastifyInstance,id:string):Promise<ShortsRankJob> => {
  let last:ShortsRankJob | undefined;
  await vi.waitFor(async()=>{ const r=await get(a,id); expect(r.statusCode).toBe(200); last=r.json<ShortsRankJob>(); expect(['ready','failed','cancelled']).toContain(last.status); },{timeout:30_000,interval:10});
  return last!;
};
const doNotRun = vi.fn(async():Promise<never> => { throw Error('Unexpected subscription invocation'); });

describe('Theia shorts ledger',()=>{
  it('begins only after consent, valid project scope, allowed budget and connection checks',async()=>{
    const {a}=create(doNotRun,false);const before=doNotRun.mock.calls.length;
    expect((await start(a,{...body,consent:false})).statusCode).toBe(409);
    expect((await start(a,{...body,projectId:'../foreign'})).statusCode).toBe(400);
    expect((await start(a,{...body,contextTurns:2})).statusCode).toBe(400);
    expect((await start(a)).statusCode).toBe(409);
    expect(existsSync(join(root,'agent','agent.db'))).toBe(false);
    expect(doNotRun).toHaveBeenCalledTimes(before);
  });
  it('runs the real local Senpi loop with fake subscription decisions, scopes caption consent and keeps metadata only',async()=>{
    const wire=vi.fn(async (_req:Pick<TheiaRequest,'prompt'|'images'>) => ({plan:plan(),engine:'synthetic'}));
    const scopes:{projectId?:string;shareText?:boolean}[]=[];const run=createTheiaRunner(wire);
    const first=create(q=>{ scopes.push({projectId:q.theia?.projectId,shareText:q.theia?.brief?.shareText});return run(q); });
    const ids:string[]=[];
    for(const shareText of [true,false]) {
      const response=await start(first.a,{...body,shareText});expect(response.statusCode,response.body).toBe(202);const {id}=response.json();ids.push(id);
      const j=await untilDone(first.a,id);expect(j.status,j.error).toBe('ready');expect(j.result?.shorts[0]?.title).toBe('SYNTH_RANK_TITLE');
      const s=first.db().read(id,pid);expect(s).toMatchObject({kind:'shorts',role:'shorts',state:'ready'});expect(s?.snapshot).toBeUndefined();
      expect(s?.events.filter(e=>e.type==='provider.call')).toHaveLength(1);
      expect(s?.events.filter(e=>e.type==='tool.end'&&e.ok).map(e=>e.name)).toEqual(['read_edit_evidence','submit_proposal']);
      expect((await get(first.a,id,'different-project')).statusCode).toBe(404);
    }
    expect(scopes).toEqual([{projectId:pid,shareText:true},{projectId:pid,shareText:false}]);expect(wire).toHaveBeenCalledTimes(2);
    const [shared,privateRun]=wire.mock.calls.map(([q])=>q.prompt);expect(shared).toContain('SYNTH_PRIVATE_CAPTION');expect(privateRun).not.toContain('SYNTH_PRIVATE_CAPTION');
    for(const [q] of wire.mock.calls){expect(q.prompt).not.toContain(pid);expect(q.prompt).not.toContain('asset-local-only');expect(q.images).toEqual([]);}
    await close(first.a);
    const dbBytes=readFileSync(join(root,'agent','agent.db'));for(const text of ['SYNTH_OWNER_BRIEF','SYNTH_RANK_TITLE','SYNTH_PRIVATE_CAPTION','LOCAL_TITLE_ONLY'])expect(dbBytes.includes(Buffer.from(text))).toBe(false);
    const after=create(doNotRun), n=doNotRun.mock.calls.length;
    const history=(await after.a.inject({method:'GET',url:'/editor/agent/runs',query:{projectId:pid}})).json();
    expect(history.runs.map((r:{id:string})=>r.id).sort()).toEqual(ids.sort());expect(JSON.stringify(history)).not.toContain('SYNTH_PRIVATE_CAPTION');
    for(const id of ids){const r=await get(after.a,id,pid);expect(r.statusCode).toBe(410);expect(r.json().error.code).toBe('shorts_rank_result_expired');}
    expect(doNotRun).toHaveBeenCalledTimes(n);
  });
  it('marks an invalid pick failed, not ready, and recovers only the failure state',async()=>{
    const run=vi.fn(async()=>({plan:plan('s999'),engine:'synthetic'}));const first=create(run);
    const {id}=(await start(first.a)).json();const end=await untilDone(first.a,id);expect(end.status).toBe('failed');expect(end.result).toBeUndefined();
    expect(first.db().read(id,pid)).toMatchObject({state:'failed',kind:'shorts'});await close(first.a);
    const next=create(run);const after=await get(next.a,id);expect(after.json()).toMatchObject({status:'failed'});expect(after.body).not.toContain('s999');expect(run).toHaveBeenCalledTimes(1);
  });
  it('does not confuse foreign jobs with ranks, cancel another live process, or relaunch interrupted work',async()=>{
    const other=openTheiaStore(root);try{
      other.begin({id:'foreign-director',projectId:pid,kind:'director'});other.finish('foreign-director',{state:'failed'});
      other.begin({id:'already-cancelled',projectId:pid,kind:'shorts'});other.finish('already-cancelled',{state:'cancelled'});
      other.begin({id:'in-another-server',projectId:pid,kind:'shorts'});
      const {a,db}=create(doNotRun), n=doNotRun.mock.calls.length;
      const fullRead=vi.spyOn(db(),'read'); // A by-id rank read must never load proposal or journal payloads of any kind.
      expect((await get(a,'foreign-director',pid)).statusCode).toBe(404);
      expect((await get(a,'already-cancelled',pid)).json()).toMatchObject({status:'cancelled'});
      expect((await get(a,'in-another-server',pid)).json()).toMatchObject({status:'planning'});
      const denied=await a.inject({method:'DELETE',url:'/editor/shorts/rank/in-another-server',query:{projectId:pid}});
      expect(denied.statusCode).toBe(409);expect(other.read('in-another-server',pid)?.state).toBe('running');
      other.close();const j=(await get(a,'in-another-server',pid)).json();expect(j).toMatchObject({status:'cancelled',interrupted:true});expect(j.result).toBeUndefined();
      expect((await get(a,'in-another-server','wrong-scope')).statusCode).toBe(404);expect(doNotRun).toHaveBeenCalledTimes(n);expect(fullRead).not.toHaveBeenCalled();
    }finally{other.close();}
  });
  it('does not start analysis or a provider when the local ledger cannot be opened',async()=>{
    writeFileSync(join(root,'agent'),'occupied fixture',{mode:0o600});const {a,localAnalysis}=create(doNotRun), n=doNotRun.mock.calls.length;
    const r=await start(a);expect(r.statusCode).toBe(503);expect(r.json().error.code).toBe('theia_journal_unavailable');
    expect(localAnalysis).not.toHaveBeenCalled();expect(doNotRun).toHaveBeenCalledTimes(n);
  });
});
