import { useMemo, useRef, useState } from 'react';
import { searchActions, type KeyAction, type Keymap } from './keymap.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import { Button, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from './ui/index.ts';

export type PaletteItem = KeyAction & { disabled?: boolean };
const groupNames = { '재생': 'Playback', '표시': 'Markers & range', '도구': 'Tools', '편집': 'Editing', '보기': 'View', '프로젝트': 'Project' };
const names: Record<string, string> = {
  'play.toggle': 'Play / pause', 'shuttle.back': 'Shuttle backward', 'shuttle.stop': 'Stop shuttle', 'shuttle.forward': 'Shuttle forward',
  'step.back': 'Previous frame', 'step.forward': 'Next frame', 'step.back10': 'Back 10 frames', 'step.forward10': 'Forward 10 frames',
  'edit.prev': 'Previous edit point', 'edit.next': 'Next edit point', 'go.start': 'Go to start', 'go.end': 'Go to end',
  'range.play': 'Play range', 'loop.toggle': 'Loop playback', 'mark.in': 'Mark In', 'mark.out': 'Mark Out', 'go.in': 'Go to In', 'go.out': 'Go to Out', 'mark.clear': 'Clear In/Out',
  'marker.add': 'Add marker', 'marker.next': 'Next marker', 'marker.prev': 'Previous marker', 'marker.rename': 'Rename marker', 'marker.delete': 'Delete marker',
  'tool.select': 'Selection tool', 'tool.blade': 'Blade tool', 'tool.ripple': 'Ripple trim tool', 'tool.slip': 'Slip tool', 'snap.toggle': 'Toggle snapping',
  'edit.split': 'Split at playhead', 'trim.start': 'Ripple trim start', 'trim.end': 'Ripple trim end', 'edit.delete': 'Delete selection', 'edit.ripple': 'Ripple delete',
  'clip.duplicate': 'Duplicate clip', 'clip.mute': 'Mute clip', 'caption.add': 'Add caption', 'edit.undo': 'Undo', 'edit.redo': 'Redo',
  'zoom.in': 'Zoom in on timeline', 'zoom.out': 'Zoom out on timeline', 'zoom.fit': 'Fit timeline', 'view.focus': 'Focus view', 'prompt.focus': 'Focus chat input',
  'app.settings': 'Settings', 'app.shortcuts': 'Keyboard shortcuts', 'app.find': 'Search project', 'app.history': 'History', 'app.import': 'Import media', 'app.export': 'Export', 'app.projects': 'Open project',
};
const groups: KeyAction['group'][] = ['프로젝트', '편집', '도구', '보기', '표시', '재생'];

/** Browse by task when the field is empty; keep the single fuzzy ranking when searching. */
export function CommandPalette({ items, onRun, onClose }: {
  items: readonly PaletteItem[]; keymap?: Keymap; onRun: (id: string) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const { t } = useTheiaLocale();
  const [opener] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const executed = useRef(false);
  const actions = useMemo(() => items.filter(item => item.id !== 'app.palette').map(item => ({ ...item, section: item.group, group: t(item.group, groupNames[item.group]), title: t(item.title, names[item.id] ?? item.title) })), [items, t]);
  const found = useMemo(() => searchActions(actions, query), [actions, query]);
  const searching = !!query.trim();
  const row = (item: (typeof actions)[number]) => (
    <CommandItem key={item.id} value={item.id} action={item.id} disabled={item.disabled} data-testid={`palette-${item.id}`}
      onSelect={() => { executed.current = true; onClose(); onRun(item.id); }}>
      {item.title}{searching && <span className="ml-2 text-xs text-fg-3">{item.group}</span>}
    </CommandItem>
  );
  return (
    <CommandDialog open onOpenChange={(o) => { if (!o) onClose(); }} label={t('명령 팔레트', 'Command palette')} shouldFilter={false} loop data-testid="command-palette"
      onDismissFocus={e => { if (!executed.current && opener?.isConnected) { e.preventDefault(); opener.focus(); } }}>
      <CommandInput data-testid="palette-input" aria-label={t('명령 검색', 'Search commands')} placeholder={t('명령 검색', 'Search commands')} value={query} onValueChange={setQuery} />
      <CommandList label={t('명령', 'Commands')}>
        <CommandEmpty>{t('일치하는 명령 없음', 'No matching commands')}</CommandEmpty>
        {searching ? found.map(row) : groups.map(group => {
          const members = actions.filter(item => item.section === group);
          return members.length > 0 && <CommandGroup key={group} heading={t(group, groupNames[group])}>{members.map(row)}</CommandGroup>;
        })}
      </CommandList>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-3 py-1 text-xs text-fg-3">
        <span>{t('↑ ↓ 이동 · Enter 실행', '↑ ↓ Navigate · Enter to run')}</span>
        <Button variant="ghost" onClick={onClose}>{t('닫기', 'Close')} <span aria-hidden="true" className="text-xs text-fg-3">Esc</span></Button>
      </div>
    </CommandDialog>
  );
}
