import { useMemo, useState } from 'react';
import { searchActions, type KeyAction, type Keymap } from './keymap.ts';
import { CommandDialog, CommandEmpty, CommandInput, CommandItem, CommandList } from './ui/index.ts';

export type PaletteItem = KeyAction & { disabled?: boolean };
/** Fuzzy list of every registry action with its key. Enter runs, ↑/↓ move, Esc closes. */
export function CommandPalette({ items, onRun, onClose }: {
  items: readonly PaletteItem[];
  /** Unused: key chips read the live keymap from UIProvider. Kept so callers stay valid. */
  keymap?: Keymap;
  onRun: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const found = useMemo(() => searchActions(items, query), [items, query]);
  return (
    <CommandDialog open onOpenChange={(o) => { if (!o) onClose(); }} label="명령 팔레트" shouldFilter={false} loop data-testid="command-palette">
      <CommandInput data-testid="palette-input" aria-label="명령 검색" placeholder="명령 검색" value={query} onValueChange={setQuery} />
      <CommandList aria-label="명령">
        <CommandEmpty>일치하는 명령 없음</CommandEmpty>
        {found.map((item) => (
          <CommandItem key={item.id} value={item.id} action={item.id} disabled={item.disabled} data-testid={`palette-${item.id}`}
            onSelect={() => { onClose(); onRun(item.id); }}>
            {item.title}<span className="ml-2 text-xs text-fg-3">{item.group}</span>
          </CommandItem>
        ))}
      </CommandList>
    </CommandDialog>
  );
}
