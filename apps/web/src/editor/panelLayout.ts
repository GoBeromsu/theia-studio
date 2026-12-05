import { useCallback, useEffect, useState } from 'react';

/** Resizable Studio frame: left sidebar, right sidebar, timeline height. Persisted per browser. */
export type PanelKey = 'left' | 'right' | 'timeline';
export type PanelSizes = Record<PanelKey, number>;
export const PANEL_DEFAULTS: PanelSizes = { left: 264, right: 312, timeline: 224 };
export const PANEL_BOUNDS: Record<PanelKey, [number, number]> = { left: [200, 420], right: [240, 480], timeline: [180, 640] };
export const PANEL_STORAGE = 'theia.studio.panels.v1';

export function clampPanel(k: PanelKey, v: number, viewport?: { w: number; h: number }): number {
  let [lo, hi] = PANEL_BOUNDS[k];
  // Keep the monitor usable: sidebars never take more than ~30% each, timeline never more than 60% of height.
  if (viewport) hi = Math.max(lo, Math.min(hi, k === 'timeline' ? Math.floor(viewport.h * 0.6) : Math.floor(viewport.w * 0.3)));
  return Math.round(Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : PANEL_DEFAULTS[k])));
}
export function loadPanels(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): PanelSizes {
  try {
    const raw = JSON.parse(storage?.getItem(PANEL_STORAGE) ?? 'null');
    const out = { ...PANEL_DEFAULTS };
    for (const k of Object.keys(out) as PanelKey[]) if (typeof raw?.[k] === 'number') out[k] = clampPanel(k, raw[k]);
    return out;
  } catch { return { ...PANEL_DEFAULTS }; }
}
export function usePanelLayout() {
  const [sizes, setSizes] = useState<PanelSizes>(() => loadPanels());
  useEffect(() => { try { localStorage.setItem(PANEL_STORAGE, JSON.stringify(sizes)); } catch { /* private mode */ } }, [sizes]);
  const set = useCallback((k: PanelKey, v: number) => setSizes(s => ({ ...s, [k]: clampPanel(k, v, { w: innerWidth, h: innerHeight }) })), []);
  const reset = useCallback((k: PanelKey) => setSizes(s => ({ ...s, [k]: PANEL_DEFAULTS[k] })), []);
  return { sizes, set, reset };
}
