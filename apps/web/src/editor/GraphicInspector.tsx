import { useEffect, useId, useRef, useState } from 'react';
import { ExplainerFields, explainerDraftOf, validExplainerDraft, GraphicKindPicker, GraphicStylePicker, GraphicTextField, type ExplainerDraft } from './GraphicGallery.tsx';
import type { EditorGraphic, EditorProject } from '../../../../contracts/editor.ts';
import { GRAPHIC_KINDS, GRAPHIC_TEMPLATES, MAX_TERM_DEF, MAX_TERM_KO, MOTION_FPS, sequenceGraphics, validCardLine, validExplainerIcon, validExplainerPlace, validGraphicPlace, validGraphicStyle, validGraphicText, validTermDisplay, type TermDisplay, type EditorGraphicKind, type EditorGraphicStyle, type SequencedGraphic } from '../../../../contracts/editor-motion.ts';
import { timecode, type ProposalMark } from './timelineTransport.ts';
import { Icon } from './Icon.tsx';
import { useTheiaLocale } from './theiaLocale.ts';

export const graphicNames = Object.fromEntries(GRAPHIC_KINDS.map(k=>[k,GRAPHIC_TEMPLATES[k].title])) as Record<EditorGraphicKind,string>;
/** An edit of an existing graphic. `style` absent = keep the current look. */
export type GraphicDraft = Pick<EditorGraphic,'kind'|'text'> & Partial<Pick<EditorGraphic,'def'|'ko'|'icon'|'place'|'display'>> & { style?: EditorGraphicStyle };
// Rows share the same G1 track. Stack only simultaneous overlays so none obscures another.
export function graphicLane(project: EditorProject) {
  const ends: number[] = [];
  const items = sequenceGraphics(project).map(g => {
    let row = ends.findIndex(end => end <= g.seqStartMs);
    if (row < 0) row = ends.length;
    ends[row] = g.seqEndMs;
    return { ...g, row };
  });
  return { items, rows:ends.length };
}
/** At an off-frame-boundary edit, seek to the first output frame that actually shows the graphic. */
export const graphicSeekMs = (g: SequencedGraphic) => Math.ceil(g.startFrame * 1000 / MOTION_FPS);
export function compareGraphics(project: EditorProject, baseline?: EditorProject) {
  const marks=new Map<string,ProposalMark>();
  let added=0, edited=0, removed=0;
  if (baseline) {
    const before=new Map((baseline.graphics ?? []).map(g=>[g.id,g]));
    for (const g of project.graphics ?? []) {
      const original=before.get(g.id); before.delete(g.id);
      if (!original) { marks.set(g.id,{ kinds:['new'], detail:'새 모션 그래픽' }); added++; continue; }
      const changes:string[]=[];
      if (original.kind!==g.kind) changes.push('스타일 변경');
      if ((original.style ?? 'clean')!==(g.style ?? 'clean')) changes.push('모양 변경');
      if (original.text!==g.text) changes.push('문구 변경');
      if (original.def!==g.def || original.ko!==g.ko || original.icon!==g.icon || original.place!==g.place || (original.display ?? 'card')!==(g.display ?? 'card')) changes.push('설명 카드 변경');
      if (original.clipId!==g.clipId) changes.push('대상 클립 변경');
      if (original.startMs!==g.startMs || original.endMs!==g.endMs) changes.push('표시 구간 변경');
      if(changes.length){marks.set(g.id,{kinds:['edited'],detail:changes.join(' · ')});edited++;}
    }
    removed=before.size;
  }
  return { marks, added, edited, removed };
}
/** A term graphic's card fields with its place narrowed to the card places. */
const termOf = (g: EditorGraphic) => ({ ...g, place: validExplainerPlace(g.place) ? g.place : undefined });
export function reviseGraphic(project: EditorProject, id: string, draft: GraphicDraft | null) {
  const g=project.graphics?.find(v=>v.id===id);
  if (!project.graphics || !g) return project;
  if (!draft) return {...project,graphics:project.graphics.filter(v=>v.id!==id)};
  const text=draft.text.trim(), style=draft.style ?? g.style ?? 'clean';
  const card=draft.kind==='term' ? {def:draft.def?.trim() ?? g.def, ko:(draft.ko ?? g.ko)?.trim() || undefined, icon:draft.icon ?? g.icon, place:draft.place ?? (validExplainerPlace(g.place) ? g.place : undefined), display:draft.display ?? g.display ?? 'card'} : null;
  const sameCard=draft.kind==='term' ? card!.def===g.def && card!.ko===g.ko && card!.icon===g.icon && card!.place===g.place && card!.display===(g.display ?? 'card') : true;
  if (!validGraphicText(text) || !GRAPHIC_KINDS.includes(draft.kind) || !validGraphicStyle(style) || (text===g.text && draft.kind===g.kind && style===(g.style ?? 'clean') && sameCard)) return project;
  if (card && (!validCardLine(card.def,MAX_TERM_DEF) || (card.ko!==undefined && !validCardLine(card.ko,MAX_TERM_KO)) || (card.icon!==undefined && !validExplainerIcon(card.icon)) || (card.place!==undefined && !validExplainerPlace(card.place)) || !validTermDisplay(card.display))) return project;
  // 'clean' is the default and is never stored, so a project that never used styles keeps its exact shape. Card fields exist for kind term only.
  const {style:_old,def:_d,ko:_k,icon:_i,place:_p,display:_dp,...rest}=g;
  // A non-term graphic keeps its place (set by plan_graphic_placement or set_graphic) while its kind still takes it.
  const kept=!card && g.kind!=='term' && draft.kind!=='term' && validGraphicPlace(g.place) ? {place:g.place} : {};
  return {...project,graphics:project.graphics.map(v=>v.id===id ? {...rest,kind:draft.kind,text,...kept,...(style==='clean' ? {} : {style}),...(card ? {def:card.def,...(card.ko?{ko:card.ko}:{}),...(card.icon?{icon:card.icon}:{}),...(card.place?{place:card.place}:{}),...(card.display==='full'?{display:'full' as const}:{})} : {})} as EditorGraphic : v)};
}

export function GraphicInspector({ graphic, onApply, onClose, aspect }: { graphic: SequencedGraphic; onApply:(draft:GraphicDraft|null)=>void; onClose:()=>void; aspect?: EditorProject['aspect'] }) {
  const [card,setCard]=useState<ExplainerDraft>(()=>explainerDraftOf(graphic.kind==='term' ? termOf(graphic) : undefined));
  const [text,setText]=useState(graphic.text), [kind,setKind]=useState(graphic.kind), [style,setStyle]=useState<EditorGraphicStyle>(graphic.style ?? 'clean');
  const [display,setDisplay]=useState<TermDisplay>(graphic.display ?? 'card'), { t }=useTheiaLocale();
  const ref=useRef<HTMLDialogElement>(null), name=useId();
  const clean=text.trim(), isTerm=kind==='term', was=explainerDraftOf(graphic.kind==='term' ? termOf(graphic) : undefined);
  const cardChanged=isTerm && (graphic.kind!=='term' || card.def.trim()!==was.def || card.ko.trim()!==was.ko || card.icon!==was.icon || card.place!==was.place || display!==(graphic.display ?? 'card'));
  const valid=validGraphicText(clean) && (!isTerm || validExplainerDraft(card)), changed=clean!==graphic.text || kind!==graphic.kind || style!==(graphic.style ?? 'clean') || cardChanged;
  useEffect(()=>{
    const d=ref.current; if(!d) return;
    const prev=document.activeElement; d.showModal();
    return ()=>{d.close(); if(prev instanceof HTMLElement && prev.isConnected) prev.focus({preventScroll:true});};
  },[]);
  return <dialog ref={ref} role="dialog" className="ed-graphic-inspector" aria-labelledby={name} onCancel={e=>{e.preventDefault();onClose();}}>
    <form onSubmit={e=>{e.preventDefault();if(valid && changed)onApply({kind,text:clean,style,...(isTerm ? {def:card.def.trim(),ko:card.ko.trim(),icon:card.icon,place:card.place,display} : {})});}}>
      <header><h2 id={name}>그래픽 편집</h2><button type="button" className="ed-graphic-close" aria-label="그래픽 편집 닫기" onClick={onClose}><Icon name="x" size={14}/></button></header>
      <div className="ed-graphic-fields"><span className="ed-graphic-range">{timecode(graphic.seqStartMs)} <span>–</span> {timecode(graphic.seqEndMs)}</span>
        <GraphicTextField value={text} onChange={setText} autoFocus/>
        <GraphicKindPicker value={kind} onChange={setKind} style={style} aspect={aspect}/>
        <GraphicStylePicker value={style} onChange={setStyle} kind={kind} text={clean} aspect={aspect} card={isTerm ? card : undefined}/>
        {isTerm && <ExplainerFields value={card} onChange={setCard}/>}
        {isTerm && <fieldset className="ed-graphic-display" data-testid="graphic-display"><legend>{t('표시 방식','Display')}</legend>
          {(['card','full'] as const).map(d=><label key={d}><input type="radio" name={`${name}-display`} value={d} checked={display===d} onChange={()=>setDisplay(d)}/>
            {d==='card' ? t('카드 (화면 위)','Card (over the picture)') : t('전체 화면 설명 (음성·자막 유지)','Full-frame explainer (audio and captions continue)')}</label>)}
        </fieldset>}
      </div><footer><button type="button" className="ed-graphic-remove" onClick={()=>onApply(null)}>그래픽 삭제</button><button type="button" onClick={onClose}>취소</button><button type="submit" className="ed-graphic-save" disabled={!valid || !changed}>변경 저장</button></footer>
    </form>
  </dialog>;
}
