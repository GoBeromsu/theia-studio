import type { ReactNode } from 'react';
import { Copy, MousePointer2, Pencil, Scissors, Trash2 } from 'lucide-react';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from './ui/index.ts';
import { tr as t } from './theiaLocale.ts';

export type ItemTarget = { kind: 'clip' | 'caption' | 'graphic'; id: string; clipId?: string; startMs: number; endMs: number; label: string };
export type ItemApi = {
  canCommand: boolean; playheadMs: number;
  select: (target: ItemTarget) => void;
  run: (cmds: EditorCommand[]) => boolean | void;
  editGraphic?: (id: string) => void;
};

const stop = (e: { stopPropagation(): void }) => e.stopPropagation();

function deleteCommand(target: ItemTarget): EditorCommand {
  switch (target.kind) {
    case 'clip': return { op: 'delete_clips', clip_ids: [target.id] };
    case 'caption': return { op: 'delete_captions', caption_ids: [target.id] };
    case 'graphic': return { op: 'delete_graphics', graphic_ids: [target.id] };
  }
}
const KIND_LABEL: Record<ItemTarget['kind'], [string, string]> = { clip: ['클립', 'Clip'], caption: ['자막', 'Caption'], graphic: ['그래픽', 'Graphic'] };

/** Commands a right-click (or control-click) offers for one timeline item. Pure, so it is unit tested. */
export function itemCommands(target: ItemTarget, api: Pick<ItemApi, 'canCommand' | 'playheadMs'>) {
  const at = Math.round(api.playheadMs), inside = at > target.startMs + 34 && at < target.endMs - 34;
  return {
    split: target.kind === 'clip' && api.canCommand && inside ? ({ op: 'split_clip', at_ms: at } as EditorCommand) : null,
    duplicate: target.kind === 'clip' && api.canCommand ? ({ op: 'duplicate_clip', clip_id: target.id } as EditorCommand) : null,
    remove: api.canCommand ? deleteCommand(target) : null,
  };
}

/** Wraps one item; the menu reads the live API when it opens, so stale memoised lanes never act on an old project. */
export function TimelineItemMenu({ target, api, children }: { target: ItemTarget; api: () => ItemApi; children: ReactNode }) {
  return <ContextMenu><ContextMenuTrigger asChild>{children}</ContextMenuTrigger><Content target={target} api={api} /></ContextMenu>;
}
function Content({ target, api }: { target: ItemTarget; api: () => ItemApi }) {
  const a = api(), c = itemCommands(target, a);
  const kind = t(...KIND_LABEL[target.kind]);
  return <ContextMenuContent data-testid={`tl-${target.kind}-menu`} onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onClick={stop}>
    <ContextMenuLabel className="max-w-[220px] truncate">{kind} · {target.label}</ContextMenuLabel>
    <ContextMenuItem icon={<MousePointer2 />} onSelect={() => a.select(target)}>{t('선택', 'Select')}</ContextMenuItem>
    {target.kind === 'graphic' && a.editGraphic && <ContextMenuItem icon={<Pencil />} disabled={!a.canCommand} onSelect={() => a.editGraphic!(target.id)}>{t('그래픽 편집', 'Edit graphic')}</ContextMenuItem>}
    {target.kind === 'clip' && <ContextMenuItem icon={<Scissors />} disabled={!c.split} onSelect={() => c.split && a.run([c.split])}>{t('재생 헤드에서 분할', 'Split at playhead')}</ContextMenuItem>}
    {target.kind === 'clip' && <ContextMenuItem icon={<Copy />} disabled={!c.duplicate} onSelect={() => c.duplicate && a.run([c.duplicate])}>{t('복제', 'Duplicate')}</ContextMenuItem>}
    <ContextMenuSeparator />
    <ContextMenuItem icon={<Trash2 />} danger disabled={!c.remove} onSelect={() => c.remove && a.run([c.remove])}>{t('삭제', 'Delete')}</ContextMenuItem>
  </ContextMenuContent>;
}
