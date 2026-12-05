import { useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { PANEL_BOUNDS, type PanelKey } from './panelLayout.ts';
import { tr as t } from './theiaLocale.ts';

const NAMES: Record<PanelKey, [string, string]> = { left: ['왼쪽 패널 너비', 'Left panel width'], right: ['오른쪽 패널 너비', 'Right panel width'], timeline: ['타임라인 높이', 'Timeline height'] };
/** Arrow keys that grow / shrink each panel (same direction as dragging). */
const ARROWS: Record<PanelKey, { grow: string; shrink: string }> = {
  left: { grow: 'ArrowRight', shrink: 'ArrowLeft' }, right: { grow: 'ArrowLeft', shrink: 'ArrowRight' }, timeline: { grow: 'ArrowUp', shrink: 'ArrowDown' },
};

/** Separator for one panel edge. Drag, arrows (Shift = 40px), Home/End, double-click or Enter resets. */
/** `flip`: the panel sits on the other side of this edge (the agent layout puts the chat left of the monitor). */
export function ResizeHandle({ panel, value, onChange, onReset, flip = false, label }: { panel: PanelKey; value: number; onChange: (v: number) => void; onReset: () => void; flip?: boolean; label?: string }) {
  const drag = useRef<{ pid: number; from: number; base: number } | null>(null);
  const vertical = panel !== 'timeline';
  const [lo, hi] = PANEL_BOUNDS[panel];
  // Dragging right grows left panel, shrinks right panel; dragging up grows the timeline.
  const sign = (panel === 'left' ? 1 : -1) * (flip ? -1 : 1);
  const pos = (e: PointerEvent) => (vertical ? e.clientX : e.clientY);
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { pid: e.pointerId, from: pos(e), base: value };
  };
  const move = (e: PointerEvent<HTMLDivElement>) => { const d = drag.current; if (d && d.pid === e.pointerId) onChange(d.base + sign * (pos(e) - d.from)); };
  const up = (e: PointerEvent<HTMLDivElement>) => { if (drag.current?.pid === e.pointerId) drag.current = null; };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 40 : 10, arrows = ARROWS[panel], { grow, shrink } = flip && vertical ? { grow: arrows.shrink, shrink: arrows.grow } : arrows;
    let next: number | null = null;
    if (e.key === grow) next = value + step; else if (e.key === shrink) next = value - step;
    else if (e.key === 'Home') next = lo; else if (e.key === 'End') next = hi;
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onReset(); return; }
    if (next === null) return;
    e.preventDefault(); e.stopPropagation(); onChange(next);
  };
  return <div role="separator" tabIndex={0} className={'th-resize th-resize-' + panel} data-testid={`resize-${panel}`}
    aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-label={label ?? t(...NAMES[panel])} aria-valuenow={value} aria-valuemin={lo} aria-valuemax={hi}
    title={t('끌어서 크기 조절 · 더블클릭으로 초기화', 'Drag to resize · double-click to reset')}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDoubleClick={onReset} onKeyDown={key} />;
}
