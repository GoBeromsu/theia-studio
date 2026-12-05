import type { ComponentProps, ReactNode } from 'react';
import { cn } from './cn.ts';

/** Empty view: one icon, one short line, at most one action. No paragraph. */
export function EmptyState({ icon, title, action, className, ...props }: Omit<ComponentProps<'div'>, 'title'> & { icon?: ReactNode; title: string; action?: ReactNode }) {
  return (
    <div data-ui="empty" className={cn('flex min-h-24 flex-col items-center justify-center gap-2 p-4 text-center text-sm text-fg-2', className)} {...props}>
      {icon ? <span aria-hidden="true" className="text-fg-3 [&_svg]:size-5 [&_svg]:icon-weight-illustration">{icon}</span> : null}
      <span>{title}</span>
      {action}
    </div>
  );
}
