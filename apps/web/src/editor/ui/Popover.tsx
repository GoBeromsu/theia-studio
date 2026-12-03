import { Popover as P } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';
import { usePortalContainer } from './portal.ts';

/** Floating panel anchored to its trigger: quick overrides, pickers, galleries. Closes on outside click and Esc. */
export const Popover = P.Root;
export const PopoverTrigger = P.Trigger;
export const PopoverAnchor = P.Anchor;
export const PopoverClose = P.Close;

/** Keys pressed inside a floating layer belong to it: they must not reach the editor's window-level shortcuts (a letter typed in a menu is type-ahead, not "add marker"). */
export const ownKeys = (e: { stopPropagation: () => void }): void => e.stopPropagation();

/** Surface shared by popovers, menus, select lists and the command list: raised tone + control border, no shadow. */
export const popSurface = 'z-50 rounded-md border border-line-2 bg-popover text-sm text-popover-foreground outline-none motion-safe:animate-in';

export function PopoverContent({ className, align = 'start', sideOffset = 6, onKeyDown, ...props }: ComponentProps<typeof P.Content>) {
  const container = usePortalContainer();
  return (
    <P.Portal container={container}>
      <P.Content data-ui="popover" onKeyDown={(e) => { onKeyDown?.(e); ownKeys(e); }} align={align} sideOffset={sideOffset} collisionPadding={8} className={cn(popSurface, 'w-64 p-2.5', className)} {...props} />
    </P.Portal>
  );
}
