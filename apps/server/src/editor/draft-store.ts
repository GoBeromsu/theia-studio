import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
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
/** The result already contains its final title. Called synchronously inside the owning local server, after consent. */
export function saveNewEditorDraft(root:string,source:ProjectFile,project:EditorProject,provenance?:PlanProvenance):ProjectFile{
  const store=editorProjectStore(root),now=store.read(source.id),sha=planDigest(now.project);
  if(now.revision!==source.revision||sha!==planDigest(source.project)||provenance&&(provenance.source_revision!==source.revision||provenance.source_sha256!==sha))throw new HttpError(409,'stale_revision','Read the saved source again and review a fresh plan.');
  if(provenance&&provenance.result_sha256!==planDigest(project))throw new HttpError(409,'plan_changed','The result changed. Review a fresh plan.');
  const rows=readEditorDrafts(root),prior=provenance&&rows.find(r=>r.provenance?.plan_id===provenance.plan_id);
  if(prior){const f=store.read(prior.draftId);if(planDigest(f.project)!==provenance!.result_sha256)throw new HttpError(409,'saved_draft_changed','The previously saved draft was subsequently edited; open it instead of retrying this save.');return f;}
  const made=store.write(randomUUID(),1,project),entry={draftId:made.id,sourceId:source.id,createdAt:made.updatedAt,...(provenance?{provenance}:{})};
  const file=join(root,'drafts.json'),tmp=`${file}.${randomUUID()}.tmp`;
  try{writeFileSync(tmp,JSON.stringify({drafts:[...rows,entry]}),{mode:0o600,flag:'wx'});renameSync(tmp,file);}catch(e){if(existsSync(tmp))unlinkSync(tmp);unlinkSync(store.file(made.id));throw e;}
  return made;
}
