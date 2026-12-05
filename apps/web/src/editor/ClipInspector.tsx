import { useEffect, useState, type FormEvent } from 'react';
import { tr } from './theiaLocale.ts';
import { ArrowLeft, ArrowRight, Film, SlidersVertical, Trash2 } from 'lucide-react';
import type { EditorAsset, EditorClip, EditorProject } from '../../../../contracts/editor.ts';
import { activeAudio } from '../../../../contracts/editor-audio.ts';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import { activeFraming, type EditorFraming } from '../../../../contracts/editor-framing.ts';
import { activeGrade } from '../../../../contracts/editor-grade.ts';
import { AudioStrip, fxCommand, type Run } from './AudioInspector.tsx';
import { ColorInspector, gradeCommands } from './ColorInspector.tsx';
import { FrameInspector } from './FrameInspector.tsx';
import { Meters } from './Meters.tsx';
import { Section, Teach, TeachProvider, useStored, type SectionAction } from './inspectKit.tsx';
import { useMonitorTap, type MonitorPatch, type MonitorTap } from './monitorTap.ts';
import { usePresets, type Presets } from './presets.ts';
import { useStudio } from './studioShared.ts';
import { Button, EmptyState, Input, Segmented, toast } from './ui/index.ts';
import './inspect.css';

export type { MonitorPatch } from './monitorTap.ts';
/** Live preview of an uncommitted drag: `useMonitorTap().previewPatch` unless the prop overrides it. */
export type PreviewPatch = (clipId: string, patch: MonitorPatch) => void;
export interface ClipInspectorProps {
  project: EditorProject;
  clip?: EditorClip;
  asset?: EditorAsset;
  /** Read-only document (proposal review, import, agent run): every control is disabled. */
  readonly?: boolean;
  /** Studio's own handlers (they also keep the selection); without them the inspector sends the command itself. */
  onTrim?: (id: string, inMs: number, outMs: number) => void;
  onMove?: (id: string, index: number) => void;
  onRemove?: () => void;
  onFrame?: (framing: EditorClip['framing']) => void;
  /** Overrides for tests; defaults come from useStudio(), useMonitorTap() and usePresets('audio-fx'). */
  runCommands?: (commands: EditorCommand[]) => unknown;
  tap?: Pick<MonitorTap, 'frame' | 'analyser' | 'reduction'>;
  previewPatch?: PreviewPatch;
  presets?: Presets;
  /** Rarely used clip actions from the host (e.g. 외부 검토 파일 받기): listed in the 트림 · 구도 menu instead of a section of their own. */
  menu?: SectionAction[];
}
const precise = (ms: number) => tr(`${(ms / 1000).toFixed(2)}초`, `${(ms / 1000).toFixed(2)}s`);
type Scope = 'clip' | 'master';

/** 클립 tab: 트림 · 구도, 오디오 (channel strip or master) and 색. Every edit is a command batch through runCommands
 * (one undo step per gesture); drags preview in the monitor first. */
export function ClipInspector({ project, clip, asset, readonly = false, onTrim, onMove, onRemove, onFrame, runCommands, tap, previewPatch, presets, menu = [] }: ClipInspectorProps) {
  const studio = useStudio(), monitor = useMonitorTap(), ownPresets = usePresets('audio-fx');
  const run: Run = (cmds) => (runCommands ? runCommands(cmds) : studio.runCommands(cmds, { keepMarks: true, live: true }));
  const t = tap ?? monitor, patch = previewPatch ?? monitor.previewPatch;
  const [scope, setScope] = useStored<Scope>('audio-scope', 'clip');
  const [a, setA] = useState(''), [b, setB] = useState(''), [err, setErr] = useState('');
  useEffect(() => { setA(String((clip?.inMs || 0) / 1000)); setB(String((clip?.outMs || 0) / 1000)); setErr(''); }, [clip]);
  const index = project.clips.findIndex((c) => c.id === clip?.id), others = clip ? project.clips.filter((c) => c.id !== clip.id) : [];
  const master = !clip || scope === 'master';
  const all = (make: (id: string) => EditorCommand[]) => { if (others.length && run(others.flatMap((c) => make(c.id)))) toast(tr(`클립 ${others.length}개에 적용했습니다`, `Applied to ${others.length} clips`)); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!clip || !asset) return;
    const start = Math.round(Number(a) * 1000), end = Math.round(Number(b) * 1000);
    if (a === '' || b === '' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > asset.durationMs || end - start < 34) { setErr(tr('원본 안에서 한 프레임 이상 남겨 주세요', 'Keep at least one frame inside the source')); return; }
    setErr('');
    if (onTrim) onTrim(clip.id, start, end); else run([{ op: 'trim_clip', clip_id: clip.id, in_ms: start, out_ms: end }]);
  };
  const frame = (f: EditorFraming | null) => {
    if (!clip) return;
    if (onFrame) onFrame(f ?? undefined); else run([{ op: 'set_transform', clip_id: clip.id, zoom: f?.zoom ?? 1, x: f?.x ?? 0.5, y: f?.y ?? 0.5 }]);
  };
  const framing = clip ? activeFraming(clip) : null, audio = clip ? activeAudio(clip) : null;
  return <TeachProvider>
    <div className="ed-insp" data-testid="clip-inspector">
      {clip && asset ? <>
        <div className="ed-inspect">
          <img src={asset.posterUrl} alt="" />
          <div>
            <strong title={asset.name}>{asset.name}</strong>
            <span className="ed-dim">{asset.width}×{asset.height} · {precise(asset.durationMs)}</span>
          </div>
        </div>
      </> : <EmptyState icon={<Film />} title={tr('클립 선택 없음', 'No clip selected')} />}
      <Section id="audio" title={tr('오디오', 'Audio')} tip={tr('소리를 신호 순서대로 다듬는 구역이며 접으면 미터도 쉽니다.', 'Shapes sound in signal order; collapsing pauses meters.')}
        extra={clip ? <Teach name={tr('클립 / 마스터', 'Clip / Master')} tip={tr('선택한 클립의 채널 스트립과 영상 전체에 걸리는 마스터를 오갑니다.', 'Switches between the clip strip and the master bus.')} side="bottom">
          <Segmented<Scope> aria-label={tr('오디오 범위', 'Audio scope')} data-testid="audio-scope" value={scope} onValueChange={setScope} options={[{ value: 'clip', label: tr('클립', 'Clip') }, { value: 'master', label: tr('마스터', 'Master') }]}/>
        </Teach> : null}
        actions={master || !clip ? [{ label: tr('마스터 초기화', 'Reset master'), disabled: readonly, onSelect: () => run([{ op: 'set_master', clear: ['limiter_db', 'width_pct'] }, { op: 'set_sequence', loudness_lufs: null }]) }] : [
          { label: tr('모든 클립에 적용', 'Apply to all clips'), disabled: readonly || !others.length, onSelect: () => all((id) => [fxCommand(id, audio?.fx)]) },
          { label: tr('효과 초기화', 'Reset effects'), disabled: readonly, onSelect: () => run([fxCommand(clip.id, {})]) },
        ]}>
        {master || !clip
          ? <Teach name={tr('오디오 콘솔', 'Audio console')} tip={tr('영상 전체에 걸리는 마스터는 오디오 콘솔의 MAIN에서 조절합니다.', 'The master for the whole video lives on the console MAIN.')} side="right">
            <span className="inline-flex" data-testid="master-inspector"><Button data-testid="master-open-console" onClick={() => window.dispatchEvent(new Event('theia:console'))}><SlidersVertical/>{tr('오디오 콘솔 열기', 'Open audio console')}</Button></span>
          </Teach>
          : <AudioStrip key={clip.id} clip={clip} hasAudio={asset?.hasAudio !== false} run={run} preview={(p) => patch(clip.id, p)} tap={t} presets={presets ?? ownPresets} disabled={readonly}/>}
        {/* Outside the keyed strip: the hold and the 3 s loudness window survive a change of clip. */}
        <Meters tap={t}/>
      </Section>
      {clip ? <Section id="color" title={tr('색', 'Color')} tip={tr('밝기와 색을 보정하고 스코프로 확인하는 구역이며 접으면 스코프도 쉽니다.', 'Corrects light and colour; collapsing pauses scopes.')}
        actions={[
          { label: tr('모든 클립에 적용', 'Apply to all clips'), disabled: readonly || !others.length, onSelect: () => all((id) => gradeCommands(id, activeGrade(clip.grade), clip.look)) },
          { label: tr('보정 초기화', 'Reset grade'), disabled: readonly, onSelect: () => run(gradeCommands(clip.id, null, null)) },
        ]}>
        <ColorInspector key={clip.id} clip={clip} asset={asset} run={run} preview={(p) => patch(clip.id, p)} tap={t} disabled={readonly}/>
      </Section> : null}
      {clip && asset ? <>
        <Section id="trim" title={tr('트림 · 구도', 'Trim · Framing')} tip={tr('클립의 길이와 순서, 화면 확대를 정하는 구역입니다.', 'Sets the clip\'s length, order and zoom.')}
          actions={[{ label: tr('구도를 모든 클립에 적용', 'Apply framing to all clips'), disabled: readonly || !others.length, onSelect: () => all((id) => [{ op: 'set_transform', clip_id: id, zoom: framing?.zoom ?? 1, x: framing?.x ?? 0.5, y: framing?.y ?? 0.5 }]) }, ...menu]}>
          <div className="flex h-(--h-ctl) items-center gap-1">
            <Teach name={tr('앞으로 이동', 'Move earlier')} tip={tr('클립을 한 칸 앞으로 옮겨 이야기 순서를 바꿉니다.', 'Moves the clip one place earlier in the story.')} side="bottom">
              <Button variant="ghost" size="icon" aria-label={tr('클립 앞으로 이동', 'Move clip earlier')} disabled={readonly || index <= 0} onClick={() => (onMove ? onMove(clip.id, index - 1) : run([{ op: 'move_clip', clip_id: clip.id, to_index: index - 1 }]))}><ArrowLeft /></Button>
            </Teach>
            <span className="min-w-9 text-center text-sm text-fg-2">{index + 1} / {project.clips.length}</span>
            <Teach name={tr('뒤로 이동', 'Move later')} tip={tr('클립을 한 칸 뒤로 옮겨 이야기 순서를 바꿉니다.', 'Moves the clip one place later in the story.')} side="bottom">
              <Button variant="ghost" size="icon" aria-label={tr('클립 뒤로 이동', 'Move clip later')} disabled={readonly || index === project.clips.length - 1} onClick={() => (onMove ? onMove(clip.id, index + 1) : run([{ op: 'move_clip', clip_id: clip.id, to_index: index + 1 }]))}><ArrowRight /></Button>
            </Teach>
            <span className="grow" />
            <Teach name={tr('클립 삭제', 'Delete clip')} tip={tr('이 클립을 지우고 뒤 클립을 당겨 빈틈 없이 잇습니다.', 'Deletes the clip and closes the gap.')} side="bottom">
              <Button variant="ghost" size="icon" aria-label={tr('클립 삭제', 'Delete clip')} disabled={readonly} onClick={() => (onRemove ? onRemove() : run([{ op: 'delete_clips', clip_ids: [clip.id] }]))}><Trash2 /></Button>
            </Teach>
          </div>
          <form className="ed-trim" onSubmit={submit} noValidate>
            <Teach name={tr('인점', 'In point')} tip={tr('원본에서 이 클립이 시작하는 시점이며 앞의 군말을 덜어낼 때 늦춥니다.', 'Where the clip starts in the source; move later to trim.')} side="right">
              <label className="ed-param ed-trim-row"><span className="ed-param-label">{tr('인점', 'In point')}</span><Input type="number" step="0.001" aria-label={tr('인점', 'In point')} data-testid="trim-in" className="ed-param-num px-1 text-right" value={a} disabled={readonly} onChange={(e) => setA(e.target.value)} /><span className="ed-param-unit">{tr('초', 's')}</span></label>
            </Teach>
            <Teach name={tr('아웃점', 'Out point')} tip={tr('원본에서 이 클립이 끝나는 시점이며 뒤의 여백을 덜어낼 때 당깁니다.', 'Where the clip ends in the source; move earlier to trim.')} side="right">
              <label className="ed-param ed-trim-row"><span className="ed-param-label">{tr('아웃점', 'Out point')}</span><Input type="number" step="0.001" aria-label={tr('아웃점', 'Out point')} data-testid="trim-out" className="ed-param-num px-1 text-right" value={b} disabled={readonly} onChange={(e) => setB(e.target.value)} /><span className="ed-param-unit">{tr('초', 's')}</span></label>
            </Teach>
            <Teach name={tr('트림 적용', 'Apply trim')} tip={tr('입력한 인점과 아웃점으로 클립 길이를 바꿉니다.', 'Sets the clip length from the typed In and Out.')} side="right">
              <Button type="submit" size="sm" data-testid="trim-apply" aria-label={tr('트림 적용', 'Apply trim')} className="ed-trim-apply" disabled={readonly || (Number(a) * 1000 === clip.inMs && Number(b) * 1000 === clip.outMs)}>{tr('적용', 'Apply')}</Button>
            </Teach>
          </form>
          {err && <span role="alert" className="text-sm text-danger">{err}</span>}
          <FrameInspector clip={clip} disabled={readonly} onChange={frame} />
        </Section>
      </> : null}
    </div>
  </TeachProvider>;
}
