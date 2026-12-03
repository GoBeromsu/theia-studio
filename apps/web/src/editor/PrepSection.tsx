import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

export const prepKey = (id: string) => `theia:prep:${id}`;
const readOpen = (id: string, fallback: boolean) => { try { const v = localStorage.getItem(prepKey(id)); return v === null ? fallback : v === '1'; } catch { return fallback; } };

/** Left-panel section: short header; collapsible ones remember their state per browser. */
export function PrepSection({ id, title, collapsible = true, defaultOpen = true, fill, children }: { id: string; title: string; collapsible?: boolean; defaultOpen?: boolean; fill?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(() => !collapsible || readOpen(id, defaultOpen));
  const toggle = () => { const next = !open; setOpen(next); try { localStorage.setItem(prepKey(id), next ? '1' : '0'); } catch { /* private mode */ } };
  return <section className="th-prep" data-testid={`prep-${id}`} data-open={open || undefined} data-fill={fill || undefined}>
    {collapsible
      ? <button type="button" className="th-prep-head" aria-expanded={open} aria-controls={`prep-body-${id}`} onClick={toggle}><ChevronDown size={12} strokeWidth={1.75} aria-hidden="true" /><span>{title}</span></button>
      : <h3 className="th-prep-head"><span>{title}</span></h3>}
    <div id={`prep-body-${id}`} className="th-prep-body" hidden={!open}>{children}</div>
  </section>;
}
