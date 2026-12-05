import { Check, ChevronDown } from 'lucide-react';
import { Select as S } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn, focusRing, iconSlot } from './cn.ts';
import { ownKeys, popSurface } from './Popover.tsx';
import { usePortalContainer } from './portal.ts';

export interface SelectOption<V extends string = string> {
  /** Never the empty string (Radix reserves it for "no value"): use a word such as "off". */
  value: V;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
}
export interface SelectProps<V extends string = string> extends Omit<ComponentProps<typeof S.Root>, 'value' | 'defaultValue' | 'onValueChange' | 'children'> {
  value: V | undefined;
  onValueChange: (value: V) => void;
  options: readonly SelectOption<V>[];
  'aria-label'?: string;
  /** One or two words shown when value is undefined. */
  placeholder?: string;
  /** Classes for the trigger (width). The list is at least as wide as the trigger. */
  className?: string;
  id?: string;
  'data-testid'?: string;
}
/** Pick one of a list, 26px. For 2-5 short options that should all stay visible use Segmented. */
export function Select<V extends string = string>({ value, onValueChange, options, placeholder, className, id, 'aria-label': label, 'data-testid': testId, ...props }: SelectProps<V>) {
  const container = usePortalContainer();
  return (
    <S.Root value={value} onValueChange={(v) => onValueChange(v as V)} {...props}>
      <S.Trigger
        data-ui="select"
        id={id}
        aria-label={label}
        data-testid={testId}
        className={cn(
          'inline-flex h-(--h-ctl) min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-md border border-line bg-field pr-1.5 pl-2 text-sm leading-none whitespace-nowrap text-foreground transition-colors select-none',
          'hover:border-line-2 data-[state=open]:border-line-2 data-[placeholder]:text-fg-3 disabled:cursor-default disabled:opacity-40 [&>span]:truncate',
          focusRing,
          iconSlot,
          className,
        )}
      >
        <S.Value placeholder={placeholder} />
        <S.Icon asChild><ChevronDown aria-hidden="true" className="text-fg-2" /></S.Icon>
      </S.Trigger>
      <S.Portal container={container}>
        <S.Content data-ui="select-list" onKeyDownCapture={ownKeys} position="popper" sideOffset={4} collisionPadding={8} className={cn(popSurface, 'max-h-(--radix-select-content-available-height) min-w-(--radix-select-trigger-width) overflow-hidden')}>
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item
                key={o.value}
                data-ui="select-item"
                value={o.value}
                disabled={o.disabled}
                className={cn(
                  'relative flex h-(--h-ctl) cursor-default items-center gap-2 rounded-sm pr-7 pl-2 text-sm leading-none whitespace-nowrap text-foreground outline-none select-none',
                  'data-[highlighted]:bg-selected data-[highlighted]:text-selected-fg data-[disabled]:pointer-events-none data-[disabled]:opacity-40',
                  iconSlot,
                )}
              >
                {o.icon}
                <S.ItemText>{o.label}</S.ItemText>
                <S.ItemIndicator className="absolute right-2 inline-flex items-center [&_svg]:size-3.5 [&_svg]:stroke-2"><Check aria-hidden="true" /></S.ItemIndicator>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
