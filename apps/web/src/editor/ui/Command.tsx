import { Command as K } from 'cmdk';
import { Search } from 'lucide-react';
import { Dialog as D } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn, iconSlot } from './cn.ts';
import { Kbd } from './Kbd.tsx';
import { useActionKey } from './keys.tsx';
import { usePortalContainer } from './portal.ts';

/** Command list (cmdk): a search field over a keyboard-driven list. Pass `shouldFilter={false}` to keep your own ranking (keymap.searchActions). */
export function Command({ className, ...props }: ComponentProps<typeof K>) {
  return <K data-ui="command" className={cn('flex min-h-0 flex-col overflow-hidden text-sm text-foreground', className)} {...props} />;
}
export function CommandInput({ className, ...props }: ComponentProps<typeof K.Input>) {
  return (
    <div data-ui="command-search" className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-fg-2 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:icon-weight-control">
      <Search aria-hidden="true" />
      <K.Input data-ui="command-input" className={cn('h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-fg-3', className)} {...props} />
    </div>
  );
}
export function CommandList({ className, ...props }: ComponentProps<typeof K.List>) {
  return <K.List data-ui="command-list" className={cn('max-h-80 overflow-y-auto p-1 outline-none', className)} {...props} />;
}
export function CommandEmpty({ className, ...props }: ComponentProps<typeof K.Empty>) {
  return <K.Empty data-ui="command-empty" className={cn('px-2 py-4 text-center text-sm text-fg-2', className)} {...props} />;
}
export function CommandGroup({ className, ...props }: ComponentProps<typeof K.Group>) {
  return <K.Group data-ui="command-group" className={cn('[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:leading-none [&_[cmdk-group-heading]]:text-fg-2', className)} {...props} />;
}
export function CommandSeparator({ className, ...props }: ComponentProps<typeof K.Separator>) {
  return <K.Separator data-ui="command-sep" className={cn('-mx-1 my-1 h-px bg-line', className)} {...props} />;
}
export function CommandItem({ className, icon, action, keys, children, ...props }: ComponentProps<typeof K.Item> & { icon?: ReactNode; action?: string; keys?: string }) {
  const chip = useActionKey(action) ?? keys;
  return (
    <K.Item
      data-ui="command-item"
      className={cn(
        'flex h-(--h-ctl) cursor-default items-center gap-2 rounded-sm px-2 text-sm leading-none whitespace-nowrap text-foreground outline-none select-none',
        'data-[selected=true]:bg-selected data-[selected=true]:text-selected-fg data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-40',
        iconSlot,
        className,
      )}
      {...props}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {chip ? <Kbd className="bg-transparent px-0">{chip}</Kbd> : null}
    </K.Item>
  );
}
/** The palette: a Command in a modal near the top of the window. `label` names it for assistive tech; it is not shown. */
export function CommandDialog({ open, onOpenChange, label, onDismissFocus, className, children, ...props }: ComponentProps<typeof K> & { open: boolean; onOpenChange: (open: boolean) => void; label: string; onDismissFocus?: ComponentProps<typeof D.Content>['onCloseAutoFocus'] }) {
  const container = usePortalContainer();
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal container={container}>
        <D.Overlay data-ui="dialog-overlay" className="fixed inset-0 z-40 bg-gap/60 motion-safe:animate-in" />
        <D.Content
          data-ui="command-dialog"
          onCloseAutoFocus={onDismissFocus}
          aria-modal="true"
          aria-describedby={undefined}
          className={cn('fixed top-[18vh] left-1/2 z-50 flex max-h-[60vh] w-130 max-w-[calc(100vw-24px)] -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-line-2 bg-panel shadow-overlay outline-none motion-safe:animate-in', className)}
        >
          <D.Title className="sr-only">{label}</D.Title>
          <Command label={label} {...props}>{children}</Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
