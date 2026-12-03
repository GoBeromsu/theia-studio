import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AudioLines, ChevronRight, Film, Folder, FolderInput, FolderOpen, FolderPlus, LayoutGrid, Library as LibraryIcon, List, Loader2, Music, Pencil, Plus, Search, Subtitles,
  Trash2, Upload,
} from 'lucide-react';
import {
  sequenceCaptions,
  type EditorAsset,
  type EditorCaption,
  type EditorClip,
  type EditorProject,
} from '../../../../contracts/editor.ts';
import { CAPTION_PRESETS } from '../../../../contracts/editor-captions.ts';
import { ClipInspector, type ClipInspectorProps } from './ClipInspector.tsx';
import { useStudio } from './studioShared.ts';
import { preciseTime, shortTime } from './model.ts';
import { childFolders, importedCount, type FolderRow, type Library } from './library.ts';
import { IndexChip, SaidResults, useSearchIndex, type SaidHit } from './SearchMoments.tsx';
import {
  Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger,
  ContextMenuTrigger, Dialog, DialogBody, DialogContent, DialogFooter, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  EmptyState, Field, IconButton, Input, Segmented, Select, Textarea, Tip, cn, toast,
} from './ui/index.ts';

export type Tool = 'media' | 'captions' | 'clip' | 'style';
export const toolLabel: Record<Tool, string> = { media: '미디어', captions: '자막', clip: '클립 속성', style: '스타일' };
export const MEDIA_ACCEPT = 'video/*,audio/*,.mov,.mkv,.webm,.m4v,.mp4,.mp3,.m4a,.wav,.aac,.flac';
const ASSET_TYPE = 'application/x-studio-asset';
const isAudio = (a: EditorAsset) => a.kind === 'audio';
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The last app-level import request already answered: a remounted bin must not reopen the picker. */
let importSeen = 0;
const guard = (p: Promise<unknown>) => { p.catch((e) => toast.error(text(e))); };

function PathDialog({ title, label, placeholder, action, testId, value = '', progress, onSubmit, onClose }: {
  title: string; label: string; placeholder?: string; action: string; testId: string; value?: string;
  progress?: { done: number; total: number; current?: string } | null;
  onSubmit: (value: string) => Promise<void>; onClose: () => void;
}) {
  const [v, setV] = useState(value), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent title={title} size="sm">
        <form onSubmit={async (e) => {
          e.preventDefault();
          if (!v.trim() || busy) return;
          setBusy(true); setErr('');
          try { await onSubmit(v.trim()); onClose(); } catch (x) { setErr(text(x)); } finally { setBusy(false); }
        }}>
          <DialogBody className="flex flex-col gap-2">
            <Field label={label}>
              <Input data-autofocus data-testid={testId} value={v} placeholder={placeholder} spellCheck={false} disabled={busy} aria-invalid={!!err || undefined} onChange={(e) => setV(e.target.value)} />
            </Field>
            {busy && progress && (
              <div role="progressbar" aria-label="가져오기 진행률" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done} data-testid={`${testId}-progress`} className="flex items-center gap-2 text-xs text-fg-2">
                <span className="h-0.5 flex-1 overflow-hidden rounded-full bg-raise-2"><i className="block h-full bg-fg-2" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} /></span>
                <span>{progress.done} / {progress.total}</span>
              </div>
            )}
            {err && <p role="alert" className="m-0 text-sm text-danger">{err}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="submit" variant="primary" disabled={!v.trim() || busy}>{busy && <Loader2 className="animate-spin" />}{action}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function MediaBin({
  assets, project, busy, onImport, onAdd, onLocate, activeAssetId, library, onAddMusic, importRequest, onAddMoment,
}: {
  assets: EditorAsset[];
  project: EditorProject;
  busy: string;
  /** `folder` = the library folder being viewed ('' = root). */
  onImport: (files: File[], folder?: string) => void;
  onAdd: (id: string) => void;
  onLocate: (id: string) => void;
  /** Asset of the clip currently selected on the timeline; its row is marked as current. */
  activeAssetId?: string;
  /** Folders, moving and folder import; without it (older server) the bin is a flat list. */
  library?: Library;
  /** Put an item with sound on the music lane at the playhead. */
  onAddMusic?: (id: string) => void;
  /** Bumped by the app-level import shortcut: opens the file picker. */
  importRequest?: number;
  /** 말한 내용 search: append the found range of an asset to the timeline. Omitted while read-only. */
  onAddMoment?: (hit: SaidHit, range: { inMs: number; outMs: number }) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false), [grid, setGrid] = useState(true), [at, setAt] = useState(''), [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<null | { kind: 'folder' } | { kind: 'import' } | { kind: 'rename'; path: string }>(null), [over, setOver] = useState<string | null>(null);
  const [mode, setMode] = useState<'name' | 'said'>('name');
  /** Multi-selection (⌘/Ctrl-click toggles, Shift-click extends): dragging one of them carries all, in bin order, laid end to end on the track. */
  const [picked, setPicked] = useState<string[]>([]), anchor = useRef<string | null>(null);
  const index = useSearchIndex(mode === 'said');
  const said = mode === 'said' && !index.missing;
  const folders = library?.ready ? library.folders : [];
  useEffect(() => { if (at && !folders.some((f) => f.path === at)) setAt(''); }, [folders, at]);
  useEffect(() => { if (importRequest && importRequest !== importSeen) { importSeen = importRequest; picker.current?.click(); } }, [importRequest]);
  const uses = new Map<string, number>();
  for (const c of project.clips) uses.set(c.assetId, (uses.get(c.assetId) || 0) + 1);
  for (const m of project.music ?? []) uses.set(m.assetId, (uses.get(m.assetId) || 0) + 1);
  const q = said ? '' : query.trim().toLowerCase();
  const visible = assets.filter((a) => uses.has(a.id) || !a.id.startsWith('shore-'));
  const shown = q ? visible.filter((a) => a.name.toLowerCase().includes(q)) : visible.filter((a) => (a.folder ?? '') === at);
  const here = q ? [] : childFolders(folders, at);
  const crumbs = at ? at.split('/') : [];
  const addFiles = (items: FileList | null) => {
    if (items?.length) onImport(Array.from(items), at);
    if (picker.current) picker.current.value = '';
  };
  const dropOn = (path: string) => ({
    'data-over': over === path || undefined,
    onDragOver: (e: React.DragEvent) => { if (library?.ready && e.dataTransfer.types.includes(ASSET_TYPE)) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; setOver(path); } },
    onDragLeave: () => setOver((o) => (o === path ? null : o)),
    onDrop: (e: React.DragEvent) => {
      const id = e.dataTransfer.getData(ASSET_TYPE);
      setOver(null);
      if (!id || !library?.ready) return;
      e.preventDefault(); e.stopPropagation();
      if ((assets.find((a) => a.id === id)?.folder ?? '') !== path) guard(library.move([id], path));
    },
  });
  const moveTargets = (a: EditorAsset): FolderRow[] => folders.filter((f) => f.path !== (a.folder ?? ''));
  return (
    <div
      className="ed-tool-body"
      data-drop={drag}
      onDragOver={(e) => { if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); } }}
    >
      <input type="file" ref={picker} data-testid="media-files" aria-label="로컬 미디어 파일" accept={MEDIA_ACCEPT} multiple hidden onChange={(e) => addFiles(e.target.files)} />
      <div className="ed-panel-bar">
        <div className="relative min-w-0 flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" />
          <Input aria-label="미디어 검색" data-testid="media-search" placeholder="검색" className={index.missing ? 'pl-7' : 'pr-[104px] pl-7'} value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} />
          {!index.missing && (
            <Segmented aria-label="검색 대상" data-testid="media-search-mode" className="absolute top-0.5 right-0.5 h-5.5 bg-transparent p-0" value={mode} onValueChange={setMode}
              options={[{ value: 'name', label: '이름' }, { value: 'said', label: '말한 내용' }]} />
          )}
        </div>
        <IconButton label={grid ? '목록 보기' : '격자 보기'} data-testid="media-view" onClick={() => setGrid(!grid)}>{grid ? <List /> : <LayoutGrid />}</IconButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={!!busy}>
            <IconButton label="미디어 가져오기" action="app.import" variant="secondary" data-testid="media-import" data-busy={!!busy || undefined}>
              {busy ? <Loader2 className="animate-spin" /> : <Plus />}
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem icon={<Upload />} action="app.import" data-testid="import-files" onSelect={() => picker.current?.click()}>파일</DropdownMenuItem>
            {library?.ready && <>
              <DropdownMenuItem icon={<FolderInput />} data-testid="import-folder" onSelect={() => setDialog({ kind: 'import' })}>폴더 가져오기</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon={<FolderPlus />} data-testid="new-folder" onSelect={() => setDialog({ kind: 'folder' })}>새 폴더</DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {said ? (
        <>
          <IndexChip index={index} />
          <SaidResults q={query} assets={assets} refreshKey={index.indexed} onAdd={onAddMoment} />
        </>
      ) : (<>
      {(at || here.length > 0) && !q && (
        <nav aria-label="폴더 경로" data-testid="media-crumbs" className="flex h-7 shrink-0 items-center gap-0.5 overflow-hidden border-b border-line px-1.5 text-sm text-fg-2">
          <IconButton label="라이브러리" data-testid="crumb-root" className="data-[over]:bg-raise-2" onClick={() => setAt('')} {...dropOn('')}><LibraryIcon /></IconButton>
          {crumbs.map((name, i) => {
            const path = crumbs.slice(0, i + 1).join('/');
            return <span key={path} className="flex min-w-0 items-center gap-0.5">
              <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-fg-3" />
              <Button variant="ghost" className={cn('min-w-0 shrink px-1.5 data-[over]:bg-raise-2', i === crumbs.length - 1 && 'text-foreground')} aria-current={i === crumbs.length - 1 ? 'page' : undefined} onClick={() => setAt(path)} {...dropOn(path)}>
                <span className="truncate">{name}</span>
              </Button>
            </span>;
          })}
        </nav>
      )}
      {here.length > 0 && (
        <div className="flex shrink-0 flex-col gap-px border-b border-line p-1" data-testid="media-folders">
          {here.map((f) => (
            <ContextMenu key={f.path}>
              <ContextMenuTrigger asChild>
                <Button variant="ghost" className="w-full justify-start gap-2 px-1.5 text-foreground data-[over]:bg-raise-2" data-testid="folder-row" data-folder={f.path} aria-label={`${f.name} 폴더`} onClick={() => setAt(f.path)} {...dropOn(f.path)}>
                  {over === f.path ? <FolderOpen /> : <Folder />}
                  <span className="min-w-0 flex-1 truncate text-left">{f.name}</span>
                  <span className="text-xs text-fg-3">{f.total}</span>
                </Button>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem icon={<Pencil />} onSelect={() => setDialog({ kind: 'rename', path: f.path })}>이름 바꾸기</ContextMenuItem>
                <ContextMenuItem icon={<Trash2 />} danger disabled={f.total > 0} onSelect={() => library && guard(library.deleteFolder(f.path))}>삭제</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </div>
      )}
      <div className={'ed-assets ' + (grid ? 'ed-asset-grid' : 'ed-asset-list')}>
        {shown.map((a) => {
          const count = uses.get(a.id) || 0, current = a.id === activeAssetId, audio = isAudio(a),
            ext = /\.([a-z0-9]{2,4})$/i.exec(a.name)?.[1]?.toUpperCase();
          const primary = audio ? () => onAddMusic?.(a.id) : () => (count ? onLocate(a.id) : onAdd(a.id));
          const targets = moveTargets(a);
          return (
            <ContextMenu key={a.id}>
              <ContextMenuTrigger asChild>
                <article
                  className={'ed-asset' + (current ? ' is-current' : '')}
                  data-testid="media-item" data-asset-id={a.id} data-kind={audio ? 'audio' : 'video'}
                  data-used={count > 0} data-picked={picked.includes(a.id) || undefined} aria-selected={picked.includes(a.id)}
                  aria-current={current ? 'true' : undefined}
                  draggable
                  onClickCapture={(e) => {
                    if (!(e.metaKey || e.ctrlKey || e.shiftKey)) { if (picked.length) setPicked([]); anchor.current = a.id; return; }
                    // A modifier click selects and never adds to the timeline.
                    e.preventDefault(); e.stopPropagation();
                    if (e.shiftKey && anchor.current) {
                      const ids = shown.map((x) => x.id), i = ids.indexOf(anchor.current), j = ids.indexOf(a.id);
                      if (i >= 0 && j >= 0) { setPicked(ids.slice(Math.min(i, j), Math.max(i, j) + 1)); return; }
                    }
                    anchor.current = a.id;
                    setPicked((old) => old.includes(a.id) ? old.filter((x) => x !== a.id) : [...old, a.id]);
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(ASSET_TYPE, a.id);
                    e.dataTransfer.setData('text/plain', a.id);
                    const group = picked.includes(a.id) && picked.length > 1 ? shown.map((x) => x.id).filter((id) => picked.includes(id)) : null;
                    if (group) e.dataTransfer.setData('application/x-studio-assets', JSON.stringify(group));
                    e.dataTransfer.effectAllowed = 'copyMove';
                  }}
                >
                  <Tip label={audio ? '음악으로 추가' : count ? '타임라인에서 찾기' : '타임라인에 추가'}>
                    <button className="ed-thumb" aria-label={`${a.name} ${audio ? '오디오' : count ? '타임라인에서 찾기' : '추가'}`} disabled={audio && !onAddMusic} onClick={primary}>
                      {audio ? <span className="ed-thumb-audio" data-testid="audio-tile"><AudioLines aria-hidden="true" size={20} strokeWidth={1.5} /></span> : <img src={a.posterUrl} alt="" draggable={false} />}
                      <time>{shortTime(a.durationMs)}</time>
                    </button>
                  </Tip>
                  <div className="ed-asset-copy">
                    <b title={a.name}>{a.name}</b>
                    <small className="ed-asset-meta">
                      {audio ? '오디오' : `${a.width}×${a.height}`}
                      {ext ? ` · ${ext}` : ''}
                      {count ? ` · ${count}회` : ''}
                    </small>
                  </div>
                  {audio
                    ? onAddMusic && <Tip label="음악으로 추가"><button className="ed-asset-add" aria-label={`${a.name} 음악으로 추가`} onClick={() => onAddMusic(a.id)}><Plus aria-hidden="true" size={14} strokeWidth={1.75} /></button></Tip>
                    : <Tip label="타임라인에 추가"><button className="ed-asset-add" aria-label={`${a.name} 타임라인에 추가`} onClick={() => onAdd(a.id)}><Plus aria-hidden="true" size={14} strokeWidth={1.75} /></button></Tip>}
                </article>
              </ContextMenuTrigger>
              <ContextMenuContent data-testid="media-menu">
                <ContextMenuLabel className="max-w-56 truncate">{a.name}</ContextMenuLabel>
                <ContextMenuSeparator />
                {!audio && <ContextMenuItem icon={<Film />} data-testid="menu-add-clip" onSelect={() => onAdd(a.id)}>타임라인에 추가</ContextMenuItem>}
                {a.hasAudio && onAddMusic && <ContextMenuItem icon={<Music />} data-testid="menu-add-music" onSelect={() => onAddMusic(a.id)}>음악으로 추가</ContextMenuItem>}
                {library?.ready && (
                  <ContextMenuSub>
                    <ContextMenuSubTrigger icon={<FolderInput />} data-testid="menu-move">폴더로 이동</ContextMenuSubTrigger>
                    <ContextMenuSubContent>
                      {(a.folder ?? '') !== '' && <ContextMenuItem icon={<LibraryIcon />} data-testid="move-to-root" onSelect={() => guard(library.move([a.id], ''))}>라이브러리</ContextMenuItem>}
                      {targets.map((f) => <ContextMenuItem key={f.path} icon={<Folder />} data-testid="move-to" data-folder={f.path} onSelect={() => guard(library.move([a.id], f.path))}>{f.path}</ContextMenuItem>)}
                      {!targets.length && (a.folder ?? '') === '' && <ContextMenuItem icon={<FolderPlus />} onSelect={() => setDialog({ kind: 'folder' })}>새 폴더</ContextMenuItem>}
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                )}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
      {!shown.length && !here.length && (
        <EmptyState icon={q ? <Search /> : <Film />} title={q ? '결과 없음' : '미디어 없음'}
          action={q ? undefined : <Button disabled={!!busy} onClick={() => picker.current?.click()}><Upload />가져오기</Button>} />
      )}
      </>)}
      {dialog?.kind === 'folder' && library && (
        <PathDialog title="새 폴더" label="이름" action="만들기" testId="folder-name" onClose={() => setDialog(null)}
          onSubmit={async (name) => { const path = at ? `${at}/${name}` : name; await library.newFolder(path); }} />
      )}
      {dialog?.kind === 'rename' && library && (
        <PathDialog title="폴더 이름" label="이름" action="저장" testId="folder-rename" value={dialog.path.split('/').at(-1)} onClose={() => setDialog(null)}
          onSubmit={async (name) => { const from = dialog.path, to = [...from.split('/').slice(0, -1), name].join('/'); if (to !== from) await library.renameFolder(from, to); }} />
      )}
      {dialog?.kind === 'import' && library && (
        <PathDialog title="폴더 가져오기" label="폴더 경로" placeholder="/Users/…/Movies" action="가져오기" testId="import-path" progress={library.job} onClose={() => setDialog(null)}
          onSubmit={async (path) => {
            const job = await library.importFolder(path, at);
            const skipped = job.report.skipped.length + (job.report.more ?? 0);
            toast(`${importedCount(job)}개 가져옴${skipped ? ` · ${skipped}개 건너뜀` : ''}`);
          }} />
      )}
    </div>
  );
}

export function CaptionPanel({ project, active, onSelect, onAdd, onEdit, onRemove }: {
  project: EditorProject;
  active: string | null;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onEdit: (v: EditorCaption) => void;
  onRemove: (id: string) => void;
}) {
  const cues = sequenceCaptions(project);
  const cue = cues.find((c) => c.id === active);
  return (
    <div className="ed-tool-body">
      <div className="ed-panel-bar">
        <span className="text-xs text-fg-2">{cues.length ? `${cues.length}개` : ''}</span>
        <span className="ed-grow" />
        <IconButton label="자막 추가" action="caption.add" variant="secondary" data-testid="caption-add" onClick={onAdd} disabled={!project.clips.length}><Plus /></IconButton>
      </div>
      <CaptionLook project={project} />
      {!cues.length && <EmptyState icon={<Subtitles />} title="자막 없음" />}
      <div className="ed-cues">
        {cues.map((c, i) => (
          <button key={c.id} className={'ed-cue' + (c.id === active ? ' active' : '')}
            aria-label={`${String(i + 1).padStart(2, '0')} ${preciseTime(c.seqStartMs)} ${c.text}`} onClick={() => onSelect(c.id)}>
            <time>{preciseTime(c.seqStartMs)}</time>
            <span>{c.text}</span>
          </button>
        ))}
      </div>
      {cue && (
        <CaptionForm key={cue.id} cue={cue} clip={project.clips.find((c) => c.id === cue.clipId)!} siblings={project.captions} onEdit={onEdit} onRemove={onRemove} />
      )}
    </div>
  );
}
/** Caption look: preset (tooltip = what it is for) and font. Absent captionStyle = the legacy look (기본). One command per pick. */
function CaptionLook({ project }: { project: EditorProject }) {
  const studio = useStudio();
  const live = studio.project === project, can = live && studio.writable;
  const preset = project.captionStyle?.preset ?? 'clean-bottom', current = CAPTION_PRESETS.find((p) => p.id === preset);
  const families = [...new Map(studio.fonts.fonts.filter((f) => f.familyId).map((f) => [f.familyId!, f.family || f.name])).entries()];
  const run = (cmd: Record<string, unknown>) => { void studio.runCommands([{ op: 'set_caption_style', ...cmd }], { keepMarks: true, live: true }); };
  return (
    <div className="ed-panel-bar" data-testid="caption-look">
      <Tip label={current?.tip ?? '자막 모양'} side="right">
        <span className="flex min-w-0 flex-1"><Select aria-label="자막 스타일" data-testid="caption-preset" className="min-w-0 flex-1" disabled={!can} value={preset}
          options={CAPTION_PRESETS.map((p) => ({ value: p.id, label: p.title }))} onValueChange={(v) => run({ preset: v })} /></span>
      </Tip>
      {studio.fonts.ready && families.length > 0 && (
        <Tip label="자막 글꼴. 프리셋 글꼴을 쓰려면 기본을 고릅니다." side="right">
          <span className="flex min-w-0 flex-1"><Select aria-label="자막 글꼴" data-testid="caption-font" className="min-w-0 flex-1" disabled={!can || !project.captionStyle} value={project.captionStyle?.font ?? 'preset'}
            options={[{ value: 'preset', label: '기본' }, ...families.map(([id, name]) => ({ value: id, label: name }))]}
            onValueChange={(v) => run(v === 'preset' ? { clear: ['font'] } : { font: v })} /></span>
        </Tip>
      )}
    </div>
  );
}
function Form({ children, onSubmit }: { children: ReactNode; onSubmit: () => void }) {
  return <form className="flex shrink-0 flex-col gap-2 border-t border-line p-2.5" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>{children}</form>;
}
function CaptionForm({ cue, clip, siblings, onEdit, onRemove }: {
  cue: EditorCaption;
  clip: EditorClip;
  siblings: EditorCaption[];
  onEdit: (c: EditorCaption) => void;
  onRemove: (id: string) => void;
}) {
  const [text, setText] = useState(cue.text), [a, setA] = useState(String(cue.startMs / 1000)), [b, setB] = useState(String(cue.endMs / 1000)), [err, setErr] = useState('');
  useEffect(() => {
    setText(cue.text);
    setA(String(cue.startMs / 1000));
    setB(String(cue.endMs / 1000));
    setErr('');
  }, [cue.id, cue.text, cue.startMs, cue.endMs]);
  const submit = () => {
    const startMs = Math.round(Number(a) * 1000), endMs = Math.round(Number(b) * 1000);
    if (!text.trim() || a === '' || b === '' || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < clip.inMs || endMs > clip.outMs || startMs >= endMs) {
      setErr('문구와 클립 안의 시작·종료 시간을 확인하세요.');
      return;
    }
    if (siblings.some((s) => s.id !== cue.id && s.clipId === cue.clipId && startMs < s.endMs && endMs > s.startMs)) {
      setErr('같은 클립의 다른 자막과 겹칩니다.');
      return;
    }
    setErr('');
    onEdit({ id: cue.id, clipId: cue.clipId, startMs, endMs, text: text.trim() });
  };
  return (
    <Form onSubmit={submit}>
      <Textarea aria-label="자막 문구" value={text} maxLength={2000} rows={2} data-testid="caption-text" onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }} />
      <div className="grid grid-cols-2 gap-2">
        <Field label="시작" hint="초"><Input type="number" step="0.001" value={a} onChange={(e) => setA(e.target.value)} /></Field>
        <Field label="종료" hint="초"><Input type="number" step="0.001" value={b} onChange={(e) => setB(e.target.value)} /></Field>
      </div>
      {err && <p role="alert" className="m-0 text-sm text-danger">{err}</p>}
      <div className="flex items-center gap-2">
        <Button type="submit" aria-label="자막 적용">적용</Button>
        <span className="ed-grow" />
        <IconButton label="자막 삭제" onClick={() => onRemove(cue.id)}><Trash2 /></IconButton>
      </div>
    </Form>
  );
}
/** 클립 tab body: UI-INSPECT4's inspector (trim, framing, channel strip, colour, master). Kept as a named mount point for Studio. */
export function ClipPanel({ onAudio: _legacy, ...props }: ClipInspectorProps & { /** @deprecated edits go through commands */ onAudio?: unknown }) {
  return <ClipInspector {...props} />;
}
