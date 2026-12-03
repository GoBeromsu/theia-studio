import { Tooltip as T } from 'radix-ui';
import { createContext, useContext, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { cn } from './cn.ts';
import { Kbd } from './Kbd.tsx';
import { useActionKey } from './keys.tsx';
import { usePortalContainer } from './portal.ts';

export const TIP_DELAY_MS = 300;
/** After one tip has shown, the next one within this window opens at once (moving along a toolbar). */
export const TIP_SKIP_MS = 400;

// Tooltips are a pointer/keyboard aid. A finger has no hover, and a tap would leave the tip stuck over the control.
let lastPointer = '';
// A tip opens on focus only when the user walked there with the keyboard. Focus moved by code (a dialog opening, focus
// returning to the opener) must not pop a tip.
let lastNavKey = -1e9;
const NAV_KEYS = new Set(['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
// Any key press hides the open tip first, synchronously and before Radix sees the key. Otherwise the tip (the top
// dismissable layer) would swallow Esc, and the dialog under it, or the editor's own Esc, would need a second press.
const closers = new Set<() => void>();
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; }, { capture: true, passive: true });
  window.addEventListener('keydown', (e) => {
    if (NAV_KEYS.has(e.key)) lastNavKey = performance.now();
    if (closers.size) flushSync(() => { for (const close of [...closers]) close(); });
  }, { capture: true });
}
const walkedHere = (): boolean => performance.now() - lastNavKey < 250;
const coarseOnly = (): boolean => typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
export const onTouch = (): boolean => lastPointer === 'touch' || coarseOnly();
/** Test hook: forget the last pointer type. */
export const resetPointer = (): void => { lastPointer = ''; };

const Provided = createContext(false);
/** One per editor root (UIProvider mounts it): tips under the same provider share the "already showing" state, so moving
 * from one control to the next opens the next tip at once. A Tip with no provider above it still works, on its own timer. */
export function TooltipProvider({ children, delay = TIP_DELAY_MS }: { children: ReactNode; delay?: number }) {
  return (
    <T.Provider delayDuration={delay} skipDelayDuration={TIP_SKIP_MS} disableHoverableContent>
      <Provided.Provider value={true}>{children}</Provided.Provider>
    </T.Provider>
  );
}

export interface TipProps {
  /** Short phrase: a noun or verb, at most a few words, no full stop. */
  label: string;
  /** keymap.ts action id; the chip shows its current first key and follows rebinding. */
  action?: string;
  /** Literal chip text for a key that is not in the registry (e.g. "Esc", "더블 클릭"). `action` wins when both are given. */
  keys?: string;
  side?: ComponentProps<typeof T.Content>['side'];
  align?: ComponentProps<typeof T.Content>['align'];
  /** Set to hide the tip (e.g. while the control's own menu is open). */
  disabled?: boolean;
  /** The one element the tip describes. It must take a ref and spread props (any kit control or DOM element). */
  children: ReactNode;
}
/** Tooltip: label + optional shortcut chip. 300 ms delay, 11px, never on touch. */
export function Tip(props: TipProps) {
  return useContext(Provided) ? <TipInner {...props} /> : <TooltipProvider><TipInner {...props} /></TooltipProvider>;
}
function TipInner({ label, action, keys, side = 'bottom', align = 'center', disabled, children }: TipProps) {
  const [open, setOpen] = useState(false);
  const container = usePortalContainer();
  const chip = useActionKey(action) ?? keys;
  useEffect(() => {
    if (!open) return;
    const close = (): void => setOpen(false);
    closers.add(close);
    return () => { closers.delete(close); };
  }, [open]);
  if (import.meta.env?.DEV && (label.length > 28 || /[.。]$/.test(label))) console.warn(`[ui] Tip label should be a short phrase, not a sentence: "${label}"`);
  return (
    <T.Root open={open && !disabled} onOpenChange={(next) => setOpen(next && !onTouch())}>
      <T.Trigger asChild onFocus={(e) => { if (!walkedHere()) e.preventDefault(); }}>{children}</T.Trigger>
      <T.Portal container={container}>
        <T.Content
          data-ui="tip"
          aria-label={chip ? `${label} (${chip})` : label}
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={6}
          className={cn(
            'pointer-events-none z-50 flex h-6 items-center gap-1.5 rounded-md border border-line-2 bg-raise px-2 text-xs leading-none whitespace-nowrap text-fg select-none',
            'motion-safe:data-[state=delayed-open]:animate-in',
          )}
        >
          <span>{label}</span>
          {chip ? <Kbd data-testid="tip-keys">{chip}</Kbd> : null}
        </T.Content>
      </T.Portal>
    </T.Root>
  );
}
