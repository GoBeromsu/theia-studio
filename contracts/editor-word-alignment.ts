/** The only persisted timings here are observations on the original asset clock, not timings
 * manufactured for a translation, correction or current sequence order. All spans are [start,end). */
export interface WordTime { word: string; startMs: number; endMs: number }
export const MAX_CAPTION_WORDS = 512;
export function validCaptionWords(v: unknown): v is WordTime[] {
  if (!Array.isArray(v) || v.length > MAX_CAPTION_WORDS) return false;
  let end = 0;
  return v.every(w => {
    if (!w || typeof w !== 'object' || typeof w.word !== 'string' || !w.word.trim() || w.word.length > 256 ||
        !Number.isSafeInteger(w.startMs) || !Number.isSafeInteger(w.endMs) || w.startMs < end || w.endMs <= w.startMs || w.endMs > 86_400_000) return false;
    end = w.endMs; return true;
  });
}
const lexical = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');
export type WordTimingMode = 'measured' | 'mixed' | 'estimated';
export interface WordWindow { index: number; startMs: number; endMs: number; measured: boolean }
export interface SpokenTiming { mode: WordTimingMode; windows: WordWindow[] }
export const wordTimingLabels: Record<WordTimingMode,string> = { measured:'음성 정렬', mixed:'일부 추정', estimated:'시점 추정' };
/** Monotone whole-token alignment. Punctuation does not invalidate the audio; spacing corrections
 * can join or split up to four neighbours. A replacement never shifts every following word.
 * Use matched acoustic windows, including their silence, not the next word's onset as an endpoint. */
export function spokenWordTiming(display: readonly {text:string}[], evidence: readonly WordTime[] | undefined, start: number, end: number,
  estimate: (text:string,from:number,to:number)=>WordTime[]): SpokenTiming {
  const fallback = ():SpokenTiming => ({mode:'estimated', windows:estimate(display.map(w=>w.text).join(' '), start, end).map((w,index)=>({index,startMs:w.startMs,endMs:w.endMs,measured:false}))});
  if (!evidence?.length || !display.length) return fallback();
  const shown = display.map((w,index)=>({key:lexical(w.text),index})).filter(w=>w.key);
  const src = evidence.map(w=>({...w,key:lexical(w.word)})).filter(w=>w.key);
  const n=shown.length, m=src.length, stride=m+1;
  if (!n || !m || n*m>160_000) return fallback();
  const score=new Uint32Array((n+1)*stride), step=new Uint8Array(score.length);
  for (let i=n-1;i>=0;i--) for (let j=m-1;j>=0;j--) {
    const k=i*stride+j, down=score[k+stride]!, right=score[k+1]!;
    let best=Math.max(down,right), action=down>=right?1:2;
    let a='', b='';
    for(let z=1;z<=4;z++) {
      a+=shown[i+z-1]?.key??''; b+=src[j+z-1]?.key??'';
      const tryGroup=(p:number,q:number,len:number)=>{const value=score[(i+p)*stride+j+q]! + len*8 + (p===1&&q===1?1:0);
        if(value>best || (value===best && action<=2)){best=value;action=8+p*5+q;}};
      if(j+z<=m && shown[i]!.key===b) tryGroup(1,z,b.length);
      if(z>1 && i+z<=n && src[j]!.key===a) tryGroup(z,1,a.length);
    }
    score[k]=best;step[k]=action;
  }
  const groups:{i:number;j:number;p:number;q:number}[]=[];
  for(let i=0,j=0;i<n&&j<m;) {const s=step[i*stride+j]!;if(s===1){i++;continue;}if(s===2){j++;continue;}
    const p=Math.floor((s-8)/5),q=(s-8)%5; groups.push({i,j,p,q}); i+=p;j+=q;
  }
  if (!groups.length) return fallback();
  const windows:WordWindow[]=[]; let certain=0;
  const add=(index:number,a:number,b:number,measured:boolean)=>{const startMs=Math.max(start,a),endMs=Math.min(end,b);if(startMs<endMs)windows.push({index,startMs,endMs,measured});};
  for(const {i,j,p,q} of groups) {
    if(p===1) { certain++; for(const w of src.slice(j,j+q))add(shown[i]!.index,w.startMs,w.endMs,true); }
    else {const w=src[j]!; const times=estimate(shown.slice(i,i+p).map(x=>x.key).join(' '),w.startMs,w.endMs);
      times.forEach((t,k)=>add(shown[i+k]!.index,t.startMs,t.endMs,false));}
  }
  // A single corrected word in a single unmatched ASR slot borrows only that slot, explicitly
  // estimated. Multiple insertions/deletions lack a trustworthy boundary: leave them unlit.
  let i0=0,j0=0;
  for(const {i,j,p,q} of [...groups,{i:n,j:m,p:0,q:0}]) {
    if(i===i0+1 && j===j0+1) {const w=src[j0]!;add(shown[i0]!.index,w.startMs,w.endMs,false);}
    i0=i+p;j0=j+q;
  }
  windows.sort((a,b)=>a.startMs-b.startMs || a.index-b.index);
  return { mode:certain===n?'measured':certain?'mixed':'estimated',windows };
}
