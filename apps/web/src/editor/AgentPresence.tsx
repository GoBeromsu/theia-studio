import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { locateReceipt, type ReceiptLane } from '../../../../contracts/editor-presence.ts';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { stepLabel, tagInk, type PresenceAgent } from './agentPresenceSchedule.ts';
export type { PresenceAgent } from './agentPresenceSchedule.ts';
const LANES:Record<ReceiptLane,string>={video:'video-row',audio:'audio-row',caption:'text-row',graphic:'graphics-row',music:'music-row',marker:'ruler',overlay:'overlay-row'};
const word=(a:PresenceAgent)=>a.receipt?.kind==='evidence.read'?'구간 자료':stepLabel({op:a.receipt?.op??'',summary:a.receipt?.label??''}).word;
function useCurrent(agents:readonly PresenceAgent[]|undefined,enabled:boolean){
 const [now,setNow]=useState(Date.now);
 useLayoutEffect(()=>{if(!enabled)return;setNow(Date.now());const ts=(agents??[]).flatMap(a=>a.receipt&&a.receiptMode==='live'?[a.receipt.at+8000-Date.now()]:[]).filter(t=>t>0);const timers=ts.map(t=>setTimeout(()=>setNow(Date.now()),t+1));return ()=>timers.forEach(clearTimeout);},[agents,enabled]);
 return enabled?(agents??[]).filter(a=>a.receipt?.target && (a.receiptMode==='history'||(a.receiptMode==='live'&&now-a.receipt.at<8000))):[];
}
/** Render directly inside the target lane. No transport/selection callbacks, scroll or pointer events. */
export function AgentPresence({project,agents,enabled=true,scale,plane}:{project:Pick<EditorProject,'clips'|'music'>;agents?:readonly PresenceAgent[];enabled?:boolean;scale:number;plane:RefObject<HTMLElement|null>}){
 const active=useCurrent(agents,enabled), [,refresh]=useState(0);
 useLayoutEffect(()=>{refresh(n=>n+1);},[plane,project]);
 useLayoutEffect(()=>{const changed:HTMLElement[]=[];for(const a of active){const t=a.receipt?.target;if(!t?.control)continue;const root=plane.current?.closest('.ed-app');if(!root)continue;
   const target=Array.from(root.ownerDocument.querySelectorAll<HTMLElement>('[data-testid]')).find(el=>el.dataset.testid===t.control && (t.control?.startsWith('master-')||el.closest<HTMLElement>('[data-presence-clip]')?.dataset.presenceClip===t.clipId));
   if(target){target.dataset.agentReceipt=a.receiptMode;changed.push(target);}}
   return()=>changed.forEach(el=>delete el.dataset.agentReceipt);});
 return <>{active.map(a=>{const e=a.receipt!, t=e.target!, ms=locateReceipt(project,t),lane=plane.current?.querySelector<HTMLElement>('.ed-tl-'+LANES[t.lane]); if(!lane||ms===null)return null;
 return createPortal(<span className="ed-receipt-pin" data-testid="agent-cursor" data-lane={t.lane} data-control={t.control} data-mode={a.receiptMode} data-seq={e.seq} data-ms={ms} data-agent={a.role} aria-hidden="true" style={{left:ms*scale,'--pin':a.color,'--pin-ink':tagInk(a.color)} as CSSProperties}><i/>{a.receiptMode==='history'?'기록':'관측'} · {a.title} · {word(a)}</span>,lane,a.role);})}</>;
}
export function AgentPresenceEdge({agents,enabled=true}:{agents?:readonly PresenceAgent[];enabled?:boolean}){
 const rows=useCurrent(agents,enabled).filter(a=>a.receipt?.kind==='command.validated' && ['video','graphic','caption','overlay'].includes(a.receipt?.target?.lane??''));
 return rows.length?<div className="ed-ap-edge" aria-hidden="true">{rows.map(a=><span key={a.role} className="ed-ap-tag" style={{background:a.color,color:tagInk(a.color)}}>{a.receiptMode==='history'?'기록':'검증'} · {a.title} · {word(a)}</span>)}</div>:null;
}
