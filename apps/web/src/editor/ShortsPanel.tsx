import { useEffect, useRef, useState } from 'react';
import { tr } from './theiaLocale.ts';
import { Captions, FolderOpen, LoaderCircle, Play, Search, Smartphone, Sparkles, Square } from 'lucide-react';
import { Slider as S } from 'radix-ui';
import type { EditorProject, ProjectFile } from '../../../../contracts/editor.ts';
import { ApiError, api, errorText } from '../lib/api.ts';
import { mappingHint, nativeCatalog, nativeVia } from './nativeModels.ts';
import { useConnections } from './connections.ts';
import { modelUsable, assignedModel, useAgentSettings } from './agentSettings.tsx';
import { ErrorRow, sanitizeForDirector } from './DirectorPanel.tsx';
import { shortTime } from './model.ts';
import './dock.css';
import { Button, EmptyState, IconButton, Segmented, Tip, cn, toast } from './ui/index.ts';
import { focusRing } from './ui/cn.ts';
import { ShortsRecommendations } from './ShortsRecommendations.tsx';
import type { TimelineBand } from './Timeline.tsx';

/* 쇼츠: N drafts at once from the top candidates with a template (POST /editor/shorts/batch, local and deterministic),
 * a candidate list for manual picks, and optional agent ranking (one subscription call, only after the owner presses
 * the button). Nothing but the ranking leaves the machine. */

export type ShortCandidate = { id: string; startMs: number; endMs: number; score: number; scoreMax: number; reasons: string[]; title?: string; shifted?: boolean };
type RankPick = { candidate: string; startMs: number; endMs: number; title: string; score: number; scoreMax: number; reasons: string[]; shifted?: boolean };
type RankJob = { id: string; status: 'analyzing' | 'planning' | 'ready' | 'failed' | 'cancelled'; message?: string; error?: string; result?: { summary: string; engine: string; shorts: RankPick[] } };

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
/** Defensive read of POST /editor/shorts/suggest: malformed rows are dropped, order (= rank) kept. */
export function parseCandidates(v: unknown): ShortCandidate[] {
  const list = (v as { candidates?: unknown } | null)?.candidates;
  if (!Array.isArray(list)) return [];
  return list.flatMap((x) => {
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o.id !== 'string' || !Number.isSafeInteger(o.startMs) || !Number.isSafeInteger(o.endMs) || (o.endMs as number) <= (o.startMs as number)) return [];
    return [{ id: o.id, startMs: o.startMs as number, endMs: o.endMs as number, score: num(o.score), scoreMax: num(o.scoreMax) || 60, reasons: Array.isArray(o.reasons) ? o.reasons.filter((r): r is string => typeof r === 'string') : [] }];
  });
}
/** Agent picks first, in the agent's order, with its titles, edges and scores (the server validated them against its
 * own candidates); listed candidates it did not pick keep their order after them. Duplicate or malformed picks are dropped. */
export function applyRanking(list: readonly ShortCandidate[], picks: readonly RankPick[]): ShortCandidate[] {
  const byId = new Map(list.map((c) => [c.id, c]));
  const used = new Set<string>();
  const ranked = picks.flatMap((p) => {
    if (!p || typeof p.candidate !== 'string' || used.has(p.candidate)) return [];
    if (!Number.isSafeInteger(p.startMs) || !Number.isSafeInteger(p.endMs) || p.endMs <= p.startMs) return [];
    used.add(p.candidate);
    const c = byId.get(p.candidate);
    const row: ShortCandidate = {
      id: p.candidate,
      startMs: p.startMs,
      endMs: p.endMs,
      score: typeof p.score === 'number' ? p.score : (c?.score ?? 0),
      scoreMax: p.scoreMax || c?.scoreMax || 60,
      reasons: Array.isArray(p.reasons) ? p.reasons : (c?.reasons ?? []),
      ...(typeof p.title === 'string' && p.title.trim() ? { title: p.title.trim() } : {}),
      ...(p.shifted ? { shifted: true } : {}),
    };
    return [row];
  });
  return [...ranked, ...list.filter((c) => !used.has(c.id))];
}
export const scoreRatio = (c: Pick<ShortCandidate, 'score' | 'scoreMax'>) => Math.max(0, Math.min(1, c.scoreMax > 0 ? c.score / c.scoreMax : 0));
const seconds = (ms: number) => tr(`${Math.round(ms / 1000)}초`, `${Math.round(ms / 1000)}s`);
/** Why the agent button is off for a failed start; '' = a transient failure (toast only). */
export function rankBlock(e: unknown): string {
  if (!(e instanceof ApiError)) return '';
  return e.status === 501 || e.status === 404 ? tr('에이전트 미연결', 'Agent not connected') : e.status === 409 ? tr('모델 연결을 확인하세요', 'Check the model connection') : '';
}


/* Templates (GET /editor/shorts/templates). The card is a schematic of a 9:16 frame drawn from `preview`. */
export type ShortTemplate = { id: string; title: string; hint: string; preview: { captionPreset: string; captionPosition: 'lower' | 'middle' | 'top'; captionSizePct: number; hook: boolean; fade: boolean } };
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
/** Defensive read: rows without an id or title are dropped, duplicates too; a missing preview draws the plain look. */
export function parseTemplates(v: unknown): ShortTemplate[] {
  const list = (v as { templates?: unknown } | null)?.templates;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  return list.flatMap((x) => {
    const o = x as Record<string, unknown> | null, id = str(o?.id, 40), title = str(o?.title, 24);
    if (!o || !/^[a-z0-9-]+$/.test(id) || !title || seen.has(id)) return [];
    seen.add(id);
    const pv = (o.preview ?? {}) as Record<string, unknown>;
    const position = pv.captionPosition === 'middle' || pv.captionPosition === 'top' ? pv.captionPosition : 'lower';
    return [{ id, title, hint: str(o.hint, 28), preview: { captionPreset: str(pv.captionPreset, 40), captionPosition: position, captionSizePct: Math.max(2, Math.min(8, num(pv.captionSizePct) || 4)), hook: pv.hook === true, fade: pv.fade === true } }];
  });
}
export type BatchShort = { projectId: string; n: number; title: string; startMs: number; endMs: number };
/** Defensive read of POST /editor/shorts/batch. */
export function parseBatch(v: unknown): { shorts: BatchShort[]; note: string } {
  const o = v as { shorts?: unknown; note?: unknown } | null;
  const shorts = (Array.isArray(o?.shorts) ? o.shorts : []).flatMap((x, i) => {
    const r = x as Record<string, unknown> | null;
    if (!r || typeof r.projectId !== 'string' || !r.projectId) return [];
    return [{ projectId: r.projectId, n: Number.isSafeInteger(r.n) ? (r.n as number) : i + 1, title: str(r.title, 160) || tr(`쇼츠 ${i + 1}`, `Short ${i + 1}`), startMs: num(r.startMs), endMs: num(r.endMs) }];
  });
  return { shorts, note: str(o?.note, 200) };
}
export const LENGTH_S = { min: 15, max: 60, step: 5 } as const;
/** Caption block of the schematic, in a 18×32 frame: where it sits, how tall, and whether it has a backing. */
export function schematic(t: ShortTemplate['preview']) {
  const h = Math.round((t.captionSizePct / 100) * 32 * 10) / 10 + 1;
  const y = t.captionPosition === 'top' ? 4 : t.captionPosition === 'middle' ? 16 - h / 2 : 25 - h / 2;
  return { y, h, backing: /pill|box|frost/.test(t.captionPreset), bold: /bold|pop|center/.test(t.captionPreset) };
}
function TemplateArt({ preview }: { preview: ShortTemplate['preview'] }) {
  const c = schematic(preview);
  return (
    <svg viewBox="0 0 18 32" className="h-8 w-4.5 shrink-0" aria-hidden="true" fill="currentColor">
      <rect x="0.5" y="0.5" width="17" height="31" rx="2" fill="none" stroke="currentColor" opacity="0.5" />
      {preview.hook && <rect x="3" y="8" width="12" height="5" rx="1" opacity="0.9" data-part="hook" />}
      {c.backing && <rect x="2" y={c.y - 1} width="14" height={c.h + 2} rx={(c.h + 2) / 2} opacity="0.3" data-part="backing" />}
      <rect x={c.bold ? 3 : 4.5} y={c.y} width={c.bold ? 12 : 9} height={c.h} rx="0.5" data-part="caption" />
      {preview.fade && <rect x="1" y="27" width="16" height="4" rx="1.5" opacity="0.2" />}
    </svg>
  );
}
function TemplatePicker(p: { list: ShortTemplate[]; value: string; disabled: boolean; onChange: (id: string) => void }) {
  return (
    <div className="grid min-w-0 grid-cols-3 gap-1" role="radiogroup" aria-label={tr('쇼츠 템플릿', 'Shorts template')} data-testid="shorts-templates">
      {p.list.map((t) => {
        const card = (
          <Button key={t.id} variant="ghost" role="radio" aria-checked={p.value === t.id} data-testid={'shorts-template-' + t.id} disabled={p.disabled} onClick={() => p.onChange(t.id)}
            className={cn('h-10 min-w-0 justify-start gap-1.5 border border-transparent px-1.5 text-fg-2', p.value === t.id && 'border-line-2 bg-raise text-fg')}>
            <TemplateArt preview={t.preview} />
            <span className="min-w-0 truncate text-xs">{t.title}</span>
          </Button>
        );
        return t.hint ? <Tip key={t.id} label={t.hint} side="top">{card}</Tip> : card;
      })}
    </div>
  );
}
/** Two-thumb length range in seconds (the kit Slider is single-thumb; same look). */
function LengthRange(p: { value: [number, number]; disabled: boolean; onChange: (v: [number, number]) => void }) {
  const thumb = cn('block size-2.5 rounded-full bg-primary', focusRing);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Tip label={tr('쇼츠 길이 범위', 'Shorts length range')} side="top">
        <S.Root data-ui="slider" data-testid="shorts-length" min={LENGTH_S.min} max={LENGTH_S.max} step={LENGTH_S.step} minStepsBetweenThumbs={1} value={p.value} disabled={p.disabled}
          onValueChange={(v) => p.onChange([v[0]!, v[1]!])}
          className="relative flex h-3.5 min-w-0 flex-1 cursor-pointer touch-none items-center select-none data-[disabled]:cursor-default data-[disabled]:opacity-40">
          <S.Track className="relative h-0.5 grow rounded-full bg-raise-2">
            <S.Range className="absolute h-full rounded-full bg-fg-2" />
          </S.Track>
          <S.Thumb aria-label={tr('최소 길이(초)', 'Min length (s)')} className={thumb} />
          <S.Thumb aria-label={tr('최대 길이(초)', 'Max length (s)')} className={thumb} />
        </S.Root>
      </Tip>
      <span className="w-14 shrink-0 text-right text-xs text-fg-2 tabular-nums" data-testid="shorts-length-text">{p.value[0]}–{p.value[1]}{tr('초', 's')}</span>
    </div>
  );
}

type Count = '1' | '3' | '5';
/** The manual list always offers this many candidates. */
export const CANDIDATES = 5;

type Props = {
  project: EditorProject;
  projectId: string;
  time?: number;
  readonly?: boolean;
  /** Set In/Out to the range and play it. */
  onPreviewRange?: (startMs: number, endMs: number) => void;
  /** Open the created 9:16 draft. */
  onOpenProject?: (id: string) => void;
  /** Recommended segments drawn on the timeline as quiet bands. */
  onBands?: (bands: TimelineBand[]) => void;
  pollMs?: number;
};

export function ShortsPanel({ project, projectId, readonly = false, onPreviewRange, onOpenProject, onBands, pollMs = 900 }: Props) {
  const { data, loading } = useAgentSettings();
  const [count, setCount] = useState<Count>('3');
  const [list, setList] = useState<ShortCandidate[] | null>(null),
    [finding, setFinding] = useState(false),
    [making, setMaking] = useState(''),
    [error, setError] = useState('');
  const [templates, setTemplates] = useState<ShortTemplate[]>([]),
    [template, setTemplate] = useState(''),
    [length, setLength] = useState<[number, number]>([LENGTH_S.min, LENGTH_S.max]),
    [batching, setBatching] = useState(false),
    [batch, setBatch] = useState<BatchShort[] | null>(null),
    [batchOff, setBatchOff] = useState(false);
  const [ranking, setRanking] = useState(false),
    [shareText, setShareText] = useState(false),
    [blockedWhy, setBlockedWhy] = useState('');
  const seq = useRef(0),
    rank = useRef<{ run: number; id: string | null }>({ run: 0, id: null }),
    lastProject = useRef(projectId);
  const stopRank = () => {
    rank.current.run++;
    const id = rank.current.id;
    rank.current.id = null;
    if (id) void api.delete(`/editor/shorts/rank/${encodeURIComponent(id)}`).catch(() => {});
    setRanking(false);
  };
  useEffect(() => () => stopRank(), []);
  // Templates are a local, read-only list. No route (older API) = no picker.
  useEffect(() => {
    let on = true;
    api.get<unknown>('/editor/shorts/templates').then((v) => {
      const got = parseTemplates(v);
      if (!on || !got.length) return;
      setTemplates(got);
      setTemplate((cur) => cur || got[0]!.id);
    }).catch(() => {});
    return () => { on = false; };
  }, []);
  // Candidates belong to the document they were measured on.
  useEffect(() => {
    if (lastProject.current === projectId) return;
    lastProject.current = projectId;
    seq.current++;
    stopRank();
    setList(null);
    setBatch(null);
    setError('');
    setFinding(false);
  }, [projectId]);

  const empty = project.clips.length === 0;
  async function find() {
    if (finding || empty) return;
    const n = ++seq.current;
    stopRank();
    setFinding(true);
    setError('');
    try {
      // Stays on this machine: the local server measures silence/loudness itself, so the document goes as it is.
      const got = parseCandidates(await api.post<unknown>('/editor/shorts/suggest', { project, count: CANDIDATES }));
      if (n === seq.current) setList(got);
    } catch (e) {
      if (n === seq.current) setError(errorText(e));
    } finally {
      if (n === seq.current) setFinding(false);
    }
  }
  async function makeBatch() {
    if (batching || making || readonly || empty) return;
    const n = seq.current;
    setBatching(true);
    setError('');
    try {
      const got = parseBatch(await api.post<unknown>('/editor/shorts/batch', { projectId, project, count: Number(count), ...(template ? { template } : {}), minMs: length[0] * 1000, maxMs: length[1] * 1000 }));
      if (n !== seq.current) return;
      setBatch(got.shorts);
      if (!got.shorts.length) toast.error(got.note || tr('알맞은 구간 없음', 'No suitable segment'));
      else toast(got.note || tr(`쇼츠 ${got.shorts.length}개를 만들었습니다`, `Made ${got.shorts.length} shorts`));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && !/project/i.test(e.code ?? '')) setBatchOff(true);
      else setError(errorText(e));
    } finally {
      setBatching(false);
    }
  }
  async function make(c: ShortCandidate) {
    if (making || readonly) return;
    setMaking(c.id);
    setError('');
    try {
      const file = await api.post<ProjectFile>('/editor/shorts/create', { projectId, project, startMs: c.startMs, endMs: c.endMs, ...(c.title ? { title: c.title.slice(0, 120) } : {}), ...(template ? { template } : {}) });
      toast(tr('쇼츠 초안을 만들었습니다', 'Shorts draft created'));
      onOpenProject?.(file.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setMaking('');
    }
  }
  async function askAgent() {
    if (ranking || readonly || agentWhy || !list?.length) return;
    const run = ++rank.current.run,
      live = () => rank.current.run === run;
    setRanking(true);
    setError('');
    try {
      // Leaves the machine: numbers only unless 자막 글자 is on for this run.
      let job = await api.post<RankJob>('/editor/shorts/rank', { projectId, nativeOnly:true, project: sanitizeForDirector(project, shareText), count: CANDIDATES, shareText, consent: true });
      if (!live()) return void api.delete(`/editor/shorts/rank/${encodeURIComponent(job.id)}`).catch(() => {});
      rank.current.id = job.id;
      while (job.status === 'analyzing' || job.status === 'planning') {
        await new Promise((r) => setTimeout(r, pollMs));
        if (!live()) return;
        job = await api.get<RankJob>(`/editor/shorts/rank/${encodeURIComponent(job.id)}`);
        if (!live()) return;
      }
      rank.current.id = null;
      setRanking(false);
      setShareText(false);
      if (job.status === 'ready' && job.result) setList((cur) => applyRanking(cur ?? [], job.result!.shorts));
      else if (job.status === 'failed') toast.error(job.error || tr('에이전트가 고르지 못했습니다', 'The agent could not pick'));
    } catch (e) {
      if (!live()) return;
      rank.current.id = null;
      setRanking(false);
      const why = rankBlock(e);
      if (why && !(native && e instanceof ApiError && e.status === 409)) setBlockedWhy(why);
      else toast.error(errorText(e));
    }
  }
  const mapped = assignedModel(data, 'shorts'), native = nativeCatalog(data?.providers);
  const connection = useConnections(native).data?.providers.find(p => p.id === mapped?.providerId);
  const unavailable = data && (!modelUsable(mapped?.provider, mapped?.model) || connection?.enabled === false || (native && mapped?.effort));
  const agentWhy = (loading ? tr('모델 연결 확인 중', 'Checking model connections') : '') || (readonly ? tr('제안 검토 중', 'Reviewing proposal') : '') || blockedWhy || (unavailable ? (native && mapped ? mappingHint(mapped.providerId) : tr('모델 연결을 확인하세요', 'Check the model connection')) : '') || (!list?.length ? tr('후보를 먼저 찾으세요', 'Find candidates first') : '');

  const batchWhy = empty ? tr('클립 없음', 'No clips') : readonly ? tr('제안 검토 중', 'Reviewing proposal') : batchOff ? tr('서버 미지원', 'Not supported by server') : '';

  return (
    <section className="flex min-h-0 min-w-0 flex-col overflow-y-auto" aria-label={tr('쇼츠', 'Shorts')} data-testid="shorts-panel">
      <ShortsRecommendations project={project} projectId={projectId} readonly={readonly} template={template || undefined} onPreviewRange={onPreviewRange} onOpenProject={onOpenProject} onBands={onBands} />
      <details className="sr-more" data-testid="shorts-more">
      <summary data-testid="shorts-more-toggle">{tr('다른 쇼츠 도구 · 여러 개 만들기, 후보 목록, 에이전트', 'More shorts tools · batch, candidate list, agent')}</summary>
      <div className="flex min-w-0 shrink-0 flex-col gap-2 border-b border-line p-2.5">
        <div className="flex min-w-0 items-center gap-1">
          <Segmented aria-label={tr('만들 개수', 'Count to make')} data-testid="shorts-count" className="self-center" value={count} onValueChange={setCount} options={[{ value: '1', label: '1' }, { value: '3', label: '3' }, { value: '5', label: '5' }]} />
          <Tip label={batchWhy || tr('상위 후보로 초안 만들기', 'Draft from top candidates')} side="top">
            <span className="flex min-w-0 flex-1">
              <Button className="w-full" data-testid="shorts-batch" disabled={!!batchWhy || batching || !!making} onClick={() => void makeBatch()}>
                {batching && <LoaderCircle className="dk-spin" />}
                {tr(`${count}개 만들기`, `Make ${count}`)}
              </Button>
            </span>
          </Tip>
        </div>
        {templates.length > 0 && <TemplatePicker list={templates} value={template} disabled={batching} onChange={setTemplate} />}
        <LengthRange value={length} disabled={batching} onChange={setLength} />
      </div>
      {batch && batch.length > 0 && (
        <div className="flex min-w-0 shrink-0 flex-col border-b border-line" data-testid="shorts-made">
          <div className="flex min-w-0 items-center gap-2 px-2.5 pt-1.5">
            <span className="min-w-0 flex-1 truncate text-xs text-fg-2">{tr(`초안 ${batch.length}개`, `${batch.length} drafts`)}</span>
            <Button data-testid="shorts-open-first" disabled={!onOpenProject} onClick={() => onOpenProject?.(batch[0]!.projectId)}>
              <FolderOpen />
              {tr('열기', 'Open')}
            </Button>
          </div>
          <ol className="m-0 flex list-none flex-col p-0 pb-1" aria-label={tr('만든 쇼츠', 'Made shorts')}>
            {batch.map((b) => (
              <li key={b.projectId} className="flex h-(--h-ctl) min-w-0 items-center gap-2 px-2.5 text-sm" data-testid="shorts-made-row" data-project={b.projectId}>
                <span className="w-3 shrink-0 text-center text-xs text-fg-3">{b.n}</span>
                <span className="min-w-0 flex-1 truncate text-fg">{b.title}</span>
                <span className="shrink-0 text-xs text-fg-2 tabular-nums">{seconds(b.endMs - b.startMs)}</span>
                <IconButton label={tr('이 쇼츠 열기', 'Open this short')} tipSide="left" data-testid="shorts-open" disabled={!onOpenProject} onClick={() => onOpenProject?.(b.projectId)}>
                  <FolderOpen />
                </IconButton>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-line px-2.5 py-1.5">
        <Button className="min-w-0 flex-1" data-testid="shorts-find" disabled={finding || empty} onClick={() => void find()}>
          {finding ? <LoaderCircle className="dk-spin" /> : <Search />}
          {tr('후보 찾기', 'Find candidates')}
        </Button>
        <IconButton label={tr('자막 글자 보내기', 'Send caption text')} data-testid="shorts-share-text" pressed={shareText} disabled={ranking || !!agentWhy} onClick={() => setShareText((v) => !v)}>
          <Captions />
        </IconButton>
        {ranking ? (
          <IconButton label={tr('고르기 중지', 'Stop picking')} data-testid="shorts-rank-stop" onClick={stopRank}>
            <Square />
          </IconButton>
        ) : (
          <IconButton label={agentWhy || tr('에이전트로 고르기 · 모델 호출 1회', 'Pick with agent · 1 model call')} data-testid="shorts-rank" disabled={!!agentWhy} onClick={() => void askAgent()}>
            <Sparkles />
          </IconButton>
        )}
      </div>
      {native && <p data-testid="shorts-model" className="px-2.5 text-xs text-fg-2">{unavailable && mapped ? mappingHint(mapped.providerId) : [tr('내장 SDK · 로컬 모델', 'Embedded SDK · local model'), nativeVia(mapped?.providerId), mapped?.model].filter(Boolean).join(' · ')}</p>}
      {error && (
        <div className="px-2.5 pt-2">
          <ErrorRow message={error} testid="shorts-error" onClose={() => setError('')} />
        </div>
      )}
      {list === null ? (
        <EmptyState icon={<Smartphone />} title={empty ? tr('클립 없음', 'No clips') : tr('후보 없음', 'No candidates')} data-testid="shorts-empty" />
      ) : list.length === 0 ? (
        <EmptyState icon={<Smartphone />} title={tr('알맞은 구간 없음', 'No suitable segment')} data-testid="shorts-none" />
      ) : (
        <ol className={cn('m-0 flex min-h-0 flex-1 list-none flex-col overflow-y-auto p-0', ranking && 'opacity-60')} aria-label={tr('쇼츠 후보', 'Shorts candidates')} data-testid="shorts-list">
          {list.map((c, i) => (
            <li key={c.id} className="flex min-w-0 items-center gap-2 border-b border-line px-2.5 py-1.5" data-testid="shorts-row" data-candidate={c.id}>
              <span className="w-3 shrink-0 text-center text-xs text-fg-3">{i + 1}</span>
              <Tip label={c.reasons.join(' · ').slice(0, 28) || tr('이유 없음', 'No reason')} side="left">
                <span className="flex min-w-0 flex-1 flex-col gap-1" tabIndex={0} data-testid="shorts-info" aria-label={tr(`${shortTime(c.startMs)}부터 ${shortTime(c.endMs)}까지, ${seconds(c.endMs - c.startMs)}, 점수 ${Math.round(c.score)}/${c.scoreMax}. ${c.reasons.join(', ')}`, `${shortTime(c.startMs)} to ${shortTime(c.endMs)}, ${seconds(c.endMs - c.startMs)}, score ${Math.round(c.score)}/${c.scoreMax}. ${c.reasons.join(', ')}`)}>
                  {c.title && <span className="truncate text-sm text-fg" data-testid="shorts-title">{c.title}</span>}
                  <span className="flex items-baseline gap-1.5 text-sm text-fg">
                    <span data-testid="shorts-range">{shortTime(c.startMs)} – {shortTime(c.endMs)}</span>
                    <span className="text-xs text-fg-2">{seconds(c.endMs - c.startMs)}</span>
                  </span>
                  <span className="block h-1 overflow-hidden rounded-full bg-field" data-testid="shorts-score" data-score={Math.round(scoreRatio(c) * 100)}>
                    <i className="block h-full rounded-full bg-fg-2" style={{ width: `${scoreRatio(c) * 100}%` }} />
                  </span>
                </span>
              </Tip>
              <IconButton label={tr('미리보기', 'Preview')} tipSide="left" data-testid="shorts-preview" disabled={!onPreviewRange} onClick={() => onPreviewRange?.(c.startMs, c.endMs)}>
                <Play />
              </IconButton>
              <IconButton label={tr('쇼츠 만들기', 'Make short')} tipSide="left" data-testid="shorts-create" disabled={readonly || !!making} onClick={() => void make(c)}>
                {making === c.id ? <LoaderCircle className="dk-spin" /> : <Smartphone />}
              </IconButton>
            </li>
          ))}
        </ol>
      )}
      </details>
    </section>
  );
}
