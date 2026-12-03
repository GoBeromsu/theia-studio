import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, EyeOff, LoaderCircle, Play, RefreshCw, Smartphone } from 'lucide-react';
import type { EditorProject, ProjectFile } from '../../../../contracts/editor.ts';
import { markOverlaps, nudgeEdge, scoreShortRange, type RecommendTerm } from '../../../../contracts/editor-recommend.ts';
import { api, errorText } from '../lib/api.ts';
import { snapshotSource } from './exportLogic.ts';
import { PART_LABEL, WARNING_TEXT, clock, parseShortRows, partRatio, readDismissed, rowKey, useSettled, writeDismissed, type ShortRowView } from './recommend.ts';
import type { TimelineBand } from './Timeline.tsx';
import { useTheiaLocale } from './theiaLocale.ts';
import { Button, EmptyState, IconButton, toast } from './ui/index.ts';

/* Recommended shorts: computed by the local server (POST /editor/recommend/shorts, no model) once edits settle, ranked
 * with the score split into named parts. Each row previews In->Out in the monitor, is drawn on the timeline as a quiet
 * band, can have its edges nudged to the neighbouring sentence boundary (re-scored here with the same contract), and
 * becomes ONE vertical draft with 쇼츠로 만들기. 무시 hides a row for this version of the project. */

type Props = {
  project: EditorProject; projectId: string; readonly?: boolean; template?: string;
  onPreviewRange?: (startMs: number, endMs: number) => void;
  onOpenProject?: (id: string) => void;
  onBands?: (bands: TimelineBand[]) => void;
};
export const SHORTS_SETTLE_MS = 1500;
type Result = { rows: ShortRowView[]; terms: RecommendTerm[]; key: string };
/** Rows as shown: nudged ranges re-scored with the contract, dismissed ones removed, overlaps recomputed. Pure. */
export function shownRows(project: EditorProject, base: readonly ShortRowView[], terms: readonly RecommendTerm[], edits: Record<string, { startMs: number; endMs: number }>, dismissed: readonly string[]) {
  const rows = base.filter((r) => !dismissed.includes(rowKey(r))).map((r) => {
    const e = edits[rowKey(r)];
    return { id: rowKey(r), row: e ? { ...scoreShortRange(project, e, terms), overlapsWith: [] } : r };
  });
  const marked = markOverlaps(rows.map((x) => x.row));
  return rows.map((x, i) => ({ id: x.id, row: marked[i]! as ShortRowView, nudged: !!edits[x.id] }));
}

export function ShortsRecommendations({ project, projectId, readonly = false, template, onPreviewRange, onOpenProject, onBands }: Props) {
  const { t, locale } = useTheiaLocale();
  const L = (b: { ko: string; en: string }) => (locale === 'en' ? b.en : b.ko);
  const source = useSettled(project.clips.length ? snapshotSource(project) : '', SHORTS_SETTLE_MS);
  const [res, setRes] = useState<Result | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [edits, setEdits] = useState<Record<string, { startMs: number; endMs: number }>>({});
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [hover, setHover] = useState<string | null>(null), [making, setMaking] = useState<string | null>(null), [nonce, setNonce] = useState(0);
  useEffect(() => { setRes(null); setEdits({}); setError(''); }, [projectId]);
  useEffect(() => {
    if (!source) { setRes(null); return; }
    let on = true;
    setLoading(true);
    api.post<unknown>('/editor/recommend/shorts', JSON.parse(`{"project":${source}}`))
      .then((v) => { if (!on) return; const got = parseShortRows(v); setRes(got); setEdits({}); setDismissed(readDismissed(projectId, got.key)); setError(''); })
      .catch((e) => { if (on) setError(errorText(e)); })
      .finally(() => { if (on) setLoading(false); });
    return () => { on = false; };
  }, [source, nonce]);
  const rows = useMemo(() => (res ? shownRows(project, res.rows, res.terms, edits, dismissed) : []), [res, edits, dismissed, project]);
  useEffect(() => { onBands?.(rows.map((r, i) => ({ id: r.id, startMs: r.row.startMs, endMs: r.row.endMs, active: hover === r.id, label: t(`추천 쇼츠 ${i + 1}`, `Recommended short ${i + 1}`) }))); }, [rows, hover]);
  useEffect(() => () => onBands?.([]), []);

  const nudge = (id: string, r: ShortRowView, edge: 'start' | 'end', dir: -1 | 1) => {
    const at = nudgeEdge(project, edge === 'start' ? r.startMs : r.endMs, edge, dir);
    if (at === null) return;
    const next = edge === 'start' ? { startMs: at, endMs: r.endMs } : { startMs: r.startMs, endMs: at };
    if (next.endMs - next.startMs < 1000) return;
    setEdits((e) => ({ ...e, [id]: next }));
  };
  const dismiss = (id: string) => { if (!res) return; const next = [...dismissed, id]; setDismissed(next); writeDismissed(projectId, res.key, next); };
  const make = async (id: string, r: ShortRowView) => {
    if (making || readonly) return;
    setMaking(id);
    try {
      const file = await api.post<ProjectFile>('/editor/shorts/create', { projectId, project, startMs: r.startMs, endMs: r.endMs, ...(template ? { template } : {}) });
      toast(t('쇼츠 초안 하나를 만들었습니다', 'Made one shorts draft'));
      onOpenProject?.(file.id);
    } catch (e) { toast.error(errorText(e)); }
    finally { setMaking(null); }
  };

  return <section className="sr-recs" aria-label={t('추천 쇼츠', 'Recommended shorts')} data-testid="shorts-recs" aria-busy={loading}>
    <div className="sr-bar">
      <span className="ed-dim">{t('추천 구간 · 이 Mac에서 계산', 'Recommended segments · computed on this Mac')}</span>
      <IconButton label={t('추천 새로 고침', 'Refresh recommendations')} data-testid="shorts-recs-refresh" disabled={!source || loading} onClick={() => setNonce((n) => n + 1)}>
        {loading ? <LoaderCircle className="dk-spin" /> : <RefreshCw />}
      </IconButton>
    </div>
    {error && <p className="sr-note" role="alert" data-testid="shorts-recs-error">{t('추천을 만들지 못했습니다: ', 'Could not recommend: ')}{error}</p>}
    {!project.clips.length ? <EmptyState icon={<Smartphone />} title={t('클립을 넣으면 추천이 나타납니다', 'Add a clip and recommendations appear')} data-testid="shorts-recs-empty" />
      : !res ? <p className="sr-note" role="status" data-testid="shorts-recs-loading">{t('구간을 재는 중…', 'Measuring segments…')}</p>
      : !rows.length ? <p className="sr-note" data-testid="shorts-recs-none">{res.rows.length ? t('추천을 모두 숨겼습니다.', 'All recommendations hidden.') : t('쇼츠로 쓸 만한 구간을 찾지 못했습니다.', 'No segment stands alone as a short.')}</p>
      : <ol className="sr-list" aria-label={t('추천 쇼츠', 'Recommended shorts')}>
        {rows.map(({ id, row: r, nudged }, i) => <li key={id} className="sr-row" data-testid="shorts-rec" data-range={`${r.startMs}-${r.endMs}`} data-active={hover === id || undefined}
          onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover((h) => (h === id ? null : h))} onFocus={() => setHover(id)}>
          <div className="sr-head">
            <span className="sr-n">{i + 1}</span>
            <button type="button" className="sr-range" data-testid="shorts-rec-preview" onClick={() => onPreviewRange?.(r.startMs, r.endMs)} aria-label={t(`${clock(r.startMs)}부터 ${clock(r.endMs)}까지 미리보기`, `Preview ${clock(r.startMs)} to ${clock(r.endMs)}`)}>
              <Play aria-hidden="true" /><span data-testid="shorts-rec-range">{clock(r.startMs)} – {clock(r.endMs)}</span>
            </button>
            <span className="sr-len" data-testid="shorts-rec-length">{t(`${Math.round((r.endMs - r.startMs) / 1000)}초`, `${Math.round((r.endMs - r.startMs) / 1000)}s`)}</span>
            <span className="sr-score" data-testid="shorts-rec-score" aria-label={t(`점수 ${Math.round(r.score)}/100`, `Score ${Math.round(r.score)}/100`)}>{Math.round(r.score)}<small>/100</small></span>
          </div>
          {r.hookLine && <p className="sr-hook" data-testid="shorts-rec-hook">“{r.hookLine}”</p>}
          {r.excerpt && <p className="sr-excerpt" data-testid="shorts-rec-excerpt">{r.excerpt}</p>}
          <dl className="sr-parts" data-testid="shorts-rec-parts">
            {(Object.keys(PART_LABEL) as (keyof typeof PART_LABEL)[]).map((k) => <div key={k} data-part={k}><dt>{L(PART_LABEL[k])}</dt><dd><i style={{ width: `${partRatio(k, r.parts[k]) * 100}%` }} /><span>{Math.round(r.parts[k])}</span></dd></div>)}
          </dl>
          <p className="sr-why" data-testid="shorts-rec-why">{L(r.why)}{nudged ? t(' (가장자리 조정함)', ' (edges adjusted)') : ''}</p>
          {r.warnings.length > 0 && <ul className="sr-warn" data-testid="shorts-rec-warnings" aria-label={t('경고', 'Warnings')}>{r.warnings.map((w) => <li key={w}>{L(WARNING_TEXT[w] ?? { ko: w, en: w })}{w === 'overlaps' && r.overlapsWith.length ? ` (${r.overlapsWith.map((j) => j + 1).join(', ')})` : ''}</li>)}</ul>}
          <div className="sr-actions">
            <span className="sr-nudge" role="group" aria-label={t('시작 조정', 'Adjust start')}>
              <IconButton label={t('시작을 앞 문장으로', 'Start at the previous sentence')} data-testid="shorts-rec-start-earlier" onClick={() => nudge(id, r, 'start', -1)}><ChevronLeft /></IconButton>
              <span className="ed-dim">{t('시작', 'In')}</span>
              <IconButton label={t('시작을 다음 문장으로', 'Start at the next sentence')} data-testid="shorts-rec-start-later" onClick={() => nudge(id, r, 'start', 1)}><ChevronRight /></IconButton>
            </span>
            <span className="sr-nudge" role="group" aria-label={t('끝 조정', 'Adjust end')}>
              <IconButton label={t('끝을 앞 문장으로', 'End at the previous sentence')} data-testid="shorts-rec-end-earlier" onClick={() => nudge(id, r, 'end', -1)}><ChevronLeft /></IconButton>
              <span className="ed-dim">{t('끝', 'Out')}</span>
              <IconButton label={t('끝을 다음 문장으로', 'End at the next sentence')} data-testid="shorts-rec-end-later" onClick={() => nudge(id, r, 'end', 1)}><ChevronRight /></IconButton>
            </span>
            <IconButton label={t('무시', 'Dismiss')} data-testid="shorts-rec-dismiss" onClick={() => dismiss(id)}><EyeOff /></IconButton>
            <Button size="sm" data-testid="shorts-rec-make" disabled={readonly || !!making} onClick={() => void make(id, r)}>
              {making === id ? <LoaderCircle className="dk-spin" /> : <Smartphone />}{t('쇼츠로 만들기', 'Make this short')}
            </Button>
          </div>
        </li>)}
      </ol>}
  </section>;
}
