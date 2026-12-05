import { ChevronRight, Copy, Ellipsis, Film, FolderInput, FolderMinus, FolderPlus, Pencil, Plus, Search, SquarePen } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { MAX_COLLECTION, validCollection, type ProjectRow } from '../../../../contracts/editor.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import { timeAgo } from './versions.ts';
import {
  Button, Dialog, DialogBody, DialogContent, DialogFooter, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuTrigger, Field, IconButton, Input, cn, toast,
} from './ui/index.ts';
import './sessions.css';

/* Sessions sidebar, after Aside's agent sidebar: one row per editing session (one video edit), grouped by project.
 * Rows are quiet until hovered; the open session keeps a selected surface; row actions appear on hover or focus. */

const FOLD_KEY = 'theia.studio.sessions.folded.v1';
const readFolded = (): string[] => { try { const v = JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; } };
const NONE = '\u0000none';
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface SessionSidebarProps {
  rows: ProjectRow[];
  currentId: string;
  /** Disabled while an import, an agent run or a proposal owns the open session. */
  locked?: boolean;
  onOpen: (id: string) => Promise<void>;
  onNew: (collection?: string) => Promise<void>;
  onMove: (id: string, collection: string | undefined) => Promise<void>;
  onRename: () => void;
  /** Copy of the open session (same media, separate edit). */
  onDuplicate?: () => Promise<void>;
  onStarter: () => Promise<void>;
  /** Phone drawer: called after a session opens so the drawer can close. */
  onDone?: () => void;
}

export function SessionSidebar({ rows, currentId, locked, onOpen, onNew, onMove, onRename, onDuplicate, onStarter, onDone }: SessionSidebarProps) {
  const { t, locale } = useTheiaLocale();
  const [query, setQuery] = useState(''), [folded, setFolded] = useState(readFolded), [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState<ProjectRow | null>(null), [renaming, setRenaming] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = rows.filter((r) => !q || r.title.toLowerCase().includes(q) || (r.collection ?? '').toLowerCase().includes(q));
    const map = new Map<string, ProjectRow[]>();
    for (const r of shown) { const k = r.collection ?? NONE; map.set(k, [...(map.get(k) ?? []), r]); }
    // Projects in order of their latest session (rows arrive newest first); loose sessions last.
    return [...map.entries()].sort(([a], [b]) => (a === NONE ? 1 : b === NONE ? -1 : 0));
  }, [rows, query]);
  const projects = useMemo(() => [...new Set(rows.map((r) => r.collection).filter((c): c is string => !!c))], [rows]);
  const fold = (k: string) => setFolded((f) => {
    const next = f.includes(k) ? f.filter((x) => x !== k) : [...f, k];
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(next)); } catch { /* this tab only */ }
    return next;
  });
  const run = async (work: () => Promise<void>, after?: () => void) => {
    if (busy) return;
    setBusy(true);
    try { await work(); after?.(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const ago = (iso: string) => locale === 'en' ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : timeAgo(iso);
  const disabled = busy || locked;

  return (
    <nav className="ss" data-testid="session-sidebar" aria-label={t('세션', 'Sessions')}>
      <div className="ss-head">
        <Button variant="ghost" className="ss-new w-auto flex-1 justify-start" data-testid="session-new" disabled={disabled} onClick={() => void run(() => onNew(), onDone)}>
          <SquarePen />{t('새 세션', 'New session')}
        </Button>
        <IconButton label={t('새 프로젝트', 'New project')} data-testid="session-new-collection" disabled={disabled} onClick={() => setCreating(true)}><FolderPlus /></IconButton>
      </div>
      <label className="ss-search">
        <Search aria-hidden="true" />
        <input type="search" aria-label={t('세션 검색', 'Search sessions')} placeholder={t('세션 검색', 'Search sessions')} value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="ss-scroll">
        {!groups.length && <p className="ss-empty">{query ? t('맞는 세션이 없습니다', 'No matching sessions') : t('아직 세션이 없습니다', 'No sessions yet')}</p>}
        {groups.map(([key, list]) => {
          const named = key !== NONE, open = !!query || !folded.includes(key);
          const label = named ? key : groups.length > 1 ? t('기타 세션', 'Other sessions') : t('최근 세션', 'Recent sessions');
          return (
            <section key={key} className="ss-group" data-testid="session-group" data-collection={named ? key : ''} aria-label={label}>
              <div className="ss-group-head">
                <button type="button" className="ss-group-toggle" aria-expanded={open} onClick={() => fold(key)}>
                  <ChevronRight aria-hidden="true" className="ss-chev" />
                  <span className="ss-group-name">{label}</span>
                  <span className="ss-count">{list.length}</span>
                </button>
                {named && (
                  <span className="ss-group-actions">
                    <IconButton label={t(`${label}에 새 세션`, `New session in ${label}`)} disabled={disabled} onClick={() => void run(() => onNew(key), onDone)}><Plus /></IconButton>
                    <IconButton label={t('프로젝트 이름 바꾸기', 'Rename project')} disabled={disabled} onClick={() => setRenaming(key)}><Pencil /></IconButton>
                  </span>
                )}
              </div>
              {open && (
                <ul className="ss-list">
                  {list.map((r) => {
                    const current = r.id === currentId;
                    return (
                      <li key={r.id} className="ss-row" data-current={current || undefined}>
                        <button type="button" className="ss-open" data-testid="session-row" data-session-id={r.id} aria-current={current ? 'page' : undefined}
                          disabled={disabled && !current} title={r.title} onClick={() => current ? onDone?.() : void run(() => onOpen(r.id), onDone)}>
                          <span className="ss-title">{r.title}</span>
                          <time className="ss-time" dateTime={r.updatedAt}>{ago(r.updatedAt)}</time>
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button type="button" className="ss-more" aria-label={t(`${r.title} 메뉴`, `${r.title} menu`)} data-testid="session-menu" disabled={disabled}><Ellipsis aria-hidden="true" /></button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {current && <DropdownMenuItem icon={<Pencil />} data-testid="session-rename" onSelect={onRename}>{t('이름 바꾸기', 'Rename')}</DropdownMenuItem>}
                            {current && onDuplicate && <DropdownMenuItem icon={<Copy />} data-testid="session-duplicate" onSelect={() => void run(onDuplicate, onDone)}>{t('복제', 'Duplicate')}</DropdownMenuItem>}
                            <DropdownMenuItem icon={<FolderInput />} data-testid="session-move" onSelect={() => setMoving(r)}>{t('프로젝트로 옮기기…', 'Move to project…')}</DropdownMenuItem>
                            {r.collection && <DropdownMenuItem icon={<FolderMinus />} onSelect={() => void run(() => onMove(r.id, undefined))}>{t('프로젝트에서 빼기', 'Remove from project')}</DropdownMenuItem>}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
      </div>
      <div className="ss-foot">
        <Button variant="ghost" className="ss-foot-btn w-full justify-start" data-testid="session-starter" disabled={disabled} onClick={() => void run(onStarter, onDone)}><Film />{t('예제 열기', 'Open example')}</Button>
      </div>
      {creating && <CollectionDialog title={t('새 프로젝트', 'New project')} initial="" projects={[]} reserved={projects} t={t}
        hint={t('프로젝트를 만들고 첫 편집 세션을 엽니다.', 'Create a project and open its first session.')} onClose={() => setCreating(false)}
        onSave={name => run(() => onNew(name), () => { setCreating(false); setQuery(''); onDone?.(); })} />}
      {moving && (
        <CollectionDialog title={t('프로젝트로 옮기기', 'Move to project')} initial={moving.collection ?? ''} projects={projects} t={t}
          onClose={() => setMoving(null)} onSave={(name) => run(() => onMove(moving.id, name), () => setMoving(null))} />
      )}
      {renaming && (
        <CollectionDialog title={t('프로젝트 이름 바꾸기', 'Rename project')} initial={renaming} projects={[]} reserved={projects.filter(p => p !== renaming)} t={t}
          onClose={() => setRenaming(null)}
          onSave={(name) => run(async () => { for (const r of rows.filter((x) => x.collection === renaming)) await onMove(r.id, name); }, () => setRenaming(null))} />
      )}
    </nav>
  );
}

function CollectionDialog({ title, initial, projects, reserved, hint, t, onSave, onClose }: {
  title: string; initial: string; projects: string[]; reserved?: string[]; hint?: string; t: (ko: string, en: string) => string;
  onSave: (name: string) => Promise<void>; onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const clean = name.trim(), duplicate = reserved?.includes(clean), ok = validCollection(clean) && !duplicate;
  const pick = (p: string): ReactNode => (
    <button key={p} type="button" className={cn('ss-pick', p === clean && 'ss-pick-on')} aria-pressed={p === clean} onClick={() => setName(p)}>{p}</button>
  );
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={title} size="sm" data-testid="collection-dialog">
        <form onSubmit={(e) => { e.preventDefault(); if (ok) void onSave(clean); }}>
          <DialogBody className="flex flex-col gap-3">
            <Field label={t('프로젝트 이름', 'Project name')} hint={duplicate ? t('이미 같은 이름의 프로젝트가 있습니다.', 'A project with this name already exists.') : hint ?? t('같은 영상 시리즈나 채널처럼 묶을 이름입니다.', 'A name that groups sessions, like a series or channel.')}>
              <Input data-autofocus data-testid="collection-name" aria-invalid={duplicate || undefined} value={name} maxLength={MAX_COLLECTION} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
            </Field>
            {projects.length > 0 && <div className="ss-picks" role="group" aria-label={t('기존 프로젝트', 'Existing projects')}>{projects.map(pick)}</div>}
          </DialogBody>
          <DialogFooter>
            <Button onClick={onClose}>{t('취소', 'Cancel')}</Button>
            <Button type="submit" variant="primary" disabled={!ok}>{t('저장', 'Save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
