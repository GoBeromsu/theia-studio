import { memo, startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type PointerEvent as PE, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, BookOpen, Captions, Magnet, MousePointer2, MoveHorizontal, Pencil, Plus, Redo2, Repeat1, Scissors, SquareSplitHorizontal, Trash2, Undo2, Volume2, VolumeX, X, ZoomIn, ZoomOut, ListX, Blend, Bookmark, Languages, Layers, MessageSquare, MousePointerClick, PanelBottom, Quote, Type, Zap, ArrowUpDown, AudioLines, Film, Music, Shapes } from 'lucide-react';
import { frameShownAt } from '../../../../contracts/editor-motion.ts';
import { CAPTION_LANGS, sequenceCaptions, sequenceMarkers, sequenceMusic, sequenceOverlays, type CaptionLang, type EditorAsset, type EditorClip, type EditorMusicClip, type EditorOverlay, type EditorProject } from '../../../../contracts/editor.ts';
import type { EditorGraphicKind } from '../../../../contracts/editor-motion.ts';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import { activeAudio, gainLinear } from '../../../../contracts/editor-audio.ts';
import { clamp, FPS, frameUrls, gainLabel, indexSequence, maxZoom, overlayDefault, overlayRoom, overlaySelection, overlaySlot, packRows, proposalMarks, retimeGraphic, sequenceEnd, spanAt, stepScale, timecode, trimmed, viewWindow, wheelIntent, zoomAround, type ProposalChange, type ProposalMark, type Span } from './timelineTransport.ts';
import { useStudio } from './studioShared.ts';
import { useWaveformPeaks } from './useWaveformPeaks.ts';
import { compareGraphics, GraphicInspector, graphicLane, graphicNames, graphicSeekMs, reviseGraphic } from './GraphicInspector.tsx';
import { usableRange } from './rangeCut.ts';
import { bladeCut, formatDelta, frameDelta, guideLabel, nearestTarget, SNAP_PX, SNAP_PX_TOUCH, snapTargets, snapTime, type SnapKind, type SnapResult } from './timelineSnap.ts';
import { GraphicGallery, type GraphicInsert } from './GraphicGallery.tsx';
import { AgentPresence, type PresenceAgent } from './AgentPresence.tsx';
import type { SilenceData } from './timelineTransport.ts';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger, IconButton, Popover, PopoverContent, PopoverTrigger, Slider, Tip } from './ui/index.ts';
import './timeline.css';
import { tr } from './theiaLocale.ts';
import { TimelineItemMenu, type ItemApi, type ItemTarget } from './TimelineItemMenu.tsx';

/** Optional cut workbench: In/Out range marks (sequence ms), ripple range delete, range preview and blade. */
export type TimelineWorkbench = {
  marks: { inMs: number | null; outMs: number | null };
  onMark: (which: 'in' | 'out') => void; onClear: () => void; onRipple: () => void; onPreview: () => void;
  onBladeAt: (ms: number) => void; editable: boolean; previewing: boolean;
};

export type TimelineProps = {
  project: EditorProject; baseline?: EditorProject; assets: EditorAsset[]; time: number; selectedId: string | null;
  onGraphicsChange?: (project: EditorProject) => void;
  onSeek: (ms: number) => void; onSelect: (id: string) => void; onCaption: (id: string) => void;
  onSplit: () => void; onDelete: () => void; onTrim: (id: string, inMs: number, outMs: number) => void;
  onReorder: (fromId: string, toIndex: number) => void; onAddAsset: (assetId: string) => void; onAddCaption: () => void;
  onUndo: () => void; onRedo: () => void; canUndo: boolean; canRedo: boolean;
  workbench?: TimelineWorkbench;
  /** Ruler markers in sequence ms. Default: derived from project.markers (they follow their clip). */
  markers?: TimelineMarker[];
  /** Marker click / Enter. Default: onSeek(marker.seqMs). */
  onMarkerSeek?: (marker: TimelineMarker) => void;
  /** Controlled snapping (keyboard S). Uncontrolled when `snap` is undefined. */
  snap?: boolean; onSnap?: (next: boolean) => void;
  /** Controlled tool (keyboard V/A, C/B). Uncontrolled when `tool` is undefined. */
  tool?: TimelineTool; onTool?: (next: TimelineTool) => void;
  /** Bump `id` to run one zoom step from outside (keyboard = / - / fit). */
  zoomRequest?: { id: number; op: 'in' | 'out' | 'fit' };
  /** Deterministic edits from the timeline itself (music lane, graphic gallery). One call = one undo step. Absent = those are read-only. */
  onCommands?: (commands: EditorCommand[]) => boolean | void;
  /** Crew agents at work (CrewJob.agents): named cursors replay each agent's steps over the lanes. */
  presence?: readonly PresenceAgent[];
  /** 작업 모습 보기. false = no agent overlay. Default true. */
  showAgentsAtWork?: boolean;
  /** Known silence per clip (sequence ms): with it the preview ducks music, without it ducking is export-only. */
  silence?: SilenceData;
  /** Quiet marker bands (sequence ms), e.g. recommended shorts segments; `active` draws one a little stronger. */
  bands?: readonly TimelineBand[];
};
export type TimelineBand = { id: string; startMs: number; endMs: number; active?: boolean; label?: string };
export type TimelineMarker = { id: string; seqMs: number; label: string };
export type TimelineTool = 'select' | 'blade' | 'ripple' | 'slip';
/** Toolbar text button (In, Out): the words are the control; the tooltip carries the full name and key. */
function TextTool({ name, label, action, testId, disabled, onClick }: { name: string; label: string; action?: string; testId?: string; disabled?: boolean; onClick: () => void }) {
  const button = <Button variant="ghost" aria-label={name} data-testid={testId} disabled={disabled} onClick={onClick}>{label}</Button>;
  return <Tip label={name} action={action}>{disabled ? <span data-ui="tip-anchor" className="inline-flex">{button}</span> : button}</Tip>;
}
/** React events bubble through portals: a press inside the menu must not reach the lane (it would scrub). */
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const MUSIC_GAINS = [0, -6, -12, -18, -24], MUSIC_FADES = [0, 500, 1000, 2000], MUSIC_MIN_MS = 100;
const fadeName = (ms: number) => ms ? `${ms / 1000}초` : '없음';
type MusicDraft = { id: string; startMs: number; inMs: number; outMs: number };
/** A clip placed in sequence time that does not ripple: music (A2) or an overlay (V2/V3). */
type Placed = Pick<EditorMusicClip, 'id' | 'assetId' | 'startMs' | 'inMs' | 'outMs'> & { lane?: 2 | 3 };
type MusicGesture = { pid: number; kind: 'music' | 'overlay'; mode: 'move' | 'in' | 'out'; x: number; moved: boolean; touch: boolean; clip: Placed; draft: MusicDraft; el: HTMLElement; lane?: 2 | 3 };
type GraphicGesture = { pid: number; id: string; mode: 'move' | 'in' | 'out'; x: number; moved: boolean; touch: boolean; start: number; end: number; lo: number; hi: number; el: HTMLElement; dStart: number; dEnd: number };
/** Sequence time as a CSS length: the plane carries --tl-s (px per ms), so a zoom is one property write, not a re-render. */
const at = (ms: number) => `calc(var(--tl-s) * ${Math.round(ms * 1000) / 1000}px)`;
/** Below this width a graphic is a marker chip. */
const CHIP_PX = 28, CHIP_W = 20;
/** Level of detail. An item drawn narrower than LOD_PX is not a clip of its own: neighbours join one calm bar (a run).
 * A run breaks at a gap longer than RUN_GAP_MS, but never at a gap too thin to see (RUN_GAP_PX), so the number of
 * runs is bounded by the lane's width in pixels, not by the number of items. */
export const LOD_PX = 28, CLIP_LOD_PX = 12, RUN_GAP_MS = 1500, RUN_GAP_PX = 6, CLUSTER_W = 30;
export type Run<T> = { start: number; end: number; items: T[] };
/** `items` sorted by start. `keep` forces an item to stay a real clip (selected, under review, being dragged). */
export function lodRuns<T>(items: readonly T[], range: (item: T) => readonly [number, number], scale: number, o: { minPx: number; gapMs: number; keep?: (item: T) => boolean }): { clips: T[]; runs: Run<T>[] } {
  const clips: T[] = [], runs: Run<T>[] = [], gap = Math.max(o.gapMs, RUN_GAP_PX / Math.max(scale, 1e-9));
  let run: Run<T> | null = null;
  for (const item of items) {
    const [a, b] = range(item);
    if ((b - a) * scale >= o.minPx || o.keep?.(item)) { clips.push(item); run = null; continue; }
    if (run && a - run.end <= gap) { run.end = Math.max(run.end, b); run.items.push(item); }
    else runs.push(run = { start: a, end: b, items: [item] });
  }
  return { clips, runs };
}
/** Marker chips that would sit on top of each other become one counted chip. `items` sorted by start. */
export function clusterChips<T extends { seqStartMs: number; seqEndMs: number; chip: boolean }>(items: readonly T[], scale: number): (T & { cluster?: T[] })[] {
  const out: (T & { cluster?: T[] })[] = [], reach = (CLUSTER_W + 2) / Math.max(scale, 1e-9);
  let open: (T & { cluster?: T[] }) | null = null;
  for (const g of items) {
    if (!g.chip) { out.push(g); continue; }
    if (open && g.seqStartMs - open.seqStartMs < reach) { (open.cluster ??= [{ ...open }]).push(g); open.seqEndMs = Math.max(open.seqEndMs, g.seqEndMs); }
    else out.push(open = { ...g });
  }
  return out;
}
/** Hairline cut marks of a run as one background image; marks closer than 4 px to the last one are left out. */
export function cutMarks(cuts: readonly number[], start: number, end: number, scale: number): string | undefined {
  const len = Math.max(1, end - start), stops: string[] = []; let last = -Infinity;
  for (const c of cuts) {
    if (c <= start || c >= end || (c - last) * scale < 4 || stops.length >= 4 * 240) continue;
    last = c; const p = `${Math.round((c - start) / len * 1e5) / 1e3}%`;
    stops.push(`transparent ${p}`, `var(--tl-cut) ${p}`, `var(--tl-cut) calc(${p} + 1px)`, `transparent calc(${p} + 1px)`);
  }
  return stops.length ? `linear-gradient(90deg, ${stops.join(', ')})` : undefined;
}
type RunItem = { start: number; end: number; label: string };
/** Right-click on a merged bar: there is no single item to act on, so the menu offers to zoom until there is. */
function ZoomMenu({ title, onZoom, onOpen, children }: { title: string; onZoom: () => void; onOpen?: () => void; children: ReactNode }) {
  return <ContextMenu onOpenChange={o => { if (o) onOpen?.(); }}><ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
    <ContextMenuContent data-testid="tl-run-menu" onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onClick={stop}>
      <ContextMenuLabel className="max-w-[220px] truncate">{title}</ContextMenuLabel>
      <ContextMenuItem icon={<ZoomIn/>} data-testid="tl-run-zoom" onSelect={onZoom}>{tr('여기로 확대', 'Zoom here')}</ContextMenuItem>
    </ContextMenuContent></ContextMenu>;
}
/** One calm bar for a run of items too narrow to draw. Hover names the item under the pointer; a press is the lane's
 * own press (seek, blade) or `onDown`; right-click or Enter zooms in until the items are clips again. */
function MergedRun({ kind, name, start, end, items, label, ticks, style, children, onDown, onZoom }: {
  kind: 'caption' | 'clip'; name: string; start: number; end: number; items: readonly RunItem[]; label: boolean; ticks: boolean; style?: CSSProperties; children?: ReactNode;
  onDown?: (e: PE, index: number) => void; onZoom: (ms: number, clientX: number | null, itemMs: number) => void }) {
  const [tip, setTip] = useState<{ x: number; y: number; text: string; host: Element } | null>(null), last = useRef<{ ms: number; x: number | null; len: number }>({ ms: (start + end) / 2, x: null, len: 0 });
  function under(e: { clientX: number; currentTarget: Element }) {
    const r = e.currentTarget.getBoundingClientRect(), ms = start + clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1) * (end - start);
    let index = 0, far = Infinity;
    for (let i = 0; i < items.length; i++) { const it = items[i]!, d = ms < it.start ? it.start - ms : ms >= it.end ? ms - it.end : 0; if (d < far) { far = d; index = i; } if (!d) break; }
    return { ms, index, item: items[index], top: r.top };
  }
  const mean = (end - start) / Math.max(1, items.length);
  return <><ZoomMenu title={`${name} ${items.length} · ${timecode(start)}–${timecode(end)}`} onOpen={() => setTip(null)} onZoom={() => onZoom(last.current.ms, last.current.x, last.current.len || mean)}>
    <button type="button" className={`ed-tl-run ed-tl-run-${kind}`} data-run={kind} data-count={items.length} data-ticks={ticks || undefined} data-testid={`tl-${kind}-run`} data-seq-start-ms={start} data-seq-end-ms={end}
      style={{ left: at(start), width: at(end - start), '--tl-run-n': items.length, ...style } as CSSProperties}
      aria-label={`${name} ${items.length}${tr('개 묶음', ' merged')} · ${timecode(start)}–${timecode(end)} · ${tr('Enter: 여기로 확대', 'Enter: zoom here')}`}
      onPointerDown={e => { setTip(null); if (onDown && e.button === 0 && !e.ctrlKey) onDown(e, under(e).index); }}
      onPointerMove={e => { if (e.buttons || e.pointerType === 'touch') return; const u = under(e); if (!u.item) return;
        const text = `${u.item.label} · ${timecode(u.item.start)}`, x = e.clientX, host = e.currentTarget.closest('.ed-app') ?? document.body; setTip(t => t && t.text === text && Math.abs(t.x - x) < 2 ? t : { x, y: u.top, text, host }); }}
      onPointerLeave={() => setTip(null)}
      onContextMenu={e => { const u = under(e); last.current = { ms: u.ms, x: e.clientX, len: u.item ? u.item.end - u.item.start : 0 }; }}
      onClick={e => { if (e.detail === 0) onZoom((start + end) / 2, null, mean); }}>
      {children}{label && <span className="ed-tl-run-label">{name} {items.length}</span>}
    </button></ZoomMenu>
    {tip && createPortal(<div className="ed-tl-run-tip" role="tooltip" data-testid="tl-run-tip" style={{ left: tip.x, top: tip.y }}>{tip.text}</div>, tip.host)}</>;
}
/** Poster tiles across a run of very short clips: one continuous strip, a tile per ~78 px. */
function RunStrip({ spans, start, end, width }: { spans: readonly Span[]; start: number; end: number; width: number }) {
  const n = clamp(Math.ceil(width / 78), 1, 40);
  return <span className="ed-tl-frames" aria-hidden="true">{Array.from({ length: n }, (_, i) => {
    const ms = start + (i + 0.5) / n * (end - start), s = spans.find(x => ms < x.end) ?? spans.at(-1), src = s ? frameUrls(s, 1)[0] : undefined;
    return src ? <img key={i} src={src} alt="" loading="lazy" draggable={false} style={{ left: `${i / n * 100}%`, width: `${100 / n}%` }}/> : null;
  })}</span>;
}
const KIND_ICON: Record<EditorGraphicKind, typeof Type> = { title: Type, 'lower-third': PanelBottom, callout: MessageSquare, hook: Zap, quote: Quote, chapter: Bookmark, cta: MousePointerClick, term: BookOpen };
const LANG_NAMES: Record<CaptionLang, string> = { en: 'English', ko: '한국어', ja: '日本語', zh: '中文', es: 'Español', de: 'Deutsch', fr: 'Français', vi: 'Tiếng Việt', id: 'Indonesia', pt: 'Português' };
/** G1 "+": the template gallery in a popover; inserting closes it. */
function GraphicAdd({ aspect, room, onInsert }: { aspect: EditorProject['aspect']; room: number; onInsert: (g: GraphicInsert) => void }) {
  const [open, setOpen] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <Tip label={tr('그래픽 추가', 'Add graphic')} disabled={open}><span data-ui="tip-anchor" className="inline-flex"><PopoverTrigger asChild><Button variant="ghost" size="icon" aria-label={tr('그래픽 추가', 'Add graphic')} data-testid="tl-graphic-add" disabled={room < 500}><Plus/></Button></PopoverTrigger></span></Tip>
    <PopoverContent side="top" align="start" className="w-auto max-w-[calc(100vw-16px)] overflow-auto p-2.5" onPointerDown={stop} data-testid="tl-graphic-popover"><GraphicGallery aspect={aspect} maxMs={room} onInsert={g => { setOpen(false); onInsert(g); }}/></PopoverContent>
  </Popover>;
}
const proposalLabels = { new:'추가', trimmed:'트림', moved:'이동', edited:'수정' } as const;
function ReviewBadge({ mark }: { mark: ProposalMark }) {
  return <small className="ed-tl-review-badge" aria-hidden="true">{mark.kinds.map(k => proposalLabels[k]).join('·')}</small>;
}
function reviewDescription(mark?: ProposalMark) {
  return mark ? ` · 편집안 ${mark.kinds.map(k => proposalLabels[k]).join('·')}: ${mark.detail}` : '';
}
function ReviewLegend({ marks, graphics, hasGraphics }: { marks: ReturnType<typeof proposalMarks>; graphics:ReturnType<typeof compareGraphics>; hasGraphics:boolean }) {
  const kinds = (Object.keys(proposalLabels) as ProposalChange[]).filter(k => marks.counts[k]);
  const removed = marks.removedClips + marks.removedCaptions;
  return <span className="ed-tl-review-legend" role="group" aria-label="편집안 변경 범례">
    <strong>편집안</strong>
    {kinds.map(k => <span key={k} data-proposal-key={k} title={`${proposalLabels[k]} 표시: ${marks.counts[k]}개`}><i aria-hidden="true"/>{proposalLabels[k]} {marks.counts[k]}</span>)}
    {removed > 0 && <span data-proposal-key="removed" title={`삭제된 클립 ${marks.removedClips}개, 자막 ${marks.removedCaptions}개`}><i aria-hidden="true"/>삭제 {removed}</span>}
    {graphics.added > 0 && <span data-proposal-key="new" title={`새 모션 그래픽 ${graphics.added}개`}><i aria-hidden="true"/>그래픽 추가 {graphics.added}</span>}
    {graphics.edited > 0 && <span data-proposal-key="edited" title={`수정된 모션 그래픽 ${graphics.edited}개`}><i aria-hidden="true"/>그래픽 수정 {graphics.edited}</span>}
    {graphics.removed > 0 && <span data-proposal-key="removed" title={`삭제된 모션 그래픽 ${graphics.removed}개`}><i aria-hidden="true"/>그래픽 삭제 {graphics.removed}</span>}
    {!removed && !kinds.length && !graphics.added && !graphics.edited && !graphics.removed && <span>{hasGraphics ? '트랙 변경 없음' : '클립·자막 변경 없음'}</span>}
  </span>;
}
/** Thumbnails every ~78 px; only the tiles inside the visible part `from..to` (0..1 of the clip) are in the DOM. */
const Filmstrip = memo(function Filmstrip({ span, width, from, to }: { span: Span; width: number; from: number; to: number }) {
  const n = clamp(Math.ceil(width / 78), 1, 6000);
  const urls = useMemo(() => frameUrls(span, Math.min(n, 180)), [span, n]);
  const a = clamp(Math.floor(from * n), 0, n - 1), b = clamp(Math.ceil(to * n), a + 1, n);
  if (!urls.length) return <span className="ed-tl-frames" aria-hidden="true"/>;
  return <span className="ed-tl-frames" aria-hidden="true">{Array.from({ length: b - a }, (_, k) => { const i = a + k; return <img key={i} src={urls[Math.min(urls.length - 1, Math.floor(i * urls.length / n))]} alt="" loading="lazy" draggable={false} style={{ left: `${i / n * 100}%`, width: `${100 / n}%` }}/>; })}</span>;
});
/** Draw a source-indexed envelope in the visible portion of the clip; do not CSS-scale it past the lane. */
const Wave = memo(function Wave({ span, width, from = 0, to = 1, gain = 1 }: { span: Span; width: number; from?: number; to?: number; gain?: number }) {
  const wave = useWaveformPeaks(span.asset, span.clip.inMs, span.clip.outMs, from, to, width, gain);
  if (wave.kind === 'none') return <span className="ed-tl-wave-missing" title="이 클립의 파형 측정값이 아직 없습니다.">파형 없음</span>;
  return <svg className="ed-tl-wave" data-waveform={wave.kind} data-source-from={wave.sourceFrom} data-source-to={wave.sourceTo} viewBox={`0 0 ${wave.part} 26`} preserveAspectRatio="none" aria-hidden="true" style={{ left: `${from * 100}%`, width: `${(to - from) * 100}%`, transform: 'none' }}><path d={wave.path} fill="currentColor"/></svg>;
});
/** The visible part of [start, end) as fractions of it, on a 1/8-viewport grid so scrolling rarely changes them. */
function visiblePart(start: number, end: number, win: { fromMs: number; toMs: number }) {
  const len = Math.max(1, end - start);
  return { from: clamp((win.fromMs - start) / len, 0, 1), to: clamp((win.toMs - start) / len, 0, 1) };
}
type Gesture = { pid: number; x: number; startPx: number; mode: 'seek'|'move'|'in'|'out'|'blade'|'ripple'|'slip'; span?: Span; scale: number; moved: boolean; touch: boolean };
type Preview = { id?: string; px: number; label: string; mode: 'trim'|'move'|'blade'|'seek'|'ripple'|'slip'; ms?: number; kind?: SnapResult['kind']; valid?: boolean };
const FRAME_MS = 1000/30;
/** Ruler steps. Below one second they are whole frames (1, 2, 5, 10, 15 f at 30 fps), so ticks land on frames at every zoom. */
const STEPS = [FRAME_MS, 2*FRAME_MS, 5*FRAME_MS, 10*FRAME_MS, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000, 7200000, 14400000, 43200000, 86400000];
/** Minor tick spacing: one frame up to 10-frame steps (deepest zoom shows every frame), 5 frames at half a second, a fifth above. */
const minorStep = (step: number) => step < 500 ? FRAME_MS : step === 500 ? 5*FRAME_MS : step/5;
/** Ruler label: 0:01, 1:02:03 at whole seconds (hours only when needed); between seconds the frame number, e.g. 15f. */
function rulerLabel(t: number, step: number) {
  const f=Math.round(t*30/1000), s=Math.floor(f/30), ff=f%30;
  if (step < 1000 && ff) return `${ff}f`;
  const h=Math.floor(s/3600), m=Math.floor(s%3600/60), ss=String(s%60).padStart(2,'0');
  return h ? `${h}:${String(m).padStart(2,'0')}:${ss}` : `${m}:${ss}`;
}
const accepted = (e: DragEvent) => ['application/x-studio-asset','application/x-editor-asset','text/plain'].some(t => e.dataTransfer.types.includes(t));

const MODES = [
  { id: 'select', action: 'tool.select', name: ['선택 도구', 'Select tool'], ko: '선택', en: 'Select', key: 'V', Icon: MousePointer2 },
  { id: 'blade', action: 'tool.blade', name: ['블레이드 도구', 'Blade tool'], ko: '블레이드', en: 'Blade', key: 'C', Icon: Scissors },
  { id: 'ripple', action: 'tool.ripple', name: ['리플 트림 도구', 'Ripple trim tool'], ko: '리플 트림 · 클릭한 지점에서 가까운 끝을 잘라내고 틈을 닫습니다', en: 'Ripple trim · click cuts away the nearer end and closes the gap', key: 'R', Icon: ListX },
  { id: 'slip', action: 'tool.slip', name: ['슬립 도구', 'Slip tool'], ko: '슬립 · 길이는 그대로, 원본 구간만 옮깁니다', en: 'Slip · keep length, shift the source range', key: 'Y', Icon: MoveHorizontal },
] as const;
/** Segmented working-mode switch; one mode at a time. */
function ToolModes({ tool, disabled, onTool }: { tool: TimelineTool; disabled: boolean; onTool: (m: TimelineTool) => void }) {
  return <div className="th-modes" role="radiogroup" aria-label={tr('작업 모드', 'Working mode')} data-testid="tl-modes">{MODES.map(m => {
    const on = tool === m.id, label = tr(m.ko, m.en);
    return <Tip key={m.id} label={`${label} (${m.key})`}><button type="button" role="radio" aria-checked={on} aria-label={tr(m.name[0], m.name[1])} data-testid={`tl-mode-${m.id}`} data-on={on || undefined}
      disabled={m.id !== 'select' && disabled} onClick={() => onTool(m.id === tool && m.id !== 'select' ? 'select' : m.id)}><m.Icon size={14} strokeWidth={1.75} aria-hidden="true"/></button></Tip>;
  })}</div>;
}

export function Timeline(p: TimelineProps) {
  const { project, assets, time, selectedId } = p;
  const viewport = useRef<HTMLDivElement>(null), plane = useRef<HTMLDivElement>(null), gesture = useRef<Gesture | null>(null);
  const work = useRef<HTMLDivElement>(null), thumb = useRef<HTMLElement>(null), overview = useRef<HTMLDivElement>(null), studio = useStudio();
  const [available, setAvailable] = useState(800), [zoom, setZoom] = useState(1), [preview,setPreview] = useState<Preview | null>(null), [dragIn,setDragIn] = useState(false);
  const [win, setWin] = useState<{ fromMs: number; toMs: number }>({ fromMs: 0, toMs: Infinity });
  /** The zoom on screen right now; React state follows it in a transition. */
  const liveZoom = useRef(1), laidZoom = useRef(1);
  const wb = p.workbench, locked = !!wb && !wb.editable;
  const [toolLocal, setToolLocal] = useState<TimelineTool>('select'), [snapLocal, setSnapLocal] = useState(true);
  const toolPref = p.tool ?? toolLocal, snap = p.snap ?? snapLocal;
  const setTool = (next: TimelineTool) => { setToolLocal(next); p.onTool?.(next); };
  const setSnap = (next: boolean) => { setSnapLocal(next); p.onSnap?.(next); };
  const tool = wb?.editable ? toolPref : 'select', blading = tool === 'blade';
  const markers = useMemo<TimelineMarker[]>(() => p.markers ?? sequenceMarkers(project), [p.markers, project.clips, project.markers]);
  const marks = useMemo(() => p.baseline ? proposalMarks(project, p.baseline) : null, [project, p.baseline]);
  const lane = useMemo(() => graphicLane(project),[project.clips, project.graphics]);
  const graphicsReview=useMemo(()=>compareGraphics(project,p.baseline),[project.graphics,p.baseline]);
  const editable=!!p.onGraphicsChange && !p.baseline;
  const [editing,setEditing]=useState<{project:EditorProject;id:string}|null>(null), [lastGraphic,setLastGraphic]=useState<string|null>(null);
  const editingGraphic=editable && editing?.project===project ? lane.items.find(g=>g.id===editing.id) : undefined;
  useLayoutEffect(()=>{if(editing && !editingGraphic)setEditing(null);},[editing,editingGraphic]);
  const spans = useMemo(() => indexSequence(project.clips, assets), [project.clips, assets]);
  const music = useMemo(() => sequenceMusic(project), [project.clips, project.music]);
  const assetById = useMemo(() => new Map(assets.map(a => [a.id, a])), [assets]);
  const canCommand = !!p.onCommands && !p.baseline && !locked;
  const musicGesture = useRef<MusicGesture | null>(null);
  const [musicDraft, setMusicDraft] = useState<MusicDraft | null>(null), [assetDrag, setAssetDrag] = useState<'audio' | 'video' | null>(null);
  // The media panel sets application/x-studio-asset on dragstart; its kind decides whether the music lane opens.
  const assetsRef = useRef(assetById); assetsRef.current = assetById;
  useEffect(() => {
    const begin = (e: globalThis.DragEvent) => {
      const id = e.dataTransfer?.getData('application/x-studio-asset') || e.dataTransfer?.getData('application/x-editor-asset');
      const asset = id ? assetsRef.current.get(id) : undefined;
      setAssetDrag(asset ? (asset.kind === 'audio' ? 'audio' : 'video') : null);
    };
    const done = () => setAssetDrag(null);
    window.addEventListener('dragstart', begin); window.addEventListener('dragend', done); window.addEventListener('drop', done);
    return () => { window.removeEventListener('dragstart', begin); window.removeEventListener('dragend', done); window.removeEventListener('drop', done); };
  }, []);
  const captions = useMemo(() => sequenceCaptions(project, project.captionLang), [project.clips,project.captions,project.translations,project.captionLang]);
  const overlays = useMemo(() => sequenceOverlays(project), [project.clips, project.overlays]);
  const pickedOverlay = useSyncExternalStore(overlaySelection.subscribe, overlaySelection.get, overlaySelection.get);
  const graphicGesture = useRef<GraphicGesture | null>(null), [graphicDraft, setGraphicDraft] = useState<{ id: string; dStart: number; dEnd: number } | null>(null), draggedGraphic = useRef(false);
  const total = sequenceEnd(spans), now = clamp(time, 0, total), active = spanAt(spans, now);

  const hasWave = spans.some(s => s.asset?.hasAudio || s.asset?.peaks?.length), selected = spans.find(s => s.clip.id === selectedId);
  const fitScale = Math.max(1, available * 0.965) / Math.max(1, total || 12000), scale = fitScale * zoom;
  const pad = Math.max(6, available * .035), w = Math.max(available, Math.ceil(total * scale + pad)), zMax = maxZoom(fitScale);
  const step = STEPS.find(s => s * scale >= 72) ?? STEPS.at(-1)!;
  const ticks = useMemo(() => {
    const a = Math.max(0, Math.floor(win.fromMs / step)), b = Math.min(Math.ceil(w / (step * scale)), Math.ceil(Math.min(win.toMs, w / scale) / step) + 1);
    return Array.from({ length: Math.max(0, b - a) }, (_, k) => ({ t: step < 1000 ? Math.round(Math.round((a + k) * step * 30 / 1000) * 1000 / 30) : Math.round((a + k) * step) }));
  }, [w,step,scale,win]);
  const inWin = (a: number, b: number) => b >= win.fromMs && a <= win.toMs;
  // A graphic narrower than a chip is drawn as one; rows are packed by what is drawn, so chips never cover each other.
  // Costly detail follows a stepped scale: chips and rows per half octave, waveforms and thumbnails per octave.
  const dScale = stepScale(scale, 2), wScale = stepScale(scale, 1), chipMs = CHIP_PX / dScale;
  const graphics = useMemo(() => {
    const items = lane.items.map(g => ({ ...g, chip: g.seqEndMs - g.seqStartMs < chipMs })).sort((a, b) => a.seqStartMs - b.seqStartMs || a.seqEndMs - b.seqEndMs);
    // Chips that would overlap are one counted chip, so a busy stretch stays one row instead of a staircase.
    const packed = packRows(clusterChips(items, dScale), (CHIP_W + 2) / dScale);
    return { items, drawn: packed.items, rows: packed.rows };
  }, [lane, chipMs, dScale]);
  const showMusic = music.length > 0 || (assetDrag === 'audio' && canCommand && total > 0);
  const overlayDrop = assetDrag === 'video' && canCommand && total > 0;
  const overlayLanes = ([3, 2] as const).filter(n => overlayDrop || overlays.some(o => o.lane === n));
  const langs = CAPTION_LANGS.filter(l => l === project.captionLang || Object.keys(project.translations?.[l] ?? {}).length > 0);
  const setLang = (lang: CaptionLang | 'original') => { if (p.onCommands) p.onCommands([{ op: 'set_caption_lang', lang }]); else studio.setCaptionLang(lang === 'original' ? null : lang); };
  const canAddGraphic = canCommand && editable && total > 0, graphicRows = Math.max(graphics.rows, canAddGraphic ? 1 : 0), graphicRoom = active ? Math.max(0, active.end - now) : 0;
  const frame=frameShownAt(now), currentGraphics=graphics.items.filter(g=>g.startFrame<=frame && frame<g.endFrame);
  const gutterGraphic=currentGraphics.find(g=>g.id===lastGraphic) ?? currentGraphics[0] ?? graphics.items.find(g=>g.id===lastGraphic) ?? graphics.items[0];
  // Recent graphic: a click or a fresh insert selects it, scrolls it into view and flashes it here and on the monitor.
  const [flashId,setFlashId]=useState<string|null>(null), knownGraphics=useRef<Set<string>|null>(null);
  function flashGraphic(id:string){
    setFlashId(id);window.dispatchEvent(new CustomEvent('theia:flash',{detail:{kind:'graphic',id}}));
    requestAnimationFrame(()=>plane.current?.querySelector(`[data-timeline-graphic-id="${CSS.escape(id)}"]`)?.scrollIntoView({block:'nearest',inline:'nearest',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'}));
  }
  useEffect(()=>{if(!flashId)return;const tm=setTimeout(()=>setFlashId(null),700);return()=>clearTimeout(tm);},[flashId]);
  useEffect(()=>{
    const ids=new Set(lane.items.map(g=>g.id)), prev=knownGraphics.current;knownGraphics.current=ids;
    if(!prev || p.baseline)return;
    const fresh=lane.items.filter(g=>!prev.has(g.id));
    const g=fresh.length===1?fresh[0]:undefined;if(g){setLastGraphic(g.id);p.onSelect(g.clipId);flashGraphic(g.id);}
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[lane.items]);
  function seekGraphic(g:(typeof graphics.items)[number], focusTimeline:boolean) {
    setLastGraphic(g.id);flashGraphic(g.id);p.onSelect(g.clipId);p.onSeek(graphicSeekMs(g));
    // Parent owns Space; take pointer focus off the button so Space plays instead of seeking again.
    if(focusTimeline)plane.current?.focus({preventScroll:true});
  }
  function editGraphic(g:(typeof graphics.items)[number]) {
    if(!editable)return;
    seekGraphic(g,false);setEditing({project,id:g.id});
  }
  const canSplit = !locked && !!active && now - active.start >= 34 && active.end - now >= 34;
  const range = wb ? usableRange(wb.marks, total) : null;
  const markAt = (ms: number | null | undefined) => ms === null || ms === undefined || !Number.isFinite(ms) || !total ? null : clamp(Math.round(ms), 0, total);
  const inAt = markAt(wb?.marks.inMs), outAt = markAt(wb?.marks.outMs);
  function targets(opt: Parameters<typeof snapTargets>[1]) {
    return snapTargets({ spans, playhead: now, marks: wb?.marks, markers, captions, graphics: graphics.items }, opt);
  }
  function snapAt(ms: number, opt: Parameters<typeof snapTargets>[1], touch: boolean) {
    return snapTime(ms, targets(opt), scale, { enabled: snap, total, thresholdPx: touch ? SNAP_PX_TOUCH : SNAP_PX });
  }
  const pinned = (k: SnapResult['kind']): k is SnapKind => k !== 'none' && k !== 'frame';
  useLayoutEffect(() => {
    const el = viewport.current; if (!el) return;
    function resize() { if (el?.clientWidth) setAvailable(el.clientWidth); }
    resize(); const ro = new ResizeObserver(resize); ro.observe(el); return () => ro.disconnect();
  }, []);
  // ---- View: zoom and scroll are applied to the DOM at once (one CSS variable + scrollLeft); React follows in a transition.
  const view = useRef({ fitScale, zMax, total, available, now }); view.current = { fitScale, zMax, total, available, now };
  const frameReq = useRef(0), zoomCommit = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** After any scroll or zoom: move the overview thumb and, when the visible window crossed a grid line, re-render it. */
  function syncView() {
    const el = viewport.current, v = view.current; if (!el) return;
    const s = v.fitScale * liveZoom.current, full = Math.max(1, el.scrollWidth);
    if (thumb.current) { thumb.current.style.left = `${el.scrollLeft / full * 100}%`; thumb.current.style.width = `${Math.min(1, el.clientWidth / full) * 100}%`; }
    const next = viewWindow(el.scrollLeft, el.clientWidth || v.available, s);
    setWin(old => old.fromMs === next.fromMs && old.toMs === next.toMs ? old : next);
  }
  const sync = useRef(syncView); sync.current = syncView;
  /** Lay the lanes out at the live zoom: one variable write (every block's left/width reads it) and the gesture transform is dropped. */
  function flushZoom() {
    clearTimeout(zoomCommit.current); zoomCommit.current = undefined;
    const pl = plane.current, el = viewport.current, left = el?.scrollLeft ?? 0;
    laidZoom.current = liveZoom.current;
    if (pl) { pl.style.setProperty('--tl-s', String(view.current.fitScale * liveZoom.current)); pl.style.transform = ''; pl.style.willChange = ''; }
    if (el && el.scrollLeft !== left) el.scrollLeft = left;
    startTransition(() => { setZoom(liveZoom.current); sync.current(); });
  }
  const flush = useRef(flushZoom); flush.current = flushZoom;
  /** A zoom step is a compositor transform of the plane (no layout); the real layout follows when the gesture rests
   * or has stretched the picture by more than about half an octave. */
  function applyZoom(next: { zoom: number; scrollLeft: number }, now = false) {
    const el = viewport.current, pl = plane.current;
    liveZoom.current = next.zoom;
    const k = next.zoom / laidZoom.current;
    if (now || !pl || k > 1.45 || k < 0.69) { flush.current(); if (el) el.scrollLeft = next.scrollLeft; sync.current(); return; }
    pl.style.willChange = 'transform'; pl.style.transform = k === 1 ? '' : `scaleX(${k})`;
    if (el) el.scrollLeft = next.scrollLeft;
    clearTimeout(zoomCommit.current); zoomCommit.current = setTimeout(() => flush.current(), 110);
  }
  useEffect(() => () => clearTimeout(zoomCommit.current), []);
  const zoomApply = useRef(applyZoom); zoomApply.current = applyZoom;
  /** Zoom to `next` around `anchorPx` (px from the viewport's left edge); default: the playhead when visible, else the centre. */
  function zoomTo(next: number, anchorPx?: number) {
    const el = viewport.current, v = view.current, left = el?.scrollLeft ?? 0, head = v.now * v.fitScale * liveZoom.current - left;
    const a = anchorPx ?? (head >= 0 && head <= v.available ? head : v.available / 2);
    zoomApply.current(zoomAround({ zoom: liveZoom.current, scrollLeft: left, fitScale: v.fitScale }, clamp(next, 1, v.zMax) / liveZoom.current, a, v.zMax), true);
  }
  /** Merged bar → clips: zoom around the pointer (or the bar's centre) until an item of `itemMs` is wide enough to read. */
  function zoomHere(ms: number, clientX: number | null, itemMs: number) {
    const el = viewport.current, v = view.current; if (!el) return;
    const r = el.getBoundingClientRect(), s = v.fitScale * liveZoom.current;
    zoomTo(Math.max(liveZoom.current * 2, 96 / Math.max(1, itemMs) / v.fitScale), clamp(clientX === null ? ms * s - el.scrollLeft : clientX - r.left, 0, r.width));
  }
  // The live scale also follows a resize, a new sequence length and any stale render.
  useLayoutEffect(() => { if (liveZoom.current > zMax) liveZoom.current = zMax; if (!zoomCommit.current) { laidZoom.current = liveZoom.current; plane.current?.style.setProperty('--tl-s', String(fitScale * liveZoom.current)); } sync.current(); }, [fitScale, zMax, zoom, total]);
  useEffect(() => {
    const el = work.current, scroller = viewport.current; if (!el || !scroller) return;
    function wheel(e: WheelEvent) {
      const intent = wheelIntent(e);
      if (intent.type === 'lanes') return;
      e.preventDefault();
      if (intent.type === 'pan') { scroller!.scrollLeft += intent.dx; return; }
      const r = scroller!.getBoundingClientRect(), v = view.current;
      zoomApply.current(zoomAround({ zoom: liveZoom.current, scrollLeft: scroller!.scrollLeft, fitScale: v.fitScale }, intent.factor, clamp(e.clientX - r.left, 0, r.width), v.zMax));
    }
    function scrolled() { if (frameReq.current) return; frameReq.current = requestAnimationFrame(() => { frameReq.current = 0; sync.current(); }); }
    // The ruler stays under the toolbar while the lanes scroll vertically.
    function lanes() { el!.style.setProperty('--tl-vy', `${el!.scrollTop}px`); }
    el.addEventListener('wheel', wheel, { passive: false }); scroller.addEventListener('scroll', scrolled, { passive: true }); el.addEventListener('scroll', lanes, { passive: true });
    return () => { el.removeEventListener('wheel', wheel); scroller.removeEventListener('scroll', scrolled); el.removeEventListener('scroll', lanes); cancelAnimationFrame(frameReq.current); frameReq.current = 0; };
  }, []);
  // Playhead follow: while it moves (playback, stepping) and runs off the right or left edge, the view pages to it.
  // A manual pan away from the playhead is respected: paging happens only when the playhead was visible before the move.
  const lastPlayhead = useRef(now);
  useLayoutEffect(() => {
    const el=viewport.current, s=fitScale*liveZoom.current, before=lastPlayhead.current*s, after=now*s;
    lastPlayhead.current=now;
    if(!el || liveZoom.current===1 || gesture.current || before===after) return;
    const left=el.scrollLeft, right=left+el.clientWidth;
    if(before>=left-1 && before<=right+1 && (after<left || after>right-2)) el.scrollLeft=Math.max(0,after-el.clientWidth*.08);
  },[now,fitScale,zoom]);
  const zoomSeen = useRef(p.zoomRequest?.id);
  useEffect(() => {
    const req = p.zoomRequest;
    if (!req || req.id === zoomSeen.current) return;
    zoomSeen.current = req.id;
    zoomTo(req.op === 'fit' ? 1 : req.op === 'in' ? liveZoom.current * 2 : liveZoom.current / 2);
  });
  // Overview bar: drag the window, or press anywhere to bring the window there.
  const overviewDrag = useRef<{ pid: number; grab: number } | null>(null);
  function overviewAt(e: PE, grab: number) {
    const bar = overview.current?.getBoundingClientRect(), el = viewport.current; if (!bar?.width || !el) return;
    el.scrollLeft = clamp((e.clientX - bar.left - grab) / bar.width, 0, 1) * el.scrollWidth;
  }
  function overviewDown(e: PE) {
    if (e.button !== 0 || !thumb.current) return;
    e.preventDefault();
    const t = thumb.current.getBoundingClientRect(), inside = e.clientX >= t.left && e.clientX <= t.right;
    overviewDrag.current = { pid: e.pointerId, grab: inside ? e.clientX - t.left : t.width / 2 };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    if (!inside) overviewAt(e, t.width / 2);
  }
  function point(x: number) { return x - (plane.current?.getBoundingClientRect().left ?? 0); }
  /** Scrub: magnetise to cuts, marks, captions and graphics (never to the playhead itself). */
  function seek(x: number, touch = false, show = true) {
    const r = snapAt(point(x)/scale, { skip:['playhead'] }, touch);
    if (show) setPreview(pinned(r.kind) ? { px:r.ms*scale, ms:r.ms, kind:r.kind, label:guideLabel('seek',r), mode:'seek', valid:true } : null);
    p.onSeek(r.ms);
  }
  /** Blade target under the pointer's own sequence time (not the playhead). Landing on an existing cut shows an invalid guide. */
  function blade(x: number, touch: boolean) {
    const r = snapAt(point(x)/scale, {}, touch), cut = bladeCut(spans, r.ms);
    setPreview({ px:clamp(r.ms*scale,0,w-1), ms:r.ms, kind:r.kind, mode:'blade', valid:!!cut, id:cut?.span.clip.id, label: cut ? guideLabel('blade',r) : `자를 수 없음 · 컷 경계와 너무 가까움 ${timecode(r.ms)}` });
    return cut;
  }
  /** Trim preview: the dragged edge snaps to other edit points (skipping its own clip edges) or whole frames. */
  function trimAt(g: Gesture, px: number) {
    const s = g.span!, edge = g.mode as 'in'|'out', origin = edge === 'in' ? s.start : s.end, raw = (px-g.startPx)/g.scale;
    const hit = snap ? nearestTarget(origin+raw, targets({ skipMs:[s.start,s.end] }), scale, g.touch ? SNAP_PX_TOUCH : SNAP_PX) : null;
    const cut = trimmed(s.clip, edge, hit ? hit.ms-origin : frameDelta(raw), s.asset?.durationMs ?? s.clip.outMs);
    const edgeMs = edge === 'in' ? cut.inMs : cut.outMs, delta = edge === 'in' ? cut.inMs-s.clip.inMs : cut.outMs-s.clip.outMs;
    const seqMs = s.start+edgeMs-s.clip.inMs, kind: SnapResult['kind'] = hit && Math.abs(hit.ms-origin-delta) < 1 ? hit.kind : 'none';
    return { cut, preview: { id:s.clip.id, px:clamp(seqMs*scale,0,w-1), ms:seqMs, kind, valid:true, mode:'trim' as const,
      label: guideLabel('trim', { ms:seqMs, kind }, `${edge==='in'?'시작':'끝'} ${timecode(edgeMs)} · Δ ${formatDelta(delta)}`) } };
  }
  function start(e: PE, mode: Gesture['mode'], span?: Span) {
    if (e.button !== 0 || e.ctrlKey || !e.isPrimary || !plane.current || gesture.current) return;
    e.preventDefault(); e.stopPropagation();
    const touch = e.pointerType === 'touch';
    gesture.current = { pid:e.pointerId, mode, span, x:e.clientX, startPx:point(e.clientX), scale, moved:false, touch };
    plane.current.focus({preventScroll:true});
    plane.current.setPointerCapture(e.pointerId);
    if (mode === 'seek') seek(e.clientX, touch);
    else if (mode === 'blade') blade(e.clientX, touch);
  }
  const bodyMode = (): Gesture['mode'] => blading ? 'blade' : tool === 'ripple' ? 'ripple' : tool === 'slip' ? 'slip' : 'move';
  /** Ripple: the clicked point cuts away the nearer end of the clip (ripple_trim closes the gap). */
  function rippleAt(s: Span, ms: number) {
    const at = Math.round(ms), edge: 'start' | 'end' = at - s.start < s.end - at ? 'start' : 'end';
    const valid = at - s.start >= 34 && s.end - at >= 34;
    return { edge, at, valid };
  }
  /** Slip: in and out move together inside the source; length and sequence position stay. */
  function slipBy(s: Span, dxPx: number) {
    const len = s.clip.outMs - s.clip.inMs, max = Math.max(0, (assetById.get(s.clip.assetId)?.durationMs ?? s.clip.outMs) - len);
    const inMs = clamp(Math.round(s.clip.inMs - frameDelta(dxPx / scale)), 0, max);
    return { inMs, outMs: inMs + len };
  }
  /** Lane background press: scrub with the selection tool, cut with the blade. */
  function laneDown(e: PE) { start(e, blading ? 'blade' : 'seek'); }
  function hover(e: PE) {
    if (gesture.current) return;
    if (!blading || e.pointerType === 'touch' || (e.target as Element).closest?.('.ed-tl-ruler,.ed-tl-head-grab')) { if (preview?.mode === 'blade') setPreview(null); return; }
    blade(e.clientX, false);
  }
  function insertion(ms: number, span: Span) {
    const slot = spans.findIndex(s => ms < (s.start+s.end)/2), before = slot < 0 ? spans.length : slot;
    const original = spans.findIndex(s => s.clip.id === span.clip.id);
    return { index: clamp(before - (before > original ? 1 : 0),0,spans.length - 1), px: (spans[before]?.start ?? total) * scale };
  }
  function move(e: PE) {
    const g=gesture.current; if (!g) return hover(e);
    if (g.pid !== e.pointerId) return;
    const scroll=viewport.current;
    if (scroll && zoom>1) { const r=scroll.getBoundingClientRect(); if(e.clientX<r.left+15) scroll.scrollLeft-=16; else if(e.clientX>r.right-15) scroll.scrollLeft+=16; }
    if (g.mode === 'seek') return seek(e.clientX, g.touch);
    if (g.mode === 'blade') { blade(e.clientX, g.touch); return; }
    if (Math.abs(e.clientX-g.x)>3) g.moved=true;
    const s = g.span; if (!s || !g.moved) return;
    const px=point(e.clientX);
    if (g.mode === 'slip') { if (locked) return; const sl=slipBy(s,e.clientX-g.x); setPreview({ id:s.clip.id, px:s.start*scale, mode:'slip', valid:true, label:`${tr('슬립','Slip')} ${timecode(sl.inMs)}–${timecode(sl.outMs)}` }); return; }
    if (g.mode === 'ripple') return;
    if (g.mode === 'move') { if (locked) return; const target=insertion(px/scale,s); setPreview({ id:s.clip.id,px:target.px,label:`${target.index+1}번째 위치`,mode:'move' }); }
    else setPreview(trimAt(g, px).preview);
  }
  function end(e: PE, cancel=false) {
    const g=gesture.current; if(!g||g.pid!==e.pointerId) return;
    gesture.current=null; setPreview(null);
    if (plane.current?.hasPointerCapture(e.pointerId)) plane.current.releasePointerCapture(e.pointerId);
    if(cancel) return;
    if(g.mode==='seek') return seek(e.clientX, g.touch, false);
    if(g.mode==='blade') { const cut=blade(e.clientX,g.touch); setPreview(null); if(cut && wb?.editable) wb.onBladeAt(cut.ms); return; }
    const s=g.span; if(!s) return;
    const px=point(e.clientX);
    if(g.mode==='slip') { if(locked) return; const sl=slipBy(s,e.clientX-g.x); if(sl.inMs!==s.clip.inMs) p.onCommands?.([{op:'trim_clip',clip_id:s.clip.id,in_ms:sl.inMs,out_ms:sl.outMs}]); else p.onSelect(s.clip.id); return; }
    if(g.mode==='ripple') { if(locked || g.moved) return; const r=rippleAt(s,px/scale); if(r.valid) p.onCommands?.([{op:'ripple_trim',edge:r.edge,at_ms:r.at}]); return; }
    if(g.mode==='move' && (g.moved || Math.abs(e.clientX-g.x)>3)) { if(locked) return; const {index}=insertion(px/scale,s); if(index!==spans.indexOf(s)) p.onReorder(s.clip.id,index); }
    else if(g.mode==='move') { p.onSelect(s.clip.id); p.onSeek(clamp(Math.round(px/scale),s.start,s.end-1)); }
    else if(!locked) { const {cut}=trimAt(g,px); if(cut.inMs!==s.clip.inMs||cut.outMs!==s.clip.outMs) p.onTrim(s.clip.id,cut.inMs,cut.outMs); }
  }
  function drop(e: DragEvent) {
    if(!accepted(e)) return; e.preventDefault(); setDragIn(false);
    const id=e.dataTransfer.getData('application/x-studio-asset')||e.dataTransfer.getData('application/x-editor-asset')||e.dataTransfer.getData('text/plain');
    const asset=assetById.get(id); if(!asset) return;
    // Audio anywhere on the timeline, or anything dropped on A2, becomes music at the drop time.
    const onMusic=!!(e.target as Element).closest?.('.ed-tl-music-row'), row=(e.target as Element).closest?.<HTMLElement>('.ed-tl-overlay-row');
    // A picture dropped on V2/V3 becomes an overlay at the drop time: 30 % wide, bottom-right.
    if(row && asset.kind!=='audio') {
      if(!canCommand || !total) return;
      const lane=row.dataset.lane==='3'?3:2, at=clamp(Math.round(snapAt(point(e.clientX)/scale,{},false).ms),0,Math.max(0,total-1));
      const slot=overlaySlot(project.overlays ?? [],lane,at,asset.durationMs,total);
      if(slot) p.onCommands?.([{op:'add_overlay',asset_id:id,lane,start_ms:slot.startMs,in_ms:0,out_ms:slot.outMs,...overlayDefault(asset,project.aspect)}]);
      return;
    }
    if(asset.kind==='audio' || onMusic) {
      if(!canCommand || !total) return;
      const at=snapAt(point(e.clientX)/scale,{},false).ms;
      p.onCommands?.([{op:'add_music',asset_id:id,start_ms:clamp(Math.round(at),0,Math.max(0,total-1))}]);
      return;
    }
    p.onAddAsset(id);
  }
  // ---- Music lane (A2): move, trim and level one clip; every gesture is one set_music.
  const rawMusic = project.music ?? [];
  const rawOverlays = project.overlays ?? [];
  function musicRoom(clip: Placed, kind: 'music' | 'overlay' = 'music', lane?: 2 | 3) {
    if (kind === 'overlay') return overlayRoom(rawOverlays, { id: clip.id, lane: clip.lane ?? 2, startMs: clip.startMs }, lane ?? clip.lane ?? 2);
    const others = rawMusic.filter(m => m.id !== clip.id);
    const prevEnd = Math.max(0, ...others.filter(m => m.startMs < clip.startMs).map(m => m.startMs + m.outMs - m.inMs));
    const nextStart = Math.min(Infinity, ...others.filter(m => m.startMs > clip.startMs).map(m => m.startMs));
    return { prevEnd, nextStart };
  }
  function musicEdit(g: MusicGesture, clientX: number): { draft: MusicDraft; guide: Preview | null } {
    const c = g.clip, len = c.outMs - c.inMs, raw = (clientX - g.x) / scale, { prevEnd, nextStart } = musicRoom(c, g.kind, g.lane), what = g.kind === 'overlay' ? '오버레이' : '음악';
    const others = targets({}), radius = g.touch ? SNAP_PX_TOUCH : SNAP_PX;
    const near = (ms: number) => snap ? nearestTarget(ms, others, scale, radius) : null;
    let draft: MusicDraft, edgeMs: number, hit: ReturnType<typeof near> = null;
    if (g.mode === 'move') {
      const s = c.startMs + raw, a = near(s), b = near(s + len);
      const useEnd = !!b && (!a || Math.abs(b.ms - s - len) < Math.abs(a.ms - s));
      hit = useEnd ? b : a;
      const start = clamp(Math.round(hit ? (useEnd ? hit.ms - len : hit.ms) : c.startMs + frameDelta(raw)), prevEnd, Math.max(prevEnd, Math.min(nextStart - len, total - 1)));
      draft = { id: c.id, startMs: start, inMs: c.inMs, outMs: c.outMs }; edgeMs = useEnd ? start + len : start;
      if (hit && Math.abs((useEnd ? hit.ms - len : hit.ms) - start) > 0.5) hit = null;
    } else if (g.mode === 'in') {
      hit = near(c.startMs + raw);
      const d = clamp(Math.round(hit ? hit.ms - c.startMs : frameDelta(raw)), -Math.min(c.inMs, c.startMs - prevEnd), len - MUSIC_MIN_MS);
      draft = { id: c.id, startMs: c.startMs + d, inMs: c.inMs + d, outMs: c.outMs }; edgeMs = draft.startMs;
      if (hit && Math.abs(hit.ms - edgeMs) > 0.5) hit = null;
    } else {
      const limit = Math.min(assetById.get(c.assetId)?.durationMs ?? c.outMs, c.inMs + nextStart - c.startMs);
      hit = near(c.startMs + len + raw);
      const out = clamp(Math.round(hit ? c.inMs + hit.ms - c.startMs : c.outMs + frameDelta(raw)), c.inMs + MUSIC_MIN_MS, Math.max(c.inMs + MUSIC_MIN_MS, limit));
      draft = { id: c.id, startMs: c.startMs, inMs: c.inMs, outMs: out }; edgeMs = c.startMs + out - c.inMs;
      if (hit && Math.abs(hit.ms - edgeMs) > 0.5) hit = null;
    }
    const label = g.mode === 'move' ? `${what} ${timecode(draft.startMs)}` : `${g.mode === 'in' ? '시작' : '끝'} ${timecode(g.mode === 'in' ? draft.inMs : draft.outMs)}`;
    return { draft, guide: { px: clamp(edgeMs * scale, 0, w - 1), ms: edgeMs, kind: hit?.kind ?? 'none', valid: true, mode: 'trim', label: guideLabel('trim', { ms: edgeMs, kind: hit?.kind ?? 'none' }, label) } };
  }
  function musicDown(e: PE, clip: Placed, mode: MusicGesture['mode'], kind: 'music' | 'overlay' = 'music') {
    if (e.button !== 0 || !e.isPrimary || musicGesture.current || gesture.current) return;
    e.stopPropagation();
    if (blading || !canCommand) return;
    const el = e.currentTarget as HTMLElement;
    musicGesture.current = { pid: e.pointerId, kind, lane: clip.lane, mode, x: e.clientX, moved: false, touch: e.pointerType === 'touch', clip, draft: { id: clip.id, startMs: clip.startMs, inMs: clip.inMs, outMs: clip.outMs }, el };
    try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  }
  function musicMove(e: PE) {
    const g = musicGesture.current; if (!g || g.pid !== e.pointerId) return;
    if (Math.abs(e.clientX - g.x) > 3) g.moved = true;
    if (!g.moved) return;
    if (g.kind === 'overlay' && g.mode === 'move') {
      // Dragged over the other overlay row: the clip changes lane when it fits there.
      const row = document.elementsFromPoint(e.clientX, e.clientY).find(n => n.classList.contains('ed-tl-overlay-row')) as HTMLElement | undefined;
      g.lane = row ? (row.dataset.lane === '3' ? 3 : 2) : g.lane;
    }
    const r = musicEdit(g, e.clientX); g.draft = r.draft; setMusicDraft(r.draft); setPreview(r.guide);
  }
  function musicUp(e: PE, cancel = false) {
    const g = musicGesture.current; if (!g || g.pid !== e.pointerId) return;
    musicGesture.current = null; setMusicDraft(null); setPreview(null);
    try { if (g.el.hasPointerCapture(e.pointerId)) g.el.releasePointerCapture(e.pointerId); } catch { /* gone */ }
    if (cancel) return;
    const c = g.clip, d = g.draft;
    if (g.kind === 'overlay') overlaySelection.set(c.id);
    if (!g.moved) { if (g.mode === 'move') p.onSeek(clamp(Math.round(point(e.clientX) / scale), 0, total)); return; }
    if (g.kind === 'overlay') {
      const lane = g.lane ?? c.lane ?? 2, room = overlayRoom(rawOverlays, { id: c.id, lane, startMs: d.startMs }, lane), fits = d.startMs >= room.prevEnd && d.startMs + d.outMs - d.inMs <= room.nextStart;
      const moved = d.startMs !== c.startMs || d.inMs !== c.inMs || d.outMs !== c.outMs;
      if ((moved || lane !== c.lane) && (fits || lane === c.lane)) p.onCommands?.([{ op: 'set_overlay', overlay_id: c.id, ...(lane !== c.lane && fits ? { lane } : {}), ...(d.startMs !== c.startMs ? { start_ms: d.startMs } : {}), ...(d.inMs !== c.inMs ? { in_ms: d.inMs } : {}), ...(d.outMs !== c.outMs ? { out_ms: d.outMs } : {}) }]);
      return;
    }
    if (d.startMs === c.startMs && d.inMs === c.inMs && d.outMs === c.outMs) return;
    if (!('gainDb' in c) && !rawMusic.some(m => m.id === c.id)) return;
    const mc = c as EditorMusicClip, len = d.outMs - d.inMs, fi = mc.fadeInMs ?? 0, fo = mc.fadeOutMs ?? 0, over = fi + fo > len;
    const fadeIn = over ? Math.min(fi, Math.floor(len / 2)) : fi, fadeOut = over ? Math.min(fo, len - fadeIn) : fo;
    p.onCommands?.([{ op: 'set_music', music_id: c.id, ...(d.startMs !== c.startMs ? { start_ms: d.startMs } : {}), ...(d.inMs !== c.inMs ? { in_ms: d.inMs } : {}), ...(d.outMs !== c.outMs ? { out_ms: d.outMs } : {}),
      ...(fadeIn !== fi ? { fade_in_ms: fadeIn } : {}), ...(fadeOut !== fo ? { fade_out_ms: fadeOut } : {}) }]);
  }
  const setMusic = (id: string, change: Omit<Extract<EditorCommand, { op: 'set_music' }>, 'op' | 'music_id'>) => { p.onCommands?.([{ op: 'set_music', music_id: id, ...change }]); };
  function musicMenu(m: EditorMusicClip, body: ReactNode) {
    if (!canCommand) return body;
    const len = m.outMs - m.inMs, fade = Math.max(m.fadeInMs ?? 0, m.fadeOutMs ?? 0);
    return <ContextMenu key={m.id}><ContextMenuTrigger asChild>{body}</ContextMenuTrigger>
      <ContextMenuContent data-testid="tl-music-menu" onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onClick={stop}>
        <ContextMenuSub><ContextMenuSubTrigger icon={<Volume2/>}>음량</ContextMenuSubTrigger><ContextMenuSubContent>
          <ContextMenuRadioGroup value={String(m.gainDb ?? 0)} onValueChange={v => setMusic(m.id, { gain_db: Number(v) })}>{MUSIC_GAINS.map(db => <ContextMenuRadioItem key={db} value={String(db)}>{gainLabel(db)}</ContextMenuRadioItem>)}</ContextMenuRadioGroup>
        </ContextMenuSubContent></ContextMenuSub>
        <ContextMenuItem icon={<ArrowDown/>} onSelect={() => setMusic(m.id, { duck: !m.duck })}>{m.duck ? '덕킹 끄기' : '덕킹 켜기'}</ContextMenuItem>
        <ContextMenuSub><ContextMenuSubTrigger icon={<Blend/>}>페이드</ContextMenuSubTrigger><ContextMenuSubContent>
          <ContextMenuRadioGroup value={String(fade)} onValueChange={v => { const f = Math.min(Number(v), Math.floor(len / 2)); setMusic(m.id, { fade_in_ms: f, fade_out_ms: f }); }}>{MUSIC_FADES.map(ms => <ContextMenuRadioItem key={ms} value={String(ms)}>{fadeName(ms)}</ContextMenuRadioItem>)}</ContextMenuRadioGroup>
        </ContextMenuSubContent></ContextMenuSub>
        <ContextMenuSeparator/>
        <ContextMenuItem icon={<Trash2/>} danger onSelect={() => { p.onCommands?.([{ op: 'delete_music', music_ids: [m.id] }]); }}>삭제</ContextMenuItem>
      </ContextMenuContent></ContextMenu>;
  }
  function overlayMenu(o: EditorOverlay, body: ReactNode) {
    if (!canCommand) return body;
    const other = o.lane === 2 ? 3 : 2, room = overlayRoom(rawOverlays, o, other), fits = o.startMs >= room.prevEnd && o.startMs + o.outMs - o.inMs <= room.nextStart;
    return <ContextMenu key={o.id}><ContextMenuTrigger asChild>{body}</ContextMenuTrigger>
      <ContextMenuContent data-testid="tl-overlay-menu" onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onClick={stop}>
        <ContextMenuItem icon={<ArrowUpDown/>} disabled={!fits} onSelect={() => { p.onCommands?.([{ op: 'set_overlay', overlay_id: o.id, lane: other }]); }}>{`V${other}로 이동`}</ContextMenuItem>
        <ContextMenuItem icon={o.muted ? <Volume2/> : <VolumeX/>} onSelect={() => { p.onCommands?.([{ op: 'set_overlay', overlay_id: o.id, muted: !o.muted }]); }}>{o.muted ? '소리 켜기' : '소리 끄기'}</ContextMenuItem>
        <ContextMenuSeparator/>
        <ContextMenuItem icon={<Trash2/>} danger onSelect={() => { p.onCommands?.([{ op: 'delete_overlays', overlay_ids: [o.id] }]); }}>삭제</ContextMenuItem>
      </ContextMenuContent></ContextMenu>;
  }
  // ---- Graphics rows: drag a block to move it, an edge to trim it; it stays inside its clip.
  type LaneGraphic = (typeof graphics.items)[number];
  function graphicDown(e: PE, g: LaneGraphic, mode: GraphicGesture['mode']) {
    if (blading) return laneDown(e);
    e.stopPropagation();
    if (e.button !== 0 || e.ctrlKey || !e.isPrimary || !editable || graphicGesture.current) return;
    const span = spans.find(s => s.clip.id === g.clipId); if (!span) return;
    draggedGraphic.current = false;
    graphicGesture.current = { pid: e.pointerId, id: g.id, mode, x: e.clientX, moved: false, touch: e.pointerType === 'touch', start: g.seqStartMs, end: g.seqEndMs, lo: span.start, hi: span.end, el: e.currentTarget as HTMLElement, dStart: 0, dEnd: 0 };
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  }
  function graphicMove(e: PE) {
    const g = graphicGesture.current; if (!g || g.pid !== e.pointerId) return;
    if (Math.abs(e.clientX - g.x) > 3) g.moved = true;
    if (!g.moved) return;
    const raw = (e.clientX - g.x) / scale, len = g.end - g.start, others = targets({ skipMs: [g.start, g.end] }), radius = g.touch ? SNAP_PX_TOUCH : SNAP_PX;
    const near = (ms: number) => snap ? nearestTarget(ms, others, scale, radius) : null;
    let edge: number, hit: ReturnType<typeof near> = null;
    if (g.mode === 'move') {
      const a = near(g.start + raw), b = near(g.end + raw), useEnd = !!b && (!a || Math.abs(b.ms - g.end - raw) < Math.abs(a.ms - g.start - raw));
      hit = useEnd ? b : a;
      const d = clamp(Math.round(hit ? hit.ms - (useEnd ? g.end : g.start) : frameDelta(raw)), g.lo - g.start, g.hi - g.end);
      g.dStart = g.dEnd = d; edge = (useEnd ? g.end : g.start) + d;
    } else if (g.mode === 'in') {
      hit = near(g.start + raw);
      g.dStart = clamp(Math.round(hit ? hit.ms - g.start : frameDelta(raw)), g.lo - g.start, len - 200); g.dEnd = 0; edge = g.start + g.dStart;
    } else {
      hit = near(g.end + raw);
      g.dEnd = clamp(Math.round(hit ? hit.ms - g.end : frameDelta(raw)), 200 - len, g.hi - g.end); g.dStart = 0; edge = g.end + g.dEnd;
    }
    const kind = hit && Math.abs(hit.ms - edge) < 1 ? hit.kind : 'none';
    setGraphicDraft({ id: g.id, dStart: g.dStart, dEnd: g.dEnd });
    setPreview({ px: clamp(edge * scale, 0, w - 1), ms: edge, kind, valid: true, mode: 'trim', label: guideLabel('trim', { ms: edge, kind }, `그래픽 ${timecode(g.start + g.dStart)} · ${timecode(len + g.dEnd - g.dStart)}`) });
  }
  function graphicUp(e: PE, cancel = false) {
    const g = graphicGesture.current; if (!g || g.pid !== e.pointerId) return;
    graphicGesture.current = null; setGraphicDraft(null); setPreview(null);
    try { if (g.el.hasPointerCapture(e.pointerId)) g.el.releasePointerCapture(e.pointerId); } catch { /* gone */ }
    if (cancel || !g.moved) return;
    draggedGraphic.current = true;
    const next = retimeGraphic(project, g.id, g.dStart, g.dEnd);
    if (next !== project) p.onGraphicsChange?.(next);
  }
  function insertGraphic(g: GraphicInsert) {
    const start = Math.round(now), room = Math.floor(graphicRoom);
    p.onCommands?.([{ op: 'add_graphic', kind: g.kind, start_ms: start, end_ms: start + Math.min(g.durationMs, room), text: g.text, ...(g.style !== 'clean' ? { style: g.style } : {}), ...(g.kind === 'term' ? { def: g.def, ...(g.ko ? { ko: g.ko } : {}), ...(g.icon ? { icon: g.icon } : {}), ...(g.place ? { place: g.place } : {}) } : {}) }]);
  }
  const planeStyle={ '--tl-s': scale, '--tl-tick': at(step), '--tl-minor': at(minorStep(step)), width:`calc(var(--tl-s) * ${total}px + ${pad}px)` } as CSSProperties;
  const rangeText = range ? `In ${timecode(range.startMs)} – Out ${timecode(range.endMs)} · 길이 ${timecode(range.endMs-range.startMs)}` : inAt !== null || outAt !== null ? `${inAt !== null ? `In ${timecode(inAt)}` : 'In 없음'} · ${outAt !== null ? `Out ${timecode(outAt)}` : 'Out 없음'}` : '';
  // Lanes are memoised on what they draw; zooming and the moving playhead do not rebuild them. Handlers go through `h`.
  const itemApi = (): ItemApi => ({
    canCommand, playheadMs: now,
    // Select only: never seeks, so a right-click does not move the playhead or touch the project.
    select: (tg: ItemTarget) => { if (tg.kind === 'caption') p.onCaption(tg.id); else { if (tg.kind === 'graphic') setLastGraphic(tg.id); p.onSelect(tg.clipId ?? tg.id); } },
    run: cmds => canCommand && p.onCommands ? p.onCommands(cmds) : false,
    editGraphic: editable ? id => { const g = graphics.items.find(x => x.id === id); if (g) editGraphic(g); } : undefined,
  });
  const h = useRef({ bodyMode, laneDown, start, graphicDown, graphicMove, graphicUp, seekGraphic, editGraphic, p, itemApi, zoomHere });
  h.current = { bodyMode, laneDown, start, graphicDown, graphicMove, graphicUp, seekGraphic, editGraphic, p, itemApi, zoomHere };
  const onRunZoom = (ms: number, x: number | null, itemMs: number) => h.current.zoomHere(ms, x, itemMs);
  // Level of detail per lane, on the stepped scales: a zoom gesture re-buckets a lane a few times per octave, not per frame.
  const captionLod = useMemo(() => lodRuns([...captions].sort((a, b) => a.seqStartMs - b.seqStartMs), c => [c.seqStartMs, c.seqEndMs], dScale, { minPx: LOD_PX, gapMs: RUN_GAP_MS, keep: c => !!marks?.captions.get(c.id) }), [captions, dScale, marks]);
  const dragId = gesture.current?.span?.clip.id;
  const videoLod = useMemo(() => lodRuns(spans, s => [s.start, s.end], dScale, { minPx: CLIP_LOD_PX, gapMs: 0, keep: s => s.clip.id === selectedId || s.clip.id === dragId || !!marks?.clips.get(s.clip.id) }), [spans, dScale, selectedId, dragId, marks]);
  const getItemApi = () => h.current.itemApi();
  const movingId = preview?.mode === 'move' || preview?.mode === 'blade' ? `${preview.mode}:${preview.id}` : '';
  const graphicsLane = useMemo(() => !!graphicRows && <div className="ed-tl-lane ed-tl-graphics-row" role="group" aria-label="G1 모션 그래픽" onPointerDown={e=>h.current.laneDown(e)}>{graphics.drawn.filter(g=>graphicDraft?.id===g.id || inWin(g.seqStartMs,g.seqEndMs+chipMs)).map(g=>{
          if(g.cluster){
            const n=g.cluster.length, names=g.cluster.slice(0,4).map(x=>`${graphicNames[x.kind]} · ${x.text}`).join('\n')+(n>4?`\n+${n-4}`:''), first=g.cluster[0]!;
            return <ZoomMenu key={'cluster:'+g.id} title={`${tr('그래픽','Graphics')} ${n} · ${timecode(g.seqStartMs)}–${timecode(g.seqEndMs)}`} onZoom={()=>h.current.zoomHere(g.seqStartMs,null,Math.max(200,(g.seqEndMs-g.seqStartMs)/n/3))}><div className="ed-tl-graphic ed-tl-graphic-chip ed-tl-graphic-cluster" data-run="graphic" data-count={n} data-testid="tl-graphic-run" data-chip="true" data-seq-start-ms={g.seqStartMs} data-seq-end-ms={g.seqEndMs} style={{left:at(g.seqStartMs),'--tl-graphic-row':g.row} as CSSProperties} onPointerDown={e=>{if(blading)h.current.laneDown(e);else e.stopPropagation();}}>
              <button className="ed-tl-graphic-seek" type="button" title={names} aria-label={`${tr('그래픽','Graphics')} ${n}${tr('개 묶음: 첫 그래픽으로 이동','merged: go to the first')}`} onClick={e=>{if(blading && e.detail)return;h.current.seekGraphic(first,true);}}>{n}</button></div></ZoomMenu>;
          }
          const mark=graphicsReview.marks.get(g.id), description=`${graphicNames[g.kind]}: ${g.text}${reviewDescription(mark)}`, d=graphicDraft?.id===g.id ? graphicDraft : null;
          const startMs=g.seqStartMs+(d?.dStart ?? 0), endMs=g.seqEndMs+(d?.dEnd ?? 0), KindIcon=KIND_ICON[g.kind] ?? Type, when=`${timecode(g.seqStartMs)}–${timecode(g.seqEndMs)}`;
          const click=(e:{detail:number})=>{if(draggedGraphic.current){draggedGraphic.current=false;return;}if(blading && e.detail)return;h.current.seekGraphic(g,true);};
          if(g.chip && !d) return <Tip key={g.id} label={`${graphicNames[g.kind]} · ${g.text} · ${when}`} side="top"><div className="ed-tl-graphic ed-tl-graphic-chip" data-timeline-graphic-id={g.id} data-kind={g.kind} data-chip="true" data-proposal-change={mark?.kinds.join(' ')} data-seq-start-ms={g.seqStartMs} data-seq-end-ms={g.seqEndMs} style={{left:at(g.seqStartMs),'--tl-graphic-row':g.row} as CSSProperties} onPointerDown={e=>{if(blading)h.current.laneDown(e);else e.stopPropagation();}}>
            <button className="ed-tl-graphic-seek" type="button" aria-label={`그래픽 위치로 이동: ${description}`} onClick={click} onDoubleClick={()=>h.current.editGraphic(g)}><KindIcon size={12} strokeWidth={1.75} aria-hidden="true"/></button></div></Tip>;
          return <TimelineItemMenu key={g.id} api={getItemApi} target={{kind:'graphic',id:g.id,clipId:g.clipId,startMs:g.seqStartMs,endMs:g.seqEndMs,label:g.text}}><div className={'ed-tl-graphic'+(d?' ed-tl-graphic-dragging':'')+(flashId===g.id?' th-flash':'')} data-timeline-graphic-id={g.id} data-kind={g.kind} data-proposal-change={mark?.kinds.join(' ')} data-seq-start-ms={startMs} data-seq-end-ms={endMs} style={{left:at(startMs),width:at(endMs-startMs),'--tl-graphic-row':g.row} as CSSProperties}
            onPointerDown={e=>h.current.graphicDown(e,g,'move')} onPointerMove={e=>h.current.graphicMove(e)} onPointerUp={e=>h.current.graphicUp(e)} onPointerCancel={e=>h.current.graphicUp(e,true)}>
            <button className="ed-tl-graphic-seek" type="button" aria-label={`그래픽 위치로 이동: ${description}`} title={`${description} · ${when}`} onClick={click} onDoubleClick={()=>h.current.editGraphic(g)}>{mark && <ReviewBadge mark={mark}/>}<KindIcon size={12} strokeWidth={1.75} aria-hidden="true"/><span><b>{graphicNames[g.kind]}</b> {g.text}</span></button>
            {editable && <button className="ed-tl-graphic-tool" type="button" aria-label={`그래픽 편집: ${g.text}`} title="그래픽 편집" onPointerDown={stop} onClick={()=>h.current.editGraphic(g)}><Pencil size={12} strokeWidth={1.75} aria-hidden="true"/></button>}
            {editable && !blading && (['in','out'] as const).map(edge=><span key={edge} className={`ed-tl-handle ed-tl-handle-${edge}`} data-graphic-trim={edge} onPointerDown={e=>h.current.graphicDown(e,g,edge)}/>)}
          </div></TimelineItemMenu>;
        })}</div>, [graphicRows, graphics, graphicDraft, win, chipMs, graphicsReview, editable, blading, flashId]);
  const captionLane = useMemo(() => <div className="ed-tl-lane ed-tl-text-row" data-caption-lang={project.captionLang || undefined} onPointerDown={e=>h.current.laneDown(e)}>{captionLod.runs.filter(r=>inWin(r.start,r.end)).map(r=>{
          const px=(r.end-r.start)*dScale, n=r.items.length;
          return <MergedRun key={'run:'+r.items[0]!.id} kind="caption" name={tr('자막','Captions')} start={r.start} end={r.end} items={r.items.map(c=>({start:c.seqStartMs,end:c.seqEndMs,label:c.text}))} label={n>1 && px>=58} ticks={n>1 && px/n>=5} onZoom={onRunZoom}/>;
        })}{[...captionLod.clips, ...captionLod.runs.flatMap(r=>r.items.filter(c=>c.id===selectedId))].filter(c=>inWin(c.seqStartMs,c.seqEndMs)).map(c=>{
          const mark=marks?.captions.get(c.id), description=reviewDescription(mark);
          return <TimelineItemMenu key={c.id} api={getItemApi} target={{kind:'caption',id:c.id,startMs:c.seqStartMs,endMs:c.seqEndMs,label:c.text}}><button type="button" className={'ed-tl-caption'+(selectedId===c.id?' ed-tl-caption-selected':'')+((c.seqEndMs-c.seqStartMs)*dScale<LOD_PX?' ed-tl-caption-pin':'')} data-caption-id={c.id} data-proposal-change={mark?.kinds.join(' ')} style={{left:at(c.seqStartMs),width:at(c.seqEndMs-c.seqStartMs)}} onPointerDown={e=>{if(blading)h.current.laneDown(e);else e.stopPropagation();}} onClick={e=>{if(blading && e.detail)return;h.current.p.onCaption(c.id);h.current.p.onSeek(c.seqStartMs);}} title={c.text+description} aria-label={`자막 선택: ${c.text}${description}`}>{mark && <ReviewBadge mark={mark}/>}{(c.seqEndMs-c.seqStartMs)*dScale>=LOD_PX && <span>{c.text}</span>}</button></TimelineItemMenu>;
        })}</div>, [captionLod, win, selectedId, marks, blading, project.captionLang, dScale]);
  const videoLane = useMemo(() => <div className="ed-tl-lane ed-tl-video-row" onPointerDown={e=>h.current.laneDown(e)}>{videoLod.runs.filter(r=>inWin(r.start,r.end)).map(r=>{
          const px=(r.end-r.start)*dScale;
          return <MergedRun key={'run:'+r.items[0]!.clip.id} kind="clip" name={tr('클립','Clips')} start={r.start} end={r.end} items={r.items.map(s=>({start:s.start,end:s.end,label:`${s.asset?.name??'연결되지 않은 미디어'} · ${timecode(s.end-s.start)}`}))} label={false} ticks={false}
            onDown={(e,i)=>{const s=r.items[i];if(s)h.current.start(e,h.current.bodyMode(),s);}} onZoom={onRunZoom}>
            {px>=6 && <RunStrip spans={r.items} start={r.start} end={r.end} width={px}/>}<i className="ed-tl-run-cuts" aria-hidden="true" style={{backgroundImage:cutMarks(r.items.slice(1).map(s=>s.start),r.start,r.end,dScale)}}/></MergedRun>;
        })}{videoLod.clips.map(s=>{
          const i=spans.indexOf(s);
          if(!inWin(s.start,s.end) && selectedId!==s.clip.id && gesture.current?.span?.clip.id!==s.clip.id) return null;
          const width=(s.end-s.start)*wScale, name=s.asset?.name??'연결되지 않은 미디어', part=visiblePart(s.start,s.end,win);
          const mark=marks?.clips.get(s.clip.id), description=reviewDescription(mark);
          return <TimelineItemMenu key={s.clip.id} api={getItemApi} target={{kind:'clip',id:s.clip.id,startMs:s.start,endMs:s.end,label:name}}><div data-clip-id={s.clip.id} data-proposal-change={mark?.kinds.join(' ')} className={'ed-tl-clip'+(selectedId===s.clip.id?' ed-tl-clip-selected':'')+(preview?.id===s.clip.id && preview.mode==='move'?' ed-tl-moving':'')+(preview?.id===s.clip.id && preview.mode==='blade'?' ed-tl-blade-target':'')} style={{left:at(s.start),width:at(s.end-s.start)}}>
          <button type="button" className="ed-tl-shot" aria-label={`클립 ${i+1} 선택: ${name}${description}`} aria-pressed={selectedId===s.clip.id} title={`${name} · ${timecode(s.end-s.start)}${description}`} onPointerDown={e=>h.current.start(e,h.current.bodyMode(),s)} onClick={e=>{if(e.detail===0){h.current.p.onSelect(s.clip.id);h.current.p.onSeek(s.start);}}}>
            {(width>=56 || mark) && <span className="ed-tl-clip-title">{mark && <ReviewBadge mark={mark}/>}{width>=56 && <span>{name}</span>}</span>}<Filmstrip span={s} width={width} from={part.from} to={part.to}/></button>
          {!locked && (tool==='select'||tool==='ripple') && (['in','out'] as const).map(edge=><span key={edge} className={`ed-tl-handle ed-tl-handle-${edge}`} data-trim={edge} onPointerDown={e=>h.current.start(e,edge,s)}/>)}
        </div></TimelineItemMenu>;})}{!spans.length && <span className="ed-tl-empty">미디어 드래그</span>}</div>, [spans, videoLod, win, wScale, selectedId, marks, movingId, locked, blading, tool]);
  const audioLane = useMemo(() => hasWave && <div className={'ed-tl-lane ed-tl-audio-row'+(project.muted?' ed-tl-muted':'')} onPointerDown={e=>h.current.laneDown(e)}>{spans.filter(s=>(s.asset?.hasAudio || s.asset?.peaks?.length) && inWin(s.start,s.end)).map(s=>{
          const a=activeAudio(s.clip), db=a?.gainDb ?? 0, muted=!!a?.muted, length=s.end-s.start, part=visiblePart(s.start,s.end,win);
          const fadeIn=Math.min(a?.fadeInMs ?? 0,length), fadeOut=Math.min(a?.fadeOutMs ?? 0,length-fadeIn);
          return <div key={s.clip.id} className={'ed-tl-audio'+(muted?' ed-tl-audio-muted':'')} title={`원음 파형 · ${muted?"음소거":gainLabel(db)} · ${timecode(length)}`} data-audio-clip-id={s.clip.id} data-muted={muted || undefined} data-gain-db={db} data-fade-in-ms={fadeIn || undefined} data-fade-out-ms={fadeOut || undefined}
            style={{left:at(s.start),width:at(length),'--tl-gain':Math.min(4,gainLinear(db))} as CSSProperties}>
            {part.to > part.from && <Wave span={s} width={length*wScale} from={part.from} to={part.to} gain={gainLinear(db)}/>}
            {fadeIn>0 && <svg className="ed-tl-fade ed-tl-fade-in" style={{width:at(fadeIn)}} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,0 100,0 0,100"/><path d="M0 100L100 0" vectorEffect="non-scaling-stroke"/></svg>}
            {fadeOut>0 && <svg className="ed-tl-fade ed-tl-fade-out" style={{width:at(fadeOut)}} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,0 100,0 100,100"/><path d="M0 0L100 100" vectorEffect="non-scaling-stroke"/></svg>}
            {(muted || Math.abs(db)>=0.05) && length*wScale>=30 && <span className="ed-tl-audio-tag" data-long={(!muted && gainLabel(db).length>5) || undefined}>{muted ? '음소거' : gainLabel(db)}</span>}
          </div>;
        })}</div>, [hasWave, spans, win, wScale, project.muted]);
  // The timeline slot grows with the lanes (CSS clamps it between 306 px and 46vh): with V2/V3 and several
  // G rows, A1 and A2 stay on screen without scrolling. The need is measured, not computed, so the lane CSS stays the one truth.
  useLayoutEffect(() => {
    const w = work.current, sec = w?.closest('.ed-timeline'), slot = sec?.parentElement?.closest<HTMLElement>('.ed-timeline-slot'), gutter = w?.querySelector<HTMLElement>('.ed-tl-gutter');
    if (!w || !sec || !slot || !gutter) return;
    const lanes = parseFloat(getComputedStyle(gutter).minHeight) || 0;
    const chrome = (sec as HTMLElement).offsetHeight - w.clientHeight;
    slot.style.setProperty('--tl-need', `${Math.ceil(chrome + lanes + 1)}px`);
  }, [graphicRows, overlayLanes.length, hasWave, showMusic]);
  return <section className="ed-timeline" aria-label="타임라인" data-zoom={Math.round(zoom*1000)/1000} data-tool={tool} data-snap={snap ? 'on' : 'off'} data-locked={locked || undefined}>
    <header className="ed-tl-toolbar"><h2 className="ed-tl-sr">타임라인</h2>
      <div className="ed-tl-tools">
        <div className="ed-tl-group" role="group" aria-label={tr('작업 내역', 'History')}><IconButton label={tr('실행 취소', 'Undo')} action="edit.undo" disabled={!p.canUndo} onClick={p.onUndo}><Undo2/></IconButton><IconButton label={tr('다시 실행', 'Redo')} action="edit.redo" disabled={!p.canRedo} onClick={p.onRedo}><Redo2/></IconButton></div>
        {wb && <><span className="ed-tl-divider"/><div className="ed-tl-group ed-tl-group-tools" role="group" aria-label={tr('편집 도구', 'Edit tools')}>
          <ToolModes tool={tool} disabled={!wb.editable || !total} onTool={m=>{setTool(m);setPreview(null);}}/></div></>}
        <span className="ed-tl-divider"/>
        <div className="ed-tl-group" role="group" aria-label={tr('클립 편집', 'Clip edit')}><IconButton label={tr('클립 분할', 'Split clip')} action="edit.split" disabled={!canSplit} onClick={p.onSplit}><SquareSplitHorizontal/></IconButton><IconButton label={tr('선택 항목 삭제', 'Delete selection')} action="edit.delete" disabled={!selectedId || locked} onClick={p.onDelete}><Trash2/></IconButton><IconButton label={tr('자막 추가', 'Add caption')} action="caption.add" disabled={!total || locked} onClick={p.onAddCaption}><Captions/></IconButton></div>
        {wb && <><span className="ed-tl-divider"/><div className="ed-tl-group ed-tl-group-range" role="group" aria-label={tr('범위 편집', 'Range edit')}>
          <TextTool name="In 지정" label="In" action="mark.in" testId="tl-set-in" disabled={!wb.editable || !total} onClick={()=>wb.onMark('in')}/>
          <TextTool name="Out 지정" label="Out" action="mark.out" testId="tl-set-out" disabled={!wb.editable || !total} onClick={()=>wb.onMark('out')}/>
          <IconButton label={tr('범위 미리보기', 'Preview range')} action="range.play" pressed={wb.previewing} disabled={!range && !wb.previewing} onClick={wb.onPreview}><Repeat1/></IconButton>
          <IconButton label={tr('범위 리플 삭제', 'Ripple delete range')} action="edit.ripple" disabled={!wb.editable || !range} onClick={wb.onRipple}><ListX/></IconButton>
          <IconButton label={tr('범위 지우기', 'Clear range')} action="mark.clear" disabled={inAt === null && outAt === null} onClick={wb.onClear}><X/></IconButton></div></>}
      </div>
      <div className="ed-tl-zoom"><IconButton label={tr('스냅', 'Snap')} action="snap.toggle" pressed={snap} onClick={()=>setSnap(!snap)}><Magnet/></IconButton><span className="ed-tl-divider"/><IconButton label={tr('타임라인 축소', 'Zoom out')} action="zoom.out" disabled={zoom<=1} onClick={()=>zoomTo(zoom/2)}><ZoomOut/></IconButton><span className="ed-tl-zoom-slider"><Slider min={0} max={Math.max(.1,Math.ceil(Math.log2(zMax)*10)/10)} step={.1} value={Math.log2(zoom)} onValueChange={v=>zoomTo(2 ** v)} resetTo={0} aria-label={tr('타임라인 배율', 'Timeline zoom')} aria-valuetext={`${Math.round(zoom*100)}%`}/></span><IconButton label={tr('타임라인 확대', 'Zoom in')} action="zoom.in" disabled={zoom>=zMax} onClick={()=>zoomTo(zoom*2)}><ZoomIn/></IconButton><IconButton label={tr('전체 구간 맞춤', 'Zoom to fit')} action="zoom.fit" pressed={zoom===1} onClick={()=>zoomTo(1)}><MoveHorizontal/></IconButton></div>
    </header>
    <div ref={work} className={'ed-tl-work'+(dragIn?' ed-tl-drop':'')} data-wave={hasWave} data-graphics={graphicRows ? 'true' : undefined} data-music={showMusic || undefined} data-overlays={overlayLanes.length || undefined} style={{...(graphicRows ? {'--tl-graphic-rows':graphicRows} : {}), ...(showMusic ? {'--tl-music-h':'var(--tl-music-row-h)'} : {}), ...(overlayLanes.length ? {'--tl-overlay-rows':overlayLanes.length} : {})} as CSSProperties} onDragOver={e=>{if(accepted(e)){e.preventDefault();e.dataTransfer.dropEffect='copy';setDragIn(true);}}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node | null))setDragIn(false);}} onDrop={drop}>
      <div className="ed-tl-gutter"><div className="ed-tl-gutter-top" title="현재 재생 위치">{timecode(now)}</div>
        {overlayLanes.map(n => <div key={n} className="ed-tl-gutter-row ed-tl-overlay-row" title={`V${n} 오버레이`}><Layers className="ed-tl-track-icon" aria-hidden="true"/><b>V{n}</b><span className="ed-tl-sr">오버레이</span></div>)}
        {!!graphicRows && <div className="ed-tl-gutter-row ed-tl-graphics-row" title="G1 모션 그래픽"><Shapes className="ed-tl-track-icon" aria-hidden="true"/><b>G1</b><span className="ed-tl-sr">모션 그래픽</span><span className="ed-tl-gutter-tools">{editable && gutterGraphic && <IconButton label={`G1 그래픽 편집: ${gutterGraphic.text}`} onClick={()=>editGraphic(gutterGraphic)}><Pencil/></IconButton>}{canAddGraphic && <GraphicAdd aspect={project.aspect} room={graphicRoom} onInsert={insertGraphic}/>}</span></div>}
        <div className="ed-tl-gutter-row ed-tl-text-row"><Captions className="ed-tl-track-icon" aria-hidden="true"/><b title="C1 자막">C1</b><span className="ed-tl-sr">자막</span>
          {langs.length > 0 && <span className="ed-tl-gutter-tools"><DropdownMenu><Tip label="자막 언어"><DropdownMenuTrigger asChild><Button variant="ghost" className="ed-tl-lang" data-testid="tl-caption-lang" aria-label={`자막 언어: ${project.captionLang ? LANG_NAMES[project.captionLang] : '원문'}`} disabled={!canCommand && !studio.writable}>{project.captionLang ? project.captionLang.toUpperCase() : <Languages/>}</Button></DropdownMenuTrigger></Tip>
            <DropdownMenuContent data-testid="tl-caption-lang-menu" onPointerDown={stop}><DropdownMenuRadioGroup value={project.captionLang ?? 'original'} onValueChange={v => setLang(v as CaptionLang | 'original')}>
              <DropdownMenuRadioItem value="original">원문</DropdownMenuRadioItem>{langs.map(l => <DropdownMenuRadioItem key={l} value={l}>{LANG_NAMES[l]}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup></DropdownMenuContent></DropdownMenu></span>}
        </div><div className="ed-tl-gutter-row ed-tl-video-row" title="V1 비디오"><Film className="ed-tl-track-icon" aria-hidden="true"/><b>V1</b><span className="ed-tl-sr">비디오</span></div>
        {hasWave && <div className="ed-tl-gutter-row ed-tl-audio-row" title="A1 오디오"><Tip label={tr('오디오 콘솔 열기','Open audio console')}><span className="inline-flex"><Button variant="ghost" className="ed-mix-trigger" aria-label={tr('오디오 콘솔','Audio console')} data-testid="tl-mix-desk" onClick={()=>window.dispatchEvent(new Event('theia:console'))}><AudioLines className="ed-tl-track-icon" aria-hidden="true"/><b>A1</b></Button></span></Tip></div>}
        {showMusic && <div className="ed-tl-gutter-row ed-tl-music-row" title="A2 음악"><Music className="ed-tl-track-icon" aria-hidden="true"/><b>A2</b><span className="ed-tl-sr">음악</span></div>}
      </div>
      <div className="ed-tl-col">
      <div className="ed-tl-overview" ref={overview} data-testid="tl-overview" aria-hidden="true" onPointerDown={overviewDown} onPointerMove={e=>{const d=overviewDrag.current;if(d && d.pid===e.pointerId)overviewAt(e,d.grab);}} onPointerUp={()=>{overviewDrag.current=null;}} onPointerCancel={()=>{overviewDrag.current=null;}}>
        {spans.length<=400 && spans.map(s=><span key={s.clip.id} style={{left:`${s.start/Math.max(1,total)*96.5}%`,width:`${(s.end-s.start)/Math.max(1,total)*96.5}%`}}/>)}
        <b style={{left:`${now/Math.max(1,total)*96.5}%`}}/><i ref={thumb} data-testid="tl-overview-window"/></div>
      <div className="ed-tl-scroll" ref={viewport}><div className="ed-tl-plane" tabIndex={-1} style={planeStyle} ref={plane} onPointerMove={move} onPointerUp={e=>end(e)} onPointerCancel={e=>end(e,true)} onLostPointerCapture={e=>end(e,true)} onPointerLeave={()=>{if(!gesture.current && preview?.mode==='blade')setPreview(null);}}>
        <div className="ed-tl-ruler" onPointerDown={e=>start(e,'seek')}>{ticks.map(t=><span key={t.t} style={{left:at(t.t)}}>{rulerLabel(t.t,step)}</span>)}
          {range && <b className="ed-tl-range-label" style={{left:at(range.startMs),width:at(range.endMs-range.startMs)}} aria-hidden="true"><span>{timecode(range.endMs-range.startMs)}</span></b>}
          {inAt !== null && <i className="ed-tl-pennant ed-tl-pennant-in" data-testid="tl-mark-in" data-ms={inAt} data-invalid={!range || undefined} style={{left:at(inAt)}} title={`In ${timecode(inAt)}`} aria-hidden="true">I</i>}
          {outAt !== null && <i className="ed-tl-pennant ed-tl-pennant-out" data-testid="tl-mark-out" data-ms={outAt} data-invalid={!range || undefined} style={{left:at(outAt)}} title={`Out ${timecode(outAt)}`} aria-hidden="true">O</i>}
          {markers.map(m=>{
            const name=m.label.trim() || timecode(m.seqMs);
            return <button type="button" key={m.id} className="ed-tl-marker" data-testid="tl-marker" data-ms={m.seqMs} data-marker-id={m.id} data-current={Math.abs(m.seqMs-now) < 1000/FPS || undefined} style={{left:at(m.seqMs)}} title={name} aria-label={`마커: ${name}`}
              onPointerDown={e=>e.stopPropagation()} onClick={()=>{if(p.onMarkerSeek)p.onMarkerSeek(m);else p.onSeek(m.seqMs);}}/>;
          })}
        </div>
        {overlayLanes.map(n => <div key={n} className="ed-tl-lane ed-tl-overlay-row" role="group" aria-label={`V${n} 오버레이`} data-testid="tl-overlay-lane" data-lane={n} data-drop={overlayDrop || undefined} onPointerDown={laneDown}>{overlays.filter(o => (musicDraft?.id===o.id && musicGesture.current?.lane ? musicGesture.current.lane : o.lane)===n).map(o=>{
          const raw=rawOverlays.find(x=>x.id===o.id) ?? o, d=musicDraft?.id===o.id ? musicDraft : null, asset=assetById.get(o.assetId), name=asset?.name ?? '연결되지 않은 미디어';
          const startMs=d?.startMs ?? o.seqStartMs, inMs=d?.inMs ?? o.inMs, outMs=d ? d.outMs : o.outMs, length=Math.max(1,Math.min(outMs-inMs,total-startMs));
          return overlayMenu(raw, <div key={o.id} className={'ed-tl-ov'+(d?' ed-tl-music-dragging':'')+(pickedOverlay===o.id?' ed-tl-ov-selected':'')} tabIndex={0} role="group" aria-label={`오버레이: ${name}`} data-testid="tl-overlay" data-overlay-id={o.id} data-lane={n} data-start-ms={startMs} data-in-ms={inMs} data-out-ms={inMs+length} data-muted={o.muted || undefined}
            style={{left:at(startMs),width:at(length)}} title={`${name} · ${timecode(length)}`}
            onPointerDown={e=>{if(blading)laneDown(e);else musicDown(e,{...raw,lane:raw.lane},'move','overlay');}} onPointerMove={musicMove} onPointerUp={e=>musicUp(e)} onPointerCancel={e=>musicUp(e,true)} onFocus={()=>overlaySelection.set(o.id)}
            onKeyDown={e=>{if((e.key==='Delete'||e.key==='Backspace') && canCommand){e.preventDefault();e.stopPropagation();p.onCommands?.([{op:'delete_overlays',overlay_ids:[o.id]}]);}}}>
            {asset?.posterUrl && <img src={asset.posterUrl} alt="" draggable={false}/>}<span className="ed-tl-ov-name">{name}</span>{o.muted && <VolumeX size={12} strokeWidth={1.75} aria-hidden="true"/>}
            {canCommand && !blading && (['in','out'] as const).map(edge=><span key={edge} className={`ed-tl-handle ed-tl-handle-${edge}`} data-overlay-trim={edge} onPointerDown={e=>musicDown(e,{...raw,lane:raw.lane},edge,'overlay')}/>)}
          </div>);
        })}{overlayDrop && !overlays.some(o=>o.lane===n) && <span className="ed-tl-empty"><Layers size={13} strokeWidth={1.75} aria-hidden="true"/></span>}</div>)}
        {graphicsLane}
        {captionLane}
        {videoLane}
        {audioLane}
        {showMusic && <div className={'ed-tl-lane ed-tl-music-row'+(project.muted?' ed-tl-muted':'')} role="group" aria-label="A2 음악" data-testid="tl-music-lane" data-drop={assetDrag==='audio' || undefined} onPointerDown={laneDown}>{music.map(m=>{
          const raw=rawMusic.find(x=>x.id===m.id) ?? m, d=musicDraft?.id===m.id ? musicDraft : null, asset=assetById.get(m.assetId);
          const startMs=d?.startMs ?? m.seqStartMs, inMs=d?.inMs ?? m.inMs, outMs=d ? d.outMs : m.outMs, length=Math.max(1,Math.min(outMs-inMs,total-startMs));
          const db=m.gainDb ?? 0, fadeIn=Math.min(m.fadeInMs ?? 0,length), fadeOut=Math.min(m.fadeOutMs ?? 0,length-fadeIn), name=asset?.name ?? '연결되지 않은 음악';
          const part=visiblePart(startMs,startMs+length,win);
          const wave=(asset?.hasAudio || asset?.peaks?.length) && part.to > part.from ? {clip:{inMs,outMs:inMs+length} as EditorClip,asset,start:startMs,end:startMs+length} : null;
          return musicMenu(raw, <div key={m.id} className={'ed-tl-music'+(d?' ed-tl-music-dragging':'')} tabIndex={0} role="group" aria-label={`음악: ${name}`} data-testid="tl-music" data-music-id={m.id} data-start-ms={startMs} data-in-ms={inMs} data-out-ms={outMs} data-gain-db={db} data-duck={m.duck || undefined} data-fade-in-ms={fadeIn || undefined} data-fade-out-ms={fadeOut || undefined}
            style={{left:at(startMs),width:at(length),'--tl-gain':Math.min(4,gainLinear(db))} as CSSProperties}
            onPointerDown={e=>{if(blading)laneDown(e);else musicDown(e,raw,'move');}} onPointerMove={musicMove} onPointerUp={e=>musicUp(e)} onPointerCancel={e=>musicUp(e,true)}
            onKeyDown={e=>{if((e.key==='Delete'||e.key==='Backspace') && canCommand){e.preventDefault();e.stopPropagation();p.onCommands?.([{op:'delete_music',music_ids:[m.id]}]);}}}>
            {wave && <Wave span={wave} width={length*wScale} from={part.from} to={part.to} gain={gainLinear(db)}/>}
            {fadeIn>0 && <svg className="ed-tl-fade ed-tl-fade-in" style={{width:at(fadeIn)}} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,0 100,0 0,100"/><path d="M0 100L100 0" vectorEffect="non-scaling-stroke"/></svg>}
            {fadeOut>0 && <svg className="ed-tl-fade ed-tl-fade-out" style={{width:at(fadeOut)}} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,0 100,0 100,100"/><path d="M0 0L100 100" vectorEffect="non-scaling-stroke"/></svg>}
            <span className="ed-tl-music-title"><span className="ed-tl-music-name">{name}</span>{db!==0 && <span className="ed-tl-music-gain">{gainLabel(db)}</span>}
              {m.duck && <Tip label={p.silence ? '말소리 아래로 낮춤' : '내보내기에 적용'} side="top"><span className="ed-tl-music-duck" data-testid="tl-music-duck" role="img" aria-label="덕킹"><ArrowDown size={12} strokeWidth={2} aria-hidden="true"/></span></Tip>}</span>
            {canCommand && !blading && (['in','out'] as const).map(edge=><span key={edge} className={`ed-tl-handle ed-tl-handle-${edge}`} data-music-trim={edge} onPointerDown={e=>musicDown(e,raw,edge)}/>)}
          </div>);
        })}</div>}
        <div className="ed-tl-bed" onPointerDown={laneDown}/>
        {p.bands?.filter(b=>b.endMs>b.startMs && b.startMs<total).map(b=><div key={b.id} className="ed-tl-band" data-testid="tl-band" data-band={b.id} data-active={b.active || undefined} data-start-ms={b.startMs} data-end-ms={b.endMs} title={b.label} style={{left:at(b.startMs),width:`max(1px, ${at(Math.min(total,b.endMs)-b.startMs)})`}} aria-hidden="true"/>)}
        {range && <div className="ed-tl-range" data-testid="tl-range" data-in-ms={range.startMs} data-out-ms={range.endMs} data-duration-ms={range.endMs-range.startMs} data-previewing={wb?.previewing || undefined} style={{left:at(range.startMs),width:`max(1px, ${at(range.endMs-range.startMs)})`}} aria-hidden="true"/>}
        {preview && <div className={'ed-tl-preview ed-tl-preview-'+preview.mode} data-testid="tl-snap-guide" data-mode={preview.mode} data-ms={preview.ms} data-snap-kind={preview.kind && preview.kind!=='none' ? preview.kind : undefined} data-valid={preview.valid===undefined ? undefined : String(preview.valid)} style={{left:preview.px}} aria-hidden="true"><span>{preview.label}</span></div>}
        <AgentPresence project={project} agents={p.presence} enabled={p.showAgentsAtWork !== false} scale={scale} plane={plane}/>
        <div className="ed-tl-head" data-testid="tl-playhead" style={{left:`min(calc(100% - 1px), ${at(now)})`}} data-time-ms={now}><div className="ed-tl-head-grab" title={`재생 헤드 ${timecode(now)}`} onPointerDown={e=>start(e,'seek')}><i/></div></div>
      </div></div></div>
      {dragIn && <div className="ed-tl-drop-note">{assetDrag==='audio' ? '음악으로 추가' : '시퀀스 끝에 추가'}</div>}
    </div>
    <footer className="ed-tl-footer" data-comparison={marks ? 'proposal' : undefined}><span>클립 {spans.length}개<span className="ed-tl-dot">·</span>자막 {captions.length}개{!!graphics.rows && <><span className="ed-tl-dot">·</span>그래픽 {graphics.items.length}개</>}{!!markers.length && <><span className="ed-tl-dot">·</span>마커 {markers.length}개</>}</span>{marks ? <ReviewLegend marks={marks} graphics={graphicsReview} hasGraphics={!!graphics.rows}/> : <><span className="ed-tl-selection">{preview?preview.label:selected?`선택: ${selected.asset?.name ?? '클립'}`:''}</span>{rangeText && <span className="ed-tl-range-readout" role="status" aria-label={`범위 ${rangeText}`}>{rangeText}</span>}</>}<span className="ed-tl-duration">시퀀스 길이 <b>{timecode(total)}</b></span></footer>
    {editingGraphic && <GraphicInspector key={editingGraphic.id} graphic={editingGraphic} onClose={()=>setEditing(null)} onApply={draft=>{
      if(!editable || editing?.project!==project)return;
      const next=reviseGraphic(project,editingGraphic.id,draft);setEditing(null);
      if(next!==project)p.onGraphicsChange?.(next);
    }}/>}
  </section>;
}
