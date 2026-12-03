import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ListPlus, Loader2, Play, ScanSearch, Search, X } from 'lucide-react';
import type { EditorAsset } from '../../../../contracts/editor.ts';
import { api, ApiError } from '../lib/api.ts';
import { preciseTime, shortTime } from './model.ts';
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState, IconButton, Tip, toast } from './ui/index.ts';

/** Find any moment (apps/server/src/editor/search.ts). Times of a said hit are ORIGINAL media ms. */
export interface SaidHit { assetId: string; name: string; language: 'ko' | 'en'; startMs: number; endMs: number; text: string; score: number }
export interface ProjectHit { kind: 'caption' | 'graphic' | 'marker'; id: string; clipId: string; startMs: number; endMs: number; text: string; score: number }
export interface IndexJob { id: string; status: 'running' | 'done' | 'failed' | 'cancelled'; total: number; done: number; error?: string; indexed?: string[]; skipped?: unknown[] }
interface SearchStatus { job: IndexJob | null; indexed: { assetId: string }[]; pending: Record<string, number> }
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
const norm = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** Splits `quote` around the first place the query appears, ignoring case, spacing and punctuation (like the server's match). */
export function splitMatch(quote: string, q: string): [string, string, string] {
  const needle = norm(q);
  if (!needle) return [quote, '', ''];
  const map: number[] = [];
  let flat = '';
  for (let i = 0; i < quote.length; i++) { const c = norm(quote[i]!); if (c) { flat += c; for (let k = 0; k < c.length; k++) map.push(i); } }
  const at = flat.indexOf(needle);
  if (at < 0) return [quote, '', ''];
  const a = map[at]!, b = map[at + needle.length - 1]! + 1;
  return [quote.slice(0, a), quote.slice(a, b), quote.slice(b)];
}
export function Marked({ quote, q }: { quote: string; q: string }): ReactNode {
  const [a, m, b] = splitMatch(quote, q);
  return <>{a}{m && <b className="font-semibold text-foreground">{m}</b>}{b}</>;
}
/** In/out for a clip made from a hit: the spoken span plus a little air, inside the media. */
export function hitRange(hit: Pick<SaidHit, 'startMs' | 'endMs'>, durationMs: number, padMs = 250): { inMs: number; outMs: number } {
  const inMs = Math.max(0, Math.round(hit.startMs - padMs)), outMs = Math.min(durationMs, Math.round(hit.endMs + padMs));
  return outMs - inMs >= 34 ? { inMs, outMs } : { inMs: Math.max(0, Math.min(inMs, durationMs - 34)), outMs: Math.min(durationMs, Math.max(outMs, inMs + 34)) };
}

/** Index state of the spoken-word search: chip + 색인 (progress, cancel). Renders nothing when the route is missing. */
export function useSearchIndex(enabled: boolean) {
  const [status, setStatus] = useState<SearchStatus | null>(null), [job, setJob] = useState<IndexJob | null>(null), [missing, setMissing] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reload = async () => {
    try {
      const s = await api.get<SearchStatus>('/editor/search/index');
      if (!alive.current) return;
      setStatus(s);
      setJob((j) => (s.job?.status === 'running' ? s.job : j?.status === 'running' ? s.job : j));
    } catch (e) { if (alive.current && e instanceof ApiError && (e.status === 404 || e.status === 501)) setMissing(true); }
  };
  useEffect(() => { if (enabled) void reload(); }, [enabled]);
  const running = job?.status === 'running';
  useEffect(() => {
    if (!running || !job) return;
    const id = setInterval(async () => {
      try {
        const j = await api.get<IndexJob>(`/editor/search/index/${job.id}`);
        if (!alive.current) return;
        setJob(j);
        if (j.status !== 'running') { void reload(); if (j.status === 'failed') toast.error(j.error || '색인 실패'); }
      } catch { /* next tick */ }
    }, 800);
    return () => clearInterval(id);
  }, [running, job?.id]);
  const pending = Object.values(status?.pending ?? {}).reduce((n, v) => Math.max(n, Number(v) || 0), 0);
  return {
    missing, running, job, pending, indexed: status?.indexed.length ?? 0, reload,
    start: async () => { try { setJob(await api.post<IndexJob>('/editor/search/index', {})); } catch (e) { toast.error(text(e)); } },
    cancel: async () => { if (job) try { setJob(await api.delete<IndexJob>(`/editor/search/index/${job.id}`)); } catch (e) { toast.error(text(e)); } },
  };
}
export function IndexChip({ index }: { index: ReturnType<typeof useSearchIndex> }) {
  if (index.missing) return null;
  const { job, running } = index;
  return (
    <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-line px-2 text-xs text-fg-2" data-testid="search-index" data-state={running ? 'running' : index.pending ? 'pending' : 'ready'}>
      {running && job ? (
        <>
          <span role="progressbar" aria-label="색인 진행률" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.done} className="h-0.5 flex-1 overflow-hidden rounded-full bg-raise-2">
            <i className="block h-full bg-fg-2" style={{ width: `${job.total ? (job.done / job.total) * 100 : 0}%` }} />
          </span>
          <span>{job.done} / {job.total}</span>
          <IconButton label="색인 취소" data-testid="search-index-cancel" onClick={() => void index.cancel()}><X /></IconButton>
        </>
      ) : (
        <>
          <span className="rounded-full border border-line px-1.5 leading-4" data-testid="search-index-chip">{index.pending ? `색인 안 됨 ${index.pending}` : `색인됨 ${index.indexed}`}</span>
          <span className="ed-grow" />
          <Tip label="말한 내용 받아쓰기">
            <span className="inline-flex"><Button size="sm" data-testid="search-index-run" disabled={!index.pending} onClick={() => void index.start()}><ScanSearch />색인</Button></span>
          </Tip>
        </>
      )}
    </div>
  );
}

/** Hits of a spoken-word search. Click = preview that moment; + = add the range to the timeline. */
export function SaidResults({ q, assets, refreshKey, onAdd }: {
  q: string; assets: EditorAsset[]; refreshKey?: unknown;
  onAdd?: (hit: SaidHit, range: { inMs: number; outMs: number }) => void;
}) {
  const [hits, setHits] = useState<SaidHit[] | null>(null), [busy, setBusy] = useState(false), [open, setOpen] = useState<SaidHit | null>(null);
  const query = q.trim();
  useEffect(() => {
    if (!query) { setHits(null); return; }
    let on = true;
    setBusy(true);
    const timer = setTimeout(() => {
      api.get<{ hits?: SaidHit[] }>(`/editor/search?scope=said&q=${encodeURIComponent(query.slice(0, 100))}`)
        .then((r) => { if (on) setHits(Array.isArray(r.hits) ? r.hits : []); })
        .catch(() => { if (on) setHits([]); })
        .finally(() => { if (on) setBusy(false); });
    }, 250);
    return () => { on = false; clearTimeout(timer); };
  }, [query, refreshKey]);
  const byId = new Map(assets.map((a) => [a.id, a]));
  const range = (h: SaidHit) => hitRange(h, byId.get(h.assetId)?.durationMs ?? h.endMs);
  if (!query) return <EmptyState icon={<Search />} title="말한 내용 검색" />;
  if (hits === null) return <div className="flex flex-1 items-center justify-center"><Loader2 aria-label="검색 중" className="size-4 animate-spin text-fg-2" /></div>;
  if (!hits.length) return <EmptyState icon={<Search />} title="결과 없음" />;
  return (
    <>
      <ol className="m-0 flex min-h-0 flex-1 list-none flex-col gap-px overflow-auto p-1" data-testid="said-hits" aria-busy={busy}>
        {hits.map((h) => {
          const a = byId.get(h.assetId);
          return (
            <li key={`${h.assetId}:${h.startMs}`} data-testid="said-hit" data-asset-id={h.assetId} data-start={h.startMs} className="group flex items-start gap-2 rounded-sm p-1 hover:bg-raise-2">
              <button type="button" data-ui="hit" className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left outline-none focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring" aria-label={`${h.name} ${shortTime(h.startMs)} 미리보기`} onClick={() => setOpen(h)}>
                {a && a.kind !== 'audio' ? <img src={a.posterUrl} alt="" className="h-8 w-14 shrink-0 rounded-sm bg-field object-cover" draggable={false} /> : <span className="flex h-8 w-14 shrink-0 items-center justify-center rounded-sm bg-field text-fg-3"><Play size={14} strokeWidth={1.75} /></span>}
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="line-clamp-2 text-sm leading-snug text-fg-2"><Marked quote={h.text} q={query} /></span>
                  <span className="flex gap-1.5 truncate text-xs text-fg-3"><time className="text-time">{shortTime(h.startMs)}</time><span className="truncate">{h.name}</span></span>
                </span>
              </button>
              {onAdd && a && a.kind !== 'audio' && <IconButton label="타임라인에 추가" data-testid="said-add" onClick={() => onAdd(h, range(h))}><ListPlus /></IconButton>}
            </li>
          );
        })}
      </ol>
      {open && (
        <Dialog open onOpenChange={(o) => { if (!o) setOpen(null); }}>
          <DialogContent title={open.name} size="sm" data-testid="moment-dialog">
            <DialogBody className="flex flex-col gap-2">
              <MomentPlayer asset={byId.get(open.assetId)} hit={open} />
              <p className="m-0 text-sm leading-snug text-fg-2"><Marked quote={open.text} q={query} /></p>
              <span className="text-xs text-time">{preciseTime(open.startMs)} – {preciseTime(open.endMs)}</span>
            </DialogBody>
            {onAdd && byId.get(open.assetId)?.kind !== 'audio' && byId.has(open.assetId) && (
              <DialogFooter>
                <Button variant="primary" data-testid="moment-add" onClick={() => { onAdd(open, range(open)); setOpen(null); }}><ListPlus />타임라인에 추가</Button>
              </DialogFooter>
            )}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
function MomentPlayer({ asset, hit }: { asset?: EditorAsset; hit: SaidHit }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const go = () => { v.currentTime = hit.startMs / 1000; };
    if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
    return () => v.removeEventListener('loadedmetadata', go);
  }, [hit.startMs, asset?.id]);
  if (!asset) return null;
  return <video ref={ref} data-testid="moment-video" className="aspect-video w-full rounded-md bg-field" src={asset.mediaUrl} poster={asset.kind === 'audio' ? undefined : asset.posterUrl} controls preload="metadata" aria-label="순간 미리보기" />;
}

/** ⌘F: captions, graphics and markers of the open project; choosing a hit seeks the playhead. */
export function ProjectSearch({ projectId, onSeek, onClose }: { projectId: string; onSeek: (hit: ProjectHit) => void; onClose: () => void }) {
  const [q, setQ] = useState(''), [hits, setHits] = useState<ProjectHit[] | null>(null);
  const query = q.trim();
  useEffect(() => {
    if (!query) { setHits(null); return; }
    let on = true;
    const timer = setTimeout(() => {
      api.get<{ hits?: ProjectHit[] }>(`/editor/search?scope=project&projectId=${encodeURIComponent(projectId)}&q=${encodeURIComponent(query.slice(0, 100))}`)
        .then((r) => { if (on) setHits(Array.isArray(r.hits) ? r.hits : []); })
        .catch(() => { if (on) setHits([]); });
    }, 200);
    return () => { on = false; clearTimeout(timer); };
  }, [query, projectId]);
  const KIND = { caption: '자막', graphic: '그래픽', marker: '마커' } as const;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title="프로젝트 검색" size="sm" data-testid="project-search">
        <div className="relative border-b border-line px-3.5 py-2">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-5.5 size-3.5 -translate-y-1/2 text-fg-3" />
          <input data-ui="input" data-autofocus aria-label="프로젝트 검색" data-testid="project-search-input" placeholder="검색" maxLength={100} value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && hits?.[0]) { e.preventDefault(); onSeek(hits[0]); onClose(); } }}
            className="h-(--h-ctl) w-full rounded-md border border-line bg-field pr-2 pl-7 text-sm text-foreground outline-none placeholder:text-fg-3 focus-visible:border-ring" />
        </div>
        <DialogBody className="flex max-h-[50vh] min-h-24 flex-col gap-px p-1.5">
          {hits && !hits.length && <EmptyState icon={<Search />} title="결과 없음" />}
          {hits?.map((h) => (
            <Button key={`${h.kind}:${h.id}`} variant="ghost" className="w-full justify-start gap-2 text-foreground" data-testid="project-hit" data-kind={h.kind} onClick={() => { onSeek(h); onClose(); }}>
              <time className="shrink-0 text-xs text-time">{shortTime(h.startMs)}</time>
              <span className="min-w-0 flex-1 truncate text-left"><Marked quote={h.text || KIND[h.kind]} q={query} /></span>
              <span className="shrink-0 text-xs text-fg-3">{KIND[h.kind]}</span>
            </Button>
          ))}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
