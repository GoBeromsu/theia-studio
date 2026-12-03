import type { ReactNode } from 'react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as PE } from 'react';
import { Maximize2, Minimize2, Pause, Play, Repeat, SkipBack, SkipForward, SlidersHorizontal, StepBack, StepForward, Volume2, VolumeX } from 'lucide-react';
import { OVERLAY_MIN_SCALE, overlayTrack, sequenceMusic, sequenceOverlays, trackState, type EditorAsset, type EditorProject, type OverlayFit } from '../../../../contracts/editor.ts';
import { CaptionLayer } from './CaptionLayer.tsx';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import { gradeSvgMarkup, videoFadeGain } from '../../../../contracts/editor-grade.ts';
import { fxNodes } from '../../../../contracts/editor-audio.ts';
import { applyPreview, clamp, cutBoundary, FPS, indexSequence, monitorPreview, MusicPreview, overlayLevels, OverlayPreview, overlaysAt, overlaySelection, previewPatch, ProgramTransport, sequenceEnd, spanAt, timecode, type LoopRange, type MusicItem, type OverlayItem, type SilenceData } from './timelineTransport.ts';
import { useMonitorTap } from './monitorTap.ts';
import { useStudio } from './studioShared.ts';
import { AgentPresenceEdge, type PresenceAgent } from './AgentPresence.tsx';
import { Button, IconButton, Select } from './ui/index.ts';
import { MotionOverlay } from './MotionOverlay.tsx';
import { framePreviewStyle } from '../../../../contracts/editor-framing.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import './monitor.css';

export type MonitorProps = {
  project: EditorProject; assets: EditorAsset[]; time: number; playing: boolean;
  onTime: (ms: number) => void; onPlaying: (value: boolean) => void;
  onScrub?: (ms:number)=>void; onStep?: (dir:-1|1)=>void; stopAtMs?:number;
  onMute: () => void; onAspect: (aspect: EditorProject['aspect']) => void;
  /** Forward shuttle speed (0.25..4, default 1). */
  playbackRate?: number;
  /** Wrap instead of stopping, over `loopRange` (sequence ms) or the whole sequence. */
  loop?: boolean; loopRange?: LoopRange | null;
  /** When given, the bar shows a loop toggle. */
  onLoop?: () => void;
  /** Known silence per clip (sequence ms). Given: music with `duck` is previewed lowered under speech. Absent: no ducking preview. */
  silence?: SilenceData;
  /** Crew agents (CrewJob.agents): a tag at the picture edge when a step changes the picture. */
  presence?: readonly PresenceAgent[]; showAgentsAtWork?: boolean;
  /** Extra control in the transport bar (phone: the prompt composer button). */
  barExtra?: ReactNode;
};
const ASPECTS = (['16:9', '9:16', '1:1'] as const).map(v => ({ value: v, label: v }));
/** Grade filter primitives per (grade, look): the same clip values always give the same markup. */
const gradeCache = new Map<string, string>();
function gradeMarkup(clip: { grade?: unknown; look?: string } | undefined) {
  if (!clip || (!clip.grade && !clip.look)) return '';
  const key = JSON.stringify([clip.grade ?? null, clip.look ?? null]);
  let m = gradeCache.get(key);
  if (m === undefined) { m = gradeSvgMarkup(clip as Parameters<typeof gradeSvgMarkup>[0]); if (gradeCache.size > 256) gradeCache.clear(); gradeCache.set(key, m); }
  return m;
}
/** Burned-in captions as the export draws them (TYPE's CaptionLayer: fonts, presets, translations, word highlight). */
function MonitorCaptions({ project, timeMs }: { project: EditorProject; timeMs: number }) {
  return <CaptionLayer project={project} timeMs={timeMs}/>;
}
type Box = { x: number; y: number; scale: number; fit?: OverlayFit };
/** One overlay picture (V2/V3): a <video> that follows the program clock. */
function OverlayVideo({ item, asset, ratio, time, playing, muted, playbackRate, box, onPick }: { item?: OverlayItem; asset?: EditorAsset; ratio: number; time: number; playing: boolean; muted: boolean; playbackRate?: number; box?: Box; onPick?: (e: PE) => void }) {
  const el = useRef<HTMLVideoElement>(null), drive = useRef<OverlayPreview | null>(null);
  useLayoutEffect(() => { if (!el.current) return; const d = new OverlayPreview(el.current); drive.current = d; return () => { d.dispose(); drive.current = null; }; }, []);
  useLayoutEffect(() => { drive.current?.sync({ item, time, playing, muted, playbackRate }); }, [item, time, playing, muted, playbackRate]);
  const b = box ?? item, rect = b ? overlayBox(b, asset, ratio) : null;
  return <video ref={el} className="ed-mon-overlay" data-testid="mon-overlay" data-overlay-id={item?.id} data-lane={item?.lane} data-fit={item?.fit} hidden={!item} playsInline preload="auto" disablePictureInPicture aria-hidden="true"
    style={item && rect ? { ...rect, opacity: overlayLevels(item, time).opacity, zIndex: item.lane } : undefined} onLoadedMetadata={() => drive.current?.ready()} onPointerDown={onPick} onError={() => { /* optional picture */ }}/>;
}
/** Overlay rectangle as CSS percentages of the frame (overlayRect's maths without the even-pixel rounding). A `fit` clip is
 * full frame, centred: contain = the whole picture inside the frame, cover = the frame filled (the stage clips the rest). */
function overlayBox(o: Box, asset: EditorAsset | undefined, ratio: number) {
  if (o.fit === 'contain' || o.fit === 'cover') {
    const a = asset && asset.width > 0 && asset.height > 0 ? asset.width / asset.height : ratio;
    // Width and height as shares of the frame for an asset of aspect a in a frame of aspect `ratio`.
    const wide = a >= ratio, w = o.fit === 'contain' ? (wide ? 1 : a / ratio) : (wide ? a / ratio : 1), hh = o.fit === 'contain' ? (wide ? ratio / a : 1) : (wide ? 1 : ratio / a);
    return { left: `${(1 - w) / 2 * 100}%`, top: `${(1 - hh) / 2 * 100}%`, width: `${w * 100}%`, height: `${hh * 100}%` };
  }
  const h = o.scale * ratio * (asset && asset.width > 0 && asset.height > 0 ? asset.height / asset.width : 1 / ratio);
  return { left: `${(o.x - o.scale / 2) * 100}%`, top: `${(o.y - h / 2) * 100}%`, width: `${o.scale * 100}%`, height: `${h * 100}%` };
}
const r4 = (n: number) => Math.round(n * 10000) / 10000;
export function Monitor({ project: saved, assets, time, playing, onTime, onPlaying, onMute, onAspect, onScrub, onStep, stopAtMs, playbackRate, loop, loopRange, onLoop, silence, presence, showAgentsAtWork, barExtra }: MonitorProps) {
  const { t } = useTheiaLocale();
  const tap = useMonitorTap(), studio = useStudio(), gradeId = 'ed-grade-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  // Uncommitted inspector drags: shown here only, never saved, never pausing.
  const patch = useSyncExternalStore(monitorPreview.subscribe, monitorPreview.get, monitorPreview.get);
  useEffect(() => tap.onPatch?.((id, p) => previewPatch(id, p)), [tap]);
  const project = useMemo(() => { const clips = applyPreview(saved.clips, patch); return clips === saved.clips ? saved : { ...saved, clips }; }, [saved, patch]);
  const [abBypass, setAbBypass] = useState(false), bypass = abBypass || !!patch?.patch.bypassFx;
  const pickedId = useSyncExternalStore(overlaySelection.subscribe, overlaySelection.get, overlaySelection.get);
  const [drag, setDrag] = useState<(Box & { id: string }) | null>(null), dragRef = useRef<{ pid: number; mode: 'move' | 'scale'; x: number; y: number; from: Box; id: string; next: Box; moved: boolean } | null>(null);
  const output = useRef<HTMLDivElement>(null), [gr, setGr] = useState<number | null>(null);
  const root = useRef<HTMLElement>(null), video = useRef<HTMLVideoElement>(null), clock = useRef<ProgramTransport | null>(null);
  const song = useRef<HTMLAudioElement>(null), music = useRef<MusicPreview | null>(null);
  const [full, setFull] = useState(false), [localFull, setLocalFull] = useState(false), [failedUrl, setFailedUrl] = useState('');
  const spans = useMemo(() => indexSequence(project.clips, assets), [project.clips, assets]);
  const total = sequenceEnd(spans), now = clamp(time, 0, total), frameTime = Math.min(now, Math.max(0, total - 1));
  const viewedSpan=spanAt(spans, now), asset = viewedSpan?.asset, failed = !!asset && failedUrl === asset.mediaUrl;
  const grade = gradeMarkup(viewedSpan?.clip);
  const fade = viewedSpan ? videoFadeGain(viewedSpan.clip, Math.floor((frameTime - viewedSpan.start) * FPS / 1000 + 1e-6), Math.round((viewedSpan.end - viewedSpan.start) * FPS / 1000)) : 1;
  const fx = useMemo(() => fxNodes(viewedSpan?.clip.audio?.fx), [viewedSpan?.clip.audio?.fx]), hasFx = fx.nodes.length > 0, hasComp = fx.nodes.some(n => n.type === 'compressor');
  const overlays = useMemo<OverlayItem[]>(() => {
    const byId = new Map(assets.map(a => [a.id, a]));
    // Eye off on V2..V4: the track is left out of the preview exactly as the export leaves it out.
    return sequenceOverlays(project).filter(o => !trackState(project, overlayTrack(o.lane)).hidden).map(o => ({ ...o, url: byId.get(o.assetId)?.mediaUrl ?? '' }));
  }, [project.clips, project.overlays, project.tracks, assets]);
  const shown = overlaysAt(overlays, frameTime, 3), picked = shown.find(o => o.id === pickedId);
  const assetOf = (id?: string) => assets.find(a => a.id === id);
  const canEdit = studio.writable && studio.project === saved;
  const run = (cmds: EditorCommand[]) => { studio.runCommands(cmds, { keepMarks: true, live: true }); };
  useEffect(() => { if (pickedId && !saved.overlays?.some(o => o.id === pickedId)) overlaySelection.set(null); }, [pickedId, saved.overlays]);
  useEffect(() => {
    tap.register(() => video.current, { analyser: () => clock.current?.tap.analyser() ?? null, reduction: () => clock.current?.tap.reduction() ?? null, previewed: () => clock.current?.tap.previewed() ?? [],
      taps: () => { const c = clock.current; if (!c) return { a1: null, a2: null, main: null }; c.tap.attachMusic(song.current); return c.tap.taps(); },
      limiterReduction: () => clock.current?.tap.limiterReduction() ?? null });
    return () => tap.register(null);
  }, [tap]);
  // Gain-reduction readout: ten times a second while a compressor is previewed and the program plays.
  useEffect(() => {
    if (!hasComp || bypass || !playing) { setGr(null); return; }
    const id = setInterval(() => { const r = clock.current?.tap.reduction(); setGr(r === null || r === undefined ? null : Math.round(r * 10) / 10); }, 100);
    return () => clearInterval(id);
  }, [hasComp, bypass, playing]);
  function boxDown(e: PE, mode: 'move' | 'scale', o: OverlayItem) {
    if (e.button !== 0 || !canEdit) return;
    e.preventDefault(); e.stopPropagation();
    overlaySelection.set(o.id);
    const from = { x: o.x, y: o.y, scale: o.scale };
    dragRef.current = { pid: e.pointerId, mode, x: e.clientX, y: e.clientY, from, id: o.id, next: from, moved: false };
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  }
  function boxMove(e: PE) {
    const d = dragRef.current, r = output.current?.getBoundingClientRect();
    if (!d || d.pid !== e.pointerId || !r?.width) return;
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 2) d.moved = true;
    if (!d.moved) return;
    if (d.mode === 'move') d.next = { ...d.from, x: r4(clamp(d.from.x + (e.clientX - d.x) / r.width, 0, 1)), y: r4(clamp(d.from.y + (e.clientY - d.y) / r.height, 0, 1)) };
    // A corner keeps the centre: the width is twice the pointer's horizontal distance from it.
    else d.next = { ...d.from, scale: r4(clamp(2 * Math.abs(e.clientX - (r.left + d.from.x * r.width)) / r.width, OVERLAY_MIN_SCALE, 1)) };
    setDrag({ ...d.next, id: d.id });
  }
  function boxUp(e: PE, cancel = false) {
    const d = dragRef.current; if (!d || d.pid !== e.pointerId) return;
    dragRef.current = null; setDrag(null);
    if (cancel || !d.moved) return;
    const n = d.next, f = d.from;
    if (n.x !== f.x || n.y !== f.y || n.scale !== f.scale) run([{ op: 'set_overlay', overlay_id: d.id, ...(n.x !== f.x ? { x: n.x } : {}), ...(n.y !== f.y ? { y: n.y } : {}), ...(n.scale !== f.scale ? { scale: n.scale } : {}) }]);
  }
  function boxKey(e: React.KeyboardEvent, o: OverlayItem) {
    const step = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[e.key];
    if (e.key === 'Escape') { overlaySelection.set(null); return; }
    if (!canEdit) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); run([{ op: 'delete_overlays', overlay_ids: [o.id] }]); return; }
    if (!step) return;
    e.preventDefault(); e.stopPropagation();
    const x = r4(clamp(o.x + step[0]!, 0, 1)), y = r4(clamp(o.y + step[1]!, 0, 1));
    if (x !== o.x || y !== o.y) run([{ op: 'set_overlay', overlay_id: o.id, ...(x !== o.x ? { x } : {}), ...(y !== o.y ? { y } : {}) }]);
  }

  useLayoutEffect(() => {
    if (!video.current) return;
    const transport = new ProgramTransport(video.current);
    clock.current = transport;
    return () => { transport.dispose(); clock.current = null; };
  }, []);
  const allMusic = useMemo<MusicItem[]>(() => {
    const byId = new Map(assets.map(a => [a.id, a]));
    return sequenceMusic(project).map(m => ({ ...m, url: byId.get(m.assetId)?.mediaUrl ?? '' }));
  }, [project.clips, project.music, assets]);
  const tracks = useMemo(() => allMusic.filter(m => m.lane !== 3), [allMusic]), tracksA3 = useMemo(() => allMusic.filter(m => m.lane === 3), [allMusic]);
  // Track switches (preview): mute silences a track; while any audio track is soloed only soloed tracks are heard (upper-track video sound included).
  const sw = (t: 'A1' | 'A2' | 'A3') => trackState(project, t), solo = (['A1', 'A2', 'A3'] as const).some(t => sw(t).solo);
  const heard = (t: 'A1' | 'A2' | 'A3') => !project.muted && !sw(t).muted && (!solo || !!sw(t).solo);
  const a1Muted = !heard('A1'), overlaySoundOff = project.muted || solo;
  const songA3 = useRef<HTMLAudioElement>(null), musicA3 = useRef<MusicPreview | null>(null);
  useLayoutEffect(() => {
    if (!song.current) return;
    const m = new MusicPreview(song.current); music.current = m;
    return () => { m.dispose(); music.current = null; };
  }, [tracks.length > 0]);
  useLayoutEffect(() => {
    if (!songA3.current) return;
    const m = new MusicPreview(songA3.current); musicA3.current = m;
    return () => { m.dispose(); musicA3.current = null; };
  }, [tracksA3.length > 0]);
  // The music follows the program clock: every clock tick, scrub, loop wrap and rate change lands here.
  useLayoutEffect(() => { music.current?.sync({ items: tracks, spans, time, playing, muted: !heard('A2'), playbackRate, silence }); }, [tracks, spans, time, playing, project.muted, project.tracks, playbackRate, silence]);
  useLayoutEffect(() => { musicA3.current?.sync({ items: tracksA3, spans, time, playing, muted: !heard('A3'), playbackRate, silence }); }, [tracksA3, spans, time, playing, project.muted, project.tracks, playbackRate, silence]);
  const loopStart = loopRange?.startMs, loopEnd = loopRange?.endMs;
  useLayoutEffect(() => {
    clock.current?.sync({ spans, time, playing, muted: a1Muted, onTime, onPlaying, stopAtMs, playbackRate, loop, bypassFx: bypass, masterGeq: project.master?.geq, masterLimiterDb: project.master?.limiterDb,
      loopRange: loopStart !== undefined && loopEnd !== undefined ? { startMs: loopStart, endMs: loopEnd } : null });
  }, [spans, time, playing, a1Muted, onTime, onPlaying, stopAtMs, playbackRate, loop, loopStart, loopEnd, bypass, project.master?.geq, project.master?.limiterDb]);
  const rate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) ? clamp(playbackRate, 0.25, 4) : 1;
  useEffect(() => {
    if (!playing) return;
    let id = 0;
    function update() { clock.current?.tick(); id = requestAnimationFrame(update); }
    id = requestAnimationFrame(update);
    return () => cancelAnimationFrame(id);
  }, [playing]);
  useEffect(() => {
    const syncFull = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', syncFull);
    return () => document.removeEventListener('fullscreenchange', syncFull);
  }, []);
  useEffect(() => {
    if (!localFull) return;
    const exit = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setLocalFull(false); };
    document.addEventListener('keydown', exit); return () => document.removeEventListener('keydown', exit);
  }, [localFull]);
  async function toggleFull() {
    if (localFull) return setLocalFull(false);
    if (document.fullscreenElement) { await document.exitFullscreen().catch(() => {}); return; }
    try { if (!root.current?.requestFullscreen) setLocalFull(true); else await root.current.requestFullscreen(); }
    catch { setLocalFull(true); }
  }
  const scrub=onScrub??onTime;
  const ratio = project.aspect === '16:9' ? 16 / 9 : project.aspect === '9:16' ? 9 / 16 : 1;
  const fullLabel = full || localFull ? t('전체 화면 닫기', 'Exit full screen') : t('전체 화면', 'Full screen');
  return <section className={'ed-monitor ed-mon' + (localFull ? ' ed-monitor-local-full' : '')} ref={root} aria-label={t('프로그램 모니터', 'Program monitor')} data-playing={playing}>
    <h2 className="ed-mon-sr">{t('프로그램 모니터', 'Program monitor')}</h2>
    <div className="ed-mon-stage" onDoubleClick={() => void toggleFull()}><div className="ed-mon-output" ref={output} style={{ '--mon-ratio': ratio } as CSSProperties} onPointerDown={() => { if (pickedId) overlaySelection.set(null); }}>
      {grade && <svg className="ed-mon-defs" width="0" height="0" aria-hidden="true"><filter id={gradeId} data-testid="mon-grade" colorInterpolationFilters="sRGB" x="0" y="0" width="1" height="1" dangerouslySetInnerHTML={{ __html: grade }}/></svg>}
      <video className="ed-mon-video" data-v1-hidden={trackState(project, 'V1').hidden || undefined} data-graded={grade ? 'true' : undefined} data-fade={fade < 1 ? fade.toFixed(3) : undefined} style={viewedSpan ? { ...framePreviewStyle(viewedSpan.clip,project.aspect), ...(grade ? { filter: `url(#${gradeId})` } : {}), ...(fade < 1 ? { opacity: fade } : {}) } : undefined} ref={video} playsInline preload="auto" disablePictureInPicture aria-label={t('편집 영상 미리보기', 'Edit preview')} hidden={!asset || failed} poster={asset?.posterUrl || undefined}
        onLoadedMetadata={() => clock.current?.ready()} onCanPlay={() => clock.current?.ready()} onSeeked={() => clock.current?.ready()} onTimeUpdate={() => clock.current?.tick()} onEnded={() => clock.current?.tick()}
        onLoadedData={() => setFailedUrl('')} onError={() => { if (video.current?.error && asset && !clock.current?.failed()) setFailedUrl(asset.mediaUrl); }}/>
      {(!asset || failed) && <div className="ed-mon-empty"><strong>{failed ? t('재생할 수 없음', 'Cannot play') : spans.length ? t('원본 미디어 없음', 'Source media missing') : t('클립 없음', 'No clips')}</strong>
        {failed && <Button onClick={() => { setFailedUrl(''); clock.current?.retry(); }}>{t('다시 불러오기', 'Reload')}</Button>}
      </div>}
      {overlays.length > 0 && [0, 1, 2].map(i => { const o = asset && !failed ? shown[i] : undefined; return <OverlayVideo key={i} item={o} asset={assetOf(o?.assetId)} ratio={ratio} time={frameTime} playing={playing} muted={overlaySoundOff} playbackRate={playbackRate}
        box={o && drag?.id === o.id ? drag : undefined} onPick={o ? e => { e.stopPropagation(); overlaySelection.set(o.id); } : undefined}/>; })}
      {asset && !failed && <MotionOverlay project={project} timeMs={frameTime}/>}
      {asset && !failed && <MonitorCaptions project={project} timeMs={frameTime}/>}
      {picked && asset && !failed && <div className="ed-mon-box" data-testid="mon-overlay-box" data-overlay-id={picked.id} tabIndex={0} role="group" aria-label={t('오버레이 위치와 크기', 'Overlay position and size')} style={overlayBox(drag?.id === picked.id ? drag : picked, assetOf(picked.assetId), ratio)}
        onPointerDown={e => boxDown(e, 'move', picked)} onPointerMove={boxMove} onPointerUp={e => boxUp(e)} onPointerCancel={e => boxUp(e, true)} onKeyDown={e => boxKey(e, picked)} onDoubleClick={e => e.stopPropagation()}>
        {canEdit && (['nw', 'ne', 'sw', 'se'] as const).map(c => <i key={c} className={`ed-mon-box-handle ed-mon-box-${c}`} data-handle={c} onPointerDown={e => boxDown(e, 'scale', picked)}/>)}
      </div>}
      <AgentPresenceEdge agents={presence} enabled={showAgentsAtWork !== false}/>
    </div></div>
    {tracks.length > 0 && <audio ref={song} data-testid="mon-music" preload="auto" hidden onLoadedMetadata={() => music.current?.ready()} onError={() => { /* music is optional: the program keeps playing */ }}/>}
    {tracksA3.length > 0 && <audio ref={songA3} data-testid="mon-music-a3" preload="auto" hidden onLoadedMetadata={() => musicA3.current?.ready()} onError={() => { /* optional */ }}/>}
    <div className="ed-mon-bar">
      <i className="ed-mon-progress" aria-hidden="true" style={{ width: `${total ? now / total * 100 : 0}%` }}/>
      <input className="ed-mon-scrub" type="range" aria-label={t('미리보기 재생 위치', 'Preview position')} aria-valuetext={timecode(now)} min={0} max={Math.max(total, 1)} step={1} value={now} disabled={!total} onChange={e => scrub(Number(e.currentTarget.value))}/>
      <div className="ed-mon-readout"><span className="ed-mon-now">{timecode(now)}</span><span className="ed-mon-total"> / {timecode(total)}</span>{rate !== 1 && <span className="ed-mon-rate" data-testid="mon-rate">{rate}×</span>}</div>
      <div className="ed-mon-transport">
        <IconButton label={t('이전 편집점', 'Previous edit')} action="edit.prev" tipSide="top" disabled={!total} onClick={() => scrub(cutBoundary(spans, now,-1))}><SkipBack/></IconButton>
        {onStep&&<IconButton label={t('이전 프레임', 'Previous frame')} action="step.back" tipSide="top" disabled={!total||now<=0} onClick={()=>onStep(-1)}><StepBack/></IconButton>}
        <IconButton variant="primary" className="ed-mon-play mx-1 rounded-full [&_svg]:fill-current" label={playing ? t('일시 정지', 'Pause') : t('재생', 'Play')} action="play.toggle" tipSide="top" disabled={!asset || failed} onClick={() => onPlaying(!playing)}>{playing ? <Pause/> : <Play/>}</IconButton>
        {onStep&&<IconButton label={t('다음 프레임', 'Next frame')} action="step.forward" tipSide="top" disabled={!total||now>=total} onClick={()=>onStep(1)}><StepForward/></IconButton>}
        <IconButton label={t('다음 편집점', 'Next edit')} action="edit.next" tipSide="top" disabled={!total} onClick={() => scrub(cutBoundary(spans,now,1))}><SkipForward/></IconButton></div>
      <div className="ed-mon-side">{gr !== null && gr < -0.05 && <span className="ed-mon-gr" data-testid="mon-gr" aria-label={t('컴프레서 감쇠', 'Compressor reduction')}>{`${gr.toFixed(1).replace('-', '−')} dB`}</span>}
        {hasFx && <IconButton data-testid="mon-fx-bypass" label={abBypass ? t('효과 적용해 듣기', 'Hear with effects') : t('효과 끄고 듣기 (A/B)', 'Hear without effects (A/B)')} tipSide="top" pressed={!abBypass} onClick={() => setAbBypass(v => !v)}><SlidersHorizontal/></IconButton>}
        {onLoop && <IconButton data-testid="mon-loop" label={t('반복 재생', 'Loop')} action="loop.toggle" tipSide="top" pressed={!!loop} onClick={onLoop}><Repeat/></IconButton>}
        <IconButton label={project.muted ? t('음소거 해제', 'Unmute') : t('음소거', 'Mute')} tipSide="top" pressed={project.muted} onClick={onMute}>{project.muted ? <VolumeX/> : <Volume2/>}</IconButton>
        <Select className="ed-mon-ratio" aria-label={t('화면 비율', 'Aspect ratio')} data-testid="mon-aspect" value={project.aspect} options={ASPECTS} onValueChange={onAspect}/>
        {barExtra}
        <IconButton label={fullLabel} tipSide="top" onClick={() => void toggleFull()}>{full || localFull ? <Minimize2/> : <Maximize2/>}</IconButton>
      </div>
    </div>
  </section>;
}
