import { Switch as S } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn, focusRing } from './cn.ts';

/** On/off setting that applies at once. Name it with `aria-label` or a <label htmlFor>. */
export function Switch({ className, ...props }: ComponentProps<typeof S.Root>) {
  return (
    <S.Root
      data-ui="switch"
      className={cn(
        'inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full bg-raise-2 p-0.5 transition-colors data-[state=checked]:bg-primary disabled:cursor-default disabled:opacity-40',
        focusRing,
        className,
      )}
      {...props}
    >
      <S.Thumb className="block size-3 rounded-full bg-fg-2 transition-transform data-[state=checked]:translate-x-3 data-[state=checked]:bg-primary-foreground" />
    </S.Root>
  );
}
