import { ChevronRight, MoreHorizontal } from 'lucide-react';
import { tr } from './theiaLocale.ts';
import { Tooltip as T } from 'radix-ui';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Input, Slider, usePortalContainer } from './ui/index.ts';

/** Inspector building blocks: the teaching tooltip, a remembered collapsible section and the slider + number row.
 * A teaching tip is one plain sentence (at most 60 characters): what the control does and when an engineer or
 * colourist reaches for it. The kit `Tip` stays the short name + shortcut chip; this one wraps and has no chip. */
export const TEACH_MAX = 60;
const InProvider = createContext(false);
export function TeachProvider({ children }: { children: ReactNode }) {
  return <T.Provider delayDuration={350} skipDelayDuration={400} disableHoverableContent><InProvider.Provider value={true}>{children}</InProvider.Provider></T.Provider>;
}
const noHover = (): boolean => typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
export interface TeachProps { name?: string; tip: string; side?: 'top' | 'right' | 'bottom' | 'left'; children: ReactNode }
/** Wraps ONE element. The element gets `data-tip` (the sentence), which the tooltip-coverage test walks. */
export function Teach(props: TeachProps) {
  return useContext(InProvider) ? <TeachInner {...props}/> : <TeachProvider><TeachInner {...props}/></TeachProvider>;
}
function TeachInner({ name, tip, side = 'top', children }: TeachProps) {
  const [open, setOpen] = useState(false), container = usePortalContainer();
  // Like the kit Tip: any key closes it first, so it never swallows Esc.
  useEffect(() => {
    if (!open) return;
    const close = () => flushSync(() => setOpen(false));
    window.addEventListener('keydown', close, { capture: true });
    return () => window.removeEventListener('keydown', close, { capture: true });
  }, [open]);
  return <T.Root open={open} onOpenChange={(next) => setOpen(next && !noHover())}>
    <T.Trigger asChild data-tip={tip}>{children}</T.Trigger>
    <T.Portal container={container}>
      <T.Content data-ui="teach" side={side} sideOffset={6} collisionPadding={8}
        className="pointer-events-none z-50 flex max-w-60 flex-col gap-1 rounded-md border border-line-2 bg-raise px-2 py-1.5 text-xs text-fg-2 select-none">
        {name ? <span className="font-medium text-fg">{name}</span> : null}
        <span>{tip}</span>
      </T.Content>
    </T.Portal>
  </T.Root>;
}

const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, v: string): void => { try { localStorage.setItem(key, v); } catch { /* private mode */ } };
/** A small remembered UI choice (section open state, scope tab, 클립/마스터). */
export function useStored<V extends string>(key: string, initial: V): [V, (v: V) => void] {
  const [v, set] = useState<V>(() => (read(`cutroom.inspect.${key}`) as V | null) ?? initial);
  return [v, (next) => { set(next); write(`cutroom.inspect.${key}`, next); }];
}

export interface SectionAction { testId?: string; label: string; onSelect: () => void; disabled?: boolean }
/** Collapsible inspector section. The body is not rendered while closed, so its meters and scopes stop. */
export function Section({ id, title, tip, actions, extra, defaultOpen = true, children }: {
  id: string; title: string; tip: string; actions?: SectionAction[]; extra?: ReactNode; defaultOpen?: boolean; children: ReactNode;
}) {
  const [state, setState] = useStored<'open' | 'closed'>(`open.${id}`, defaultOpen ? 'open' : 'closed');
  const open = state === 'open';
  return <section className="ed-insp-sec" data-testid={`inspect-${id}`} data-open={open}>
    <header className="ed-insp-head">
      <Teach name={title} tip={tip} side="bottom">
        <Button variant="ghost" className="min-w-0 flex-1 justify-start gap-1 px-1 text-fg" aria-expanded={open} data-testid={`inspect-${id}-toggle`} onClick={() => setState(open ? 'closed' : 'open')}>
          <ChevronRight className={open ? 'rotate-90 transition-transform' : 'transition-transform'}/>{title}
        </Button>
      </Teach>
      {open ? extra : null}
      {actions?.length ? <DropdownMenu>
        <Teach tip={tr('이 구역의 값을 다른 클립에 옮기거나 처음 상태로 되돌립니다.', 'Copies this section to other clips or resets it.')} side="bottom">
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={tr(`${title} 메뉴`, `${title} menu`)} data-testid={`inspect-${id}-menu`}><MoreHorizontal/></Button></DropdownMenuTrigger>
        </Teach>
        <DropdownMenuContent align="end">
          {actions.map((a) => <DropdownMenuItem key={a.label} data-testid={a.testId} disabled={a.disabled} onSelect={a.onSelect}>{a.label}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu> : null}
    </header>
    {open ? <div className="ed-insp-body">{children}</div> : null}
  </section>;
}

const STEPS = 1000;
const decimals = (step: number) => (step >= 1 ? 0 : step >= 0.1 ? 1 : 2);
const snap = (v: number, min: number, max: number, step: number) => Number(Math.min(max, Math.max(min, Math.round(v / step) * step)).toFixed(4));
export interface ParamProps {
  label: string; tip: string; testId: string;
  value: number; min: number; max: number; step: number;
  /** Double-click the slider: back to this value (committed). */
  reset: number;
  unit?: string;
  /** Slider travel is logarithmic (Hz, ms). */
  log?: boolean;
  disabled?: boolean;
  /** Every drag tick: preview only. null when the drag ends. */
  onLive?: (v: number | null) => void;
  /** Once per gesture, and only when the value changed. */
  onCommit: (v: number) => void;
}
/** Label, kit Slider, number field. Drag = live preview, release = one commit; the field commits on Enter or blur. */
export function Param({ label, tip, testId, value, min, max, step, reset, unit, log, disabled, onLive, onCommit }: ParamProps) {
  const [live, setLive] = useState<number | null>(null), [text, setText] = useState<string | null>(null);
  const shown = live ?? value, d = decimals(step);
  const toPos = (v: number) => (log ? Math.round((Math.log(v / min) / Math.log(max / min)) * STEPS) : v);
  const fromPos = (p: number) => (log ? snap(min * (max / min) ** (p / STEPS), min, max, step) : snap(p, min, max, step));
  const fmt = (v: number) => v.toFixed(d).replace('-', '−');
  const done = useRef(onCommit); done.current = onCommit;
  const keys = useRef(false), last = useRef<number | null>(null);
  // On a log slider one key step can land on the same rounded value: step the value itself then.
  const pick = (p: number) => {
    const v = fromPos(p), at = toPos(shown);
    return log && keys.current && v === shown && p !== at ? snap(shown + Math.sign(p - at) * step, min, max, step) : v;
  };
  const commit = (v: number) => { last.current = null; setLive(null); onLive?.(null); if (v !== value) done.current(v); };
  const enter = () => {
    if (text === null) return;
    const n = Number(text.replace('−', '-').replace(',', '.'));
    setText(null);
    if (text.trim() !== '' && Number.isFinite(n)) commit(snap(n, min, max, step));
  };
  return <Teach name={label} tip={tip} side="right">
    <div className="ed-param" data-disabled={disabled || undefined}>
      <span className="ed-param-label">{label}</span>
      <Slider aria-label={label} data-testid={testId} disabled={disabled} min={log ? 0 : min} max={log ? STEPS : max} step={log ? 1 : step}
        value={toPos(shown)} resetTo={toPos(reset)} aria-valuetext={`${fmt(shown)}${unit ? ` ${unit}` : ''}`}
        onKeyDown={() => { keys.current = true; }} onPointerDown={() => { keys.current = false; }}
        onValueChange={(p) => { const v = pick(p); last.current = v; setLive(v); onLive?.(v); }} onValueCommit={(p) => commit(last.current ?? pick(p))}/>
      <Input aria-label={tr(`${label} 값`, `${label} value`)} data-testid={`${testId}-n`} inputMode="decimal" disabled={disabled} className="ed-param-num px-1 text-right"
        value={text ?? fmt(shown)} onChange={(e) => setText(e.currentTarget.value)} onBlur={enter}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); enter(); } else if (e.key === 'Escape') setText(null); }}/>
      <span className="ed-param-unit">{unit}</span>
    </div>
  </Teach>;
}

/** requestAnimationFrame loop capped at `fps`; it does not run while disabled or while the tab is hidden. */
export function useFrameLoop(draw: (now: number) => void, enabled: boolean, fps: number): void {
  const fn = useRef(draw); fn.current = draw;
  useEffect(() => {
    if (!enabled || typeof requestAnimationFrame !== 'function') return;
    let id = 0, last = -1e9;
    const tick = (now: number) => {
      id = requestAnimationFrame(tick);
      if (document.hidden || now - last < 1000 / fps - 1) return;
      last = now;
      fn.current(now);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [enabled, fps]);
}
/** A token colour as it is drawn now (canvas traces follow the theme). */
export function tokenColor(el: Element, name: string, fallback = 'currentColor'): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}
