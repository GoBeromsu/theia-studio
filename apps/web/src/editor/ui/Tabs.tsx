import { Tabs as T } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/** Panel tabs: a 30px row of text tabs, the active one marked by brighter text and a 1.5px underline. */
export const Tabs = T.Root;
export function TabsList({ className, ...props }: ComponentProps<typeof T.List>) {
  return <T.List data-ui="tabs" className={cn('flex h-(--h-head) shrink-0 items-stretch gap-3 border-b border-line px-2.5', className)} {...props} />;
}
export function TabsTrigger({ className, ...props }: ComponentProps<typeof T.Trigger>) {
  return (
    <T.Trigger
      data-ui="tab"
      className={cn(
        '-mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-[1.5px] border-transparent text-sm leading-none font-medium whitespace-nowrap text-fg-2 transition-colors outline-none select-none',
        'hover:text-foreground focus-visible:text-foreground focus-visible:border-ring data-[state=active]:border-primary data-[state=active]:text-foreground disabled:cursor-default disabled:opacity-40',
        '[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:stroke-[1.75]',
        className,
      )}
      {...props}
    />
  );
}
export function TabsContent({ className, ...props }: ComponentProps<typeof T.Content>) {
  return <T.Content data-ui="tab-panel" className={cn('min-h-0 flex-1 outline-none', className)} {...props} />;
}
