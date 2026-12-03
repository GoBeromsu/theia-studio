import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { validateEditorProjectShape, type EditorGraphic, type EditorProject } from '../../../../contracts/editor.ts';
import { frameShownAt, graphicsAtFrame } from '../../../../contracts/editor-motion.ts';
import { compareGraphics, graphicLane, graphicSeekMs, reviseGraphic } from './GraphicInspector.tsx';
import { Timeline, type TimelineProps } from './Timeline.tsx';

const base: EditorProject={version:1,title:'편집 테스트',aspect:'16:9',muted:false,clips:[
  {id:'first',assetId:'reused',inMs:3000,outMs:4000},
  {id:'second',assetId:'reused',inMs:6100,outMs:8100},
],captions:[]};
const title: EditorGraphic={id:'title',clipId:'second',kind:'title',text:'바닷가',startMs:6101,endMs:7000};
const lower: EditorGraphic={...title,id:'lower',kind:'lower-third',text:'제주',startMs:6200,endMs:6500};
const end: EditorGraphic={...lower,id:'end',kind:'callout',text:'수평선',startMs:7000,endMs:8000};
const saved: EditorProject={...base,graphics:[end,lower,title]};
const noop=()=>{};
const common:TimelineProps={project:base,assets:[],time:0,selectedId:null,onSeek:noop,onSelect:noop,onCaption:noop,onSplit:noop,onDelete:noop,onTrim:noop,onReorder:noop,onAddAsset:noop,onAddCaption:noop,onUndo:noop,onRedo:noop,canUndo:false,canRedo:false};
const markup=(extra:Partial<TimelineProps>)=>renderToStaticMarkup(<Timeline {...common} {...extra}/>);

describe('G1 motion graphics lane',()=>{
  it('maps original clip intervals, reuses stacked tracks at exact adjacent boundaries, skips orphaned or invisible entries',()=>{
    const {rows,items}=graphicLane({...saved,graphics:[...saved.graphics!,{...title,id:'missing',clipId:'gone'},{...title,id:'between-frames',startMs:6101,endMs:6105}]});
    expect(rows).toBe(2);
    expect(items.map(g=>[g.id,g.seqStartMs,g.seqEndMs,g.row])).toEqual([['title',1001,1900,0],['lower',1100,1400,1],['end',1900,2900,0]]);
    expect(graphicLane({...saved,clips:[base.clips[1]!,base.clips[0]!]}).items[0]!.seqStartMs).toBe(1);
  });
  it('seeks the first output frame the renderer actually shows when an edit starts between frames',()=>{
    const g=graphicLane(saved).items[0]!;
    expect(graphicsAtFrame(saved,frameShownAt(g.seqStartMs))).toHaveLength(0);
    expect(graphicSeekMs(g)).toBe(1034);
    expect(graphicsAtFrame(saved,frameShownAt(graphicSeekMs(g))).map(f=>f.graphic.id)).toContain('title');
  });
  it('leaves projects without graphics unchanged, with no empty track or inspector controls',()=>{
    const original=markup({});
    expect(original).toBe(markup({project:{...base,graphics:[]},onGraphicsChange:noop}));
    expect(original).not.toMatch(/G1 모션 그래픽|ed-tl-graphic-seek|data-graphics=/);
  });
  it('renders seekable blocks in both modes but forbids editing when comparing, even with a callback',()=>{
    const ordinary=markup({project:saved}), writable=markup({project:saved,onGraphicsChange:noop}), preview=markup({project:saved,baseline:base,onGraphicsChange:noop});
    for(const html of [ordinary,writable,preview]){
      expect(html).toContain('aria-label="G1 모션 그래픽"');
      expect(html).toContain('aria-label="그래픽 위치로 이동: 타이틀: 바닷가');
      expect(html).toContain('data-timeline-graphic-id="lower"');
    }
    expect(writable).toContain('aria-label="그래픽 편집: 제주"');
    for(const html of [ordinary,preview])expect(html).not.toContain('aria-label="그래픽 편집: 제주"');
    expect(preview).toContain('그래픽 추가 3');
    expect(preview).not.toContain('클립·자막 변경 없음');
    expect(markup({project:base,baseline:saved})).toContain('그래픽 삭제 3');
  });
  it('compares source-bound placements rather than labeling ripple movement as a graphic edit',()=>{
    const rippled={...saved,clips:[base.clips[1]!]};
    expect(compareGraphics(rippled,saved).marks.size).toBe(0);
    const changed={...saved,graphics:[{...title,kind:'callout' as const,text:'새 표현',endMs:7900},end]};
    const review=compareGraphics(changed,saved);
    expect(review.added).toBe(0);expect(review.edited).toBe(1);expect(review.removed).toBe(1);
    expect(review.marks.get('title')?.detail).toBe('스타일 변경 · 문구 변경 · 표시 구간 변경');
    expect(review.marks.has('end')).toBe(false);
  });
  it('applies text and style in one immutable edit without changing source timing, then deletes only that placement',()=>{
    const next=reviseGraphic(saved,'title',{kind:'callout',text:'  해안선  '});
    expect(next).not.toBe(saved);expect(next.clips).toBe(saved.clips);expect(next.captions).toBe(saved.captions);
    expect(next.graphics?.find(g=>g.id==='title')).toEqual({...title,kind:'callout',text:'해안선'});
    expect(saved.graphics?.find(g=>g.id==='title')).toEqual(title);expect(validateEditorProjectShape(next)).toBe(true);
    const deleted=reviseGraphic(next,'title',null);expect(deleted.graphics).toEqual([end,lower]);expect(validateEditorProjectShape(deleted)).toBe(true);
  });
  it('does not commit invalid, missing or unchanged drafts',()=>{
    for(const text of ['', '   ', 'line\nbreak','\u202Eevil','한'.repeat(61)]) expect(reviseGraphic(saved,'title',{kind:'title',text})).toBe(saved);
    expect(reviseGraphic(saved,'title',title)).toBe(saved);expect(reviseGraphic(saved,'absent',null)).toBe(saved);
  });
});

// ---- Template catalogue: preview parity, style edits ----
import { GRAPHIC_KINDS, GRAPHIC_STYLES, GRAPHIC_TEMPLATES, graphicLayout, sequenceGraphics } from '../../../../contracts/editor-motion.ts';
import { MotionOverlay, GraphicPreview } from './MotionOverlay.tsx';
import { graphicNames } from './GraphicInspector.tsx';

describe('template catalogue in the preview',()=>{
  const cq=(px:number,W:number)=>`${(px/W)*100}cqw`;
  it('draws every kind x style from the same layout and motion state the exporter burns',()=>{
    for(const aspect of ['16:9','9:16','1:1'] as const) for(const kind of GRAPHIC_KINDS.filter(k=>k!=='term')) for(const style of GRAPHIC_STYLES){
      const g:EditorGraphic={id:'g',clipId:'second',kind,text:GRAPHIC_TEMPLATES[kind].sample,startMs:6100,endMs:7100,...(style==='clean' ? {} : {style})};
      const p={...base,aspect,graphics:[g]}, seq=sequenceGraphics(p)[0]!, l=graphicLayout(g,aspect), W=l.width;
      for(const k of [0,2,15,29]){
        const f=graphicsAtFrame(p,seq.startFrame+k)[0]!, html=renderToStaticMarkup(<MotionOverlay project={p} timeMs={Math.ceil((seq.startFrame+k)*1000/30)}/>), tag=`${aspect} ${kind} ${style} k=${k}`;
        expect(html,tag).toContain(`data-kind="${kind}"`);
        expect(html,tag).toContain(`opacity:${f.state.opacity}`);
        expect(html,tag).toContain(`font-size:${cq(l.fontSize,W)}`);
        expect(html,tag).toContain(`line-height:${cq(l.lineHeight,W)}`);
        expect(html,tag).toContain(`color:${l.color}`);
        expect(html,tag).toContain(`translate${l.slideAxis.toUpperCase()}(${cq(f.offset,W)})`);
        expect(html.includes('background:rgb('),tag).toBe(!!l.plate);
        if(l.plate){const n=Number.parseInt(l.plate.color.slice(1),16);expect(html,tag).toContain(`background:rgb(${(n>>16)&255} ${(n>>8)&255} ${n&255} / ${l.plate.opacity})`);}
        expect(html.includes('ed-motion-rule'),tag).toBe(!!f.rule && f.rule.w>0 && f.rule.h>0);
        if(f.rule && f.rule.w>0 && f.rule.h>0) expect(html,tag).toContain(`width:${cq(f.rule.w,W)};height:${cq(f.rule.h,W)};background:${l.rule!.color}`);
        expect(html,tag).toContain(l.lines.join('\n').replace(/&/g,'&amp;'));
      }
      if(style==='bold'){ // ease-out back: the preview passes its mark, exactly like the export expression
        expect(graphicsAtFrame(p,seq.startFrame+5)[0]!.offset*l.slide).toBeLessThan(0);
        expect(graphicsAtFrame(p,seq.startFrame+14)[0]!.offset).toBeCloseTo(0,9);
      }
    }
  });
  it('draws a glossary card from the exact card geometry the exporter burns (plate, tile, pixel icon, three text tiers) with the same slide and fade',()=>{
    for(const aspect of ['16:9','9:16','1:1'] as const) for(const style of GRAPHIC_STYLES) for(const place of ['left','top'] as const){
      const g:EditorGraphic={id:'g',clipId:'second',kind:'term',text:'Embedding',def:'Text turned into numbers so similar meanings sit close together.',ko:'뜻이 비슷한 글을 가깝게 두는 숫자 표현',icon:'vector',place,startMs:6100,endMs:7100,...(style==='clean' ? {} : {style})};
      const p={...base,aspect,graphics:[g]}, seq=sequenceGraphics(p)[0]!, l=graphicLayout(g,aspect), W=l.width, card=l.card!;
      for(const k of [0,2,15,29]){
        const f=graphicsAtFrame(p,seq.startFrame+k)[0]!, html=renderToStaticMarkup(<MotionOverlay project={p} timeMs={Math.ceil((seq.startFrame+k)*1000/30)}/>), tag=`${aspect} ${style} ${place} k=${k}`;
        const off=Math.round(l.slide*(1-f.state.slide)), dx=l.slideAxis==='x'?off:0, dy=l.slideAxis==='y'?off:0;
        expect(html,tag).toContain('data-kind="term"'); expect(html,tag).toContain(`opacity:${f.state.opacity}`);
        expect(html,tag).toContain(`left:${cq(card.rect.x+dx,W)};top:${cq(card.rect.y+dy,W)};width:${cq(card.rect.w,W)};height:${cq(card.rect.h,W)}`);
        expect(html.split('ed-motion-glyph').length-1,tag).toBe(card.glyph.length);
        for(const t of card.texts){ expect(html,tag).toContain(`font-size:${cq(t.fontSize,W)}`); expect(html,tag).toContain(t.lines.join('\n').replace(/&/g,'&amp;')); expect(html,tag).toContain(`left:${cq(t.x+dx,W)}`); }
      }
    }
  });
  it('keeps the old preview markup for graphics without a style',()=>{
    const p={...saved}, html=renderToStaticMarkup(<MotionOverlay project={p} timeMs={1500}/>);
    expect(html).not.toContain('data-style');
    expect(html).toBe(renderToStaticMarkup(<MotionOverlay project={{...p,graphics:p.graphics!.map(g=>({...g}))}} timeMs={1500}/>));
    expect(graphicNames).toMatchObject({title:'타이틀','lower-third':'하단 정보',callout:'강조 문구',hook:'훅 카드',quote:'인용',chapter:'챕터',cta:'엔드 카드'});
  });
  it('gallery preview holds on a fully shown frame of the sample text',()=>{
    for(const kind of GRAPHIC_KINDS){
      const html=renderToStaticMarkup(<GraphicPreview kind={kind} style="box" aspect="9:16"/>);
      expect(html).toContain('aspect-ratio:9 / 16');expect(html).toContain('opacity:1');expect(html).toContain(`data-style="box"`);
      expect(html).toContain(graphicLayout({kind,text:GRAPHIC_TEMPLATES[kind].sample,style:'box'},'9:16').lines[0]!);
    }
    expect(renderToStaticMarkup(<GraphicPreview kind="hook" text="  직접 쓴 문구 "/>)).toContain('직접 쓴 문구');
  });
  it('edits kind, text and style together; clean is stored as no style; a style-only change counts',()=>{
    const bold=reviseGraphic(saved,'title',{kind:'hook',text:'바닷가',style:'bold'});
    expect(bold.graphics?.find(g=>g.id==='title')).toEqual({...title,kind:'hook',style:'bold'});expect(validateEditorProjectShape(bold)).toBe(true);
    expect(compareGraphics(bold,saved).marks.get('title')?.detail).toBe('스타일 변경 · 모양 변경');
    expect(reviseGraphic(bold,'title',{kind:'hook',text:'바닷가'})).toBe(bold); // no style in the draft = keep the look
    expect(reviseGraphic(bold,'title',{kind:'hook',text:'바닷가',style:'bold'})).toBe(bold);
    const box=reviseGraphic(bold,'title',{kind:'hook',text:'바닷가',style:'box'});expect(box.graphics?.find(g=>g.id==='title')?.style).toBe('box');
    const clean=reviseGraphic(box,'title',{kind:'title',text:'바닷가',style:'clean'});
    expect(clean.graphics?.find(g=>g.id==='title')).toEqual(title);expect('style' in clean.graphics!.find(g=>g.id==='title')!).toBe(false);
    expect(reviseGraphic(saved,'title',{kind:'title',text:'바닷가',style:'clean'})).toBe(saved);
    expect(reviseGraphic(saved,'title',{kind:'title',text:'바닷가',style:'neon' as never})).toBe(saved);
  });
});
