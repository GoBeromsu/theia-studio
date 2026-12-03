import { RadioGroup as R } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn, iconSlot } from './cn.ts';
import { Tip } from './Tooltip.tsx';

export interface SegmentedOption<V extends string = string> {
  value: V;
  /** Visible text (1-2 words). With `icon` and no `label`, `name` is required. */
  label?: string;
  icon?: ReactNode;
  /** Accessible name and tooltip for an icon-only segment. */
  name?: string;
  /** keymap.ts action id for the segment's tooltip chip. */
  action?: string;
  disabled?: boolean;
}
export interface SegmentedProps<V extends string = string> extends Omit<ComponentProps<typeof R.Root>, 'value' | 'defaultValue' | 'onValueChange' | 'children'> {
  value: V;
  onValueChange: (value: V) => void;
  options: readonly SegmentedOption<V>[];
  'aria-label': string;
  /** Segments share the width equally. */
  fill?: boolean;
}
/** One-of-few choice (radiogroup): view modes, tools, agent roles. Arrow keys move and select. Up to about five segments; more is a Select. */
export function Segmented<V extends string = string>({ value, onValueChange, options, fill, className, ...props }: SegmentedProps<V>) {
  return (
    <R.Root
      data-ui="segmented"
      orientation="horizontal"
      value={value}
      onValueChange={(v) => onValueChange(v as V)}
      className={cn('inline-flex h-(--h-ctl) shrink-0 items-stretch gap-px self-start rounded-md bg-field p-0.5', fill && 'flex w-full self-stretch', className)}
      {...props}
    >
      {options.map((o) => {
        const item = (
          <R.Item
            key={o.value}
            data-ui="segment"
            value={o.value}
            disabled={o.disabled}
            aria-label={o.label ? undefined : o.name}
            className={cn(
              'inline-flex min-w-6 cursor-pointer items-center justify-center gap-1.5 rounded-sm px-2 text-sm leading-none font-medium whitespace-nowrap text-fg-2 transition-colors outline-none select-none',
              'hover:text-foreground focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring data-[state=checked]:bg-raise-2 data-[state=checked]:text-foreground disabled:cursor-default disabled:opacity-40',
              iconSlot,
              fill && 'flex-1',
              !o.label && 'px-1',
            )}
          >
            {o.icon}
            {o.label}
          </R.Item>
        );
        return o.name || o.action ? <Tip key={o.value} label={o.name ?? o.label ?? o.value} action={o.action}>{item}</Tip> : item;
      })}
    </R.Root>
  );
}
