import { Separator as S } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/** 1px hairline. Vertical inside toolbars (between groups), horizontal between panel sections. */
export function Separator({ className, orientation = 'horizontal', decorative = true, ...props }: ComponentProps<typeof S.Root>) {
  return (
    <S.Root
      data-ui="separator"
      orientation={orientation}
      decorative={decorative}
      className={cn('shrink-0 bg-line', orientation === 'horizontal' ? 'h-px w-full' : 'mx-1 h-4 w-px self-center', className)}
      {...props}
    />
  );
}
