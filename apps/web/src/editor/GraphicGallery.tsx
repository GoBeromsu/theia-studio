import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';
import type { EditorGraphic, EditorProject } from '../../../../contracts/editor.ts';
import { EXPLAINER_ICON_IDS, EXPLAINER_ICON_NAMES, EXPLAINER_PLACES, EXPLAINER_PLACE_NAMES, GRAPHIC_KINDS, GRAPHIC_STYLES, GRAPHIC_TEMPLATES, MAX_GRAPHIC_TEXT, MAX_TERM_DEF, MAX_TERM_KO, iconRects, validCardLine, validGraphicText, type EditorGraphicKind, type EditorGraphicStyle, type ExplainerIcon, type ExplainerPlace } from '../../../../contracts/editor-motion.ts';
import { GraphicPreview } from './MotionOverlay.tsx';
import './graphic-gallery.css';

export const GRAPHIC_STYLE_NAMES: Record<EditorGraphicStyle, string> = { clean: '기본', bold: '굵게', box: '박스' };
export const GRAPHIC_MIN_MS = 500, GRAPHIC_MAX_MS = 30_000, GRAPHIC_STEP_MS = 500;
/** `def`, `ko`, `icon` and `place` are set for kind 'term' only. */
export interface GraphicInsert { kind: EditorGraphicKind; style: EditorGraphicStyle; text: string; durationMs: number; def?: string; ko?: string; icon?: ExplainerIcon; place?: ExplainerPlace }
export interface ExplainerDraft { def: string; ko: string; icon: ExplainerIcon; place: ExplainerPlace }
export const explainerDraftOf = (g: { def?: string; ko?: string; icon?: ExplainerIcon; place?: ExplainerPlace } | undefined): ExplainerDraft => ({ def: g?.def ?? GRAPHIC_TEMPLATES.term.sampleTerm!.def, ko: g?.ko ?? (g?.def ? '' : GRAPHIC_TEMPLATES.term.sampleTerm!.ko), icon: g?.icon ?? (g?.def ? 'info' : GRAPHIC_TEMPLATES.term.sampleTerm!.icon), place: g?.place ?? 'left' });
export const validExplainerDraft = (d: ExplainerDraft) => validCardLine(d.def.trim(), MAX_TERM_DEF) && (!d.ko.trim() || validCardLine(d.ko.trim(), MAX_TERM_KO));
type Aspect = EditorProject['aspect'];

/** Radiogroup with roving focus: arrows move and select, like native radios. */
function Radios<T extends string>({ label, className, values, value, onChange, render }: { label: string; className: string; values: readonly T[]; value: T; onChange: (v: T) => void; render: (v: T, on: boolean) => { name: string; hint?: string; body: ReactNode } }) {
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = values[(values.indexOf(value) + d + values.length) % values.length]!;
    onChange(next);
    e.currentTarget.querySelector<HTMLElement>(`[data-value="${next}"]`)?.focus();
  };
  return <div role="radiogroup" aria-label={label} className={className} onKeyDown={key}>{values.map(v => {
    const on = v === value, { name, hint, body } = render(v, on);
    return <button key={v} type="button" role="radio" aria-checked={on} aria-label={name} title={hint} tabIndex={on ? 0 : -1} data-value={v} className="gg-option" onClick={() => onChange(v)}>{body}<span className="gg-name">{name}</span></button>;
  })}</div>;
}
/** Kind tiles: live mini preview (the selected or hovered tile plays), title, tooltip hint. */
export function GraphicKindPicker({ value, onChange, style = 'clean', aspect = '16:9' }: { value: EditorGraphicKind; onChange: (k: EditorGraphicKind) => void; style?: EditorGraphicStyle; aspect?: Aspect }) {
  const [hover, setHover] = useState<EditorGraphicKind | null>(null);
  return <div onPointerOver={e => setHover((e.target as HTMLElement).closest<HTMLElement>('[data-value]')?.dataset.value as EditorGraphicKind ?? null)} onPointerLeave={() => setHover(null)}>
    <Radios label="종류" className="gg-kinds" values={GRAPHIC_KINDS} value={value} onChange={onChange}
      render={(k, on) => ({ name: GRAPHIC_TEMPLATES[k].title, hint: GRAPHIC_TEMPLATES[k].hint, body: <GraphicPreview kind={k} style={style} aspect={aspect} play={hover ? hover === k : on}/> })}/>
  </div>;
}
/** Three swatches showing the chosen kind (and text) in each look. */
export function GraphicStylePicker({ value, onChange, kind, text, aspect = '16:9', card }: { card?: Partial<ExplainerDraft>; value: EditorGraphicStyle; onChange: (s: EditorGraphicStyle) => void; kind: EditorGraphicKind; text?: string; aspect?: Aspect }) {
  return <Radios label="모양" className="gg-styles" values={GRAPHIC_STYLES} value={value} onChange={onChange}
    render={s => ({ name: GRAPHIC_STYLE_NAMES[s], body: <GraphicPreview kind={kind} style={s} text={text} aspect={aspect} card={card}/> })}/>;
}
/** Text field with a count; no helper copy: an invalid value only marks the field. */
export function GraphicTextField({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  const id = useId(), clean = value.trim();
  return <div className="gg-field"><label htmlFor={id}>문구</label>
    <input id={id} className="gg-text" autoFocus={autoFocus} value={value} onChange={e => onChange(e.currentTarget.value)} aria-invalid={!validGraphicText(clean)}/>
    <span className="gg-count" aria-hidden="true">{Array.from(clean).length} / {MAX_GRAPHIC_TEXT}</span></div>;
}
/** The built-in pixel icon, drawn from the same rectangles the export burns in. */
export function ExplainerGlyph({ id }: { id: ExplainerIcon }) {
  return <svg className="gg-glyph" viewBox="0 0 11 11" aria-hidden="true" shapeRendering="crispEdges"><rect width="11" height="11" fill="var(--c-accent)"/>{iconRects(id).map((q, i) => <rect key={i} x={q.x + 1} y={q.y + 1} width={q.w} height={q.h} fill="var(--c-bg)"/>)}</svg>;
}
/** Fields of a glossary card: definition, Korean gloss, icon, position. Same inputs in the gallery and the edit dialog. */
export function ExplainerFields({ value, onChange }: { value: ExplainerDraft; onChange: (v: ExplainerDraft) => void }) {
  const id = useId(), set = (p: Partial<ExplainerDraft>) => onChange({ ...value, ...p });
  return <div className="gg-explainer" data-testid="explainer-fields">
    <div className="gg-field"><label htmlFor={`${id}d`}>설명</label><input id={`${id}d`} className="gg-text" value={value.def} onChange={e => set({ def: e.currentTarget.value })} aria-invalid={!validCardLine(value.def.trim(), MAX_TERM_DEF)}/><span className="gg-count" aria-hidden="true">{Array.from(value.def.trim()).length} / {MAX_TERM_DEF}</span></div>
    <div className="gg-field"><label htmlFor={`${id}k`}>한글</label><input id={`${id}k`} className="gg-text" value={value.ko} onChange={e => set({ ko: e.currentTarget.value })} aria-invalid={!!value.ko.trim() && !validCardLine(value.ko.trim(), MAX_TERM_KO)}/><span className="gg-count" aria-hidden="true">{Array.from(value.ko.trim()).length} / {MAX_TERM_KO}</span></div>
    <Radios label="아이콘" className="gg-icons" values={EXPLAINER_ICON_IDS} value={value.icon} onChange={icon => set({ icon })} render={i => ({ name: EXPLAINER_ICON_NAMES[i], hint: EXPLAINER_ICON_NAMES[i], body: <ExplainerGlyph id={i}/> })}/>
    <Radios label="위치" className="gg-places" values={EXPLAINER_PLACES} value={value.place} onChange={place => set({ place })} render={p => ({ name: EXPLAINER_PLACE_NAMES[p], hint: EXPLAINER_PLACE_NAMES[p], body: <span className="gg-place" data-place={p} aria-hidden="true"><i/></span> })}/>
  </div>;
}
export const clampGraphicMs = (ms: number, maxMs = GRAPHIC_MAX_MS) => Math.max(GRAPHIC_MIN_MS, Math.min(Math.max(GRAPHIC_MIN_MS, Math.min(maxMs, GRAPHIC_MAX_MS)), Math.round(ms / GRAPHIC_STEP_MS) * GRAPHIC_STEP_MS));
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}초`;

/** Template gallery for inserting a graphic at the playhead. `maxMs` = room left in the clip under the playhead. */
export function GraphicGallery({ onInsert, aspect = '16:9', maxMs, initialKind = 'title' }: { onInsert: (g: GraphicInsert) => void; aspect?: Aspect; maxMs?: number; initialKind?: EditorGraphicKind }) {
  const [kind, setKind] = useState<EditorGraphicKind>(initialKind), [style, setStyle] = useState<EditorGraphicStyle>('clean');
  const [text, setText] = useState(GRAPHIC_TEMPLATES[initialKind].sample), [ms, setMs] = useState(() => clampGraphicMs(GRAPHIC_TEMPLATES[initialKind].defaultMs, maxMs));
  const [card, setCard] = useState<ExplainerDraft>(() => explainerDraftOf(undefined));
  const clean = text.trim(), valid = validGraphicText(clean) && (kind !== 'term' || validExplainerDraft(card)), dur = useId();
  const pick = (k: EditorGraphicKind) => {
    // Untouched sample text and duration follow the template; anything the user typed stays.
    if (clean === GRAPHIC_TEMPLATES[kind].sample || !clean) setText(GRAPHIC_TEMPLATES[k].sample);
    if (ms === clampGraphicMs(GRAPHIC_TEMPLATES[kind].defaultMs, maxMs)) setMs(clampGraphicMs(GRAPHIC_TEMPLATES[k].defaultMs, maxMs));
    setKind(k);
  };
  return <form className="gg" data-testid="graphic-gallery" onSubmit={e => { e.preventDefault(); if (valid) onInsert({ kind, style, text: clean, durationMs: ms, ...(kind === 'term' ? { def: card.def.trim(), ...(card.ko.trim() ? { ko: card.ko.trim() } : {}), icon: card.icon, place: card.place } : {}) }); }}>
    <GraphicKindPicker value={kind} onChange={pick} style={style} aspect={aspect}/>
    <GraphicStylePicker value={style} onChange={setStyle} kind={kind} text={clean} aspect={aspect} card={kind === 'term' ? card : undefined}/>
    <GraphicTextField value={text} onChange={setText}/>
    {kind === 'term' && <ExplainerFields value={card} onChange={setCard}/>}
    <div className="gg-row">
      <div className="gg-stepper" role="group" aria-labelledby={dur}><span id={dur} className="gg-label">길이</span>
        <button type="button" className="gg-step" aria-label="길이 줄이기" title="길이 줄이기" disabled={ms <= GRAPHIC_MIN_MS} onClick={() => setMs(v => clampGraphicMs(v - GRAPHIC_STEP_MS, maxMs))}><Minus size={16} strokeWidth={1.75} aria-hidden="true"/></button>
        <output className="gg-duration" aria-live="polite" data-ms={ms}>{seconds(ms)}</output>
        <button type="button" className="gg-step" aria-label="길이 늘리기" title="길이 늘리기" disabled={ms >= clampGraphicMs(GRAPHIC_MAX_MS, maxMs)} onClick={() => setMs(v => clampGraphicMs(v + GRAPHIC_STEP_MS, maxMs))}><Plus size={16} strokeWidth={1.75} aria-hidden="true"/></button>
      </div>
      <button type="submit" className="gg-insert" disabled={!valid}>넣기</button>
    </div>
  </form>;
}
export type { EditorGraphic };
