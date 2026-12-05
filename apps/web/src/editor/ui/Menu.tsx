import { Check, ChevronRight } from 'lucide-react';
import { ContextMenu as C, DropdownMenu as M } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn, iconSlot } from './cn.ts';
import { Kbd } from './Kbd.tsx';
import { useActionKey } from './keys.tsx';
import { ownKeys, popSurface } from './Popover.tsx';
import { usePortalContainer } from './portal.ts';

const list = cn(popSurface, 'max-h-(--radix-popper-available-height) min-w-40 overflow-y-auto p-1');
const row = cn(
  'relative flex h-(--h-ctl) cursor-default items-center gap-2 rounded-sm px-2 text-sm leading-none whitespace-nowrap text-foreground outline-none select-none',
  'data-[highlighted]:bg-selected data-[state=open]:bg-selected data-[disabled]:pointer-events-none data-[disabled]:opacity-40',
  iconSlot,
);
const danger = 'text-destructive';
const labelCls = 'px-2 py-1.5 text-xs leading-none text-fg-2';
const sepCls = '-mx-1 my-1 h-px bg-line-2';

export interface MenuItemExtras {
  /** One lucide icon before the label. Either every item of a menu has one or none has. */
  icon?: ReactNode;
  /** keymap.ts action id: shows its current key on the right. */
  action?: string;
  /** Literal key text when the key is not a registry action. */
  keys?: string;
  /** Destructive action (삭제). */
  danger?: boolean;
}
function Inner({ icon, action, keys, children }: MenuItemExtras & { children?: ReactNode }) {
  const chip = useActionKey(action) ?? keys;
  return (
    <>
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {chip ? <Kbd className="ml-4 bg-transparent px-0 text-fg-2">{chip}</Kbd> : null}
    </>
  );
}
const indicator = 'absolute left-2 inline-flex size-4 items-center justify-center [&_svg]:size-3.5 [&_svg]:stroke-2';

// ---------------------------------------------------------------------------------------------
// DropdownMenu: opened by a button (… menus, "새로 만들기", sort order).
export const DropdownMenu = M.Root;
export const DropdownMenuTrigger = M.Trigger;
export const DropdownMenuGroup = M.Group;
export const DropdownMenuRadioGroup = M.RadioGroup;
export const DropdownMenuSub = M.Sub;
export function DropdownMenuContent({ className, align = 'start', sideOffset = 4, ...props }: ComponentProps<typeof M.Content>) {
  const container = usePortalContainer();
  return (
    <M.Portal container={container}>
      <M.Content data-ui="menu" onKeyDownCapture={ownKeys} align={align} sideOffset={sideOffset} collisionPadding={8} className={cn(list, className)} {...props} />
    </M.Portal>
  );
}
export function DropdownMenuItem({ className, icon, action, keys, danger: d, children, ...props }: ComponentProps<typeof M.Item> & MenuItemExtras) {
  return <M.Item data-ui="menu-item" className={cn(row, d && danger, className)} {...props}><Inner icon={icon} action={action} keys={keys}>{children}</Inner></M.Item>;
}
export function DropdownMenuCheckboxItem({ className, action, keys, children, ...props }: ComponentProps<typeof M.CheckboxItem> & Pick<MenuItemExtras, 'action' | 'keys'>) {
  return (
    <M.CheckboxItem data-ui="menu-item" className={cn(row, 'pl-8', className)} {...props}>
      <M.ItemIndicator className={indicator}><Check aria-hidden="true" /></M.ItemIndicator>
      <Inner action={action} keys={keys}>{children}</Inner>
    </M.CheckboxItem>
  );
}
export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof M.RadioItem>) {
  return (
    <M.RadioItem data-ui="menu-item" className={cn(row, 'pl-8', className)} {...props}>
      <M.ItemIndicator className={indicator}><Check aria-hidden="true" /></M.ItemIndicator>
      <Inner>{children}</Inner>
    </M.RadioItem>
  );
}
export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof M.Label>) {
  return <M.Label data-ui="menu-label" className={cn(labelCls, className)} {...props} />;
}
export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof M.Separator>) {
  return <M.Separator data-ui="menu-sep" className={cn(sepCls, className)} {...props} />;
}
export function DropdownMenuSubTrigger({ className, icon, children, ...props }: ComponentProps<typeof M.SubTrigger> & Pick<MenuItemExtras, 'icon'>) {
  return <M.SubTrigger data-ui="menu-item" className={cn(row, className)} {...props}><Inner icon={icon}>{children}</Inner><ChevronRight aria-hidden="true" className="text-fg-2" /></M.SubTrigger>;
}
export function DropdownMenuSubContent({ className, ...props }: ComponentProps<typeof M.SubContent>) {
  const container = usePortalContainer();
  return <M.Portal container={container}><M.SubContent data-ui="menu" onKeyDownCapture={ownKeys} sideOffset={2} collisionPadding={8} className={cn(list, className)} {...props} /></M.Portal>;
}

// ---------------------------------------------------------------------------------------------
// ContextMenu: opened by right-click / long-press on its trigger area (clips, media items, markers).
export const ContextMenu = C.Root;
export const ContextMenuTrigger = C.Trigger;
export const ContextMenuGroup = C.Group;
export const ContextMenuRadioGroup = C.RadioGroup;
export const ContextMenuSub = C.Sub;
export function ContextMenuContent({ className, ...props }: ComponentProps<typeof C.Content>) {
  const container = usePortalContainer();
  return (
    <C.Portal container={container}>
      <C.Content data-ui="menu" onKeyDownCapture={ownKeys} collisionPadding={8} className={cn(list, className)} {...props} />
    </C.Portal>
  );
}
export function ContextMenuItem({ className, icon, action, keys, danger: d, children, ...props }: ComponentProps<typeof C.Item> & MenuItemExtras) {
  return <C.Item data-ui="menu-item" className={cn(row, d && danger, className)} {...props}><Inner icon={icon} action={action} keys={keys}>{children}</Inner></C.Item>;
}
export function ContextMenuCheckboxItem({ className, action, keys, children, ...props }: ComponentProps<typeof C.CheckboxItem> & Pick<MenuItemExtras, 'action' | 'keys'>) {
  return (
    <C.CheckboxItem data-ui="menu-item" className={cn(row, 'pl-8', className)} {...props}>
      <C.ItemIndicator className={indicator}><Check aria-hidden="true" /></C.ItemIndicator>
      <Inner action={action} keys={keys}>{children}</Inner>
    </C.CheckboxItem>
  );
}
export function ContextMenuRadioItem({ className, children, ...props }: ComponentProps<typeof C.RadioItem>) {
  return (
    <C.RadioItem data-ui="menu-item" className={cn(row, 'pl-8', className)} {...props}>
      <C.ItemIndicator className={indicator}><Check aria-hidden="true" /></C.ItemIndicator>
      <Inner>{children}</Inner>
    </C.RadioItem>
  );
}
export function ContextMenuLabel({ className, ...props }: ComponentProps<typeof C.Label>) {
  return <C.Label data-ui="menu-label" className={cn(labelCls, className)} {...props} />;
}
export function ContextMenuSeparator({ className, ...props }: ComponentProps<typeof C.Separator>) {
  return <C.Separator data-ui="menu-sep" className={cn(sepCls, className)} {...props} />;
}
export function ContextMenuSubTrigger({ className, icon, children, ...props }: ComponentProps<typeof C.SubTrigger> & Pick<MenuItemExtras, 'icon'>) {
  return <C.SubTrigger data-ui="menu-item" className={cn(row, className)} {...props}><Inner icon={icon}>{children}</Inner><ChevronRight aria-hidden="true" className="text-fg-2" /></C.SubTrigger>;
}
export function ContextMenuSubContent({ className, ...props }: ComponentProps<typeof C.SubContent>) {
  const container = usePortalContainer();
  return <C.Portal container={container}><C.SubContent data-ui="menu" onKeyDownCapture={ownKeys} sideOffset={2} collisionPadding={8} className={cn(list, className)} {...props} /></C.Portal>;
}
