import type { EditorProject } from '../../../../contracts/editor.ts';
import type { CaptionReviewPreview, CaptionReviewTerm, CaptionTextPatch } from '../../../../contracts/editor-caption-review.ts';

export const CAPTION_REVIEW_TERMS: readonly CaptionReviewTerm[] = [
  {from:'소음 업체',to:'소음 억제',keepWhen:['견적','용역','계약','외주'],cues:['노이즈 리덕션','잡음 제거','noise reduction'],en:{from:'noise reduction and cleanup',to:'noise reduction and noise suppression'}},
  // A similar-sounding project title is ONLY a lead. In particular, salmon can legitimately be a project topic.
  ...['연어장','연화장','연합장'].map(from=>({from,to:'연하장',keepWhen:['간장','레시피','식재료'],cues:['연하장 프로젝트','새해 인사 카드'],en:{from:from==='연어장'?'soy-marinated salmon':from,to:'New Year’s cards'}})),
];
const once = (s: string, part: string) => !!part && s.includes(part) && s.indexOf(part) === s.lastIndexOf(part);
const literal = (s:string, from:string, to:string) => s.replace(from, () => to);
const valid = (s:unknown,limit=500) => typeof s==='string' && !!s.trim() && s.length<=limit;
/** At most two cues each side, same clip, within 12s, in chronological order. Never infer evidence from EN. */
export function previewCaptionReview(project:EditorProject, glossary:readonly CaptionReviewTerm[]=CAPTION_REVIEW_TERMS):CaptionReviewPreview {
  if(!Array.isArray(glossary)||glossary.length>128) throw new Error('용어는 최대 128개입니다.');
  for(const t of glossary) if(!t||!valid(t.from,100)||!valid(t.to,100)||t.from===t.to||!Array.isArray(t.cues)||t.cues.length>16||!t.cues.every((s:unknown)=>valid(s,100))||(t.keepWhen&&(!Array.isArray(t.keepWhen)||t.keepWhen.length>16||!t.keepWhen.every((s:unknown)=>valid(s,100))))||(t.en&&(!valid(t.en.from,200)||!valid(t.en.to,200)))) throw new Error('용어 입력이 올바르지 않습니다.');
  const out:CaptionReviewPreview={highConfidence:[],review:[]};
  const sorted=project.captions.toSorted((a,b)=>a.clipId.localeCompare(b.clipId)||a.startMs-b.startMs);
  for(const [i,c] of sorted.entries()) {
    const hits=glossary.filter(t=>c.text.includes(t.from)); if(!hits.length) continue;
    const term=hits[0]!;
    const neighbors=sorted.slice(Math.max(0,i-2),i+3).filter(n=>n.clipId===c.clipId && Math.max(n.startMs-c.endMs,c.startMs-n.endMs)<=12000);
    const witnesses=neighbors.filter(n=>term.cues.some((s:string)=> n.text.replaceAll(term.from,'').includes(s) && !term.from.includes(s)));
    const enBefore=project.translations?.en?.[c.id]??null;
    const enMatch=enBefore!==null && !!term.en && once(enBefore,term.en.from);
    const enAfter=enMatch?literal(enBefore!,term.en!.from,term.en!.to):enBefore;
    const conflict=neighbors.some(n=>term.keepWhen?.some((s:string)=>n.text.includes(s)));
    const ok=!conflict && hits.length===1 && once(c.text,term.from) && witnesses.length>0 && (enBefore===null || enMatch);
    const reason=ok?'주변 발화에서 용어 근거를 찾았습니다.':conflict?'기존 표현을 뒷받침하는 발화도 있습니다.':hits.length>1||!once(c.text,term.from)?'후보가 여러 개라 발화를 확인해야 합니다.':!witnesses.length?'주변 발화에서 같은 뜻을 확인하지 못했습니다.':'영어 번역을 함께 확인해야 합니다.';
    out[ok?'highConfidence':'review'].push({patch:{id:c.id,before:c.text,after:literal(c.text,term.from,term.to),enBefore,enAfter},reason,evidence:neighbors.map(({id,text})=>({id,text}))});
  }
  return out;
}
/** Validate the whole batch against one snapshot before copying. Reject arbitrary project operations. */
export function applyCaptionReview(project:EditorProject,patches:readonly CaptionTextPatch[]):EditorProject {
  if(!Array.isArray(patches)||patches.length>project.captions.length) throw new Error('자막 수정 목록이 올바르지 않습니다.');
  if(!patches.length) return project;
  const byId=new Map(project.captions.map(c=>[c.id,c])); const accepted=new Map<string,CaptionTextPatch>();
  if(byId.size!==project.captions.length) throw new Error('자막 ID가 중복됩니다.');
  for(const p of patches){
    if(!p||typeof p!=='object'||Object.keys(p).some(k=>!['id','before','after','enBefore','enAfter','reason','uncertainty'].includes(k))||!valid(p.id)||!valid(p.after)||!(p.enAfter===null||valid(p.enAfter))||p.enBefore!==null&&p.enAfter===null) throw new Error('자막 텍스트만 수정할 수 있습니다.');
    const c=byId.get(p.id); if(!c||accepted.has(p.id)||c.text!==p.before||(project.translations?.en?.[p.id]??null)!==p.enBefore) throw new Error(`자막 원문이 변경되었거나 ID가 일치하지 않습니다: ${p.id}`);
    accepted.set(p.id,p);
  }
  const captions=project.captions.map(c=>{const p=accepted.get(c.id);return p&&p.before!==p.after?{...c,text:p.after}:c;});
  const changed=patches.filter(p=>p.enBefore!==p.enAfter); if(!changed.length) return {...project,captions};
  return {...project,captions,translations:{...project.translations,en:{...project.translations?.en,...Object.fromEntries(changed.map(p=>[p.id,p.enAfter!]))}}};
}
