import { useState } from 'react';
import { tr } from './theiaLocale.ts';
import { History, RotateCcw, Save, Trash2 } from 'lucide-react';
import { REASON_LABEL, timeAgo, type ProjectVersion, type Versions } from './versions.ts';
import { Button, EmptyState, IconButton, Input, Popover, PopoverContent, PopoverTrigger, ScrollArea, cn, toast } from './ui/index.ts';

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 기록: saved versions like a commit log. A save shows as the new first row (no toast: a toast would take the next Esc). Hovering a row shows what changed; 되돌리기 asks once, in the row. */
export function HistoryPopover({ versions, open, onOpenChange, disabled, onSave, onRestore }: {
  versions: Versions; open: boolean; onOpenChange: (open: boolean) => void; disabled?: boolean;
  /** Flush pending edits, then snapshot with the label. */
  onSave: (label: string) => Promise<ProjectVersion | null>;
  /** Flush, restore on the server and install the result as one undo step. */
  onRestore: (v: ProjectVersion) => Promise<void>;
}) {
  const [label, setLabel] = useState(''), [busy, setBusy] = useState(false), [confirm, setConfirm] = useState<string | null>(null), [over, setOver] = useState<string | null>(null);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try { if (await onSave(label)) setLabel(''); else toast.error(tr('저장하지 못했습니다', 'Could not save')); } finally { setBusy(false); }
  };
  const restore = async (v: ProjectVersion) => {
    if (busy) return;
    setBusy(true);
    try { await onRestore(v); setConfirm(null); onOpenChange(false); } catch (e) { toast.error(text(e)); } finally { setBusy(false); }
  };
  if (!versions.ready) return null;
  return (
    <Popover open={open} onOpenChange={(o) => { setConfirm(null); if (o) void versions.reload(); onOpenChange(o); }}>
      <PopoverTrigger asChild><IconButton label={tr('기록', 'History')} action="app.history" data-testid="history-open" pressed={open}><History /></IconButton></PopoverTrigger>
      <PopoverContent align="end" className="flex w-80 flex-col gap-2 p-2" data-testid="history-popover">
        <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Input aria-label={tr('버전 이름', 'Version name')} data-testid="history-label" placeholder={tr('이름', 'Name')} maxLength={60} className="min-w-0 flex-1" value={label} onChange={(e) => setLabel(e.target.value)} />
          <Button type="submit" data-testid="history-save" disabled={busy || disabled}><Save />{tr('저장', 'Save')}</Button>
        </form>
        {!versions.versions.length ? <EmptyState icon={<History />} title={tr('기록 없음', 'No history')} /> : (
          <ScrollArea className="-mx-2 max-h-80">
            <ol className="m-0 flex list-none flex-col gap-px px-1 py-0" data-testid="history-list">
              {versions.versions.map((v) => {
                const asking = confirm === v.id, lines = v.diff?.lines ?? [];
                return (
                  <li key={v.id} data-testid="history-row" data-version-id={v.id} data-reason={v.reason}
                    className={cn('rounded-sm px-1.5 text-sm', (over === v.id || asking) && 'bg-raise-2')}
                    onPointerEnter={() => setOver(v.id)} onFocus={() => setOver(v.id)}>
                    <div className="flex h-(--h-ctl) items-center gap-1.5">
                      <span className="shrink-0 rounded-full border border-line px-1.5 text-xs leading-4 text-fg-2">{REASON_LABEL[v.reason] ?? v.reason}</span>
                      <span className="min-w-0 flex-1 truncate text-foreground">{v.label || lines[0] || v.title}</span>
                      <time className="shrink-0 text-xs text-fg-3" dateTime={v.at}>{timeAgo(v.at)}</time>
                      {asking ? (
                        <>
                          <Button variant="danger" size="sm" data-testid="history-restore-confirm" disabled={busy} onClick={() => void restore(v)}>{tr('되돌리기', 'Restore')}</Button>
                          <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>{tr('취소', 'Cancel')}</Button>
                        </>
                      ) : (
                        <>
                          <IconButton label={tr('되돌리기', 'Restore')} data-testid="history-restore" disabled={busy || disabled} onClick={() => setConfirm(v.id)}><RotateCcw /></IconButton>
                          <IconButton label={tr('기록 삭제', 'Delete version')} data-testid="history-delete" disabled={busy} onClick={() => { versions.remove(v.id).catch((e) => toast.error(text(e))); }}><Trash2 /></IconButton>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </ScrollArea>
        )}
        {versions.versions.length > 0 && (
          // What changed in the hovered version: a fixed strip, so rows never move under the pointer.
          <ul className="m-0 flex h-9 list-none flex-wrap content-start gap-x-2 gap-y-0.5 overflow-hidden border-t border-line p-0 pt-1.5 text-xs text-fg-2" data-testid="history-diff" aria-live="polite">
            {(versions.versions.find((v) => v.id === (confirm ?? over))?.diff?.lines ?? []).map((l) => <li key={l}>{l}</li>)}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
