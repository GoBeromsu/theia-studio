import { ArrowRight, Check, SkipForward } from 'lucide-react';
import type { CaptionReviewPreview, CaptionTextPatch } from '../../../../contracts/editor-caption-review.ts';
import { Button, Tip } from './ui/index.ts';
export interface CaptionReviewProps { preview: CaptionReviewPreview; onAccept:(patch:CaptionTextPatch)=>void; onSkip:(id:string)=>void }
export function CaptionReview({preview,onAccept,onSkip}:CaptionReviewProps){
  return <section aria-label="자막 교정" className="grid gap-3 text-sm">
    {(['highConfidence','review'] as const).map(group=><section key={group} aria-label={group==='review'?'확인 필요':'교정 제안'}>
      <h3 className="mb-1 font-semibold">{group==='review'?'확인 필요':'교정 제안'} · {preview[group].length}</h3>
      <ul className="grid gap-2">{preview[group].map(({patch:p,reason,evidence})=><li key={p.id} className="grid gap-1 rounded-md border border-border p-2">
        <span className="text-xs text-fg-2">{p.id} · {reason}</span>
        {([[p.before,p.after],[p.enBefore,p.enAfter]] as const).map(([a,b],i)=>a===b?null:<div key={i} lang={i?'en':'ko'} className="flex flex-wrap items-baseline gap-1 whitespace-pre-line"><del className="text-fg-2">{a??'없음'}</del><ArrowRight size={12} aria-label="변경 후"/><ins className="no-underline">{b}</ins></div>)}
        <details className="text-xs text-fg-2"><summary title="판단에 사용한 앞뒤 자막을 봅니다." className="cursor-pointer">앞뒤 자막</summary>{evidence.map(e=><div key={e.id}>{e.id} · {e.text}</div>)}</details>
        <div className="flex gap-1"><Tip label="이 자막의 교정을 적용합니다"><Button onClick={()=>onAccept(p)}><Check/>적용</Button></Tip><Tip label="원문을 유지하고 제안을 넘깁니다"><Button variant="ghost" onClick={()=>onSkip(p.id)}><SkipForward/>건너뛰기</Button></Tip></div>
      </li>)}</ul></section>)}
  </section>;
}
