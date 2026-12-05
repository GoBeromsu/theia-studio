import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn, focusRing, iconSlot } from './cn.ts';
import { Tip, type TipProps } from './Tooltip.tsx';

export const buttonVariants = cva(
  cn(
    'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md text-sm leading-none font-medium whitespace-nowrap select-none',
    'transition-colors disabled:pointer-events-none disabled:cursor-default disabled:opacity-40',
    focusRing,
    iconSlot,
  ),
  {
    variants: {
      variant: {
        /** One per view: the action the screen exists for. */
        primary: 'bg-primary font-semibold text-primary-foreground hover:bg-primary-hover disabled:hover:bg-primary',
        secondary: 'bg-secondary text-foreground hover:bg-hover disabled:hover:bg-secondary aria-pressed:bg-selected aria-pressed:text-selected-fg data-[state=open]:bg-selected data-[state=open]:text-selected-fg',
        ghost: 'bg-transparent text-fg-2 hover:bg-hover hover:text-foreground disabled:hover:bg-transparent disabled:hover:text-fg-2 aria-pressed:bg-selected aria-pressed:text-selected-fg data-[state=on]:bg-selected data-[state=on]:text-selected-fg data-[state=open]:bg-selected data-[state=open]:text-selected-fg',
        danger: 'bg-secondary text-destructive hover:bg-hover disabled:hover:bg-secondary',
      },
      size: {
        sm: 'h-(--h-ctl) gap-1.5 px-2.5',
        icon: 'size-(--h-ctl) p-0',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'sm' },
  },
);
export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>;

export interface ButtonProps extends ComponentProps<'button'>, VariantProps<typeof buttonVariants> {
  /** Render the child element with the button look (a link, a Radix trigger). */
  asChild?: boolean;
}
/** Text button, 26px. A label of one or two words; an icon before the label only when it carries meaning. */
export function Button({ className, variant, size, asChild, type, ...props }: ButtonProps) {
  const Comp = asChild ? Slot.Root : 'button';
  return <Comp data-ui="button" type={asChild ? undefined : (type ?? 'button')} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

export interface IconButtonProps extends Omit<ButtonProps, 'size' | 'aria-label' | 'children'> {
  /** The control's name: tooltip text and aria-label. Short phrase. */
  label: string;
  /** keymap.ts action id for the tooltip's shortcut chip. */
  action?: string;
  /** Literal chip text when the key is not a registry action. */
  keys?: string;
  /** Toggle state; sets aria-pressed. Leave undefined for a plain action. */
  pressed?: boolean;
  tipSide?: TipProps['side'];
  /** false: no tooltip (only when a visible label sits right next to the icon). */
  tip?: boolean;
  /** One lucide icon. */
  children: ReactNode;
}
/** Icon-only control, 26px square, tooltip and aria-label built in. */
export function IconButton({ label, action, keys, pressed, tipSide, tip = true, variant = 'ghost', children, ...props }: IconButtonProps) {
  const button = (
    <Button variant={variant} size="icon" aria-label={label} aria-pressed={pressed} {...props}>
      {children}
    </Button>
  );
  if (!tip) return button;
  // A disabled button fires no pointer events, so the tip hangs on a wrapper: a greyed-out tool still says what it is and its key.
  return (
    <Tip label={label} action={action} keys={keys} side={tipSide}>
      {props.disabled ? <span data-ui="tip-anchor" className="inline-flex">{button}</span> : button}
    </Tip>
  );
}
