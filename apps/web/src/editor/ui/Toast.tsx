import { X } from 'lucide-react';
import { Toast as T } from 'radix-ui';
import { useSyncExternalStore, type ReactNode } from 'react';
import { cn } from './cn.ts';

export interface ToastItem {
  id: number;
  /** One short line. */
  message: string;
  tone?: 'info' | 'error';
  /** One optional action, e.g. { label: '실행 취소', run }. */
  action?: { label: string; run: () => void };
  /** ms on screen; default 4000 (errors 7000). */
  duration?: number;
}
let items: readonly ToastItem[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = (next: readonly ToastItem[]): void => { items = next; for (const l of listeners) l(); };
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => listeners.delete(l); };

/** Show a toast from anywhere. At most three stay on screen; the same message is not stacked twice. Returns its id. */
export function toast(message: string, opts: Omit<ToastItem, 'id' | 'message'> = {}): number {
  const same = items.find((t) => t.message === message);
  if (same) return same.id;
  const id = ++seq;
  emit([...items, { id, message, ...opts }].slice(-3));
  return id;
}
toast.error = (message: string, opts: Omit<ToastItem, 'id' | 'message' | 'tone'> = {}): number => toast(message, { ...opts, tone: 'error' });
export const dismissToast = (id?: number): void => emit(id === undefined ? [] : items.filter((t) => t.id !== id));

/** Mount once per editor root (UIProvider does). Bottom centre, above the status line. */
export function Toaster({ children }: { children?: ReactNode }) {
  const list = useSyncExternalStore(subscribe, () => items, () => items);
  return (
    <T.Provider label="알림" swipeDirection="down" duration={4000}>
      {children}
      {list.map((t) => (
        <T.Root
          key={t.id}
          data-ui="toast"
          type={t.tone === 'error' ? 'foreground' : 'background'}
          duration={t.duration ?? (t.tone === 'error' ? 7000 : 4000)}
          onOpenChange={(open) => { if (!open) dismissToast(t.id); }}
          className={cn(
            'pointer-events-auto flex min-h-8 max-w-[420px] items-center gap-2 rounded-md border border-line-2 bg-raise py-1 pr-1 pl-3 text-sm text-foreground motion-safe:animate-in',
            t.tone === 'error' && 'text-destructive',
          )}
        >
          <T.Description data-ui="toast-text" className="min-w-0 flex-1">{t.message}</T.Description>
          {t.action ? (
            <T.Action asChild altText={t.action.label}>
              <button data-ui="toast-action" type="button" onClick={t.action.run} className="h-6 shrink-0 cursor-pointer rounded-sm bg-raise-2 px-2 text-sm leading-none font-medium text-foreground outline-none focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring">
                {t.action.label}
              </button>
            </T.Action>
          ) : null}
          <T.Close data-ui="toast-close" aria-label="닫기" className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-fg-2 outline-none hover:text-foreground focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring [&_svg]:size-3.5 [&_svg]:stroke-[1.75]">
            <X aria-hidden="true" />
          </T.Close>
        </T.Root>
      ))}
      <T.Viewport data-ui="toasts" className="pointer-events-none fixed bottom-9 left-1/2 z-[60] m-0 flex w-max max-w-[calc(100vw-24px)] -translate-x-1/2 list-none flex-col items-center gap-1.5 p-0 outline-none" />
    </T.Provider>
  );
}
