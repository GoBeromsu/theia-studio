import { useId, type ComponentProps, type ReactNode } from 'react';
import { cn, TabsList, TabsTrigger } from './ui/index.ts';

/* Settings follow the usual SaaS dashboard pattern (Linear, Vercel, GitHub): a grouped section list on the left,
 * one page per section on the right with a title and a one-line purpose, and settings grouped into bordered cards
 * whose rows put the label and its explanation on the left and the control on the right. */

/** Left section list. Inside Radix Tabs it is the tab list; on a narrow screen it becomes a scrolling row. */
export function SettingsNav({ className, ...props }: ComponentProps<typeof TabsList>) {
  return <TabsList data-ui="settings-nav"
    className={cn('min-w-0 shrink-0 overflow-x-auto px-2 md:h-auto md:w-52 md:flex-col md:items-stretch md:gap-px md:overflow-y-auto md:border-r md:border-b-0 md:border-line md:px-2 md:py-3', className)}
    {...props} />;
}

/** A named group of sections in the left list (Linear's “Account”, “Workspace”). Hidden on a narrow screen. */
export function SettingsNavGroup({ label }: { label: string }) {
  return <div aria-hidden="true" data-ui="settings-nav-group" className="hidden px-2 pt-3 pb-1 text-xs font-medium text-fg-3 first:pt-0 md:block">{label}</div>;
}

export function SettingsNavItem({ icon, className, children, ...props }: ComponentProps<typeof TabsTrigger> & { icon?: ReactNode }) {
  return <TabsTrigger data-ui="settings-nav-item" className={cn('shrink-0 md:w-full md:justify-start md:font-normal md:data-[state=active]:font-medium', className)} {...props}>
    {icon}{children}
  </TabsTrigger>;
}

/** One settings page: title, purpose, then sections. The page scrolls; the left list stays put. */
export function SettingsPage({ title, description, level = 2, actions, className, children, ...props }: Omit<ComponentProps<'div'>, 'title'> & {
  title: string; description?: ReactNode; level?: 1 | 2; actions?: ReactNode;
}) {
  const Heading = level === 1 ? 'h1' : 'h2';
  return <div data-ui="settings-page" className={cn('mx-auto flex w-full max-w-160 flex-col gap-6 px-4 py-5 md:px-8 md:py-7', className)} {...props}>
    <header data-ui="settings-page-head" className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4">
      <div className="min-w-0 flex-1">
        <Heading data-ui="settings-page-title" className="text-page font-semibold text-foreground">{title}</Heading>
        {description && <p data-ui="settings-page-description" className="mt-1 text-sm text-fg-2">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </header>
    {children}
  </div>;
}

/** A titled card of related settings. Rows inside are split by hairlines. */
export function SettingsSection({ title, description, flush = false, className, children, ...props }: Omit<ComponentProps<'section'>, 'title'> & {
  title?: string; description?: ReactNode; flush?: boolean;
}) {
  const id = useId();
  return <section data-ui="settings-section" aria-labelledby={title ? id : undefined} className={cn('flex min-w-0 flex-col gap-2', className)} {...props}>
    {(title || description) && <div>
      {title && <h3 id={id} data-ui="settings-section-title" className="text-sm font-medium text-foreground">{title}</h3>}
      {description && <p className="mt-0.5 text-xs text-fg-2">{description}</p>}
    </div>}
    <div data-ui="settings-card" className={cn('min-w-0 rounded-lg border border-line', flush ? '' : 'divide-y divide-line')}>{children}</div>
  </section>;
}

/** Label and explanation on the left, the control on the right. Wraps under the label on a narrow screen. */
export function SettingsRow({ label, description, control, className, children, ...props }: Omit<ComponentProps<'div'>, 'title'> & {
  label: ReactNode; description?: ReactNode; control?: ReactNode;
}) {
  return <div data-ui="settings-row" className={cn('flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3', className)} {...props}>
    <div className="min-w-0 flex-1 basis-48">
      <div className="text-sm font-medium text-foreground">{label}</div>
      {description && <p className="mt-0.5 text-xs text-fg-2">{description}</p>}
    </div>
    {control && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">{control}</div>}
    {children}
  </div>;
}
