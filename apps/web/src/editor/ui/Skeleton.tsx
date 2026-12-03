import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/** Placeholder block while content loads. Give it the size of what will replace it. No shimmer. */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return <div data-ui="skeleton" aria-hidden="true" className={cn('rounded-sm bg-raise', className)} {...props} />;
}
