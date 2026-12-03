/** A local, user-started finishing pass. No provider, browser, external fetch or publishing capability.
 * Preview binds to a saved revision. Only the checked text changes and a new draft can be saved. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { validateEditorProjectShape, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { applyCommands } from '../../../../contracts/editor-commands.ts';
import { captionSpokenTiming, type WordTime } from '../../../../contracts/editor-captions.ts';
import { planExplainers, type AddTermCommand } from './glossary-cards.ts';
import { refineTermCommands, termPlanKey, unmeasured, type RefineResult, type TermCheck } from './term-face-check.ts';
import type { CaptionReviewCandidate, CaptionReviewPreview, CaptionTextPatch } from '../../../../contracts/editor-caption-review.ts';
import { previewCaptionReview, applyCaptionReview } from './caption-review.ts';
import { applyCaptionWordMap, buildCaptionWordMap } from './caption-alignment.ts';
import { analyzeWindow, ffmpegBinary, findLocalAsr, transcribeWindow } from './assist-audio.ts';
import { AssistError } from './assist-edits.ts';
import { editorProjectStore } from './projects.ts';
import { resolveEditorAsset } from './media.ts';
import { saveNewEditorDraft } from './draft-store.ts';

type Lang = 'ko'|'en';
const error = (status:number, code:string, message:string) => new HttpError(status, code, message);
const isObj = (x:unknown):x is Record<string,unknown> => !!x && typeof x==='object' && !Array.isArray(x);
const keys = (o:unknown, allowed:string[]):o is Record<string,unknown> => isObj(o) && Object.keys(o).every(k=>allowed.includes(k));
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const boundedWords=(xs:unknown,ms:number):xs is WordTime[]=>Array.isArray(xs)&&xs.length<=120000&&xs.every(w=>isObj(w)&&typeof w.word==='string'&&w.word.length<=500&&Number.isSafeInteger(w.startMs)&&Number.isSafeInteger(w.endMs)&&Number(w.startMs)>=0&&Number(w.startMs)<Number(w.endMs)&&Number(w.endMs)<=ms);
export async function localFinishWords(root:string,p:EditorProject,lang:Lang,progress:(s:string)=>void) {
  const ids=[...new Set(p.captions.map(c=>p.clips.find(k=>k.id===c.clipId)?.assetId).filter((s):s is string=>!!s))];
  const assets=ids.map(id=>resolveEditorAsset(root,id)).filter(r=>r.asset.hasAudio);
  if (!p.captions.length) throw error(422,'finish_no_captions','먼저 이 타임라인에 자막을 추가하세요.');
  if (!assets.length) throw error(422,'finish_no_audio','자막이 걸린 구간에 오디오가 없습니다.');
  if(assets.length>8 || assets.reduce((n,r)=>n+r.asset.durationMs,0)>3600000) throw error(422,'finish_media_limit','한 번에 원본 8개, 합계 60분까지 분석할 수 있습니다.');
  const engine=await findLocalAsr(lang);
  if(engine?.kind!=='mlx-whisper') throw error(503,'finish_word_model','단어 시각을 제공하는 로컬 MLX Whisper 모델이 없습니다. 음성 맞춤을 끄고 계속하거나 모델을 준비하세요.');
  const bin=await ffmpegBinary(), cache=join(root,'word-evidence'); await mkdir(cache,{recursive:true,mode:0o700});
  let result=p;
  for(const [i,s] of assets.entries()){
    const a=s.asset, f=await stat(s.path);
    const key=sha(JSON.stringify(['mlx-word/v2',engine.model,lang,a.id,a.durationMs,f.size,f.mtimeMs]));
    const out=join(cache,key+'.json'); let words: WordTime[]|null=null;
    try{const z=await stat(out);if(z.size<16*1024*1024){const x:unknown=JSON.parse(await readFile(out,'utf8'));if(boundedWords(x,a.durationMs)) words=x;}}catch{/* no complete evidence yet */}
    if (!words){ progress(`원본 음성에서 단어 시각을 찾는 중 · ${i+1}/${assets.length}`);
      const work=await mkdtemp(join(tmpdir(),'cutroom-word-')); try {
        const wav=join(work,'source.wav'); const first=p.clips.find(c=>c.assetId===a.id)!;
        const silences=await analyzeWindow(bin,s.path,{...first,inMs:0,outMs:a.durationMs},work,wav);
        words=(await transcribeWindow(engine,wav,lang,a.durationMs,silences)).flatMap(c=>c.words??[]);
        if(!boundedWords(words,a.durationMs)) throw error(422,'finish_bad_words','음성 인식 결과의 단어 시각이 올바르지 않습니다.');
        if(words.length){const tmp=out+'.'+randomUUID();await writeFile(tmp,JSON.stringify(words),{mode:0o600});await rename(tmp,out);}
      } finally{await rm(work,{recursive:true,force:true});}
    }
    progress(`자막과 단어 시각을 맞추는 중 · ${i+1}/${assets.length}`);
    result=applyCaptionWordMap(result,buildCaptionWordMap(result,a.id,words,engine.label));
  }
  return result;
}
/** Face-aware cards: measured locally (sampled frames, never continuous). `key` identifies the question so save can reuse the answer. */
export type FaceRefiner=(root:string,p:EditorProject,commands:readonly AddTermCommand[])=>Promise<RefineResult>;
interface CardPlan{key:string;commands:AddTermCommand[];skipped:{term:string;reason:string}[];checks:TermCheck[]}
async function cardPlan(root:string,p:EditorProject,refine:FaceRefiner):Promise<CardPlan>{
  const plan=planExplainers(p),key=termPlanKey(p,plan.commands),notMeasured=plan.skipped.filter(s=>s.reason!=='not_mentioned').map(s=>({term:s.term,reason:s.reason}));
  if(!plan.commands.length)return{key,commands:[],skipped:notMeasured,checks:[]};
  // A failing or missing helper never blocks the pass: cards keep their planned place and are reported as not measured.
  const r=await refine(root,p,plan.commands).catch(()=>unmeasured(plan.commands,'얼굴 확인을 실행하지 못했습니다. 기본 위치를 유지하며 안전 확인은 되지 않았습니다.'));
  return{key,commands:r.commands,skipped:[...notMeasured,...r.skipped.map(s=>({term:s.term,reason:s.reason}))],checks:r.checks};
}
const cardView=(c:CardPlan,_p:EditorProject)=>({terms:c.checks.map(k=>{const cmd=c.commands.find(x=>x.text===k.term&&x.kind==='term')??null;return{name:k.term,startMs:cmd?.start_ms??0,endMs:cmd?.end_ms??0,place:k.to??k.from,check:{status:k.status,frames:k.frames,framesWithFaces:k.framesWithFaces,coverage:k.coverage,faces:k.faces,sampled:true}};}).filter(t=>t.check.status!=='skipped'||false),
  skipped:c.skipped.map(x=>({name:x.term,reason:x.reason}))});
function finishPreview(p:EditorProject,explain:boolean,cards?:CardPlan){
  const timing={measured:0,mixed:0,estimated:0};
  for(const c of p.captions){const words=c.text.trim().split(/\s+/u).filter(Boolean).map(text=>({text}));timing[captionSpokenTiming(words,c).mode]++;}
  if(!explain||!cards)return {timing,terms:[],skipped:[]};
  const v=cardView(cards,p);
  return {timing,terms:v.terms,skipped:v.skipped};
}
type Job={id:string;source:ProjectFile;phase:'running'|'ready'|'saving'|'failed'|'saved';message:string;review:CaptionReviewPreview;aligned?:EditorProject;preview?:ReturnType<typeof finishPreview>;explain:boolean;style:boolean;draft?:string;created:number;cards?:CardPlan};
const toolfail=(e:unknown)=> e instanceof HttpError||e instanceof AssistError?e.message:'마감 분석에 실패했습니다. 원본은 바뀌지 않았습니다.';
const report=(j:Job)=>({id:j.id,phase:j.phase,message:j.message,sourceId:j.source.id,sourceRevision:j.source.revision,review:j.review,preview:j.preview,captions:j.source.project.captions.length,withEvidence:j.aligned?.captions.filter(c=>c.words?.length).length??0,draftId:j.draft});
export function registerFinishPass(app:FastifyInstance,root:string,align=localFinishWords,refine:FaceRefiner=refineTermCommands){
  const jobs=new Map<string,Job>(),store=editorProjectStore(root);
  const job=(id:string)=>{const j=jobs.get(id);if(!j)throw error(404,'finish_missing','검토 작업이 만료됐습니다. 다시 분석하세요.');return j;};
  app.post('/editor/finish/jobs',{bodyLimit:1024*1024},async(req,reply)=>{
    const b=req.body;
    if(!keys(b,['projectId','expectedRevision','align','explain','style','language','reviewedPatches'])||typeof b.projectId!=='string'||!Number.isSafeInteger(b.expectedRevision)||typeof b.align!=='boolean'||typeof b.explain!=='boolean'||typeof b.style!=='boolean'||!['ko','en'].includes(String(b.language))||b.reviewedPatches!==undefined&&(!Array.isArray(b.reviewedPatches)||b.reviewedPatches.length>500)) throw error(400,'finish_input','프로젝트 버전, 마감 옵션과 발화 언어를 확인하세요.');
    const s=store.read(b.projectId);if(s.revision!==b.expectedRevision)throw error(409,'stale_revision','다른 편집본이 저장됐습니다. 최신 버전에서 다시 분석하세요.');
    if(!s.project.captions.length)throw error(422,'finish_no_captions','먼저 이 타임라인에 자막을 추가하세요.');
    if([...jobs.values()].some(j=>j.phase==='running'))throw error(429,'finish_busy','이미 로컬 분석 중입니다. 잠시 후 다시 시도하세요.');
    for(const j of jobs.values()) if(j.created<Date.now()-7200000 || jobs.size>=8)jobs.delete(j.id);
    const review=previewCaptionReview(s.project);
    // User-supplied editorial patches must be exact, text-only changes. Never auto-select imports.
    const patches=(b.reviewedPatches??[]) as CaptionTextPatch[];
    if(patches.length){try{applyCaptionReview(s.project,patches);}catch{throw error(400,'finish_patch','교정안이 현재 원문·번역과 일치하지 않습니다.');}
      const imported=new Set(patches.map(x=>x.id));review.highConfidence=review.highConfidence.filter(x=>!imported.has(x.patch.id));review.review=review.review.filter(x=>!imported.has(x.patch.id));
      for(const x of patches)review.review.push({patch:{id:x.id,before:x.before,after:x.after,enBefore:x.enBefore,enAfter:x.enAfter},reason:'가져온 교정안 · 적용 전 검토',evidence:[{id:x.id,text:x.before}]});
    }
    const j:Job={id:randomUUID(),source:s,created:Date.now(),phase:'running',message:'문맥과 용어를 검사하는 중',review,explain:b.explain,style:b.style};jobs.set(j.id,j);
    const enabled=b.align, lang=b.language as Lang;
    void (async()=>{try{j.aligned=enabled?await align(root,s.project,lang,m=>{j.message=m;}):s.project;if(j.explain){j.message='용어 카드 위치를 얼굴과 비교하는 중';j.cards=await cardPlan(root,j.aligned,refine);}j.preview=finishPreview(j.aligned,j.explain,j.cards);j.phase='ready';j.message='교정안 준비됨';}catch(e){j.phase='failed';j.message=toolfail(e);}})();return reply.code(202).send(report(j));
  });
  app.get<{Params:{id:string}}>('/editor/finish/jobs/:id',async(req,rep)=>rep.header('Cache-Control','no-store').send(report(job(req.params.id))));
  app.post<{Params:{id:string}}>('/editor/finish/jobs/:id/save',async(req,reply)=>{
    const j=job(req.params.id),b=req.body;
    if(!keys(b,['accepted','title','confirmed'])||b.confirmed!==true||!Array.isArray(b.accepted)||b.accepted.length>3000||!b.accepted.every(x=>typeof x==='string')||typeof b.title!=='string'||!b.title.trim()||b.title.trim().length>100)throw error(400,'finish_confirm','선택한 교정안을 확인하고 새 초안 이름을 입력하세요.');
    if(j.phase!=='ready'||!j.aligned)throw error(409,'finish_not_ready','준비된 작업만 새 초안으로 저장할 수 있습니다.');
    j.phase='saving'; // claimed before the first await: a second save of this job is refused instead of racing the first
    try{
    const m=new Map([...j.review.highConfidence,...j.review.review].map((r:CaptionReviewCandidate)=>[r.patch.id,r.patch]));
    const ids=[...new Set(b.accepted as string[])];if(ids.some(k=>!m.has(k)))throw error(400,'finish_unknown_cue','검토 목록에 없는 자막입니다.');
    let p=applyCaptionReview(j.aligned,ids.map(k=>m.get(k)!));
    if(j.style)p={...p,captionStyle:{...p.captionStyle,preset:'word-pop'},...(Object.keys(p.translations?.en??{}).length?{captionLang:'en' as const}:{})};
    // Cards are planned on the FINAL captions (accepted patches applied). Same question as the preview = reuse its measurement; otherwise measure again.
    let plan:CardPlan|null=null;
    if(j.explain){const key=termPlanKey(p,planExplainers(p).commands);plan=j.cards?.key===key?j.cards:await cardPlan(root,p,refine);}
    const cards=plan?.commands??[];
    if(cards.length){const changed=applyCommands(p,cards,{assets:{},allow:['add_graphic']});if(!changed.ok)throw error(422,'finish_cards',changed.error.hint);p=changed.project;}
    p={...p,title:b.title.trim()};if(!validateEditorProjectShape(p))throw error(422,'finish_invalid','새 초안이 프로젝트 검사를 통과하지 못했습니다.');
    // saveNewEditorDraft re-reads the source synchronously: a revision saved while we were measuring is a 409, never a silent overwrite.
    const saved=saveNewEditorDraft(root,j.source,p);j.phase='saved';j.draft=saved.id;
    const counts:Record<string,number>={};for(const k of plan?.checks??[])counts[k.status]=(counts[k.status]??0)+1;
    return reply.code(201).send({id:saved.id,sourceId:j.source.id,sourceRevision:j.source.revision,revision:saved.revision,corrections:ids.length,explainers:cards.length,cardChecks:counts,cardsSkipped:plan?.skipped.length??0,withEvidence:p.captions.filter(c=>c.words?.length).length});
    }catch(e){if(j.phase==='saving')j.phase='ready';throw e;}
  });
}
