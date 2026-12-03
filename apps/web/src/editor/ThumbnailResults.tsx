import { useEffect, useRef, useState } from 'react';
import { Check, Download, ImageOff, Images, LoaderCircle, RefreshCw } from 'lucide-react';
import type { EditorProject } from '../../../../contracts/editor.ts';
import type { ThumbConcept } from '../../../../contracts/editor-recommend.ts';
import { snapshotSource } from './exportLogic.ts';
import { WARNING_TEXT, clock, parseThumbCards, useSettled, type ThumbCardView } from './recommend.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import { Button, IconButton, Input, Skeleton, toast } from './ui/index.ts';

/* 썸네일 tab: three recommendations that appear by themselves (POST /api/editor/recommend/thumbnails, local, no model),
 * recomputed in the background once edits have settled. Each card: the rendered 16:9 picture, its concept and a
 * one-line reason from measured numbers, the text (editable: re-renders that card), the source time (click seeks),
 * signals and warnings, and the actions 이걸로 정하기 (stored on the project: the export dialog offers and uploads it),
 * 다른 장면 and download. Nothing is uploaded from here. */

export type ThumbChoiceView = { thumbnailId: string; imageUrl: string; concept: string | null; text: string | null; timeMs: number | null };
export const choiceUrl = (projectId: string) => `/api/editor/projects/${encodeURIComponent(projectId)}/thumbnail-choice`;
export const parseChoice = (v: unknown): ThumbChoiceView | null => {
  const c = (v as { choice?: Record<string, unknown> | null } | null)?.choice;
  return c && typeof c.thumbnailId === 'string' && typeof c.imageUrl === 'string' && c.imageUrl.startsWith('/api/editor/thumbnails/')
    ? { thumbnailId: c.thumbnailId, imageUrl: c.imageUrl, concept: typeof c.concept === 'string' ? c.concept : null, text: typeof c.text === 'string' ? c.text : null, timeMs: typeof c.timeMs === 'number' ? c.timeMs : null } : null;
};
const HEADERS = { 'content-type': 'application/json', 'x-studio-client': 'web' } as const;
type Overrides = { texts: Partial<Record<ThumbConcept, string>>; alts: Partial<Record<ThumbConcept, number>> };
type State = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error'; off?: boolean } | { kind: 'done'; cards: ThumbCardView[]; detector: boolean };
export const SETTLE_MS = 1500;
/** Concepts whose override changed: only those cards show "redrawing" while the others stay as they are. */
export const changedConcepts = (o: Overrides, prev: Overrides) => new Set((['face', 'question', 'keyword'] as const).filter((c) => o.texts[c] !== prev.texts[c] || o.alts[c] !== prev.alts[c]));

export function ThumbnailResults({ project, projectId, onSeek }: { project: EditorProject; projectId: string; onSeek?: (ms: number) => void }) {
  const { t } = useTheiaLocale();
  const source = useSettled(project.clips.length ? snapshotSource(project) : '', SETTLE_MS);
  const [over, setOver] = useState<Overrides>({ texts: {}, alts: {} });
  const prevOver = useRef<Overrides>(over);
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [busy, setBusy] = useState<Set<ThumbConcept>>(new Set());
  const [nonce, setNonce] = useState(0);
  const [choice, setChoice] = useState<ThumbChoiceView | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  // Another project: forget its overrides and read its choice.
  useEffect(() => {
    const none = { texts: {}, alts: {} };
    setOver((o) => (Object.keys(o.texts).length || Object.keys(o.alts).length ? none : o)); prevOver.current = none; setChoice(null);
    const ac = new AbortController();
    fetch(choiceUrl(projectId), { signal: ac.signal }).then(async (r) => { if (r.ok) setChoice(parseChoice(await r.json())); }).catch(() => {});
    return () => ac.abort();
  }, [projectId]);
  // The recommendations: whenever the settled project, an override or the quiet refresh changes. Never a required click.
  useEffect(() => {
    if (!source) { setState({ kind: 'idle' }); return; }
    const ac = new AbortController();
    const only = changedConcepts(over, prevOver.current);
    prevOver.current = over;
    if (only.size) setBusy(only); else setState((s) => (s.kind === 'done' ? s : { kind: 'loading' }));
    fetch('/api/editor/recommend/thumbnails', { method: 'POST', headers: HEADERS, signal: ac.signal, body: `{"project":${source},${JSON.stringify(over).slice(1)}` })
      .then(async (r) => {
        if (r.status === 404 || r.status === 501) return setState({ kind: 'error', off: true });
        if (!r.ok) throw new Error(String(r.status));
        const got = parseThumbCards(await r.json());
        setState({ kind: 'done', cards: got.cards, detector: got.detector });
      })
      .catch(() => { if (!ac.signal.aborted) setState((s) => (s.kind === 'done' ? s : { kind: 'error' })); })
      .finally(() => { if (!ac.signal.aborted) setBusy(new Set()); });
    return () => ac.abort();
  }, [source, over, nonce]);

  const use = async (c: ThumbCardView) => {
    if (!c.thumbnailId || saving) return;
    setSaving(c.thumbnailId);
    try {
      const same = choice?.thumbnailId === c.thumbnailId;
      const r = await fetch(choiceUrl(projectId), same ? { method: 'DELETE', headers: { 'x-studio-client': 'web' } } : { method: 'PUT', headers: HEADERS, body: JSON.stringify({ thumbnailId: c.thumbnailId, concept: c.concept }) });
      if (!r.ok) throw new Error(String(r.status));
      setChoice(parseChoice(await r.json()));
      toast(same ? t('정한 썸네일을 풀었습니다', 'Thumbnail choice cleared') : t('이 썸네일로 정했습니다 · 내보내기에서 씁니다', 'Thumbnail chosen · used on export'));
    } catch { toast.error(t('썸네일을 정하지 못했습니다. 프로젝트가 저장됐는지 확인하세요.', 'Could not save the choice. Check that the project is saved.')); }
    finally { setSaving(null); }
  };
  const editText = (c: ThumbConcept, text: string) => setOver((o) => ({ ...o, texts: { ...o.texts, [c]: text } }));
  const another = (c: ThumbConcept) => setOver((o) => ({ ...o, alts: { ...o.alts, [c]: Math.min(8, (o.alts[c] ?? 0) + 1) } }));
  const loading = state.kind === 'loading' || (state.kind === 'idle' && !!project.clips.length);

  return <section className="th-thumbs" data-testid="thumb-results" aria-label={t('썸네일 추천', 'Thumbnail recommendations')} aria-busy={loading || busy.size > 0}>
    <div className="th-thumbs-bar">
      <span className="ed-dim">{t('추천 3가지 · 이 Mac에서 계산 · 올리지 않음', 'Three picks · computed on this Mac · not uploaded')}</span>
      <IconButton label={t('추천 새로 고침', 'Refresh recommendations')} data-testid="thumb-refresh" disabled={!source || loading} onClick={() => setNonce((n) => n + 1)}>
        {loading ? <LoaderCircle className="dk-spin" /> : <RefreshCw />}
      </IconButton>
    </div>
    {choice && <div className="th-choice" data-testid="thumb-choice">
      <img src={choice.imageUrl} alt="" />
      <span>{t('정한 썸네일', 'Chosen thumbnail')}{choice.text ? ` · ${choice.text}` : ''}</span>
    </div>}
    {!project.clips.length && <p className="th-thumbs-note" data-testid="thumb-empty">{t('클립을 넣으면 추천이 나타납니다.', 'Add a clip and recommendations appear here.')}</p>}
    {state.kind === 'error' && <p className="th-thumbs-note" role="alert" data-testid="thumb-error">{state.off ? t('이 서버에서는 썸네일 추천을 쓸 수 없습니다.', 'Thumbnail recommendations are off on this server.') : t('추천을 만들지 못했습니다. 새로 고침을 눌러 다시 시도하세요.', 'Could not make recommendations. Press refresh to try again.')}</p>}
    {loading && <div className="th-recs" data-testid="thumb-loading">{[0, 1, 2].map((i) => <Skeleton key={i} className="aspect-video w-full rounded-md" />)}<p className="th-thumbs-note" role="status">{t('장면을 재는 중…', 'Measuring frames…')}</p></div>}
    {state.kind === 'done' && <>
      {!state.detector && <p className="th-thumbs-note" data-testid="thumb-no-detector">{t('이 서버에는 얼굴 인식이 없어 얼굴 크기와 눈은 재지 않았습니다.', 'This server has no face detector: face size and eyes were not measured.')}</p>}
      <ol className="th-recs" aria-label={t('썸네일 추천', 'Thumbnail recommendations')}>
        {state.cards.map((c) => <Card key={c.concept} card={c} chosen={!!c.thumbnailId && choice?.thumbnailId === c.thumbnailId} busy={busy.has(c.concept)} saving={saving === c.thumbnailId}
          onText={(v) => editText(c.concept, v)} onAnother={() => another(c.concept)} onUse={() => void use(c)} onSeek={onSeek} />)}
      </ol>
    </>}
  </section>;
}

function Card({ card: c, chosen, busy, saving, onText, onAnother, onUse, onSeek }: { card: ThumbCardView; chosen: boolean; busy: boolean; saving: boolean; onText: (v: string) => void; onAnother: () => void; onUse: () => void; onSeek?: (ms: number) => void }) {
  const { t, locale } = useTheiaLocale();
  const L = (b: { ko: string; en: string }) => (locale === 'en' ? b.en : b.ko);
  const [draft, setDraft] = useState(c.text);
  useEffect(() => setDraft(c.text), [c.text]);
  const commit = () => { const v = draft.trim(); if (v && v !== c.text && [...v].length <= 40) onText(v); else setDraft(c.text); };
  const s = c.signals;
  const signals = [
    s.sharpness !== null && { k: t('선명도', 'Sharpness'), v: s.sharpness.toFixed(2) },
    { k: t('얼굴 크기', 'Face size'), v: s.faceHeight !== null ? `${Math.round(s.faceHeight * 100)}%` : c.face.status === 'unavailable' ? t('측정 안 됨', 'not measured') : t('없음', 'none') },
    s.eyesOpen !== null && { k: t('눈', 'Eyes'), v: s.eyesOpen ? t('뜸', 'open') : t('감김', 'closed') },
    { k: t('문구', 'Text'), v: t(`${s.words}단어 · ${s.chars}자`, `${s.words} words · ${s.chars} chars`) },
    { k: t('글자 대비', 'Text contrast'), v: s.contrast !== null ? `${s.contrast}:1` : t('측정 안 됨', 'not measured') },
  ].filter(Boolean) as { k: string; v: string }[];
  return <li className="th-rec" data-testid="thumb-rec" data-concept={c.concept} data-status={c.status} data-chosen={chosen || undefined} aria-busy={busy || undefined}>
    <div className="th-rec-head"><b data-testid="thumb-rec-type">{L(c.label)}</b>{chosen && <span className="th-rec-chosen" data-testid="thumb-rec-chosen"><Check aria-hidden="true" />{t('정함', 'Chosen')}</span>}</div>
    <div className="th-rec-pic">
      {c.status === 'ok' && c.imageUrl ? <img src={c.imageUrl} alt={t(`${L(c.label)} 썸네일: ${c.text}`, `${L(c.label)} thumbnail: ${c.text}`)} draggable={false} data-testid="thumb-rec-img" />
        : <div className="th-rec-missing" data-testid="thumb-rec-missing"><ImageOff aria-hidden="true" /><span>{L(c.reason) || t('그리지 못했습니다', 'Not drawn')}</span></div>}
      {busy && <span className="th-rec-busy" role="status"><LoaderCircle className="dk-spin" aria-hidden="true" />{t('다시 그리는 중', 'Redrawing')}</span>}
    </div>
    {c.status === 'ok' && <p className="th-rec-why" data-testid="thumb-rec-why">{L(c.reason)}</p>}
    <label className="th-rec-text"><span className="sr-only">{t(`${L(c.label)} 문구`, `${L(c.label)} text`)}</span>
      <Input data-testid="thumb-rec-text" value={draft} maxLength={40} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } if (e.key === 'Escape') setDraft(c.text); }} />
    </label>
    <dl className="th-rec-signals" data-testid="thumb-rec-signals">
      {c.timeMs !== null && <div><dt>{t('장면', 'Frame')}</dt><dd><button type="button" data-testid="thumb-rec-time" className="th-rec-time" onClick={() => onSeek?.(c.timeMs!)} aria-label={t(`${clock(c.timeMs)}로 이동`, `Go to ${clock(c.timeMs)}`)}>{clock(c.timeMs)}</button></dd></div>}
      {signals.map((x) => <div key={x.k}><dt>{x.k}</dt><dd>{x.v}</dd></div>)}
    </dl>
    {c.warnings.length > 0 && <ul className="th-rec-warn" data-testid="thumb-rec-warnings" aria-label={t('경고', 'Warnings')}>{c.warnings.map((w) => <li key={w}>{L(WARNING_TEXT[w] ?? { ko: w, en: w })}</li>)}</ul>}
    <div className="th-rec-actions">
      <Button size="sm" data-testid="thumb-rec-use" disabled={c.status !== 'ok' || saving} aria-pressed={chosen} onClick={onUse}>
        {saving ? <LoaderCircle className="dk-spin" /> : <Check />}{chosen ? t('정함 · 풀기', 'Chosen · clear') : t('이걸로 정하기', 'Use this')}
      </Button>
      <Button size="sm" variant="ghost" data-testid="thumb-rec-another" disabled={busy || c.status === 'no_frames'} onClick={onAnother}><Images />{t('다른 장면', 'Another frame')}</Button>
      {c.imageUrl && <a className="th-rec-dl" data-testid="thumb-rec-download" href={c.imageUrl} download={`thumbnail-${c.concept}.jpg`} aria-label={t('내려받기', 'Download')} title={t('내려받기', 'Download')}><Download aria-hidden="true" /></a>}
    </div>
  </li>;
}
