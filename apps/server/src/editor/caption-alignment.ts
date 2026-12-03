import type { EditorProject } from '../../../../contracts/editor.ts';
import { MAX_CAPTION_WORDS, validCaptionWords, type WordTime } from '../../../../contracts/editor-word-alignment.ts';

export interface CaptionWordMap {
  version: 1; clock:'source-ms'; assetId:string; engine:string;
  byCaptionId:Record<string,{sourceText:string; startMs:number; endMs:number; words:WordTime[]}>;
}
/** Import ONE source's offset-zero ASR; never match e.g. a repeated sentence in a different
 * source/clip by string alone. Reordering/duplicating trims has no effect on the source clock. */
export function buildCaptionWordMap(project:EditorProject, assetId:string, input:readonly WordTime[], engine:string):CaptionWordMap {
  const sorted=input.filter(w=>validCaptionWords([w])).slice().sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs);
  const words:WordTime[]=[];
  for(const w of sorted) { const startMs=Math.max(w.startMs,words.at(-1)?.endMs??0); if(startMs<w.endMs)words.push({word:w.word,startMs,endMs:w.endMs}); }
  const clips=new Map(project.clips.filter(c=>c.assetId===assetId).map(c=>[c.id,c]));
  const byCaptionId:CaptionWordMap['byCaptionId']=Object.create(null);
  for(const c of project.captions){ const clip=clips.get(c.clipId);if(!clip)continue;
    const startMs=Math.max(c.startMs,clip.inMs),endMs=Math.min(c.endMs,clip.outMs);
    // Find the first word intersecting this half-open source window (not the nearest word in silence).
    let lo=0,hi=words.length;while(lo<hi){const mid=(lo+hi)>>>1;if(words[mid]!.endMs<=startMs)lo=mid+1;else hi=mid;}
    const span:WordTime[]=[];for(let i=lo;i<words.length&&words[i]!.startMs<endMs;i++)span.push(words[i]!);
    byCaptionId[c.id]={sourceText:c.text,startMs,endMs,words:span.length<=MAX_CAPTION_WORDS?span:[]};
  }
  return {version:1,clock:'source-ms',assetId,engine,byCaptionId};
}
/** Does not edit or persist its input. A stale id on unrelated footage is not an alignment. The
 * subsequent display-text matcher is deliberate: correcting punctuation/text need not erase timing. */
export function applyCaptionWordMap(project:EditorProject,map:CaptionWordMap):EditorProject {
  if(map.version!==1||map.clock!=='source-ms'||!map.byCaptionId)throw new Error('Unsupported caption word map');
  const clips=new Map(project.clips.map(c=>[c.id,c]));
  return {...project,captions:project.captions.map(c=>{
    const row=Object.hasOwn(map.byCaptionId,c.id)?map.byCaptionId[c.id]:undefined;
    if(!row || clips.get(c.clipId)?.assetId!==map.assetId || row.endMs<=c.startMs || row.startMs>=c.endMs || !validCaptionWords(row.words) || !row.words.length)return c;
    return {...c,words:row.words.map(w=>({...w}))};
  })};
}
