/** Console hardware, drawn with CSS/SVG only: long-throw fader, rotary encoder with LED collar, backlit button,
 * LED meter ladder. Every control is an aria slider/button; a gesture commits ONE value (one undo step). */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { AUDIO_MAX_DB, AUDIO_MIN_DB, AUDIO_STEP_DB } from '../../../../contracts/editor-audio.ts';
import { FADER_SCALE, LADDER_DB, collar, dragEncoder, dragFader, encoderPos, faderPos, ledZone, snapGain, snapStep, type EncoderSpec } from './consoleMath.ts';

const minus = (s: string) => s.replace('-', '−');
export const fmtDb = (db: number, digits = 1) => (!Number.isFinite(db) ? '−∞' : minus(`${db > 0 ? '+' : ''}${db.toFixed(digits)}`));

/** Inline value entry: Enter on a focused control opens it, Enter commits, Esc cancels (and never closes the console). */
function Entry({ initial, onDone, label }: { initial: string; label: string; onDone: (text: string | null) => void }) {
  const [text, setText] = useState(initial), el = useRef<HTMLInputElement>(null);
  useEffect(() => { el.current?.focus(); el.current?.select(); }, []);
  return <input ref={el} className="cs-entry" aria-label={label} value={text} inputMode="decimal" data-testid="cs-entry"
    onChange={(e) => setText(e.currentTarget.value)}
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); onDone(text); } else if (e.key === 'Escape') { e.preventDefault(); onDone(null); } }}
    onBlur={() => onDone(null)}/>;
}
const parseNum = (t: string) => { const v = Number(t.replace('−', '-').replace(/[^\d.+-]/g, '')); return t.trim() && Number.isFinite(v) ? v : null; };

interface GestureState { pid: number; y: number; start: number; last: number; moved: boolean }

/** 100 mm-style fader for a clip gain: X32 law, +10 … −∞ legend, cap stops at −60 (MUTE is the silence). */
export function Fader({ value, label, testId, disabled, onLive, onCommit }: {
  value: number; label: string; testId: string; disabled?: boolean; onLive?: (db: number | null) => void; onCommit: (db: number) => void;
}) {
  const slot = useRef<HTMLDivElement>(null), g = useRef<GestureState | null>(null);
  const [live, setLive] = useState<number | null>(null), [typing, setTyping] = useState(false);
  const shown = live ?? value;
  const set = (v: number | null) => { setLive(v); onLive?.(v); };
  const commit = (v: number) => { const s = snapGain(v); set(null); if (s !== value) onCommit(s); };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).focus();
    g.current = { pid: e.pointerId, y: e.clientY, start: value, last: value, moved: false };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const s = g.current; if (!s || s.pid !== e.pointerId) return;
    const travel = (slot.current?.clientHeight ?? 240) - 0;
    const v = dragFader(s.start, e.clientY - s.y, travel, e.shiftKey);
    if (Math.abs(e.clientY - s.y) > 1) s.moved = true;
    if (v !== s.last) { s.last = v; set(v); }
  };
  const up = (e: PointerEvent<HTMLDivElement>, cancel = false) => {
    const s = g.current; if (!s || s.pid !== e.pointerId) return;
    g.current = null;
    if (cancel || !s.moved) { set(null); return; }
    commit(s.last);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.shiftKey ? AUDIO_STEP_DB : 1;
    const next = { ArrowUp: value + step, ArrowRight: value + step, ArrowDown: value - step, ArrowLeft: value - step, PageUp: value + 6, PageDown: value - 6, Home: AUDIO_MAX_DB, End: AUDIO_MIN_DB }[e.key];
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setTyping(true); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit(0); return; }
    if (next === undefined) return;
    e.preventDefault(); e.stopPropagation();
    commit(next);
  };
  const pos = faderPos(Math.max(AUDIO_MIN_DB, shown));
  return <div className="cs-fader" data-testid={testId} data-disabled={disabled || undefined}>
    <div className="cs-fader-scale" aria-hidden="true">
      {FADER_SCALE.map((db) => <span key={db} style={{ bottom: `${(faderPos(db) * 100).toFixed(2)}%` }} data-unity={db === 0 || undefined}>{Number.isFinite(db) ? (db > 0 ? `+${db}` : minus(String(db))) : '−∞'}</span>)}
    </div>
    <div ref={slot} className="cs-fader-track" role="slider" tabIndex={disabled ? -1 : 0} aria-label={label} aria-orientation="vertical"
      aria-valuemin={AUDIO_MIN_DB} aria-valuemax={AUDIO_MAX_DB} aria-valuenow={shown} aria-valuetext={`${fmtDb(shown)} dB`} aria-disabled={disabled || undefined}
      onPointerDown={down} onPointerMove={move} onPointerUp={(e) => up(e)} onPointerCancel={(e) => up(e, true)} onKeyDown={key}
      onDoubleClick={() => { if (!disabled) commit(0); }}>
      <i className="cs-fader-slot"/>
      <i className="cs-fader-stop" style={{ height: `${(faderPos(AUDIO_MIN_DB) * 100).toFixed(2)}%` }}/>
      <b className="cs-fader-cap" style={{ bottom: `${(pos * 100).toFixed(2)}%` }}><i/></b>
    </div>
    <output className="cs-readout" data-testid={`${testId}-value`}>
      {typing ? <Entry initial={shown.toFixed(1)} label={label} onDone={(t) => { setTyping(false); const v = t === null ? null : parseNum(t); if (v !== null) commit(v); }}/> : `${fmtDb(shown)} dB`}
    </output>
  </div>;
}

/** Rotary encoder with an 11-LED collar. Drag up/down (Shift = fine), arrows step, Enter types, double-click resets. */
export function Encoder({ label, legend, value, spec, reset, unit, bipolar, off, disabled, testId, format, onLive, onCommit }: {
  label: string; legend: string; value: number; spec: EncoderSpec; reset: number; unit?: string; bipolar?: boolean; off?: boolean; disabled?: boolean; testId: string;
  format?: (v: number) => string; onLive?: (v: number | null) => void; onCommit: (v: number) => void;
}) {
  const g = useRef<GestureState | null>(null), [live, setLive] = useState<number | null>(null), [typing, setTyping] = useState(false);
  const inert = disabled || off, shown = live ?? value, id = useId();
  const show = format ?? ((v: number) => `${minus(String(v))}${unit ? ` ${unit}` : ''}`);
  const set = (v: number | null) => { setLive(v); onLive?.(v); };
  const commit = (v: number) => { const s = snapStep(v, spec); set(null); if (s !== value) onCommit(s); };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (inert || e.button !== 0) return;
    e.preventDefault(); (e.currentTarget as HTMLElement).focus();
    g.current = { pid: e.pointerId, y: e.clientY, start: value, last: value, moved: false };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const s = g.current; if (!s || s.pid !== e.pointerId) return;
    const v = dragEncoder(s.start, e.clientY - s.y, spec, e.shiftKey);
    if (Math.abs(e.clientY - s.y) > 1) s.moved = true;
    if (v !== s.last) { s.last = v; set(v); }
  };
  const up = (e: PointerEvent<HTMLDivElement>, cancel = false) => {
    const s = g.current; if (!s || s.pid !== e.pointerId) return;
    g.current = null;
    if (cancel || !s.moved) { set(null); return; }
    commit(s.last);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (inert) return;
    const n = spec.log ? null : spec.step * (e.shiftKey ? 1 : Math.max(1, Math.round((spec.max - spec.min) / spec.step / 48)));
    const nudge = (dir: number) => (spec.log ? snapStep(value * (1 + dir * (e.shiftKey ? 0.01 : 0.05)) + dir * spec.step, spec) : value + dir * n!);
    const next = { ArrowUp: nudge(1), ArrowRight: nudge(1), ArrowDown: nudge(-1), ArrowLeft: nudge(-1), Home: spec.max, End: spec.min }[e.key];
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setTyping(true); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit(reset); return; }
    if (next === undefined) return;
    e.preventDefault(); e.stopPropagation(); commit(next);
  };
  const N = 11, ring = collar(shown, spec, N, !!bipolar), angle = -135 + encoderPos(shown, spec) * 270;
  return <div className="cs-enc" data-off={off || undefined} data-disabled={disabled || undefined} data-testid={testId}>
    <span className="cs-legend" id={id}>{legend}</span>
    <div className="cs-enc-knob" role="slider" tabIndex={inert ? -1 : 0} aria-labelledby={id} aria-label={label}
      aria-valuemin={spec.min} aria-valuemax={spec.max} aria-valuenow={shown} aria-valuetext={show(shown)} aria-disabled={inert || undefined}
      onPointerDown={down} onPointerMove={move} onPointerUp={(e) => up(e)} onPointerCancel={(e) => up(e, true)} onKeyDown={key}
      onDoubleClick={() => { if (!inert) commit(reset); }}>
      <svg viewBox="0 0 48 48" aria-hidden="true">
        {Array.from({ length: N }, (_, i) => {
          const a = ((-135 + (i * 270) / (N - 1)) * Math.PI) / 180;
          return <circle key={i} className="cs-collar" data-on={!off && i >= ring.from && i <= ring.to ? 'true' : undefined} cx={24 + Math.sin(a) * 21} cy={24 - Math.cos(a) * 21} r={1.9}/>;
        })}
        <circle className="cs-knob-skirt" cx={24} cy={24} r={15}/>
        <circle className="cs-knob-top" cx={24} cy={24} r={11.5}/>
        <line className="cs-knob-mark" x1={24} y1={24} x2={24} y2={14} transform={`rotate(${angle.toFixed(1)} 24 24)`}/>
      </svg>
    </div>
    <output className="cs-enc-value" data-testid={`${testId}-value`}>
      {typing ? <Entry initial={String(shown)} label={label} onDone={(t) => { setTyping(false); const v = t === null ? null : parseNum(t); if (v !== null) commit(v); }}/> : show(shown)}
    </output>
  </div>;
}

/** Square backlit button. `tone`: crimson (MUTE), teal (SEL / SOLO-style monitoring), lit (stage on). */
export function Key({ children, on, tone = 'lit', label, testId, disabled, onPress, title }: {
  children: ReactNode; on: boolean; tone?: 'mute' | 'sel' | 'lit'; label: string; testId: string; disabled?: boolean; onPress: () => void; title?: string;
}) {
  return <button type="button" className="cs-key" data-tone={tone} data-on={on || undefined} aria-pressed={on} aria-label={label} title={title ?? label}
    data-testid={testId} disabled={disabled} onClick={onPress}>{children}</button>;
}

/** LED ladder. The DOM is static; useConsoleMeters lights segments by data attributes (no React render per frame). */
export function Ladder({ id, label, measured, gr }: { id: string; label?: string; measured?: number | null; gr?: boolean }) {
  const segs = gr ? GR_DB : LADDER_DB;
  return <div className="cs-ladder" data-meter={id} data-gr={gr || undefined} data-live="false" role="meter" aria-label={label ?? id}
    aria-valuemin={gr ? -20 : -60} aria-valuemax={0} data-testid={`cs-meter-${id}`}>
    {segs.map((db, i) => <i key={db} data-i={i} data-zone={gr ? 'gr' : ledZone(db)} data-measured={!gr && measured !== null && measured !== undefined && Number.isFinite(measured) && i === lastAtOrBelow(measured) ? 'true' : undefined}/>)}
  </div>;
}
/** Limiter gain reduction ladder, lit from the top: 1, 2, 3, 4, 6, 8, 10, 14, 20 dB. */
export const GR_DB: readonly number[] = [-1, -2, -3, -4, -6, -8, -10, -14, -20];
const lastAtOrBelow = (db: number) => { let n = -1; LADDER_DB.forEach((t, i) => { if (db >= t) n = i; }); return n; };
/** dB legend for a ladder (aria-hidden). */
export function LadderScale() {
  return <div className="cs-ladder-scale" aria-hidden="true">{[0, -6, -18, -30, -60].map((d) => <span key={d} style={{ bottom: `${(((LADDER_DB.indexOf(d) + 0.5) / LADDER_DB.length) * 100).toFixed(1)}%` }}>{d === 0 ? '0' : minus(String(d))}</span>)}</div>;
}
