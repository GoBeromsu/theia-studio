import { Tabs as T } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn, focusRing, iconSlot } from './cn.ts';

/** Panel tabs: one compact rail, a neutral inset for the active view and an independent keyboard ring. */
export const Tabs = T.Root;
export function TabsList({ className, ...props }: ComponentProps<typeof T.List>) {
  return <T.List data-ui="tabs" className={cn('flex h-(--h-head) shrink-0 items-center gap-0.5 border-b border-border px-1', className)} {...props} />;
}
export function TabsTrigger({ className, ...props }: ComponentProps<typeof T.Trigger>) {
  return (
    <T.Trigger
      data-ui="tab"
      className={cn(
        'inline-flex h-(--h-ctl) cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm leading-none font-medium whitespace-nowrap text-fg-2 transition-colors select-none',
        'hover:bg-hover hover:text-foreground data-[state=active]:bg-selected data-[state=active]:font-semibold data-[state=active]:text-selected-fg forced-colors:data-[state=active]:underline disabled:cursor-default disabled:opacity-40',
        focusRing,
        iconSlot,
        className,
      )}
      {...props}
    />
  );
}
export function TabsContent({ className, ...props }: ComponentProps<typeof T.Content>) {
  return <T.Content data-ui="tab-panel" className={cn('min-h-0 flex-1 outline-none', className)} {...props} />;
}
