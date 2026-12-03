import {useEffect,useId,useRef,useState} from 'react';
import {Globe,ShieldCheck} from 'lucide-react';
import {Button,Checkbox,DialogSection,Tip} from './ui/index.ts';
import {responseError} from './exportLogic.ts';
import {useTheiaLocale} from './theiaLocale.ts';
type Target={renderId:string;videoId:string;mode:'live'|'simulation'};
type View=Target & {title:string;channelTitle:string;channelId:string;digest:string};
type Review=View & {nonce:string;expiresAt:number};
type Receipt=View & {action:'public_readback';confirmedAt:string;simulated:boolean};
function view(v:View|undefined,t:Target):v is View {return !!v && v.mode===t.mode&&v.renderId===t.renderId&&v.videoId===t.videoId&&typeof v.title==='string'&&!!v.title.trim()&&typeof v.channelTitle==='string'&&!!v.channelTitle.trim()&&/^UC[\w-]{22}$/.test(v.channelId)&&/^[a-f0-9]{64}$/.test(v.digest);}
function receipt(v:Receipt|undefined,t:Target):v is Receipt {return view(v,t)&&v.action==='public_readback'&&v.simulated===(t.mode==='simulation')&&Number.isFinite(Date.parse(v.confirmedAt));}
const post=async(action:string,t:Target,body:object,signal?:AbortSignal)=>{
  const r=await fetch(`/api/editor/publish/public/${action}`,{method:'POST',headers:{'content-type':'application/json','x-studio-client':'web','x-editor-publish-mode':t.mode},body:JSON.stringify(body),signal,cache:'no-store'});
  if(!r.ok) throw new Error(await responseError(r)); return await r.json() as {review?:Review;receipt?:Receipt|null};
};
/** Keyed by render, video and mode by its host: consent, nonce and preview never leave this mounted gate. */
export function PublicVisibility(t:Target) {
  const {t:tx,intl}=useTheiaLocale();
  const [review,setReview]=useState<Review|null>(null),[done,setDone]=useState<Receipt|null>(null),[consent,setConsent]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const lock=useRef(false),id=useId(); const {renderId,videoId,mode}=t; const sim=mode==='simulation';
  useEffect(()=>{const ac=new AbortController(); const identity={renderId,videoId,mode};
    // Local history only. Opening the dialog never fetches a remote channel or proposes a change.
    void post('receipt',identity,{renderId,videoId},ac.signal).then(x=>{if(!ac.signal.aborted&&receipt(x.receipt??undefined,identity))setDone(x.receipt!);}).catch(()=>{});return ()=>ac.abort();
  },[renderId,videoId,mode]);
  useEffect(()=>{if(!review)return; const timer=setTimeout(()=>{setReview(null);setConsent(false);setError(tx('검토 시간이 지났습니다. 다시 확인하세요.', 'The review expired. Check again.'));},Math.max(0,review.expiresAt-Date.now()));return()=>clearTimeout(timer);},[review]);
  async function request(commit:boolean){
    if(lock.current||done||(commit&&(!review||!consent||review.expiresAt<=Date.now())))return;
    lock.current=true;setBusy(true);setError('');setConsent(false);setReview(null);
    try{const payload=commit&&review?{renderId,videoId,title:review.title,channelId:review.channelId,channelTitle:review.channelTitle,digest:review.digest,nonce:review.nonce,confirmPublic:true}:{renderId,videoId};
      const x=await post(commit?'confirm':'preview',t,payload);
      if(receipt(x.receipt??undefined,t)&&(!commit||!review||(x.receipt!.digest===review.digest&&x.receipt!.channelId===review.channelId&&x.receipt!.channelTitle===review.channelTitle&&x.receipt!.title===review.title)))setDone(x.receipt!);
      else if(!commit&&view(x.review,t)&&typeof x.review.nonce==='string'&&/^[\w-]{43}$/.test(x.review.nonce)&&Number.isFinite(x.review.expiresAt)&&x.review.expiresAt>Date.now())setReview(x.review);
      else throw new Error(tx('요청한 영상의 공개 확인 기록이 아닙니다.', 'This confirmation is not for the requested video.'));
    }catch(e){setError(e instanceof Error?e.message:tx('공개 검토에 실패했습니다.', 'Public review failed.'));}finally{lock.current=false;setBusy(false);}
  }
  return <DialogSection name={tx('YouTube 공개 전환', 'Make public on YouTube')} aria-label={tx('공개 전환', 'Make public')}>
    {done?<div role="status" className="flex flex-col gap-1 text-sm"><b>{sim?tx('공개 전환 시뮬레이션 기록', 'Simulated make-public record'):tx('공개 전환 확인 기록', 'Make-public confirmation record')}</b><span>{done.title} · {done.channelTitle}</span><span className="text-xs text-fg-2">{tx(`${new Date(done.confirmedAt).toLocaleString(intl)} 당시 확인 · 현재 상태 아님`,`Confirmed at ${new Date(done.confirmedAt).toLocaleString(intl)} · not the current state`)}</span></div>:
      review?<div className="flex flex-col gap-2 text-sm"><b>{review.title}</b><span>{tx('영상 ID','Video ID')}: <code>{videoId}</code></span><span><ShieldCheck className="inline size-4"/> {tx('확인한 채널','Verified channel')}: {review.channelTitle} <code>{review.channelId}</code></span>
      <span className="text-warn">{sim?tx('시뮬레이션입니다. 실제 채널에는 변경이 없습니다.', 'This is a simulation. Nothing changes on the real channel.'):tx('공개하면 누구나 이 영상을 보고 공유할 수 있습니다.', 'Once public, anyone can watch and share this video.')}</span>
      <div className="flex items-center gap-2"><Tip label={tx('이번 공개 요청만 승인합니다', 'Approves this public request only')}><span><Checkbox id={id} checked={consent} onCheckedChange={v=>setConsent(v===true)} /></span></Tip><label htmlFor={id}>{sim?tx('모의 공개 전환에 동의합니다.', 'I agree to the simulated make-public.'):tx('이 채널에서 이 영상을 공개하는 데 동의합니다.', 'I agree to make this video public on this channel.')}</label></div>
      <div className="flex gap-2"><Tip label={tx('동의한 영상을 공개로 전환합니다', 'Makes the agreed video public')}><span><Button disabled={!consent||busy} onClick={()=>void request(true)}><Globe/>{sim?tx('모의 공개 전환', 'Simulated make-public'):tx('지금 공개하기', 'Make public now')}</Button></span></Tip><Tip label={tx('이번 검토를 닫습니다', 'Closes this review')}><Button onClick={()=>{setConsent(false);setReview(null);}}>{tx('취소', 'Cancel')}</Button></Tip></div></div>:
      <div><Tip label={tx('영상과 채널을 확인합니다', 'Checks the video and channel')}><span><Button disabled={busy} onClick={()=>void request(false)}><Globe/>{busy?tx('확인 중…', 'Checking…'):tx('공개 전환 검토', 'Review make-public')}</Button></span></Tip></div>}
    {error&&<span className="text-sm text-danger" role="alert">{error}</span>}
  </DialogSection>;
}
