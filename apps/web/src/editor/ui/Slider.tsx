import { Slider as S } from 'radix-ui';
import { useRef, type ComponentProps } from 'react';
import { cn, focusRing } from './cn.ts';

export interface SliderProps extends Omit<ComponentProps<typeof S.Root>, 'value' | 'defaultValue' | 'onValueChange' | 'onValueCommit' | 'children'> {
  value: number;
  /** Every step while dragging or pressing keys: update the preview here. */
  onValueChange?: (value: number) => void;
  /** Once, on pointer release or after a key step: write the edit (one undo step) here. */
  onValueCommit?: (value: number) => void;
  /** Double-click the thumb or track: back to the default (pass the default; it is committed). */
  resetTo?: number;
  'aria-label': string;
}
/** Single-thumb slider. Keyboard: arrows = step, Shift+arrows / PageUp/Down = 10 steps, Home/End. */
export function Slider({ className, value, onValueChange, onValueCommit, resetTo, 'aria-label': label, ...props }: SliderProps) {
  // Radix reports a key step as commit-then-change. Callers get one order for every input: change, then commit.
  const told = useRef<number | undefined>(undefined);
  return (
    <S.Root
      data-ui="slider"
      value={[value]}
      onValueChange={(v) => {
        const next = v[0]!;
        if (told.current === next) { told.current = undefined; return; }
        told.current = undefined;
        onValueChange?.(next);
      }}
      onValueCommit={(v) => {
        const next = v[0]!;
        told.current = undefined;
        if (next !== value) { told.current = next; onValueChange?.(next); }
        onValueCommit?.(next);
      }}
      onDoubleClick={resetTo === undefined ? undefined : () => { onValueChange?.(resetTo); onValueCommit?.(resetTo); }}
      className={cn('relative flex h-3.5 w-full cursor-pointer touch-none items-center select-none data-[disabled]:cursor-default data-[disabled]:opacity-40', className)}
      {...props}
    >
      <S.Track className="relative h-0.5 grow rounded-full bg-raise-2">
        <S.Range className="absolute h-full rounded-full bg-fg-2" />
      </S.Track>
      <S.Thumb aria-label={label} className={cn('block size-2.5 rounded-full bg-primary', focusRing)} />
    </S.Root>
  );
}
