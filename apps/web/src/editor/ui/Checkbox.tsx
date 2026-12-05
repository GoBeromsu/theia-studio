import { Check, Minus } from 'lucide-react';
import { Checkbox as C } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn, focusRing } from './cn.ts';

/** Checkbox, 14px. Use for consent and multi-select; a setting that applies at once is a Switch. */
export function Checkbox({ className, ...props }: ComponentProps<typeof C.Root>) {
  return (
    <C.Root
      data-ui="checkbox"
      className={cn(
        'inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-sm border border-line-2 bg-field text-primary-foreground transition-colors',
        'data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary disabled:cursor-default disabled:opacity-40',
        focusRing,
        className,
      )}
      {...props}
    >
      <C.Indicator className="flex items-center justify-center [&_svg]:size-3 [&_svg]:icon-weight-check">
        {props.checked === 'indeterminate' ? <Minus aria-hidden="true" /> : <Check aria-hidden="true" />}
      </C.Indicator>
    </C.Root>
  );
}
