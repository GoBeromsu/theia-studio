import { useEffect, useState } from 'react';
export type SessionSurface = 'chat' | 'workbench';
const key = (id: string) => `theia:surface:v1:${id}`;
function initial(id: string | null, empty: boolean): SessionSurface {
  try { const s = id && localStorage.getItem(key(id)); if (s === 'chat' || s === 'workbench') return s; } catch { /* current tab */ }
  return empty ? 'chat' : 'workbench';
}
/** Blank sessions start at the composer; existing edits keep their picture. Importing never takes the focus away. */
export function useSessionSurface(id: string | null, empty: boolean) {
  const [state, set] = useState(() => ({ id, view: initial(id, empty) }));
  const view = state.id === id ? state.view : initial(id, empty);
  if (state.id !== id) set({ id, view });
  useEffect(() => { if (id) try { localStorage.setItem(key(id), view); } catch { /* private mode */ } }, [id, view]);
  return { view, choose: (next: SessionSurface) => set({ id, view: next }) };
}
