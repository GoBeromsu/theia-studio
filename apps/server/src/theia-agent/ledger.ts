/** HTTP projection of the local ledger. Reading/reviewing cannot dispatch or resume a provider. */
import type { FastifyInstance } from 'fastify';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { validateEditorProjectShape } from '../../../../contracts/editor.ts';
import { mediaError } from '../editor/media-errors.ts';
import { openTheiaStore, type TheiaRun } from './store.ts';
import type { TheiaEvent } from './host.ts';
import { getTheiaRuntime } from './runtime.mjs';

const plain = (v:unknown):v is Record<string,unknown> => typeof v==='object' && v!==null && !Array.isArray(v);
const projectKey = (v:unknown):v is string => typeof v==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v);
export const isBaseFingerprint = (v:unknown): v is string => typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const missing = () => mediaError(404,'theia_run_missing','이 프로젝트에서 해당 Theia 작업을 찾을 수 없습니다.');
export const journalFailure = () => mediaError(503,'theia_journal_unavailable','로컬 작업 기록을 저장하지 못했습니다. 디스크 공간과 권한을 확인하세요. 원본은 바뀌지 않았습니다.');
export function recoveredProposal(run: TheiaRun) {
  const s=run.snapshot; if (!plain(s)) return;
  const p=plain(s.proposal) ? s.proposal : s;
  if (validateEditorProjectShape(p.project) && typeof p.summary==='string' && typeof p.engine==='string' && Array.isArray(p.details) && p.details.every(v=>typeof v==='string'))
    return {project:p.project,summary:p.summary,engine:p.engine,details:p.details as string[]};
}
export function registerTheiaLedger(app:FastifyInstance,root:string){
  let current:ReturnType<typeof openTheiaStore>|undefined;
  const store=()=>{
    if(current) return current;
    // On first launch no media or project need exist. Only the fixed server-owned editorRoot can be provisioned here.
    if(!isAbsolute(root)||resolve(root)===sep||root.split(/[\\/]/).includes('..'))throw journalFailure();
    const db=openTheiaStore(root);
    try { if(!existsSync(root))mkdirSync(root,{recursive:true,mode:0o700}); db.interruptRunning(); current=db; return db; }
    catch { db.close(); throw journalFailure(); }
  };
  const emit=(id:string,e:TheiaEvent)=>store().event(id,{type:e.type,...(e.name?{name:e.name}:{}),...(e.turn!==undefined?{count:e.turn}:{}),...(e.ok!==undefined?{ok:e.ok}:{})});
  app.get<{Querystring:{projectId?:string}}>('/editor/agent/runs',async(q,r)=>{
    if(!projectKey(q.query.projectId))throw mediaError(400,'theia_project_required','작업 기록을 보려면 프로젝트 번호가 필요합니다.');
    const db=store();return r.header('Cache-Control','no-store').send({agent:db.identity(),runtime:getTheiaRuntime(),modelTransport:'local-http',runs:db.list(q.query.projectId,32)});
  });
  app.post<{Params:{id:string}}>('/editor/agent/runs/:id/review',{bodyLimit:1024},async(q,r)=>{
    const b=q.body;if(!plain(b)||!projectKey(b.projectId)||!isBaseFingerprint(b.baseFingerprint)||Object.keys(b).some(k=>k!=='projectId'&&k!=='baseFingerprint'))throw mediaError(400,'theia_review_invalid','현재 프로젝트와 원본 확인값이 필요합니다.');
    if(!projectKey(q.params.id))throw missing();
    const run=store().read(q.params.id,b.projectId,b.baseFingerprint);if(!run)throw missing();
    if(run.state!=='ready'||!run.baseFingerprint||run.baseFingerprint!==b.baseFingerprint)throw mediaError(409,'theia_review_stale','편집을 요청한 원본과 현재 프로젝트가 다르거나 확인할 수 없어 제안을 다시 열지 않았습니다.');
    // Live role UIs can show omitted windows next to changes. This historical review does not reconstruct them.
    const original=run.snapshot;
    if(plain(original)&&(original.partial!=null||Array.isArray(original.agents)&&original.agents.some(a=>!plain(a)||a.state!=='done')))
      throw mediaError(409,'theia_review_partial','일부 담당이나 구간이 실패한 제안입니다. 이 기록에서 완성본으로 다시 열 수 없습니다.');
    const proposal=recoveredProposal(run);if(!proposal)throw mediaError(410,'theia_review_expired','로컬 검토본이 보관 기한이나 크기 한도를 넘어 남아 있지 않습니다. 작업 기록만 보관합니다.');
    return r.header('Cache-Control','no-store').send({kind:run.kind,...(run.role?{role:run.role}:{}),proposal});
  });
  return {store,emit,close:()=>{current?.close();current=undefined;}};
}
