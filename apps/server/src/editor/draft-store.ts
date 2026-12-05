import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {HttpError} from '@studio/engine';
import type {EditorProject,ProjectFile} from '../../../../contracts/editor.ts';
import {editorProjectStore} from './projects.ts';
import {planDigest,type PlanProvenance} from './standalone-plan.ts';
export interface DraftRecord {draftId:string;sourceId:string;createdAt:string;provenance?:PlanProvenance}
export function readEditorDrafts(root:string):DraftRecord[]{
  const file=join(root,'drafts.json');if(!existsSync(file))return [];
  try{const rows=JSON.parse(readFileSync(file,'utf8')).drafts;if(Array.isArray(rows)&&rows.every(r=>r&&typeof r.draftId==='string'&&typeof r.sourceId==='string'&&typeof r.createdAt==='string'))return rows;}catch{ /* never silently replace a broken index */ }
  throw new HttpError(500,'drafts_unreadable','Repair drafts.json before creating another draft.');
}
/** RFC 9562 UUIDv8: namespaced SHA-256 of the *full* reviewed plan digest. Random editor IDs are v4. */
function reviewedDraftId(planId:string):string {
  const b=Buffer.from(planDigest(['theia-studio/reviewed-draft/v1',planId]),'hex').subarray(0,16);
  b[6]=0x80 | (b[6]! & 0x0f); b[8]=0x80 | (b[8]! & 0x3f);
  const h=b.toString('hex'); return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
const changed=()=>new HttpError(409,'saved_draft_changed','The saved draft or its receipt differs from the reviewed result. Open it instead of retrying this save.');

/** save_edit_plan has already recompiled the approved plan. A synchronous single-owner server may
 * die after the project rename but before the index rename. On retry, adopt the unchanged revision-1
 * file at its stable ID. This is process-restart recovery, not a cross-process lock or a power-loss guarantee. */
export function saveNewEditorDraft(root:string,source:ProjectFile,project:EditorProject,provenance?:PlanProvenance):ProjectFile{
  const store=editorProjectStore(root),now=store.read(source.id),sha=planDigest(now.project);
  if(now.id!==source.id||now.revision!==source.revision||sha!==planDigest(source.project)||provenance&&(provenance.source_revision!==source.revision||provenance.source_sha256!==sha))throw new HttpError(409,'stale_revision','Read the saved source again and review a fresh plan.');
  if(provenance&&(provenance.schema!=='plan/v1'||!/^[a-f0-9]{64}$/.test(provenance.plan_id)||provenance.result_sha256!==planDigest(project)))throw new HttpError(409,'plan_changed','The plan or its result changed. Review a fresh plan.');
  const rows=readEditorDrafts(root),prior=provenance&&rows.find(r=>r.provenance?.plan_id===provenance.plan_id);
  const id=prior?.draftId??(provenance?reviewedDraftId(provenance.plan_id):randomUUID());
  let made:ProjectFile,created=false;
  if(provenance){
    // Existing indexes win, including legacy UUIDv4 rows. Do not adopt a source or a different draft's file.
    if(id===source.id||rows.some(r=>r!==prior&&r.draftId===id)||prior&&(prior.sourceId!==source.id||planDigest(prior.provenance)!==planDigest(provenance)))throw changed();
    const stat=lstatSync(store.file(id),{throwIfNoEntry:false});
    if(stat){
      if(!stat.isFile()||stat.nlink!==1)throw changed();
      try { made=store.read(id); if(made.id!==id||made.revision!==1||typeof made.updatedAt!=='string'||planDigest(made.project)!==provenance.result_sha256)throw changed(); }
      catch {throw changed();}
      if(prior)return made;
    }else{
      if(prior)throw changed(); // A missing indexed draft is not permission to recreate or relocate it.
      made=store.write(id,1,project);created=true;
    }
  }else{made=store.write(id,1,project);created=true;}
  const entry={draftId:made.id,sourceId:source.id,createdAt:made.updatedAt,...(provenance?{provenance}:{})};
  const file=join(root,'drafts.json'),tmp=`${file}.${randomUUID()}.tmp`;
  try{writeFileSync(tmp,JSON.stringify({drafts:[...rows,entry]}),{mode:0o600,flag:'wx'});renameSync(tmp,file);}
  catch(e){if(existsSync(tmp))unlinkSync(tmp);if(created)unlinkSync(store.file(made.id));throw e;} // never unlink an adopted file
  return made;
}
