import { X } from 'lucide-react';
import { Dialog as D } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { IconButton } from './Button.tsx';
import { cn } from './cn.ts';
import { usePortalContainer } from './portal.ts';

/** Modal dialog. Esc and the close button dismiss it, focus is trapped inside and returns to the opener on close.
 * `<Dialog open onOpenChange>` controlled, or with a <DialogTrigger asChild>. */
export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

export interface DialogContentProps extends Omit<ComponentProps<typeof D.Content>, 'title'> {
  /** Dialog name: shown in the header (13px/600) and announced. Two or three words. */
  title: string;
  /** Extra controls on the header row, left of the close button. */
  headerActions?: ReactNode;
  /** Width class; the default suits a form. */
  size?: 'sm' | 'md' | 'lg';
  /** Tooltip / name of the close button. */
  closeLabel?: string;
}
const WIDTH = { sm: 'w-[360px]', md: 'w-[480px]', lg: 'w-[720px]' } as const;
/** First focus goes to `[data-autofocus]`, else the first control below the header, else the dialog itself: never to the close button. */
function focusFirst(root: HTMLElement): void {
  const pick = root.querySelector<HTMLElement>('[data-autofocus]')
    ?? [...root.querySelectorAll<HTMLElement>('input, textarea, select, button, [tabindex]:not([tabindex="-1"])')]
      .find((el) => !el.closest('[data-ui="dialog-head"]') && !(el as HTMLButtonElement).disabled && el.getAttribute('aria-hidden') !== 'true');
  (pick ?? root).focus();
}
export function DialogContent({ title, headerActions, size = 'md', closeLabel = '닫기', className, children, onOpenAutoFocus, ...props }: DialogContentProps) {
  const container = usePortalContainer();
  return (
    <D.Portal container={container}>
      <D.Overlay data-ui="dialog-overlay" className="fixed inset-0 z-40 bg-gap/60 motion-safe:animate-in" />
      <D.Content
        data-ui="dialog"
        aria-modal="true"
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => {
          onOpenAutoFocus?.(e);
          if (e.defaultPrevented) return;
          e.preventDefault();
          focusFirst(e.currentTarget as HTMLElement);
        }}
        className={cn(
          'fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-32px)] max-w-[calc(100vw-24px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-line-2 bg-panel text-sm text-foreground shadow-[var(--shadow-dialog)] outline-none motion-safe:animate-in',
          WIDTH[size],
          className,
        )}
        {...props}
      >
        <header data-ui="dialog-head" className="flex h-9 shrink-0 items-center gap-2 border-b border-line pr-1.5 pl-3.5">
          <D.Title data-ui="dialog-title" className="min-w-0 flex-1 truncate text-base leading-none font-semibold text-foreground">{title}</D.Title>
          {headerActions}
          <D.Close asChild>
            <IconButton label={closeLabel} keys="Esc"><X /></IconButton>
          </D.Close>
        </header>
        {children}
      </D.Content>
    </D.Portal>
  );
}
/** Scrolling body with the dialog padding (12px / 14px). */
export function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return <div data-ui="dialog-body" className={cn('min-h-0 flex-1 overflow-auto px-3.5 py-3', className)} {...props} />;
}
/** Section inside a dialog: an 11px name over its controls, sections split by a hairline. */
export function DialogSection({ name, className, children, ...props }: ComponentProps<'section'> & { name?: string }) {
  return (
    <section data-ui="dialog-section" className={cn('flex flex-col gap-2 border-b border-line px-3.5 py-3 last:border-b-0', className)} {...props}>
      {name ? <h3 data-ui="dialog-section-name" className="text-xs leading-none font-medium text-fg-2">{name}</h3> : null}
      {children}
    </section>
  );
}
/** Button row: secondary actions first, the primary button last (right). */
export function DialogFooter({ className, ...props }: ComponentProps<'footer'>) {
  return <footer data-ui="dialog-foot" className={cn('flex shrink-0 items-center justify-end gap-2 border-t border-line px-3.5 py-2.5', className)} {...props} />;
}
