import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/** Shortcut chip. Text comes from keymap.displayCombo (via `Tip action`), never typed by hand for a registry action. */
export function Kbd({ className, ...props }: ComponentProps<'kbd'>) {
  return (
    <kbd
      data-ui="kbd"
      className={cn('inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-raise-2 px-1 text-xs leading-none font-medium text-fg-2', className)}
      {...props}
    />
  );
}
