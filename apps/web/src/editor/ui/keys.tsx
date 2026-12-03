import { createContext, useContext, type ReactNode } from 'react';
import { displayCombo, loadOverrides, resolveKeymap, type Keymap } from '../keymap.ts';

const KeymapContext = createContext<Keymap | null>(null);
/** Give the kit the live keymap (Studio's `resolveKeymap(overrides)`), so tooltips and menus show rebound keys at once.
 * Without a provider the kit reads the stored keymap each time a tip renders. */
export function KeymapProvider({ keymap, children }: { keymap: Keymap; children: ReactNode }) {
  return <KeymapContext.Provider value={keymap}>{children}</KeymapContext.Provider>;
}
/** Display strings of an action's current keys ("⌘K", "Ctrl+K"), platform glyphs from keymap.displayCombo. */
export function actionKeys(action: string, keymap: Keymap = resolveKeymap(loadOverrides()), mac?: boolean): string[] {
  return (keymap[action] ?? []).map((c) => displayCombo(c, mac));
}
/** The first key of an action for a chip, or undefined when the action has none. */
export function useActionKey(action: string | undefined): string | undefined {
  const map = useContext(KeymapContext);
  if (!action) return undefined;
  return actionKeys(action, map ?? undefined)[0];
}
