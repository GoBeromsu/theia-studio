import {describe,it,expect} from 'vitest';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {readCues} from '../src/editor/assist-audio.ts';
import {buildCaptionWordMap,applyCaptionWordMap} from '../src/editor/caption-alignment.ts';
import {captionFilters} from '../src/editor/render-captions.ts';
import {segmentKey} from '../src/editor/render-cache.ts';
import {validateEditorProjectShape,type EditorProject} from '../../../contracts/editor.ts';
import {captionSpokenTiming,layoutCaption} from '../../../contracts/editor-captions.ts';
import {captionDrawAt} from '../../web/src/editor/captionStyle.ts';
import {frameAt,frameMs} from '../../../contracts/editor-clock.ts';
const words=[{word:'학교',startMs:1200,endMs:1400},{word:'갑니다.',startMs:1800,endMs:2000}];
const p:EditorProject={version:1,title:'proof',aspect:'16:9',muted:false,captionStyle:{preset:'word-pop'},captionLang:'en',translations:{en:{c:'Going to school.'}},clips:[{id:'a',assetId:'x',inMs:4000,outMs:4107},{id:'b',assetId:'x',inMs:1000,outMs:2200}],captions:[{id:'c',clipId:'b',startMs:1000,endMs:2200,text:'학교 갑니다!'}]};
const map=buildCaptionWordMap(p,'x',words,'test'),aligned=applyCaptionWordMap(p,map),cue=aligned.captions[0]!;
const piece=(text:string)=>text.split(' ').map(t=>({text:t}));
describe('local acoustic caption evidence',()=>{
 it('preserves actual MLX windows; does not manufacture timing from segment-only output',()=>{
 const raw={segments:[{words:[{word:' 학교',start:1.2,end:1.4},{word:' 갑니다.',start:1.8,end:2}]}]};expect(readCues(raw,'mlx-whisper',3000)[0]?.words).toEqual(words);
 expect(readCues({transcription:[{offsets:{from:1200,to:2000},text:'학교 갑니다'}]},'whisper-cli',3000)[0]?.words).toBeUndefined();});
 it('copies source-window evidence, clips/repeats independently and rejects unsafe evidence shapes',()=>{
 expect(map.byCaptionId.c?.words).toEqual(words);expect(validateEditorProjectShape(aligned)).toBe(true);expect(p.captions[0]?.words).toBeUndefined();
 const duplicate={...p,clips:[p.clips[1]!,{...p.clips[1]!,id:'later',inMs:1350,outMs:1600},{...p.clips[1]!,id:'other',assetId:'y'}],captions:[cue,{...cue,id:'d',clipId:'later',startMs:1350,endMs:1600},{...cue,id:'e',clipId:'other'}]};
 const m=buildCaptionWordMap(duplicate,'x',words,'test');expect(m.byCaptionId.d?.words).toEqual(words.slice(0,1));expect(m.byCaptionId.e).toBeUndefined();expect(validateEditorProjectShape({...p,captions:[{...cue,words:[words[1]!,words[0]!]}]})).toBe(false);});
 it('handles punctuation, sparse corrections, joins, spacing splits and genuine silence',()=>{
 expect(captionSpokenTiming(piece('학교 갑니다!'),cue)).toMatchObject({mode:'measured',windows:[{index:0,startMs:1200,endMs:1400},{index:1,startMs:1800,endMs:2000}]});
 expect(captionSpokenTiming(piece('학교 가요.'),cue)).toMatchObject({mode:'mixed',windows:[{measured:true},{index:1,startMs:1800,endMs:2000,measured:false}]});
 expect(captionSpokenTiming(piece('학교갑니다'),cue).windows.map(w=>[w.index,w.startMs,w.endMs])).toEqual([[0,1200,1400],[0,1800,2000]]);
 expect(captionSpokenTiming(piece('학 교 갑니다'),cue).mode).toBe('mixed');expect(captionSpokenTiming(piece('different text'),cue).mode).toBe('estimated');
 const cropped=captionSpokenTiming(piece('학교 갑니다'),{...cue,startMs:1350,endMs:1600});expect(cropped.windows).toEqual([{index:0,startMs:1350,endMs:1400,measured:true}]);});
 it('keeps both long language rows inside the portrait safe area',()=>{const l=layoutCaption('정말 긴 문장입니다 '.repeat(95),{preset:'word-pop',sizePct:8},{w:360,h:640},(t,_f,px)=>[...t].length*px*.75,'A very long translated phrase '.repeat(75));expect(l.lines.some(x=>x.role==='secondary')).toBe(true);expect(l.bounds.y+l.bounds.height).toBeLessThanOrEqual(l.safe.y+l.safe.height);});
 it('ASS and preview agree on BOTH edges of every word, including gap frames, and invalidate video cache',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'caption-evidence-'));try{
 await captionFilters(aligned,aligned.clips[1]!,107,960,dir,0);const ass=await readFile(join(dir,'caption-0.ass.txt'),'utf8');expect(ass).toContain('학교');expect(ass).toContain('Going to school.');
 const cs=(s:string)=>{const[h,m,t]=s.split(':').map(Number);return h!*3600+m!*60+t!;};const spans=[...ass.matchAll(/^Dialogue: 3,([^,]+),([^,]+),/gm)].map(x=>[cs(x[1]!),cs(x[2]!)]);
 const startFrame=frameAt(107);for(let k=startFrame;k<frameAt(1307);k++){const draw=captionDrawAt(aligned,'en',frameMs(k),{w:960,h:540},(s,_f,px)=>s.length*px*.5)!;const t=(k-startFrame)/30;const expected=spans.findIndex(([a,b])=>a!<=t&&t<b!);expect(draw.activeWord,`frame ${k}`).toBe(expected);expect(draw.timing).toBe('measured');}
 const changed={...aligned,captions:[{...cue,words:[{...words[0]!,endMs:1350},words[1]!]}]};await captionFilters(changed,changed.clips[1]!,107,960,dir,0);const next=await readFile(join(dir,'caption-0.ass.txt'),'utf8');const key=(s:string)=>segmentKey({kind:'video',tool:'ff',sources:[],inputArgs:[],graph:'ass=f=caption-0.ass.txt:fontsdir=cfonts',files:{'caption-0.ass.txt':s},outputArgs:[]});expect(key(ass)).not.toBe(key(next));
 }finally{await rm(dir,{recursive:true,force:true});}});
});
