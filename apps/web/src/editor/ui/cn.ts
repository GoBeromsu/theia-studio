import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import '../tailwind.css';

/** Class names with Tailwind conflicts resolved: the last one wins, so a caller's className can override a kit default. */
export const cn = (...inputs: ClassValue[]): string => twMerge(clsx(inputs));

/** lucide-react props for an icon outside a kit control. Inside Button / IconButton / menu items the size and stroke are set for you. */
export const ICON = { size: 16, strokeWidth: 1.75, 'aria-hidden': true } as const;

/** Keyboard focus is a ring, not the selection fill or the playhead colour. */
export const focusRing = 'outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-1';
/** Icons inside a control: 16px, stroke 1.75, never shrink. */
export const iconSlot = '[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:icon-weight-control';
