import type { ComponentProps, ReactNode } from 'react';
import { cn } from './cn.ts';

const field = 'w-full min-w-0 rounded-md border border-line bg-field px-2 text-sm text-foreground placeholder:text-fg-3 transition-colors outline-none hover:border-line-2 focus-visible:border-ring disabled:cursor-default disabled:opacity-40 aria-invalid:border-destructive';

/** Single-line field, 26px. Name it with `aria-label` or wrap it in <Field label>. Placeholder is one or two words, never a sentence. */
export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return <input data-ui="input" type={type} className={cn(field, 'h-(--h-ctl)', className)} {...props} />;
}
/** Multi-line field. `rows` sets the height; it does not grow by itself. */
export function Textarea({ className, rows = 3, ...props }: ComponentProps<'textarea'>) {
  return <textarea data-ui="textarea" rows={rows} className={cn(field, 'block resize-none py-1.5 leading-[1.4]', className)} {...props} />;
}
/** Label above a control: 11px, secondary text, 4px gap. `hint` is a trailing value or unit on the label line (e.g. "−6.5 dB"), not help text. */
export function Field({ label, hint, className, children, ...props }: Omit<ComponentProps<'label'>, 'children'> & { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label data-ui="field" className={cn('flex min-w-0 flex-col gap-1 text-xs text-fg-2', className)} {...props}>
      <span className="flex items-center justify-between gap-2 leading-none">
        <span>{label}</span>
        {hint != null ? <span className="text-fg-2">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}
