import { Children, type ReactNode, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  clipAt,
  durationOf,
  sequenceCaptions,
  sequenceMarkers,
  trackState,
  validateEditorProjectShape,
  type CaptionLang,
  type EditorAsset,
  type EditorCaption,
  type EditorProject,
} from '../../../../contracts/editor.ts';
import { applyCommands, type EditorCommand } from '../../../../contracts/editor-commands.ts';
import { api, errorText } from '../lib/api.ts';
import { useWorkspace } from './workspace.ts';
import {
  appendAsset,
  clipStart,
  emptyProject,
  moveClip,
  newCaption,
  shortTime,
  trimClip,
} from './model.ts';
import { Check, ChevronDown, CloudAlert, Copy, Film, FolderOpen, Loader2, Maximize2, Pencil, Plus, RotateCcw, Search, MessageSquare, Scissors, GalleryVerticalEnd, Image as ImageIcon, PanelRightClose, PanelLeft, Captions as CaptionsIcon, Palette, SlidersHorizontal, Settings, SlidersVertical, Upload } from 'lucide-react';
import { Brand } from './Icon.tsx';
import { Monitor } from './Monitor.tsx';
import { Timeline, type TimelineBand, type TimelineTool } from './Timeline.tsx';
import { Assistant, type AssistKind, type Proposal } from './Assistant.tsx';
import { editedTitle } from './DirectorPanel.tsx';
import { CrewControllerProvider, CrewPanel, startCrew } from './CrewPanel.tsx';
import { ChatPanel, ChatPhoneButton } from './ChatPanel.tsx';
import { StylePanel } from './StylePanel.tsx';
import { VisualReviewDialog } from './VisualReviewDialog.tsx';
import { FinishDialog } from './FinishDialog.tsx';
import { HistoryPopover } from './HistoryPopover.tsx';
import { Console } from './Console.tsx';
import { overlaySelection, timecode } from './timelineTransport.ts';
import { ProjectSearch } from './SearchMoments.tsx';
import { ShortsPanel } from './ShortsPanel.tsx';
import { useLibrary } from './library.ts';
import { MediaBin, CaptionPanel, ClipPanel, toolLabel, type Tool } from './ToolsPanel.tsx';
import { MarkerDialog, NameDialog, OpenProjectDialog, SettingsDialog, type SettingsTab } from './Dialogs.tsx';
import { CommandPalette } from './CommandPalette.tsx';
import {
  ACTIONS, FRAME_MS, REPEATABLE, actionForCombo, comboFromEvent, commandHint, loadOverrides, nextShuttle, resolveKeymap, saveOverrides, typingTarget,
  type ActionId, type KeyOverrides, type Runner,
} from './keymap.ts';
import './theme.ts';
import { actionKeys, Button, Kbd, Segmented, Dialog, DialogContent, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Tip, UIProvider, toast } from './ui/index.ts';
import { AgentSettingsProvider, useAgentSettings } from './agentSettings.tsx';
import { ExportDialog } from './ExportDialog.tsx';
import { CutDesk } from './CutDesk.tsx';
import { PrepSection } from './PrepSection.tsx';
import { ThumbnailResults } from './ThumbnailResults.tsx';
import { useResultsRail, useSessionsRail, useToolsRail } from './resultsRail.ts';
import { useSessionSurface } from './sessionSurface.ts';
import { withImportedCaptions } from './chatCaptionImport.ts';
import { useEditorLayout } from './layoutMode.ts';
import { SessionSidebar } from './SessionSidebar.tsx';
import { usePanelLayout } from './panelLayout.ts';
import { ResizeHandle } from './ResizeHandle.tsx';
import { useTheiaLocale } from './theiaLocale.ts';
import './studio-layout.css';
import { StudioContext, useCapabilities, type RunCommands, type StudioShared } from './studioShared.ts';
import { MonitorTapContext, createMonitorTap } from './monitorTap.ts';
import { useFonts } from './fonts.ts';
import { useVersions } from './versions.ts';
export type { RunCommands, StudioShared, RenderCapabilities, CommandResult, PreviewPatch, ClipPreviewPatch } from './studioShared.ts';
export { useStudio } from './studioShared.ts';
export { useMonitorTap, type MonitorTap } from './monitorTap.ts';
import { snapFrame, stepFrame, usableRange, type CutMarks } from './rangeCut.ts';
import './tokens.css';
import './studio.css';
import './dock.css';
const NO_MARKS: CutMarks = {inMs:null, outMs:null};
const NO_STYLE = {};
const tools: Tool[] = ['media', 'captions', 'style', 'clip'];
/** Latest crew job as the dock reports it (shape of GET /editor/crew/jobs/:id); the timeline replays `agents[].steps`. */
export interface CrewAgentView { role: string; title: string; provider: string; model: string; color: string; state: 'waiting' | 'thinking' | 'acting' | 'done' | 'failed'; activity: string; steps: { op: string; summary: string; target?: { clipId?: string; seqStartMs?: number; seqEndMs?: number; lane: 'video' | 'audio' | 'caption' | 'graphic' | 'music' | 'marker' } }[]; error?: string }
export interface CrewJobView { id: string; status: 'running' | 'ready' | 'failed' | 'cancelled'; message: string; agents: CrewAgentView[]; proposal?: unknown; error?: string }
export default function Studio() {
  return <AgentSettingsProvider><StudioShell /></AgentSettingsProvider>;
}
/** Keep tab and reading order aligned with the physical panels. Stable child keys preserve session state on layout changes. */
function WorkArea({ agent, children }: { agent: boolean; children: ReactNode }) {
  const panels = Children.toArray(children);
  return <div className="ed-workarea">{agent ? panels.reverse() : panels}</div>;
}
function StudioShell() {
  const w = useWorkspace();
  const agentSettings = useAgentSettings();
  const showAgentsAtWork = agentSettings.data?.settings.showAgentsAtWork ?? true;
  const [crew, setCrew] = useState<CrewJobView | null>(null);
  const [tool, setTool] = useState<Tool>('media'),
    [mobile, setMobile] = useState<'tools' | 'monitor' | 'agent'>('monitor');
  const [shortBands, setShortBands] = useState<TimelineBand[]>([]);
  const [dock, setDock] = useState<'chat'|'cut'|'shorts'|'thumbs'>('chat'), [focus, setFocus] = useState(false), [details, setDetails] = useState(false), [importedReq, setImportedReq] = useState(0);
  const workbenchLayout = useEditorLayout();
  const surface = useSessionSurface(w.file?.id ?? null, !w.file?.project.clips.length);
  const conversation = surface.view === 'chat', layout = conversation ? 'agent' : workbenchLayout, agent = layout === 'agent';
  // The agent layout keeps the chat open in the centre; the tools column folds instead.
  const rail = useResultsRail(!agent), toolsRail = useToolsRail(agent), sessions = useSessionsRail(agent);
  const splitInspector = agent && toolsRail.desktop;
  const [drawer, setDrawer] = useState(false);
  const sessionsToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (sessions.desktop || !agent) setDrawer(false); }, [sessions.desktop, agent]);
  const toolNav = useRef<HTMLElement>(null);
  const dockNav = useRef<HTMLDivElement>(null);
  const [marks, setMarks] = useState<CutMarks>(NO_MARKS), [rangePreview, setRangePreview] = useState(false);
  const [time, setTime] = useState(0),
    [playing, setPlaying] = useState(false),
    [selected, setSelected] = useState<string | null>(null),
    [cueId, setCueId] = useState<string | null>(null);
  const [modal, setModal] = useState<null | 'export' | 'settings' | 'projects' | 'rename' | 'marker' | 'find' | 'finish' | 'visual-review'>(null), [historyOpen, setHistoryOpen] = useState(false),
    [settingsTab, setSettingsTab] = useState<SettingsTab>('agents'), [importReq, setImportReq] = useState(0),
    [busyImport, setBusyImport] = useState(''),
    [busyAssist, setBusyAssist] = useState(''),
    [assistError, setAssistError] = useState(''),
    [directorBusy, setDirectorBusy] = useState(false);
  const [proposal, setProposal] = useState<Proposal | null>(null),
    [preview, setPreview] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [overrides, setOverrides] = useState<KeyOverrides>(loadOverrides), [palette, setPalette] = useState(false), [promptReq, setPromptReq] = useState(0);
  const keymap = useMemo(() => resolveKeymap(overrides), [overrides]);
  /** Shuttle: 1/2/4 forward (playing at that rate), -1/-2/-4 backward (frame stepping), 0 off. */
  const [shuttle, setShuttle] = useState(0), [loop, setLoop] = useState(false);
  const [tlTool, setTlTool] = useState<TimelineTool>('select'), [snap, setSnap] = useState(true), [zoomReq, setZoomReq] = useState<{ id: number; op: 'in' | 'out' | 'fit' }>();
  const setMessage = (m: string) => { if (m) toast(m); };
  const library = useLibrary(w.setAssets, w.file?.id);
  const capabilities = useCapabilities(), fonts = useFonts(), versions = useVersions(w.file?.id);
  const [monitorTap] = useState(createMonitorTap);
  const job = useRef(0),
    importLock = useRef(false),
    assistLock = useRef(false);
  const project = w.project;
  const current = project && proposal?.base === project ? proposal : null;
  const view = current && preview ? current.project : project;
  const total = view ? durationOf(view) : 0;
  const writable = !current && !busyImport && !busyAssist && !directorBusy;
  const marked = usableRange(marks, total);
  const selectedId = view?.clips.some((c) => c.id === selected) ? selected : (view?.clips[0]?.id ?? null);
  const clip = view?.clips.find((c) => c.id === selectedId);
  const asset = w.assets.find((a) => a.id === clip?.assetId);
  const ctx = useMemo(() => ({ assets: Object.fromEntries(w.assets.map((a) => [a.id, { durationMs: a.durationMs }])) }), [w.assets]);
  const markers = useMemo(() => (view ? sequenceMarkers(view) : []), [view?.clips, view?.markers]);
  const markerHere = markers.filter((m) => Math.abs(m.seqMs - time) <= FRAME_MS).sort((x, y) => Math.abs(x.seqMs - time) - Math.abs(y.seqMs - time))[0];
  w.hold.current = !writable;
  useEffect(() => {
    if (!w.file) return;
    setPlaying(false);
    setRangePreview(false);setMarks(NO_MARKS);
    setSelected(w.file.project.clips[0]?.id ?? null);
    setCueId(null);
    setTime(w.file.id === 'coastline' ? Math.min(1600, durationOf(w.file.project)) : 0);
    setTool('media');setFocus(false);setDock('chat');setDetails(false);
    setMobile('monitor');
    setProposal(null);
    setPreview(false);
    setShuttle(0);setTlTool('select');
    setAssistError('');
    job.current++;
    assistLock.current = false;
    setBusyAssist('');
  }, [w.file?.id]);
  useEffect(() => {
    if (time > total) setTime(total);
  }, [time, total]);
  useEffect(() => {
    if (!w.externalAt) return;
    setPlaying(false);setShuttle(0);setRangePreview(false);setMarks(NO_MARKS);
    setMessage('외부 편집을 불러왔습니다');
  }, [w.externalAt]);
  // Forward shuttle ends with playback; backward shuttle steps frames from a wall clock (a <video> cannot play in reverse).
  useEffect(() => { if (!playing && shuttle > 0) setShuttle(0); }, [playing, shuttle]);
  const timeRef = useRef(time);
  timeRef.current = time;
  useEffect(() => {
    if (shuttle >= 0 || !total) return;
    const from = timeRef.current, began = performance.now();
    let id = 0, last = from;
    const step = () => {
      const target = snapFrame(Math.max(0, from + (performance.now() - began) * shuttle), total);
      if (target !== last) { last = target; setTime(target); }
      if (target <= 0) setShuttle(0); else id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [shuttle, total]);
  const seek = useCallback((ms: number) => setTime(Math.max(0, Math.min(total, Math.round(ms)))), [total]);
  const pauseSeek = (ms:number) => {
    setRangePreview(false);setPlaying(false);setShuttle(0);
    seek(ms);
  };
  const openModal = (m: typeof modal) => {
    setPlaying(false);setShuttle(0);
    setRangePreview(false);
    setModal(m);
  };
  const close = useCallback(() => setModal(null), []);
  const discard = () => {
    setProposal(null);
    setPreview(false);
    setPlaying(false);
  };
  function edit(p: EditorProject) {
    if (!writable) {
      setMessage('제안을 적용하거나 취소한 후 직접 편집하세요.');
      return;
    }
    setPlaying(false);clearMarks();
    w.change(p);
  }
  const [tlShown, setTlShown] = useState(0), tlObserver = useRef<ResizeObserver | null>(null);
  /** The slot mounts once a project is open: a callback ref follows it whenever it (re)appears. */
  const tlSlot = useCallback((el: HTMLDivElement | null) => {
    tlObserver.current?.disconnect(); tlObserver.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setTlShown(Math.round(el.getBoundingClientRect().height))); ro.observe(el); tlObserver.current = ro;
  }, []);
  function clearMarks() { setMarks(NO_MARKS); setRangePreview(false); }
  /** One batch through the shared command layer = one undo step. A refused batch changes nothing and
   * explains itself in the toast (`fail` keeps the wording an action already had). */
  const runCommands: RunCommands = (commands, opt = {}) => {
    if (!project) return null;
    if (!writable) {
      setMessage('제안을 적용하거나 취소한 후 직접 편집하세요.');
      return null;
    }
    const r = applyCommands(project, commands, ctx);
    if (!r.ok) {
      setMessage(opt.fail ?? commandHint(r.error));
      return null;
    }
    if (!opt.live) { setPlaying(false);setShuttle(0); }
    if (!opt.keepMarks) clearMarks();
    w.change(r.project);
    return r;
  };
  const shared: StudioShared = {
    project: project ?? null, projectId: w.file?.id ?? null, writable, runCommands, capabilities, fonts, versions,
    styleProfile: project?.style ?? NO_STYLE, captionLang: project?.captionLang ?? null,
    setCaptionLang: (lang: CaptionLang | null) => { runCommands([{ op: 'set_caption_lang', lang: lang ?? 'original' }], { keepMarks: true, live: true }); },
    timeMs: time, seek: pauseSeek, previewPatch: monitorTap.previewPatch,
  };
  /** Same, for panels that used to clamp silently: when the strict command refuses, keep the old behaviour. */
  function commandOr(command: EditorCommand, legacy: () => EditorProject) {
    if (!project) return;
    const r = applyCommands(project, [command], ctx);
    edit(r.ok ? r.project : legacy());
  }
  function markEdge(which:'in'|'out') {
    if (!view || !total || !writable) return;
    const at=snapFrame(time,total);
    pauseSeek(at);
    // Keep an inverted pair visible so the hint can explain it; nothing can be cut until it is valid.
    setMarks(m=>which==='in'?{...m,inMs:at}:{...m,outMs:at});
  }
  function selectRange(a:number,b:number) {
    if (!view || !Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<0||b<=a||b>total) return;
    // A caption keeps its exact measured boundaries even when ASR did not place them on a frame.
    setMarks({inMs:a,outMs:b});pauseSeek(a);selectClip(clipAt(view,a)?.clip.id??'');
  }
  function togglePreview() {
    if(rangePreview){setRangePreview(false);setPlaying(false);return;}
    if(!marked)return;
    setTime(marked.startMs);setRangePreview(true);setPlaying(true);
  }
  function ripple(){
    if(!project||!writable)return;
    // Without a usable range this does nothing: a consumed range must never arm a second delete (Delete removes the selected clip).
    if(!marked)return;
    const r=runCommands([{op:'ripple_delete',start_ms:Math.round(marked.startMs),end_ms:Math.round(marked.endMs)}],{fail:'전체 시퀀스를 지우거나 저장 한도를 넘는 범위는 자를 수 없습니다.'});
    if(!r)return;
    const next=r.project, t=Math.min(marked.startMs,durationOf(next));
    setTime(t);setCueId(null);setSelected(clipAt(next,Math.max(0,Math.min(t,durationOf(next)-1)))?.clip.id??null);
    setMessage('선택 구간을 삭제하고 뒤의 컷을 붙였습니다. 실행 취소로 복원할 수 있습니다.');
  }
  /** 'agent' = the Chat tab with the crew controls (⋯ Details) open. */
  function showDock(value:'chat'|'cut'|'agent'|'shorts'|'thumbs') {rail.reveal();setFocus(false);setDock(value==='agent'?'chat':value);if(value==='agent')setDetails(true);
    if (splitInspector && value !== 'agent' && value !== 'chat') { toolsRail.reveal(); setDetails(false); }
    setMobile('agent');}
  function selectClip(id: string) {
    setSelected(id);
    setCueId(null);
  }
  /** The selected upper-track clip (V2..V4), when one is selected: split, delete and duplicate act on it instead of V1. */
  function pickedTrackClip(at?: number) {
    const id = overlaySelection.get(), o = id ? project?.overlays?.find((x) => x.id === id) : undefined;
    return o && (at === undefined || (at > o.startMs && at < o.startMs + o.outMs - o.inMs)) ? o : undefined;
  }
  function split(at=snapFrame(time,total)) {
    if (!project || !writable) return;
    const pos=Math.round(at);
    const ov = pickedTrackClip(pos);
    if (ov) { if (runCommands([{ op: 'split_overlay', overlay_id: ov.id, at_ms: pos }], { fail: '트랙 클립 경계에서 한 프레임 이상 떨어진 위치를 골라 주세요.', keepMarks: true })) setMessage(`V${ov.lane} 클립을 분할했습니다.`); return; }
    const r = runCommands([{ op: 'split_clip', at_ms: pos }], { fail: '클립 경계에서 한 프레임 이상 떨어진 위치를 골라 주세요.' });
    if (!r) return;
    pauseSeek(pos);setCueId(null);
    setSelected(clipAt(r.project,pos)?.clip.id ?? null);
    setMessage('이 위치에서 클립을 분할했습니다. 실행 취소로 되돌릴 수 있습니다.');
  }
  function del() {
    const ov = pickedTrackClip();
    if (project && ov && !current) { if (runCommands([{ op: 'delete_overlays', overlay_ids: [ov.id] }])) { overlaySelection.set(null); setMessage(`V${ov.lane} 클립을 삭제했습니다.`); } return; }
    if (!project || !selectedId || current) return;
    if (cueId && project.captions.some((c) => c.id === cueId)) {
      if (!runCommands([{ op: 'delete_captions', caption_ids: [cueId] }])) return;
      setCueId(null);
      setMessage('선택 자막을 삭제했습니다.');
      return;
    }
    const idx = project.clips.findIndex((c) => c.id === selectedId);
    const r = runCommands([{ op: 'delete_clips', clip_ids: [selectedId] }]);
    if (!r) return;
    setSelected(r.project.clips[Math.min(idx, r.project.clips.length - 1)]?.id ?? null);
    setMessage('선택 클립을 삭제했습니다. 실행 취소로 복원할 수 있습니다.');
  }
  function rippleTrim(edge: 'start' | 'end') {
    if (!project || !total) return;
    const at = snapFrame(time, total), here = clipAt(project, Math.min(at, total - 1));
    const r = runCommands([{ op: 'ripple_trim', edge, at_ms: at }]);
    if (!r) return;
    const t = edge === 'start' && here ? here.offsetMs : Math.min(at, durationOf(r.project));
    setTime(t);setCueId(null);
    setSelected(clipAt(r.project, Math.max(0, Math.min(t, durationOf(r.project) - 1)))?.clip.id ?? null);
    setMessage(edge === 'start' ? '클립 앞을 재생 헤드까지 잘라냈습니다.' : '클립 뒤를 재생 헤드까지 잘라냈습니다.');
  }
  function duplicate() {
    const ov = pickedTrackClip();
    if (project && ov) {
      // Right after it on the same track; when that is taken, the same time on the first free upper track.
      const free = ([2, 3, 4] as const).find((n) => n !== ov.lane && !(project.overlays ?? []).some((x) => x.lane === n && x.startMs < ov.startMs + ov.outMs - ov.inMs && ov.startMs < x.startMs + x.outMs - x.inMs));
      const r = runCommands([{ op: 'duplicate_overlay', overlay_id: ov.id }], { fail: '' }) ?? (free ? runCommands([{ op: 'duplicate_overlay', overlay_id: ov.id, start_ms: ov.startMs, lane: free }]) : null);
      if (r) setMessage('트랙 클립을 복제했습니다.'); else if (!free) setMessage('복제할 빈 자리가 없습니다.');
      return;
    }
    if (!project || !selectedId) return;
    const r = runCommands([{ op: 'duplicate_clip', clip_id: selectedId }]);
    if (!r) return;
    const copy = r.project.clips[r.project.clips.findIndex((c) => c.id === selectedId) + 1];
    if (copy) { selectClip(copy.id); setTime(clipStart(r.project, copy.id)); }
    setMessage('클립을 복제했습니다.');
  }
  function muteClip() {
    const c = project?.clips.find((x) => x.id === selectedId);
    if (!c) return;
    const muted = !c.audio?.muted;
    if (runCommands([{ op: 'set_audio', clip_id: c.id, muted }], { keepMarks: true })) setMessage(muted ? '클립을 음소거했습니다.' : '클립 음소거를 해제했습니다.');
  }
  function addMarker() {
    if (!project || !total) return;
    if (markerHere) { openModal('marker'); return; }
    const at = Math.min(snapFrame(time, total), total - 1);
    if (runCommands([{ op: 'set_marker', at_ms: at, label: '' }], { keepMarks: true })) setMessage('마커를 추가했습니다.');
  }
  function markerAction(kind: 'rename' | 'delete') {
    if (!markerHere) { setMessage('재생 헤드에 마커가 없습니다.'); return; }
    if (kind === 'rename') openModal('marker');
    else if (runCommands([{ op: 'delete_markers', marker_ids: [markerHere.id] }], { keepMarks: true })) setMessage('마커를 삭제했습니다.');
  }
  function goMarker(dir: -1 | 1) {
    const m = dir === 1 ? markers.find((x) => x.seqMs > time + 0.5) : markers.findLast((x) => x.seqMs < time - 0.5);
    if (m) pauseSeek(m.seqMs);
  }
  function goEdit(dir: -1 | 1) {
    if (!view) return;
    let at = 0;
    const cuts = [0, ...view.clips.map((c) => (at += c.outMs - c.inMs))];
    pauseSeek(dir === 1 ? cuts.find((x) => x > time + 0.5) ?? total : cuts.findLast((x) => x < time - 0.5) ?? 0);
  }
  function trim(id: string, a: number, b: number) {
    if (!project || current) return;
    const c = project.clips.find((x) => x.id === id);
    const media = w.assets.find((x) => x.id === c?.assetId);
    if (!media) return;
    commandOr({ op: 'trim_clip', clip_id: id, in_ms: a, out_ms: b }, () => trimClip(project, id, a, b, media.durationMs));
  }
  function move(id: string, i: number) {
    if (project && !current) commandOr({ op: 'move_clip', clip_id: id, to_index: i }, () => moveClip(project, id, i));
  }
  function addAsset(id: string) {
    if (!project || current) return;
    const media = w.assets.find((a) => a.id === id);
    if (!media) return;
    const r = runCommands([{ op: 'add_clip', asset_id: media.id }]);
    const c = r?.project.clips.at(-1);
    if (!c) return;
    selectClip(c.id);
    setTime(durationOf(project));
    setMessage('타임라인 끝에 클립을 추가했습니다.');
  }
  /** Media panel: put a library item with sound on the music lane at the playhead. */
  function addMusic(id: string) {
    if (!project || current) return;
    if (!total) { setMessage('영상 클립을 먼저 놓으세요'); return; }
    const at = Math.min(snapFrame(time, total), Math.max(0, total - FRAME_MS));
    if (runCommands([{ op: 'add_music', asset_id: id, start_ms: Math.round(at), gain_db: -12, duck: true }], { keepMarks: true })) setMessage('음악을 추가했습니다');
  }
  function openSettings(tab: SettingsTab) { setSettingsTab(tab); openModal('settings'); }
  function editCue(v: EditorCaption) {
    if (!project) return;
    const old = project.captions.find((c) => c.id === v.id), host = project.clips.find((c) => c.id === v.clipId);
    const legacy = () => ({ ...project, captions: project.captions.map((c) => (c.id === v.id ? v : c)) });
    if (!old || !host) return edit(legacy());
    const base = clipStart(project, host.id) - host.inMs;
    const timed = old.startMs !== v.startMs || old.endMs !== v.endMs || old.clipId !== v.clipId;
    commandOr({ op: 'edit_caption', caption_id: v.id, ...(old.text !== v.text ? { text: v.text } : {}), ...(timed ? { start_ms: base + v.startMs, end_ms: base + v.endMs } : {}) }, legacy);
  }
  function locateAsset(id: string) {
    const c = view?.clips.find((c) => c.assetId === id);
    if (view && c) {
      selectClip(c.id);
      pauseSeek(clipStart(view, c.id));
    }
  }
  function selectCue(id: string) {
    if (!view) return;
    const c = sequenceCaptions(view).find((c) => c.id === id);
    if (c) {
      if (splitInspector) setDock('chat'); toolsRail.reveal();setTool('captions');
      setMobile('tools');
      setCueId(id);
      setSelected(c.clipId);
      pauseSeek(c.seqStartMs);
    }
  }
  function addCue() {
    if (!project || current) return;
    const none = '이 구간에는 빈 자막 시간이 없습니다. 다른 위치를 선택하세요.';
    const cue = newCaption(project, time), host = project.clips.find((c) => c.id === cue?.clipId);
    if (!cue || !host) {
      setMessage(none);
      return;
    }
    const start = clipStart(project, host.id) + cue.startMs - host.inMs;
    const r = runCommands([{ op: 'add_caption', start_ms: start, end_ms: start + cue.endMs - cue.startMs, text: cue.text }], { fail: none });
    const id = r?.created[0]?.ids[0];
    if (!id) return;
    setCueId(id);
    setSelected(cue.clipId);
    if (splitInspector) setDock('chat'); toolsRail.reveal();setTool('captions');
    setMobile('tools');
    setTime(start);
  }
  function undo() {
    if (!writable) return;
    clearMarks();setPlaying(false);setShuttle(0);
    w.undo();
  }
  function redo() {
    if (!writable) return;
    clearMarks();setPlaying(false);setShuttle(0);
    w.redo();
  }
  async function importFiles(files: File[], folder = '', chatSession?: string): Promise<{ added: string[]; errors: string[] }> {
    if (importLock.current || current || !w.file || (chatSession && (!writable || w.currentId() !== chatSession))) {
      if (chatSession) throw new Error(t('현재 세션에서 파일을 가져올 수 없습니다.', 'This session cannot import files right now.'));
      return { added: [], errors: [] };
    }
    const startFile = w.file.id;
    importLock.current = true;
    setPlaying(false);
    const ok: EditorAsset[] = [], added: EditorAsset[] = [],
      errors: string[] = [];
    try {
      for (const file of files) {
        if (startFile !== w.currentId()) { errors.push(t('세션이 바뀌어 가져오기를 중단했습니다.', 'Import stopped because the session changed.')); break; }
        setBusyImport(file.name);
        if (file.size > 4 * 1024 * 1024 * 1024) {
          errors.push(`${file.name}: 4 GiB를 초과합니다.`);
          continue;
        }
        try {
          const res = await fetch(`/api/editor/assets?name=${encodeURIComponent(file.name)}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}`, {
            method: 'POST',
            headers: { 'x-studio-client': 'web', 'content-type': 'application/octet-stream' },
            body: file,
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data?.error?.message || `파일 가져오기 실패 (${res.status})`);
          ok.push(data as EditorAsset);
        } catch (e) {
          errors.push(`${file.name}: ${errorText(e)}`);
        }
      }
      if (ok.length) {
        w.setAssets((prev) => [...prev, ...ok.filter((x) => !prev.some((a) => a.id === x.id))]);
        const doc = w.doc.current;
        if (doc && startFile === w.currentId()) {
          const start = durationOf(doc), wasEmpty = doc.clips.length === 0;
          let next = doc,
            firstId = '';
          for (const a of ok) {
            if (a.kind === 'audio') { added.push(a); continue; } // sound-only items stay in the library
            if (trackState(doc, 'V1').locked) {
              errors.push(t(`${a.name}: V1이 잠겨 있어 라이브러리에만 가져왔습니다.`, `${a.name}: V1 is locked; imported into the library only.`));
              continue;
            }
            added.push(a);
            const r = appendAsset(next, a);
            next = r.project;
            firstId ||= r.clip.id;
          }
          if (firstId) {
            if (!validateEditorProjectShape(next)) throw new Error(t('가져온 미디어는 라이브러리에 있지만 타임라인에 추가할 수 없습니다.', 'Media was imported into the library but could not be added to the timeline.'));
            w.change(next);
            selectClip(firstId);
            setTime(start);
            if (wasEmpty && !chatSession) {
              setImportedReq((n) => n + 1);
              if (rail.collapsed) showDock('chat'); // Keep the import offer visible.
            }
          }
        }
      }
      if (chatSession && startFile !== w.currentId()) throw new Error(t('세션이 바뀌었습니다. 이미 가져온 파일은 라이브러리에 있습니다.', 'Session changed. Files already imported remain in the library.'));
      if (chatSession && ok.length) await w.requireSaved();
      const clips = added.filter((a) => a.kind !== 'audio').length, sounds = added.length - clips;
      if (clips || sounds) toast([clips ? `영상 ${clips}개 추가` : '', sounds ? `오디오 ${sounds}개 가져옴` : ''].filter(Boolean).join(' · '));
      if (errors.length) toast.error(errors.join(' '));
      if (ok.length) void library.reload();
      return { added: added.map(a => a.name), errors };
    } catch (e) {
      if (chatSession) throw e;
      toast.error(errorText(e)); return { added: [], errors: [errorText(e)] };
    } finally {
      setBusyImport('');
      importLock.current = false;
    }
  }
  async function runAssist(kind: AssistKind, instruction: string, language: 'ko' | 'en', scope: boolean) {
    if (!project || assistLock.current || directorBusy || !project.clips.length || current) return;
    const base = project,
      index = ++job.current;
    assistLock.current = true;
    setAssistError('');
    setPlaying(false);
    setBusyAssist(
      kind === 'silence'
        ? '오디오에서 무음 구간을 찾고 있습니다…'
        : kind === 'captions'
          ? '로컬 모델로 음성을 받아쓰는 중…'
          : '편집안을 만드는 중…',
    );
    try {
      const result = await api.post<Omit<Proposal, 'base'>>('/editor/assist', {
        project,
        kind,
        instruction,
        language,
        timeMs: Math.round(time),
        ...(scope && selectedId ? { clipId: selectedId } : {}),
      });
      if (job.current !== index) return;
      if (w.doc.current !== base) {
        setAssistError('분석 중 편집본이 변경되었습니다. 현재 버전으로 다시 요청하세요.');
        return;
      }
      if (!validateEditorProjectShape(result.project))
        throw new Error('에이전트가 유효한 시간 범위를 돌려주지 않았습니다. 편집본은 변경하지 않았습니다.');
      if (JSON.stringify(project) === JSON.stringify(result.project)) {
        setMessage(result.summary);
        setAssistError([result.summary, ...result.details.slice(0, 2)].join(' '));
        return;
      }
      clearMarks();showDock('chat');setProposal({ ...result, base });
      setPreview(false);
    } catch (e) {
      if (job.current === index) setAssistError(errorText(e));
    } finally {
      if (job.current === index) {
        setBusyAssist('');
        assistLock.current = false;
      }
    }
  }
  async function apply() {
    if (!current || w.doc.current !== current.base) return;
    if (versions.ready) {
      // History keeps the state from just before an agent's edit (the snapshot is of the SAVED project).
      const c = current;
      await w.flush();
      await versions.snapshot('agent', `${c.source === 'director' ? '에이전트' : '자동 편집'} 적용 전`);
      if (w.doc.current !== c.base) return;
    }
    w.change(current.project);
    discard();
    setSelected(clipAt(current.project, time)?.clip.id ?? null);
    setMessage('편집안을 적용했습니다. 실행 취소로 되돌릴 수 있습니다.');
  }
  async function saveProposalCopy() {
    if (!current) return;
    const p = { ...current.project, title: editedTitle(current.base.title) };
    try {
      await w.create(p);
      setMessage(`새 프로젝트 「${p.title}」를 열었습니다. 원본은 그대로입니다.`);
    } catch (e) {
      setMessage(`새 프로젝트를 만들지 못했습니다. ${errorText(e)}`);
    }
  }
  function shuttleKey(key: 'J' | 'K' | 'L') {
    if (!total) return;
    const next = nextShuttle(shuttle, key);
    setRangePreview(false);
    setShuttle(next);
    setPlaying(next > 0);
  }
  const exportable = !!project?.clips.length && !current && !busyImport && w.saveState !== 'error';
  const run: Record<ActionId, Runner> = {
    'play.toggle': () => { if (!total) return; setRangePreview(false); if (shuttle < 0) setShuttle(0); else { setShuttle(0); setPlaying(!playing); } },
    'shuttle.back': () => shuttleKey('J'),
    'shuttle.stop': () => shuttleKey('K'),
    'shuttle.forward': () => shuttleKey('L'),
    'step.back': () => pauseSeek(stepFrame(time, -1, total, 1)),
    'step.forward': () => pauseSeek(stepFrame(time, 1, total, 1)),
    'step.back10': () => pauseSeek(stepFrame(time, -1, total, 10)),
    'step.forward10': () => pauseSeek(stepFrame(time, 1, total, 10)),
    'edit.prev': () => goEdit(-1),
    'edit.next': () => goEdit(1),
    'go.start': () => pauseSeek(0),
    'go.end': () => pauseSeek(total),
    'range.play': togglePreview,
    'loop.toggle': () => { setLoop((v) => !v); setMessage(loop ? '반복 재생을 껐습니다.' : '반복 재생을 켰습니다.'); },
    'mark.in': () => markEdge('in'),
    'mark.out': () => markEdge('out'),
    'go.in': () => { if (marks.inMs !== null) pauseSeek(marks.inMs); },
    'go.out': () => { if (marks.outMs !== null) pauseSeek(marks.outMs); },
    'mark.clear': clearMarks,
    'marker.add': addMarker,
    'marker.next': () => goMarker(1),
    'marker.prev': () => goMarker(-1),
    'marker.rename': () => markerAction('rename'),
    'marker.delete': () => markerAction('delete'),
    'tool.select': () => setTlTool('select'),
    'tool.blade': () => { if (writable && total) setTlTool('blade'); },
    'tool.ripple': () => { if (writable && total) setTlTool('ripple'); },
    'tool.slip': () => { if (writable && total) setTlTool('slip'); },
    'snap.toggle': () => setSnap((v) => !v),
    'edit.split': () => split(),
    'trim.start': () => rippleTrim('start'),
    'trim.end': () => rippleTrim('end'),
    'edit.delete': del,
    'edit.ripple': ripple,
    'clip.duplicate': duplicate,
    'clip.mute': muteClip,
    'caption.add': addCue,
    'edit.undo': undo,
    'edit.redo': redo,
    'zoom.in': () => setZoomReq((z) => ({ id: (z?.id ?? 0) + 1, op: 'in' })),
    'zoom.out': () => setZoomReq((z) => ({ id: (z?.id ?? 0) + 1, op: 'out' })),
    'zoom.fit': () => setZoomReq((z) => ({ id: (z?.id ?? 0) + 1, op: 'fit' })),
    'view.focus': () => { if (conversation) surface.choose('workbench'); setFocus((v) => !v); },
    'prompt.focus': () => { showDock('chat'); setDetails(false); setPromptReq((n) => n + 1); },
    'app.palette': () => { setPlaying(false); setShuttle(0); setRangePreview(false); setPalette(true); },
    'app.settings': () => openSettings('agents'),
    'app.shortcuts': () => openSettings('keys'),
    'app.find': () => { if (w.file) openModal('find'); },
    'app.history': () => { if (versions.ready) setHistoryOpen(true); },
    'app.import': () => { if (conversation) { if (writable) document.getElementById('chat-attachment-files')?.click(); return; } if (!current && !busyImport) { setFocus(false); if (splitInspector) setDock('chat'); toolsRail.reveal(); setTool('media'); setMobile('tools'); setImportReq((n) => n + 1); } },
    'app.export': () => { if (exportable) openModal('export'); else setMessage('지금은 내보낼 수 없습니다.'); },
    'app.projects': () => { if (!busyImport && !busyAssist && !current) openModal('projects'); },
  };
  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => {});
  shortcutRef.current = (e) => {
    // 229 = a key consumed by an input method; isComposing misses the first key of a composition in some browsers.
    // Esc pressed in the instant before the palette's own layer listens must still close it.
    if (palette && e.key === 'Escape' && !e.isComposing) { setPalette(false); return; }
    if (!view || modal || palette || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    const el = e.target as HTMLElement | null;
    if (typingTarget(el)) return;
    if (e.key === 'Escape') {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (consoleOpen) setConsoleOpen(false);
      else if (shuttle) { setShuttle(0); setPlaying(false); }
      else if (rangePreview) { setRangePreview(false); setPlaying(false); }
      else if (tlTool === 'blade') setTlTool('select');
      else if (focus) setFocus(false);
      else clearMarks();
      return;
    }
    const combo = comboFromEvent(e);
    if (!combo) return;
    if ((combo === 'Space' || combo === 'Enter') && el?.closest('button,a')) return;
    const id = actionForCombo(combo, keymap) as ActionId | null;
    if (!id) return;
    if (conversation && !(id.startsWith('app.') || id === 'prompt.focus' || id === 'view.focus')) return; // never edit a hidden timeline with global keys
    e.preventDefault();
    if (e.repeat && !REPEATABLE.has(id)) return;
    run[id]?.();
  };
  const panels = usePanelLayout(), { t, locale } = useTheiaLocale();
  const [monitorFlash, setMonitorFlash] = useState(0);
  useEffect(() => {
    const on = () => setMonitorFlash(n => n + 1);
    window.addEventListener('theia:flash', on);
    return () => window.removeEventListener('theia:flash', on);
  }, []);
  useEffect(() => { if (!monitorFlash) return; const tm = setTimeout(() => setMonitorFlash(0), 700); return () => clearTimeout(tm); }, [monitorFlash]);
  useEffect(() => {
    const open = () => setConsoleOpen(true);
    window.addEventListener('theia:console', open);
    return () => window.removeEventListener('theia:console', open);
  }, []);
  useEffect(() => {
    const handler = (e: KeyboardEvent) => shortcutRef.current(e);
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);
  if (!project || !view || !w.file)
    return (
      <div className="ed-app ed-gate">
        <UIProvider keymap={keymap}>
        <Brand />
        {w.loading ? (
          <Loader2 aria-label="여는 중" className="size-4 animate-spin text-fg-2" />
        ) : (
          <>
            <h1>편집 서버 연결 안 됨</h1>
            <small>{w.fatal}</small>
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => location.reload()}><RotateCcw />다시 연결</Button>
              <Button asChild><a href="/board">제작 보드</a></Button>
            </div>
          </>
        )}
        </UIProvider>
      </div>
    );
  const paletteKey = actionKeys('app.palette', keymap)[0];
  const paletteLabel = t('명령 검색', 'Search commands');
  const tabText = (k: Tool) => ({ media: t('미디어','Media'), captions: t('자막','Captions'), style: t('스타일','Style'), clip: t('클립','Clip') })[k];
  const chooseTool = (t: Tool) => {
    setFocus(false);if (splitInspector) setDock('chat');toolsRail.reveal();setTool(t);
    setMobile('tools');
    if (t !== 'captions') setCueId(null);
  };
  const inspecting = splitInspector && dock !== 'chat';
  const resultPanes = <>
          <div id="wb-cut-pane" className="wb-dock-body" hidden={rail.collapsed || dock!=='cut'}>
            <CutDesk project={view} time={time} marks={marks} readonly={!writable} onSeek={pauseSeek} onSetRange={selectRange} onMark={markEdge} onClear={clearMarks} onRipple={ripple} onPreview={togglePreview} previewing={rangePreview} onAgent={()=>showDock('agent')}/>
          </div>
          <div id="wb-thumbs-pane" className="wb-dock-body" hidden={rail.collapsed || dock!=='thumbs'}>
            <ThumbnailResults project={view} projectId={w.file.id} onSeek={pauseSeek}/>
          </div>
          <div id="wb-shorts-pane" className="wb-dock-body" hidden={rail.collapsed || dock!=='shorts'}>
            <ShortsPanel project={project} projectId={w.file.id} time={time} readonly={!writable || !!current}
              onPreviewRange={(a, b) => { selectRange(a, b); setTime(a); setRangePreview(true); setPlaying(true); }}
              onBands={setShortBands}
              onOpenProject={(id) => void w.openProject(id).catch((e) => toast.error(errorText(e)))} />
          </div>
  </>;
  const sidebar = (<SessionSidebar rows={w.rows} currentId={w.file.id} locked={!!busyImport || !!busyAssist || !!current}
            onOpen={w.openProject} onNew={(c) => w.create({ ...emptyProject(t('새 세션', 'New session')), ...(c ? { collection: c } : {}) })}
            onDuplicate={() => w.create({ ...project, title: project.title.slice(0, 154) + ' (복사본)' })} onMove={w.moveToCollection} onRename={() => { setDrawer(false); openModal('rename'); }} onStarter={w.openStarter}
            onDone={() => setDrawer(false)} />);
  return (
    <div className="ed-app th-studio" data-testid="cutroom" style={{"--th-left":`${panels.sizes.left}px`,"--th-right":`${panels.sizes.right}px`,"--th-tl":`${panels.sizes.timeline}px`} as CSSProperties} data-surface={surface.view} data-mobile={conversation ? 'agent' : mobile} data-focus={focus} data-layout={layout} data-results-rail={rail.collapsed || undefined} data-tools-rail={toolsRail.collapsed || undefined} data-sessions={agent ? (sessions.desktop ? (sessions.collapsed ? 'closed' : 'open') : (drawer ? 'drawer' : 'closed')) : undefined} data-shuttle={shuttle || undefined} data-loop={loop || undefined}>
      <UIProvider keymap={keymap}>
      <StudioContext.Provider value={shared}><MonitorTapContext.Provider value={monitorTap}>
      <CrewControllerProvider
        project={project}
        projectId={w.file.id}
        blocked={!!busyAssist || !!current || !!busyImport}
        latest={() => w.doc.current}
        onBusy={setDirectorBusy}
        onCrewChange={(job) => setCrew(job as CrewJobView | null)}
        onPreview={(result, base) => {
          if (w.doc.current !== base || current || assistLock.current) return false;
          setPlaying(false);
          clearMarks();showDock('chat');setProposal({ ...result, base, source: 'director' });
          setPreview(true);
          setMobile('agent');
          return true;
        }}
      >
      <header className="ed-top">
        {agent && <IconButton label={sessions.desktop ? (sessions.collapsed ? t('사이드바 열기','Open sidebar') : t('사이드바 닫기','Close sidebar')) : t('세션 목록','Sessions')}
          ref={sessionsToggle} data-testid="sessions-toggle" aria-expanded={sessions.desktop ? !sessions.collapsed : drawer} aria-controls="ed-sessions"
          onClick={() => sessions.desktop ? sessions.choose(!sessions.collapsed) : setDrawer(v => !v)}><PanelLeft /></IconButton>}
        <Brand />
        <div hidden={agent && sessions.desktop && !sessions.collapsed && !focus} className="flex min-w-0 items-center">
        {project.collection && <span className="ed-crumb" data-testid="project-collection" title={project.collection}><span className="ed-crumb-name">{project.collection}</span><span aria-hidden="true">/</span></span>}
        <DropdownMenu>
          <Tip label={directorBusy ? '전환 시 자동 편집 중지' : agent ? t('현재 세션', 'Current session') : t('프로젝트', 'Project')} side="bottom">
            <DropdownMenuTrigger asChild disabled={!!busyImport || !!busyAssist || !!current}>
              <Button variant="ghost" className="ed-session-title min-w-0 shrink gap-1 pr-1.5 pl-2 text-foreground" data-testid="project-menu">
                <span className="max-w-[36vw] truncate">{project.title}</span>
                <ChevronDown className="text-fg-3" />
              </Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent>
            <DropdownMenuItem icon={<FolderOpen />} data-testid="open-project" onSelect={() => openModal('projects')}>{agent ? t('세션 열기', 'Open session') : t('프로젝트 열기', 'Open project')}</DropdownMenuItem>
            <DropdownMenuItem icon={<Plus />} data-testid="new-project" onSelect={() => void w.create(agent ? { ...emptyProject(t('새 세션', 'New session')), ...(project.collection ? { collection: project.collection } : {}) } : emptyProject()).catch((e) => toast.error(errorText(e)))}>{agent ? t('새 세션', 'New session') : t('새로 만들기', 'New')}</DropdownMenuItem>
            <DropdownMenuItem icon={<Film />} data-testid="open-starter" onSelect={() => void w.openStarter().catch((e) => toast.error(errorText(e)))}>예제</DropdownMenuItem>
            <DropdownMenuItem icon={<Copy />} data-testid="duplicate-current-project" onSelect={() => void w.create({ ...project, title: project.title.slice(0, 154) + ' (복사본)' }).catch((e) => toast.error(errorText(e)))}>복제</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon={<Pencil />} data-testid="rename-project" onSelect={() => openModal('rename')}>이름 바꾸기</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        </div>
        <Tip label={w.saveState === 'saved' ? '저장됨' : w.saveState === 'saving' ? '저장 중' : '저장 실패'}>
          <span tabIndex={-1} className={'ed-save ' + w.saveState} data-testid="save-indicator" data-state={w.saveState}>
            {w.saveState === 'saved' ? <Check aria-hidden="true" size={14} strokeWidth={1.75} /> : w.saveState === 'saving' ? <Loader2 aria-hidden="true" size={14} strokeWidth={1.75} className="animate-spin" /> : <CloudAlert aria-hidden="true" size={14} strokeWidth={1.75} />}
            <span className={w.saveState === 'error' ? undefined : 'sr-only'}>{w.saveState === 'saved' ? '저장됨' : w.saveState === 'saving' ? '저장 중' : '저장 실패'}</span>
          </span>
        </Tip>
        <div className="ed-grow" />
        <Segmented aria-label={t('작업 화면','Workspace view')} data-testid="session-surface" className="self-center" value={surface.view}
          onValueChange={(v) => { surface.choose(v); setFocus(false); setPlaying(false); setShuttle(0); setMobile(v === 'chat' ? 'agent' : 'monitor'); if (v === 'chat') { setDock('chat'); setDetails(false); } }}
          options={[{ value: 'chat', label: t('대화','Chat') }, { value: 'workbench', label: t('편집실','Workbench') }]} />
        {!agent && <Tip label={paletteLabel} action="app.palette">
          <Button variant="ghost" aria-label={paletteLabel} aria-haspopup="dialog" data-testid="palette-open"
            className="w-(--h-ctl) px-0 md:w-auto md:gap-2 md:bg-field md:px-2" onClick={run['app.palette']}>
            <Search aria-hidden="true" /><span className="hidden md:inline">{paletteLabel}</span>
            {paletteKey && <span aria-hidden="true" className="hidden md:inline-flex"><Kbd>{paletteKey}</Kbd></span>}
          </Button>
        </Tip>}
        {!conversation && <IconButton label={t('오디오 콘솔','Audio console')} className="wb-layout-toggle" data-testid="console-open" pressed={consoleOpen} onClick={()=>setConsoleOpen(v=>!v)}><SlidersVertical /></IconButton>}
        {!conversation && <IconButton label={t('집중 보기','Focus view')} action="view.focus" className="wb-layout-toggle hidden md:inline-flex" data-testid="focus-workspace" pressed={focus} onClick={()=>setFocus(v=>!v)}><Maximize2 /></IconButton>}
        <HistoryPopover versions={versions} open={historyOpen} onOpenChange={setHistoryOpen} disabled={!writable}
          onSave={async (label) => { await w.flush(); return versions.snapshot('manual', label); }}
          onRestore={async (v) => {
            if (!w.file || !writable) throw new Error('지금은 되돌릴 수 없습니다');
            await w.flush();
            if (w.saveState === 'error') throw new Error('저장되지 않은 편집이 있습니다');
            setPlaying(false); setShuttle(0); clearMarks();
            w.adopt(await versions.restore(v.id, w.file.revision));
            toast('이 버전으로 되돌렸습니다', { action: { label: '실행 취소', run: undo } });
          }} />
        <IconButton label={t('설정','Settings')} action="app.settings" data-testid="settings-open" onClick={() => openSettings('agents')}><Settings /></IconButton>
        <Tip label="내보내기" action="app.export">
          <span className="inline-flex">
            <Button variant="primary" aria-label={t('내보내기','Export')} className="w-(--h-ctl) px-0 md:ml-1.5 md:w-auto md:px-2.5" data-testid="export-open"
              disabled={!project.clips.length || !!current || !!busyImport || w.saveState === 'error'} onClick={() => openModal('export')}>
              <Upload /><span className="hidden md:inline">{t('내보내기','Export')}</span>
            </Button>
          </span>
        </Tip>
      </header>
      {w.saveState === 'error' && (
        <div className="ed-save-problem" role="alert">
          <span className="min-w-0 flex-1">{w.saveError}</span>
          <Button onClick={() => void w.flush()}>다시 저장</Button>
          <Button onClick={() => void w.create({ ...project, title: project.title.slice(0, 145) + ' (복구본)' }, true).catch((e) => toast.error(errorText(e)))}>복사본 저장</Button>
        </div>
      )}
      <div className="ed-mobile-tabs">
        {(['tools', 'monitor', 'agent'] as const).map((m, i) => (
          <button key={m} data-testid={`mobile-${m}`} aria-pressed={mobile === m} onClick={() => setMobile(m)}>
            {[t('도구','Tools'), t('모니터','Monitor'), agent ? t('채팅','Chat') : t('결과','Results')][i]}
          </button>
        ))}
      </div>
      <div className="ed-body">
      {agent && (sessions.desktop ? <div id="ed-sessions" className="ed-sessions">{sidebar}</div> :
        <Dialog open={drawer} onOpenChange={setDrawer}>
          <DialogContent id="ed-sessions" className="ed-sessions-drawer top-0 left-0 h-dvh max-h-none w-78 max-w-5/6 translate-x-0 translate-y-0 rounded-none" title={t('세션', 'Sessions')} closeLabel={t('사이드바 닫기', 'Close sidebar')}
            onCloseAutoFocus={e => { e.preventDefault(); sessionsToggle.current?.focus(); }}>{sidebar}</DialogContent>
        </Dialog>)}
      <WorkArea agent={splitInspector}>
        <aside className="ed-source" aria-label={splitInspector ? t('파일과 편집 결과', 'Files and edit results') : t('준비와 설정', 'Prepare and setup')}>
          <nav ref={toolNav} className="ed-tabs" aria-label="편집 도구">
            {tools.map((id) => {
              const Mark = { media: Film, captions: CaptionsIcon, style: Palette, clip: SlidersHorizontal }[id];
              return (
                <Tip key={id} label={tabText(id)} side="left" disabled={!toolsRail.collapsed}>
                  <button data-testid={`tool-${id}`} data-tool-id={id} aria-label={toolLabel[id]} aria-pressed={!inspecting && !toolsRail.collapsed && id === tool}
                    onClick={() => { if (toolsRail.collapsed) toolsRail.choose(false); chooseTool(id); }}>
                    {toolsRail.collapsed ? <Mark aria-hidden="true" size={16} strokeWidth={1.75} /> : tabText(id)}
                  </button>
                </Tip>
              );
            })}
            {toolsRail.desktop && !toolsRail.collapsed && <IconButton label={t('도구 패널 접기', 'Collapse tools panel')} data-testid="tools-collapse"
              className="ml-auto" onClick={() => { toolsRail.choose(true); requestAnimationFrame(() => toolNav.current?.querySelector<HTMLButtonElement>(`[data-tool-id="${tool}"]`)?.focus()); }}><PanelRightClose /></IconButton>}
          </nav>
          {splitInspector && <>
            {inspecting && <div className="flex h-(--ui-row) shrink-0 items-center justify-between border-b border-line px-2">
              <strong className="text-sm font-medium">{dock === 'cut' ? t('편집 결과', 'Edit result') : dock === 'shorts' ? t('쇼츠', 'Shorts') : t('썸네일', 'Thumbnails')}</strong>
              <IconButton label={t('결과 닫기', 'Close result')} data-testid="result-back" onClick={() => { showDock('chat'); dockNav.current?.querySelector<HTMLButtonElement>(`[data-dock-id="${dock}"]`)?.focus(); }}><PanelRightClose /></IconButton>
            </div>}
            {resultPanes}
          </>}
          <div key={tool} className="flex min-h-0 flex-1 flex-col overflow-hidden" hidden={inspecting}>
          {tool === 'media' ? (
            <PrepSection id="media" title={t('미디어 소스','Media sources')} collapsible={false} fill>
            <MediaBin key={w.file.id}
              assets={w.assets}
              project={view}
              busy={busyImport}
              library={library}
              importRequest={importReq}
              onAddMusic={writable ? addMusic : undefined}
              onImport={(files, folder) => void importFiles(files, folder)}
              onAdd={addAsset}
              activeAssetId={asset?.id}
              onLocate={locateAsset}
              onAddMoment={writable ? (hit, range) => {
                const r = runCommands([{ op: 'add_clip', asset_id: hit.assetId, in_ms: range.inMs, out_ms: range.outMs }]);
                const c = r?.project.clips.at(-1);
                if (!c) return;
                selectClip(c.id); setTime(durationOf(project)); setMessage('타임라인 끝에 추가했습니다');
              } : undefined}
            />
            </PrepSection>
          ) : tool === 'style' ? (
            <PrepSection id="style" title={t('그래픽 · 자막 스타일','Graphics · caption style')} fill>
            <StylePanel project={project} onAuto={() => { showDock('agent'); return startCrew({ roles: ['motion'] }); }} />
            </PrepSection>
          ) : tool === 'clip' ? (
            <div className="th-prep-body min-h-0 flex-1 overflow-auto">
            <ClipPanel menu={[{ testId: 'clip-visual-review', label: t('외부 검토 파일 받기…', 'Export a review file…'), disabled: !writable || w.saveState !== 'saved' || !clip, onSelect: () => openModal('visual-review') }]} project={view} clip={clip} asset={asset} readonly={!writable} onTrim={trim} onMove={move} onRemove={del}
              onFrame={writable&&clip ? (framing)=>commandOr({op:'set_transform',clip_id:clip.id,zoom:framing?.zoom??1,x:framing?.x??0.5,y:framing?.y??0.5},()=>{
                const clips=project.clips.map(c=>{if(c.id!==clip.id)return c;const next={...c};if(framing)next.framing=framing;else delete next.framing;return next;});
                return {...project,clips};
              }):undefined}/></div>
          ) : (
            <>
            <PrepSection id="caption-finish" title={t('자막 마감','Caption finish')}>
            <div className="border-b border-line px-2 py-1"><Tip label="교정안과 발화 시각을 확인하고 새 초안에 저장합니다."><Button size="sm" variant="ghost" data-testid="caption-finish" disabled={!writable || w.saveState !== 'saved' || !view.captions.length} onClick={()=>openModal('finish')}>자막 마감…</Button></Tip></div>
            </PrepSection>
            <PrepSection id="captions" title={t('자막 목록','Caption list')} fill>
            <CaptionPanel
              project={view}
              active={cueId}
              onSelect={selectCue}
              onAdd={addCue}
              onEdit={editCue}
              onRemove={(id) => { runCommands([{ op: 'delete_captions', caption_ids: [id] }]); }}
            /></PrepSection></>
          )}
          </div>
        </aside>
        <ResizeHandle panel="left" flip={agent} label={agent ? t('도구 패널 너비','Tools panel width') : undefined} value={panels.sizes.left} onChange={v=>panels.set('left',v)} onReset={()=>panels.reset('left')}/>
        <div className="ed-screen" data-flash={monitorFlash ? 'true' : undefined}>
          {current && (
            <div className="ed-preview-banner">
              {preview ? '제안 미리보기 · 아직 적용하지 않았습니다' : '편집 제안 준비됨 · 현재 편집본'}
            </div>
          )}
          <Monitor
            project={view}
            assets={w.assets}
            time={time}
            playing={playing}
            onTime={seek}
            onPlaying={v=>{if(!v)setRangePreview(false);if(shuttle<0)setShuttle(0);setPlaying(v);}}
            playbackRate={shuttle>0?shuttle:1} loop={loop} loopRange={loop&&marked?marked:null} onLoop={()=>setLoop(v=>!v)}
            presence={crew?.agents} showAgentsAtWork={showAgentsAtWork}
            onScrub={pauseSeek} onStep={d=>pauseSeek(stepFrame(time,d,total))}
            stopAtMs={rangePreview && marked ? marked.endMs : undefined}
            onMute={() => {
              if (current) return setMessage('제안 검토 중에는 음소거 설정을 변경할 수 없습니다.');
              const r = applyCommands(project, [{ op: 'set_sequence', muted: !project.muted }], ctx);
              if (r.ok) w.change(r.project);
            }}
            onAspect={(aspect) => commandOr({ op: 'set_sequence', aspect }, () => ({ ...project, aspect }))}
            barExtra={<ChatPhoneButton onOpen={() => run['prompt.focus']?.()} />}
          />
        </div>
        <ResizeHandle panel="right" flip={agent} label={agent ? t('채팅 너비','Chat width') : undefined} value={panels.sizes.right} onChange={v=>panels.set('right',v)} onReset={()=>panels.reset('right')}/>
        <aside className="wb-dock" aria-label={agent ? t('채팅과 결과', 'Chat and results') : t('결과 패널', 'Results panel')}>
          <div ref={dockNav} className="ed-tabs wb-dock-tabs" role="group" aria-label={t('작업 선택', 'Choose workspace tool')}>
            {([
              ['chat', t('채팅','Chat'), MessageSquare], ['cut', t('편집 결과','Edit'), Scissors],
              ['shorts', t('쇼츠','Shorts'), GalleryVerticalEnd], ['thumbs', t('썸네일','Thumbnails'), ImageIcon],
            ] as const).map(([id, label, Mark]) => (
              <Tip key={id} label={label} side="left" disabled={!rail.collapsed}>
                <button type="button" data-testid={`dock-${id}`} data-dock-id={id} aria-label={label}
                  aria-expanded={!rail.collapsed && dock === id} aria-pressed={!rail.collapsed && dock === id} aria-controls={`wb-${id}-pane`}
                  onClick={() => { if (rail.collapsed) rail.choose(false); showDock(id); }}>
                  {rail.collapsed ? <Mark aria-hidden="true" size={16} strokeWidth={1.75} /> : label}
                </button>
              </Tip>
            ))}
            {rail.desktop && !rail.collapsed && <IconButton label={t('결과 패널 접기', 'Collapse results panel')} data-testid="dock-collapse"
              className="ml-auto" onClick={() => { rail.choose(true); requestAnimationFrame(() => dockNav.current?.querySelector<HTMLButtonElement>(`[data-dock-id="${dock}"]`)?.focus()); }}><PanelRightClose /></IconButton>}
          </div>
          <div id="wb-chat-pane" className="wb-dock-body" hidden={rail.collapsed || (!splitInspector && dock !== 'chat')}>
            <ChatPanel
              project={project} projectId={w.file.id} assets={w.assets} focusRequest={promptReq}
              timeMs={time} range={marked} selectedId={selectedId}
              proposal={current} preview={preview}
              localBusy={busyAssist} localError={assistError}
              blocked={!!current || !!busyImport}
              saveState={w.saveState} importedRequest={importedReq}
              details={details} onDetails={setDetails}
              onLocal={(kind) => void runAssist(kind, '', locale, false)}
              onOpenSettings={() => openSettings('agents')}
              onOpenDraft={(id) => void w.openProject(id).catch((e) => toast.error(errorText(e)))}
              onCompare={() => { if (conversation) { surface.choose('workbench'); setMobile('monitor'); setPreview(true); } else setPreview((v) => !v); setPlaying(false); }}
              onDiscard={discard}
              onImport={() => document.getElementById('chat-attachment-files')?.click()}
              onImportChatMedia={(files, id) => importFiles(files, '', id)}
              onImportChatCaptions={async (base, captions, id) => {
                if (!writable || importLock.current || w.currentId() !== id || w.doc.current !== base) throw new Error(t('편집본이 바뀌었습니다. 자막을 다시 확인하세요.', 'The edit changed. Review the captions again.'));
                const next = withImportedCaptions(base, captions);
                if (!validateEditorProjectShape(next)) throw new Error(t('이 자막을 프로젝트에 저장할 수 없습니다.', 'These captions cannot be saved to this project.'));
                w.change(next);
                await w.requireSaved();
              }}
              onSeek={pauseSeek} onSelectClip={selectClip} onSetRange={selectRange}
              detailsSlot={
        <Assistant
          project={project}
          selected={selectedId}
          busy={busyAssist}
          error={assistError}
          proposal={current}
          preview={preview}
          onPreview={(v) => {
            setPlaying(false);
            setPreview(v);
          }}
          onRun={(...args) => void runAssist(...args)}
          onApply={() => void apply()}
          onDiscard={discard}
          onSaveCopy={current?.source === 'director' ? () => void saveProposalCopy() : undefined}
          directorBusy={directorBusy}
          director={
            <CrewPanel
              project={project}
              projectId={w.file.id}
              blocked={!!busyAssist || !!current || !!busyImport}
              latest={() => w.doc.current}
              onBusy={setDirectorBusy}
              onCrewChange={(job) => setCrew(job as CrewJobView | null)}
              onPreview={(result, base) => {
                if (w.doc.current !== base || current || assistLock.current) return false;
                setPlaying(false);
                clearMarks();showDock('chat');setProposal({ ...result, base, source: 'director' });
                setPreview(true);
                setMobile('agent');
                return true;
              }}
              onCreate={async (p) => {
                const from = project.title;
                setPlaying(false);
                await w.create(p);
                setMessage(`자동 편집본 「${p.title}」를 새 프로젝트로 열었습니다. 원본 「${from}」은 그대로입니다.`);
              }}
            />
          }
        />
              }
            />
          </div>
          {!splitInspector && resultPanes}
        </aside>
      </WorkArea>
      {/* The slot may be taller than the saved height (it grows to fit its tracks): a resize starts from what is shown. */}
      <ResizeHandle panel="timeline" value={Math.max(panels.sizes.timeline, tlShown)} onChange={v=>panels.set('timeline',v)} onReset={()=>panels.reset('timeline')}/>
      <div className="ed-timeline-slot" ref={tlSlot}>
        <Timeline
          bands={dock==='shorts' ? shortBands : undefined}
          baseline={current && preview ? project : undefined}
          project={view}
          assets={w.assets}
          time={time}
          selectedId={cueId && view.captions.some((c) => c.id === cueId) ? cueId : selectedId}
          onSeek={pauseSeek}
          onSelect={selectClip}
          onCaption={selectCue}
          onCommands={writable ? (cmds) => !!runCommands(cmds, { keepMarks: true, live: true }) : undefined}
          presence={crew?.agents} showAgentsAtWork={showAgentsAtWork}
          onMarkerSeek={(m) => pauseSeek(m.seqMs)} snap={snap} onSnap={setSnap} tool={tlTool} onTool={setTlTool} zoomRequest={zoomReq}
          workbench={{marks,onMark:markEdge,onClear:clearMarks,onRipple:ripple,onPreview:togglePreview,onBladeAt:at=>split(at),editable:writable,previewing:rangePreview}}
          onSplit={()=>split()}
          onDelete={del}
          onTrim={trim}
          onReorder={move}
          onAddAsset={addAsset}
          onAddCaption={addCue}
          onUndo={undo}
          onRedo={redo}
          onGraphicsChange={
            !current && !busyAssist && !busyImport && !directorBusy
              ? (next) => {
                  // Writable only for the live document; a proposal under review is never mutated.
                  if (w.doc.current !== project || !validateEditorProjectShape(next)) return;
                  edit(next);
                }
              : undefined
          }
          canUndo={writable && w.canUndo}
          canRedo={writable && w.canRedo}
        />
      </div>
      </div>
      {!conversation && consoleOpen && <Console project={view} projectId={w.file.id} clip={clip ?? null} clipHasAudio={asset?.hasAudio !== false}
        clipUnderPlayhead={!!clip && clipAt(view, Math.min(time, Math.max(0, total - 1)))?.clip.id === clip.id}
        playing={playing} onPlayToggle={() => run['play.toggle']?.()} timeLabel={timecode(time)}
        run={(cmds) => runCommands(cmds, { keepMarks: true, live: true })} readonly={!writable} tap={monitorTap} onClose={() => setConsoleOpen(false)}/>}
      <footer className="ed-statusbar">
        <span>{t('클립','Clips')} {view.clips.length} · {t('자막','Captions')} {view.captions.length}{markers.length ? ` · ${t('마커','Markers')} ${markers.length}` : ''}</span>
        {markerHere && <span data-testid="marker-here">마커{markerHere.label ? ` ${markerHere.label}` : ''}</span>}
        {shuttle !== 0 && <span data-testid="shuttle-rate">{shuttle < 0 ? '역방향 ' : ''}{Math.abs(shuttle)}×</span>}
        {loop && <span>반복</span>}
        <span className="ed-grow" />
        <span>
          {view.aspect === '16:9' ? '1920 × 1080' : view.aspect === '9:16' ? '1080 × 1920' : '1080 × 1080'} · 30 fps ·{' '}
          <time>{shortTime(total)}</time>
        </span>
      </footer>
      {modal === 'visual-review' && clip && <VisualReviewDialog open onOpenChange={o=>{if(!o)close();}} projectId={w.file.id} clipId={clip.id} revision={w.file.revision} clipLabel={asset?.name} windowStartMs={Math.max(0,Math.min(clip.outMs-clip.inMs-100,Math.round(time-clipStart(view,clip.id))))} onSaved={id=>{void w.openProject(id).then(close).catch(e=>toast.error(errorText(e)));}}/>}
      {modal === 'finish' && <FinishDialog projectId={w.file.id} revision={w.file.revision} title={project.title} onOpen={w.openProject} onClose={close}/>}
      {modal === 'export' && (
        <ExportDialog project={project} projectId={w.file.id} onClose={close} timeMs={Math.round(time)} capabilities={capabilities}
          onCaptionLang={writable ? shared.setCaptionLang : undefined}
          onRenderStart={() => { void w.flush().then(() => versions.snapshot('render')); }}
          onLoudness={(v) => { runCommands([{ op: 'set_sequence', loudness_lufs: v }], { keepMarks: true }); }} />
      )}
      {modal === 'projects' && <OpenProjectDialog sessions={agent} id={w.file.id} rows={w.rows} onOpen={w.openProject} onClose={close} />}
      {modal === 'find' && (
        <ProjectSearch projectId={w.file.id} onClose={close}
          onSeek={(h) => { if (h.kind === 'caption' && view.captions.some((c) => c.id === h.id)) selectCue(h.id); else pauseSeek(h.startMs); }} />
      )}
      {modal === 'rename' && (
        <NameDialog title="이름 바꾸기" label={agent ? t('세션 이름', 'Session name') : t('프로젝트 이름', 'Project name')} value={project.title} maxLength={160} testId="project-name" onClose={close}
          onSave={(name) => { commandOr({ op: 'set_sequence', title: name }, () => ({ ...project, title: name })); close(); }} />
      )}
      {modal === 'settings' && (
        <SettingsDialog tab={settingsTab} onTab={setSettingsTab} overrides={overrides} onChange={(next) => { setOverrides(next); saveOverrides(next); }} onClose={close} />
      )}
      {modal === 'marker' && markerHere && (
        <MarkerDialog
          label={markerHere.label}
          onClose={close}
          onSave={(label) => { if (runCommands([{ op: 'set_marker', marker_id: markerHere.id, at_ms: markerHere.seqMs, label }], { keepMarks: true })) close(); }}
          onDelete={() => { if (runCommands([{ op: 'delete_markers', marker_ids: [markerHere.id] }], { keepMarks: true })) { close(); setMessage('마커를 삭제했습니다.'); } }}
        />
      )}
      {palette && <CommandPalette items={ACTIONS} onClose={() => setPalette(false)} onRun={(id) => run[id as ActionId]?.()} />}
      </CrewControllerProvider>
      </MonitorTapContext.Provider></StudioContext.Provider>
      </UIProvider>
    </div>
  );
}
