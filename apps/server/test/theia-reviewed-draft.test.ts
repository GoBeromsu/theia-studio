import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import type {EditorProject} from '../../../contracts/editor.ts';
import {readEditorDrafts,saveNewEditorDraft} from '../src/editor/draft-store.ts';
import {editorProjectStore} from '../src/editor/projects.ts';
import {planDigest,type PlanProvenance} from '../src/editor/standalone-plan.ts';

const scratch:string[]=[];
afterEach(()=>{for(const root of scratch.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'theia-reviewed-draft-'));scratch.push(root);
  const store=editorProjectStore(root);
  const original:EditorProject={version:1,title:'Local fixture',aspect:'16:9',muted:false,clips:[],captions:[]};
  const source=store.write('coastline',1,original),project:EditorProject={...original,title:'Reviewed',muted:true};
  const source_sha256=planDigest(original),result_sha256=planDigest(project);
  // The route validates the complete plan before calling the writer. Use a stable pair of fake approved hashes here.
  const p:PlanProvenance={schema:'plan/v1',role:'cut',source_revision:1,source_sha256,result_sha256,plan_id:planDigest(['synthetic approved plan',source.id,1,source_sha256,result_sha256])};
  const save=()=>saveNewEditorDraft(root,source,project,p);return {root,store,source,project,p,save};
}
const moduleURL=new URL('../src/editor/draft-store.ts',import.meta.url).href;
/** Real subprocess with no inherited credentials. Stop exactly after the project rename in the real writer;
 * no production hooks or configurable failpoint. A second process can independently retry or inject an index I/O error. */
function child(c:ReturnType<typeof fixture>,mode:'kill-after-project'|'fail-index'|'normal'){
  const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import path from 'node:path';
  const {root,source,project,p,mode}=JSON.parse(fs.readFileSync(0,'utf8'));const rename=fs.renameSync;
  fs.renameSync=(a,b)=>{if (mode==='fail-index'&&b===path.join(root,'drafts.json'))throw new Error('simulated index I/O failure');const v=rename(a,b);
    if(mode==='kill-after-project'&&path.dirname(b)===path.join(root,'projects'))process.kill(process.pid,'SIGKILL');return v;};syncBuiltinESMExports();
  try{const {saveNewEditorDraft}=await import(${JSON.stringify(moduleURL)});process.stdout.write(JSON.stringify(saveNewEditorDraft(root,source,project,p)));}
  catch(e){process.stderr.write(String(e.message));process.exitCode=91;}`;
  return spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:c.root,env:{HOME:c.root,TMPDIR:c.root,PATH:'',NODE_NO_WARNINGS:'1'},input:JSON.stringify({root:c.root,source:c.source,project:c.project,p:c.p,mode}),encoding:'utf8',timeout:30_000});
}
const fails=(f:()=>unknown,code:string)=>expect(f).toThrow(expect.objectContaining({code}));

it('uses one namespaced UUID per exact approval; another approval and ordinary draft creates stay distinct',()=>{
  const c=fixture(),before=readFileSync(c.store.file(c.source.id));
  const one=c.save();expect(one.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(c.save()).toEqual(one);expect(readEditorDrafts(c.root)).toHaveLength(1);
  const two=saveNewEditorDraft(c.root,c.source,c.project,{...c.p,plan_id:planDigest([c.p.plan_id,'a different reviewed plan'])});
  expect(two.id).not.toBe(one.id);
  const normalA=saveNewEditorDraft(c.root,c.source,c.project),normalB=saveNewEditorDraft(c.root,c.source,c.project);
  expect(normalA.id[14]).toBe('4');expect(normalB.id[14]).toBe('4');expect(normalA.id).not.toBe(normalB.id);
  fails(()=>saveNewEditorDraft(c.root,c.source,c.project,{...c.p,plan_id:'../invalid-digest'}),'plan_changed');
  expect(readEditorDrafts(c.root)).toHaveLength(4);expect(readFileSync(c.store.file(c.source.id))).toEqual(before);
});

it('recovers across SIGKILL after a project write; retry I/O failures never unlink an adopted file or change other receipts',()=>{
  const c=fixture(),ordinary=saveNewEditorDraft(c.root,c.source,c.source.project),before=readFileSync(c.store.file(c.source.id));
  const prior=readEditorDrafts(c.root);
  const killed=child(c,'kill-after-project');expect(killed.signal,killed.stderr).toBe('SIGKILL');
  const unindexed=c.store.list().filter(r=>r.id!==c.source.id&&r.id!==ordinary.id);expect(unindexed).toHaveLength(1);
  expect(readEditorDrafts(c.root)).toEqual(prior);
  const id=unindexed[0]!.id,content=readFileSync(c.store.file(id));
  const failed=child(c,'fail-index');expect(failed.status,failed.stderr).toBe(91);expect(failed.stderr).toContain('simulated index I/O failure');
  expect(readFileSync(c.store.file(id))).toEqual(content);expect(readEditorDrafts(c.root)).toEqual(prior);
  const recovered=child(c,'normal');expect(recovered.status,recovered.stderr).toBe(0);expect(JSON.parse(recovered.stdout)).toEqual(c.store.read(id));
  expect(c.save().id).toBe(id);expect(c.store.list()).toHaveLength(3);expect(readFileSync(c.store.file(id))).toEqual(content);
  expect(readEditorDrafts(c.root)).toEqual([...prior,{draftId:id,sourceId:c.source.id,createdAt:c.store.read(id).updatedAt,provenance:c.p}]);
  expect(readFileSync(c.store.file(c.source.id))).toEqual(before);
});

it.each(['different contents','same contents, newer revision'] as const)('never adopts or rewrites a human-edited unindexed draft: %s',(change)=>{
  const c=fixture(),made=c.save();writeFileSync(join(c.root,'drafts.json'),'{"drafts":[]}');
  // A damaged/external writer may replace a revision-1 file; a normal user may save unchanged bytes as revision 2.
  c.store.write(made.id,change==='different contents'?1:2,change==='different contents'?{...made.project,title:'Human edit'}:made.project);
  const kept=readFileSync(c.store.file(made.id));fails(c.save,'saved_draft_changed');
  expect(readFileSync(c.store.file(made.id))).toEqual(kept);expect(readEditorDrafts(c.root)).toEqual([]);expect(c.store.list()).toHaveLength(2);
});

it.each(['old revision','different hash'] as const)('does not publish the orphan after the source changes: %s',(change)=>{
  const c=fixture(),made=c.save();writeFileSync(join(c.root,'drafts.json'),'{"drafts":[]}');
  c.store.write(c.source.id,change==='old revision'?2:1,change==='different hash'?{...c.source.project,title:'New source'}:c.source.project);
  const sourceBytes=readFileSync(c.store.file(c.source.id)),draftBytes=readFileSync(c.store.file(made.id));fails(c.save,'stale_revision');
  expect(readEditorDrafts(c.root)).toEqual([]);expect(readFileSync(c.store.file(made.id))).toEqual(draftBytes);expect(readFileSync(c.store.file(c.source.id))).toEqual(sourceBytes);
});

it('replays an indexed legacy UUIDv4 without migrating it and rejects a subsequent same-content save',()=>{
  const c=fixture(),old=saveNewEditorDraft(c.root,c.source,c.project);expect(old.id[14]).toBe('4');
  const rows=readEditorDrafts(c.root).map(r=>({...r,provenance:c.p}));writeFileSync(join(c.root,'drafts.json'),JSON.stringify({drafts:rows}));
  expect(c.save()).toEqual(old);expect(readEditorDrafts(c.root)).toEqual(rows);expect(c.store.list()).toHaveLength(2);
  c.store.write(old.id,2,old.project);fails(c.save,'saved_draft_changed');expect(c.store.list()).toHaveLength(2);expect(c.store.read(old.id).revision).toBe(2);
});
