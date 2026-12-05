import { useState, useSyncExternalStore } from 'react';

// Match the editor frame, including its single-pane phone layout. No resize listener per pixel.
const DESKTOP = '(min-width: 831px)';
const subscribeTo = (wide: string, desktop: string) => (notify: () => void) => {
  if (typeof matchMedia === 'undefined') return () => {};
  const queries = [matchMedia(desktop), matchMedia(wide)];
  queries.forEach(q => q.addEventListener('change', notify));
  return () => queries.forEach(q => q.removeEventListener('change', notify));
};
const modeOf = (wide: string, desktop: string) => () => typeof matchMedia === 'undefined' || !matchMedia(desktop).matches ? 'phone' : matchMedia(wide).matches ? 'wide' : 'compact';
function readChoice(key: string): boolean | null {
  try { const v = localStorage.getItem(key); return v === 'closed' ? true : v === 'open' ? false : null; } catch { return null; }
}
const subs = new Map<string, ReturnType<typeof subscribeTo>>(), modes = new Map<string, ReturnType<typeof modeOf>>();

/** A desktop side panel that can fold to an icon rail. Starts open from `wide` up, folded below it, until the owner chooses.
 * A temporary reveal (a shortcut, a proposal) never changes that stored choice. `enabled: false` keeps it open. */
export function useRail(key: string, wide: string, enabled = true, desktopQuery = DESKTOP) {
  const modeKey = wide + desktopQuery;
  if (!subs.has(modeKey)) { subs.set(modeKey, subscribeTo(wide, desktopQuery)); modes.set(modeKey, modeOf(wide, desktopQuery)); }
  const width = useSyncExternalStore(subs.get(modeKey)!, modes.get(modeKey)!, () => 'phone');
  const [preferred, setPreferred] = useState(() => readChoice(key));
  const [revealAt, setRevealAt] = useState<string | null>(null);
  const desktop = width !== 'phone' && enabled;
  return {
    desktop, collapsed: desktop && revealAt !== width && (preferred ?? width === 'compact'),
    choose(closed: boolean) {
      setPreferred(closed); setRevealAt(null);
      try { localStorage.setItem(key, closed ? 'closed' : 'open'); } catch { /* current tab only */ }
    },
    reveal() { if (desktop) setRevealAt(width); },
  };
}
export const useResultsRail = (enabled = true) => useRail('theia.studio.results-rail.v1', '(min-width: 1150px)', enabled);
/** The tools column of the agent layout: the monitor needs the room more often, so it folds below 1440px. */
export const useToolsRail = (enabled = true) => useRail('theia.studio.tools-rail.v1', '(min-width: 1440px)', enabled);
/** The sessions sidebar: open from 1280px. On a phone it is a drawer, managed by the caller. */
export const useSessionsRail = (enabled = true) => useRail('theia.studio.sessions.v1', '(min-width: 1280px)', enabled, '(min-width: 1150px)');
