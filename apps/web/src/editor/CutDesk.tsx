import { useMemo, useState } from 'react';
import { tr } from './theiaLocale.ts';
import { Captions, Eraser, Play, Square, TextCursorInput, Trash2 } from 'lucide-react';
import { durationOf, sequenceCaptions, type EditorProject } from '../../../../contracts/editor.ts';
import { usableRange } from './rangeCut.ts';
import './dock.css';
import './cut-desk.css';
import { Button, EmptyState, IconButton, Input, Tip, cn } from './ui/index.ts';

export interface CutLine {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
}

/** Transcript lines come only from existing captions; nothing is synthesized. */
export function cutLines(project: EditorProject): CutLine[] {
  return sequenceCaptions(project)
    .filter((c) => c.text.trim())
    .map((c) => ({ id: c.id, text: c.text, startMs: c.seqStartMs, endMs: c.seqEndMs }));
}
export function filterLines(lines: CutLine[], query: string): CutLine[] {
  const q = query.trim().toLocaleLowerCase();
  return q ? lines.filter((l) => l.text.toLocaleLowerCase().includes(q)) : lines;
}
export function activeLineId(lines: CutLine[], time: number): string | null {
  return lines.find((l) => time >= l.startMs && time < l.endMs)?.id ?? null;
}
export type RangeState =
  | { ok: true; durMs: number; startMs: number; endMs: number }
  | { ok: false; reason: 'readonly' | 'incomplete' | 'inverted' | 'entire' | 'empty' };
/** Same frame-snapped usable range as Studio's preview/ripple, so the button state matches what will be cut. */
export function rangeState(total: number, inMs: number | null, outMs: number | null, readonly: boolean): RangeState {
  if (readonly) return { ok: false, reason: 'readonly' };
  if (total <= 0) return { ok: false, reason: 'empty' };
  if (inMs === null || outMs === null) return { ok: false, reason: 'incomplete' };
  const r = usableRange({ inMs, outMs }, total);
  if (r) return { ok: true, durMs: r.endMs - r.startMs, ...r };
  return { ok: false, reason: outMs <= inMs ? 'inverted' : inMs <= 0 && outMs >= total ? 'entire' : 'inverted' };
}
const REASON: Record<Exclude<RangeState, { ok: true }>['reason'], string> = {
  readonly: '읽기 전용 프로젝트입니다.',
  empty: '타임라인에 클립이 없습니다.',
  incomplete: 'In과 Out을 모두 지정하세요.',
  inverted: 'Out이 In보다 뒤여야 합니다.',
  entire: '전체 구간은 지울 수 없습니다.',
};
const REASON_EN: typeof REASON = { readonly: 'This project is read-only.', empty: 'The timeline has no clips.', incomplete: 'Set both In and Out.', inverted: 'Out must be after In.', entire: 'You cannot delete the whole timeline.' };
const dur = (ms: number) => tr(`${(ms / 1000).toFixed(3)}초`, `${(ms / 1000).toFixed(3)}s`);
/** mm:ss.mmm: exact integer milliseconds, so non-grid marks are not shown rounded to centiseconds. */
const preciseTime = (ms: number) => {
  const t = Math.max(0, Math.round(ms));
  return `${String(Math.floor(t / 60000)).padStart(2, '0')}:${String(Math.floor(t / 1000) % 60).padStart(2, '0')}.${String(t % 1000).padStart(3, '0')}`;
};

export function CutDesk(props: {
  project: EditorProject;
  time: number;
  marks: { inMs: number | null; outMs: number | null };
  readonly: boolean;
  onSeek: (ms: number) => void;
  onSetRange: (a: number, b: number) => void;
  onMark: (k: 'in' | 'out') => void;
  onClear: () => void;
  onRipple: () => void;
  onPreview: () => void;
  previewing: boolean;
  onAgent: () => void;
}) {
  const { project, time, marks, readonly, onSeek, onSetRange, onMark, onClear, onRipple, onPreview, previewing, onAgent } = props;
  const [query, setQuery] = useState('');
  const lines = useMemo(() => cutLines(project), [project.clips, project.captions]);
  const shown = filterLines(lines, query);
  const active = activeLineId(lines, time);
  const total = durationOf(project);
  const st = rangeState(total, marks.inMs, marks.outMs, readonly);
  const hasRange = marks.inMs !== null || marks.outMs !== null;
  const selected = (l: CutLine) => marks.inMs === l.startMs && marks.outMs === l.endMs;
  const mark = (v: number | null) => (v === null ? '--:--.---' : preciseTime(v));
  const markBtn = 'h-9 min-w-0 flex-1 flex-col items-start justify-center gap-0.5 px-2';
  return (
    <section className="flex min-h-0 min-w-0 flex-col" aria-label={tr('컷 검토', 'Cut review')} data-testid="cut-desk">
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-line p-2.5" role="group" aria-label={tr('In/Out 범위', 'In/Out range')} data-testid="cut-range">
        <div className="flex min-w-0 gap-1">
          <Tip label={tr('In 지정', 'Set In')} action="mark.in">
            <Button className={markBtn} data-testid="cut-in" data-set={marks.inMs !== null} disabled={readonly} onClick={() => onMark('in')} aria-keyshortcuts="I">
              <small className="text-xs text-fg-2">In</small>
              <b className={cn('cd-num font-medium', marks.inMs === null && 'text-fg-3')}>{mark(marks.inMs)}</b>
            </Button>
          </Tip>
          <Tip label={tr('Out 지정', 'Set Out')} action="mark.out">
            <Button className={markBtn} data-testid="cut-out" data-set={marks.outMs !== null} disabled={readonly} onClick={() => onMark('out')} aria-keyshortcuts="O">
              <small className="text-xs text-fg-2">Out</small>
              <b className={cn('cd-num font-medium', marks.outMs === null && 'text-fg-3')}>{mark(marks.outMs)}</b>
            </Button>
          </Tip>
          <div className="flex h-9 min-w-0 flex-1 flex-col justify-center gap-0.5 px-2" data-testid="cut-duration" data-set={st.ok}>
            <small className="text-xs leading-none text-fg-2">{tr('길이', 'Duration')}</small>
            <b className={cn('cd-num text-sm leading-none font-medium', !st.ok && 'text-fg-3')}>{st.ok ? dur(st.durMs) : '—'}</b>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-0.5">
          <IconButton label={previewing ? tr('미리보기 중지', 'Stop preview') : tr('구간 재생', 'Play range')} action="range.play" data-testid="cut-preview" pressed={previewing} disabled={!st.ok && !previewing} onClick={onPreview}>
            {previewing ? <Square /> : <Play />}
          </IconButton>
          <IconButton label={tr('리플 삭제', 'Ripple delete')} action="edit.ripple" data-testid="cut-ripple" disabled={!st.ok} aria-describedby="cd-hint" onClick={onRipple}>
            <Trash2 />
          </IconButton>
          <IconButton label={tr('In/Out 지우기', 'Clear In/Out')} action="mark.clear" data-testid="cut-clear" disabled={!hasRange} onClick={onClear}>
            <Eraser />
          </IconButton>
          <span id="cd-hint" className="ml-auto min-w-0 truncate text-xs text-fg-2" role="status" data-testid="cut-hint">
            {st.ok ? '' : tr(REASON[st.reason], REASON_EN[st.reason])}
          </span>
        </div>
      </div>

      {lines.length === 0 ? (
        <EmptyState
          data-testid="cut-no-captions"
          icon={<Captions />}
          title={tr('자막 없음', 'No captions')}
          action={
            <Button data-testid="cut-agent" disabled={readonly || !project.clips.length} onClick={onAgent}>
              {tr('자동 자막', 'Auto captions')}
            </Button>
          }
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-2 px-2.5 py-2">
            <Input type="search" data-testid="cut-search" aria-label={tr('대본 검색', 'Search transcript')} placeholder={tr('대본 검색', 'Search transcript')} value={query} onChange={(e) => setQuery(e.target.value)} />
            <span className="shrink-0 text-xs text-fg-2 empty:hidden" role="status" aria-live="polite" data-testid="cut-count">{query.trim() ? tr(`${shown.length}/${lines.length}줄`, `${shown.length}/${lines.length} lines`) : ''}</span>
          </div>
          <ol className="cd-lines" tabIndex={0} aria-label={tr('대본', 'Transcript')} data-testid="cut-lines">
            {shown.map((l) => (
              <li key={l.id} className={'cd-line' + (l.id === active ? ' active' : '') + (selected(l) ? ' picked' : '')} data-testid="cut-line" aria-current={l.id === active ? 'true' : undefined}>
                <button type="button" className="cd-seek" onClick={() => onSeek(l.startMs)} aria-label={tr(`${preciseTime(l.startMs)} ${l.text} 위치로 이동`, `Go to ${preciseTime(l.startMs)} ${l.text}`)}>
                  <time>{preciseTime(l.startMs)}</time>
                  <span>{l.text}</span>
                </button>
                <Tip label={tr('이 줄을 In/Out으로', 'Set In/Out to this line')} side="left">
                  <Button variant="ghost" size="icon" className="cd-pick" disabled={readonly} aria-pressed={selected(l)} aria-label={tr(`이 줄을 In/Out으로 선택: ${l.text}`, `Set In/Out to line: ${l.text}`)} onClick={() => onSetRange(l.startMs, l.endMs)}>
                    <TextCursorInput />
                  </Button>
                </Tip>
              </li>
            ))}
            {shown.length === 0 && <li className="p-4 text-center text-sm text-fg-2">{tr('결과 없음', 'No results')}</li>}
          </ol>
        </div>
      )}
    </section>
  );
}
