import { ScrollArea as S } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/** Scroll container with a thin overlay scrollbar that appears on hover/scroll. Give the root a height (or flex-1 min-h-0). */
export function ScrollArea({ className, children, orientation = 'vertical', ...props }: ComponentProps<typeof S.Root> & { orientation?: 'vertical' | 'horizontal' | 'both' }) {
  return (
    <S.Root data-ui="scroll" type="hover" scrollHideDelay={400} className={cn('relative overflow-hidden', className)} {...props}>
      <S.Viewport className="size-full rounded-[inherit]">{children}</S.Viewport>
      {orientation !== 'horizontal' ? <Bar orientation="vertical" /> : null}
      {orientation !== 'vertical' ? <Bar orientation="horizontal" /> : null}
      <S.Corner />
    </S.Root>
  );
}
function Bar({ orientation }: { orientation: 'vertical' | 'horizontal' }) {
  return (
    <S.Scrollbar orientation={orientation} className={cn('flex touch-none p-0.5 select-none', orientation === 'vertical' ? 'h-full w-2' : 'h-2 w-full flex-col')}>
      <S.Thumb className="relative flex-1 rounded-full bg-line-2" />
    </S.Scrollbar>
  );
}
