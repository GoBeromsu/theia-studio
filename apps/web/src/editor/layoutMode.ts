import { useSyncExternalStore } from 'react';

/** Editor arrangement. 'agent' (default): sessions | chat | video, like an agent app. 'classic': tools | monitor | results. */
export const LAYOUTS = ['agent', 'classic'] as const;
export type EditorLayout = (typeof LAYOUTS)[number];
export const LAYOUT_KEY = 'theia.studio.layout.v1';
export const DEFAULT_LAYOUT: EditorLayout = 'agent';
export const isLayout = (v: unknown): v is EditorLayout => typeof v === 'string' && (LAYOUTS as readonly string[]).includes(v);

const listeners = new Set<() => void>();
export function readLayout(store: Pick<Storage, 'getItem'> | null = typeof localStorage === 'undefined' ? null : localStorage): EditorLayout {
  try { const v = store?.getItem(LAYOUT_KEY); return isLayout(v) ? v : DEFAULT_LAYOUT; } catch { return DEFAULT_LAYOUT; }
}
let current: EditorLayout = readLayout();
export const getLayout = (): EditorLayout => current;
export function setLayout(next: EditorLayout): void {
  current = next;
  try { if (next === DEFAULT_LAYOUT) localStorage.removeItem(LAYOUT_KEY); else localStorage.setItem(LAYOUT_KEY, next); } catch { /* this tab only */ }
  for (const l of listeners) l();
}
export function subscribeLayout(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }
export const useEditorLayout = (): EditorLayout => useSyncExternalStore(subscribeLayout, getLayout, () => DEFAULT_LAYOUT);
