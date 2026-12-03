import type { ReactNode } from 'react';
import type { Keymap } from '../keymap.ts';
import { KeymapProvider } from './keys.tsx';
import { Toaster } from './Toast.tsx';
import { TooltipProvider } from './Tooltip.tsx';

/** Mount once, directly inside the editor root (`.ed-app`): shared tooltip timing, the live keymap for shortcut chips, and the toast viewport. */
export function UIProvider({ keymap, children }: { keymap?: Keymap; children: ReactNode }) {
  const tree = (
    <TooltipProvider>
      <Toaster>{children}</Toaster>
    </TooltipProvider>
  );
  return keymap ? <KeymapProvider keymap={keymap}>{tree}</KeymapProvider> : tree;
}
