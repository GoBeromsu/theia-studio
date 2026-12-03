/** Console: the audio surface laid out like a digital mixing console (Behringer X32 / Midas M32 family).
 * The per-section vs global question is answered by STRUCTURE: strips on the left change PART of the programme
 * (the selected clip; the A1/A2 tracks), the MAIN LR strip on the right changes the WHOLE video. Every control writes
 * an existing command through the shared command layer (one undo step per gesture). Nothing here invents a parameter
 * the project model lacks: tracks have no level of their own, so their strips are meters only. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, X } from 'lucide-react';
import { trackState, type EditorClip, type EditorProject } from '../../../../contracts/editor.ts';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import {
  AUDIO_MAX_FADE_MS, COMP_DEFAULT, COMP_RANGE, FX_RANGE, LOUDNESS_TARGETS, MASTER_RANGE, activeAudio, activeMaster, clampAudio, clampFx,
  type EditorAudioComp, type EditorAudioFx, type LoudnessTarget,
} from '../../../../contracts/editor-audio.ts';
import { GEQ_BANDS_HZ, geqResponseDb } from '../../../../contracts/editor-master-eq.ts';
import { api } from '../lib/api.ts';
import { EqCurve } from './EqCurve.tsx';
import { MasterGeqBank } from './MasterGeqBank.tsx';
import { Encoder, Fader, Key, Ladder, LadderScale, fmtDb } from './ConsoleControls.tsx';
import { consoleScopes, type StripId } from './consoleMath.ts';
import { useConsoleMeters, type MeterSink } from './consoleMeters.ts';
import { useFrameLoop, tokenColor } from './inspectKit.tsx';
import type { MonitorTap } from './monitorTap.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import './console.css';

type Run = (commands: EditorCommand[]) => unknown;
type FxCmd = Omit<Extract<EditorCommand, { op: 'set_audio_fx' }>, 'op' | 'clip_id'>;
interface Finding { code: string; severity: 'warning' | 'note'; message: string; value: number; unit: string }
interface Measured { revision?: number; integrated_lufs: number | null; true_peak_db: number | null; noise_floor_db: number | null; speech_level_db: number | null; findings: Finding[]; previous_render: { render_id: string; finished_at: string } | null }
interface ExportLoudness { targetLufs: number; outputLufs?: number; outputTruePeakDb?: number; measuredLufs?: number; ceilingDb?: number; note?: string }
type MeasureState = { status: 'idle' | 'running' | 'done' | 'failed'; data?: Measured; export?: ExportLoudness | null; error?: string };

/** analyze_audio_quality (source audio of the clips) and, when it names one, the last export's loudness report. Read-only. */
function useMeasurement(projectId: string | null, open: boolean) {
  const [m, setM] = useState<MeasureState>({ status: 'idle' });
  const run = async () => {
    if (!projectId) return;
    setM((s) => ({ ...s, status: 'running' }));
    try {
      const data = await api.post<Measured>('/editor/tools/analyze_audio_quality', { project_id: projectId });
      let exp: ExportLoudness | null = null;
      if (data.previous_render) {
        try { exp = (await api.get<{ loudness?: ExportLoudness }>(`/editor/renders/${encodeURIComponent(data.previous_render.render_id)}`)).loudness ?? null; } catch { exp = null; }
      }
      setM({ status: 'done', data, export: exp });
    } catch (e) { setM({ status: 'failed', error: e instanceof Error ? e.message : String(e) }); }
  };
  const asked = useRef<string | null>(null);
  useEffect(() => { if (open && projectId && asked.current !== projectId) { asked.current = projectId; void run(); } }, [open, projectId]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...m, run };
}

function Scribble({ name, title, scope, tone, selected, onSelect, testId }: { name: string; title: string; scope: string; tone: 'clip' | 'voice' | 'music' | 'main'; selected: boolean; onSelect: () => void; testId: string }) {
  return <button type="button" className="cs-scribble" data-tone={tone} data-selected={selected || undefined} aria-pressed={selected} onClick={onSelect} data-testid={testId}>
    <b>{name}</b><span>{title}</span><em data-testid={`${testId}-scope`}>{scope}</em>
  </button>;
}

export interface ConsoleProps {
  project: EditorProject; projectId: string | null; clip: EditorClip | null; clipHasAudio: boolean; clipUnderPlayhead: boolean;
  playing: boolean; onPlayToggle: () => void; timeLabel: string; run: Run; readonly: boolean; tap: MonitorTap; onClose: () => void;
}
export function Console(p: ConsoleProps) {
  const { t } = useTheiaLocale();
  const root = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<StripId>('main');
  const [page, setPage] = useState<'eq' | 'dyn' | 'geq' | 'loud' | 'status'>('geq');
  const scopes = useMemo(() => consoleScopes(p.project, p.clip), [p.project, p.clip]);
  const measured = useMeasurement(p.projectId, true);
  const sink = useRef<MeterSink>({ history: [], shortTerm: null }).current;
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  useConsoleMeters(root, p.tap, p.playing, { clipGr: p.clipUnderPlayhead, fps: reduced ? 15 : 30, sink });
  useEffect(() => { root.current?.focus(); }, []);
  const pick = (id: StripId) => { setSel(id); setPage(id === 'clip' ? 'eq' : id === 'main' ? 'geq' : 'status'); };
  const off = p.readonly;

  // ---- SELECTED CLIP: set_audio / set_audio_fx only.
  const clip = p.clip, a = clip ? activeAudio(clip) : null, fx: EditorAudioFx = a?.fx ?? {}, len = clip ? clip.outMs - clip.inMs : 0;
  const clipOff = off || !clip || !p.clipHasAudio;
  const memory = useRef<EditorAudioFx>({});
  useEffect(() => { memory.current = {}; }, [clip?.id]);
  const audioCmd = (c: Omit<Extract<EditorCommand, { op: 'set_audio' }>, 'op' | 'clip_id'>) => { if (clip) p.run([{ op: 'set_audio', clip_id: clip.id, ...c }]); };
  const fxCmd = (c: FxCmd) => { if (clip) { p.run([{ op: 'set_audio_fx', clip_id: clip.id, ...c }]); p.tap.previewPatch(clip.id, null); } };
  const liveFx = (next: EditorAudioFx | null) => { if (clip) p.tap.previewPatch(clip.id, next ? { audio: { ...(a ?? {}), fx: clampFx(next) } } : null); };
  const stage = (key: 'gateDb' | 'hpfHz', field: 'gate_db' | 'hpf_hz', dflt: number) => ({
    on: fx[key] !== undefined,
    toggle: () => { if (fx[key] !== undefined) { memory.current[key] = fx[key]; fxCmd({ clear: [field] }); } else fxCmd({ [field]: memory.current[key] ?? dflt }); },
  });
  const gate = stage('gateDb', 'gate_db', -45), hpf = stage('hpfHz', 'hpf_hz', 80);
  const eqOn = !!(fx.lowShelfDb || fx.presenceDb || fx.airDb);
  const comp: EditorAudioComp = fx.comp ?? memory.current.comp ?? COMP_DEFAULT;
  const fxKnob = (key: 'gateDb' | 'hpfHz' | 'lowShelfDb' | 'presenceDb' | 'airDb' | 'deEss' | 'denoise', field: keyof FxCmd, legend: string, label: string, o: { step: number; reset: number; unit?: string; log?: boolean; bipolar?: boolean; stageOff?: boolean; pct?: boolean }) =>
    <Encoder key={key} legend={legend} label={label} testId={`cs-clip-${field.replace(/_/g, '-')}`} value={fx[key] ?? memory.current[key] ?? o.reset} reset={o.reset} unit={o.unit} bipolar={o.bipolar}
      spec={{ min: FX_RANGE[key][0], max: FX_RANGE[key][1], step: o.step, log: o.log }} off={o.stageOff} disabled={clipOff}
      format={o.pct ? (v) => `${Math.round(v * 100)}%` : undefined}
      onLive={(v) => liveFx(v === null ? null : { ...fx, [key]: v })} onCommit={(v) => fxCmd({ [field]: v } as FxCmd)}/>;
  const compKnob = (key: keyof EditorAudioComp, field: keyof FxCmd, legend: string, label: string, o: { step: number; unit?: string; log?: boolean }) =>
    <Encoder key={key} legend={legend} label={label} testId={`cs-clip-${String(field).replace(/_/g, '-')}`} value={comp[key]} reset={COMP_DEFAULT[key]} unit={o.unit}
      spec={{ min: COMP_RANGE[key][0], max: COMP_RANGE[key][1], step: o.step, log: o.log }} off={!fx.comp} disabled={clipOff}
      onLive={(v) => liveFx(v === null ? null : { ...fx, comp: { ...comp, [key]: v } })} onCommit={(v) => fxCmd({ [field]: v } as FxCmd)}/>;
  const fadeKnob = (which: 'in' | 'out') => {
    const fi = a?.fadeInMs ?? 0, fo = a?.fadeOutMs ?? 0, max = Math.max(100, Math.min(AUDIO_MAX_FADE_MS, which === 'in' ? len : len - fi));
    return <Encoder legend={which === 'in' ? t('페이드 인', 'Fade in') : t('페이드 아웃', 'Fade out')} label={which === 'in' ? t('페이드 인', 'Fade in') : t('페이드 아웃', 'Fade out')}
      testId={`cs-clip-fade-${which}`} value={which === 'in' ? fi : fo} reset={0} spec={{ min: 0, max, step: 100 }} disabled={clipOff}
      format={(v) => `${(v / 1000).toFixed(1)} s`}
      onCommit={(v) => audioCmd(which === 'in' ? { fade_in_ms: v, fade_out_ms: Math.min(fo, Math.max(0, len - v)) } : { fade_out_ms: Math.min(v, Math.max(0, len - fi)) })}/>;
  };

  // ---- MAIN LR: set_master / set_sequence only.
  const m = activeMaster(p.project) ?? {}, lastCeiling = useRef(-1);
  const target = p.project.loudness?.targetLufs ?? null;
  const masterCmd = (c: Omit<Extract<EditorCommand, { op: 'set_master' }>, 'op'>) => p.run([{ op: 'set_master', ...c }]);

  const measure = measured.data, exp = measured.export;
  const findings = measure?.findings ?? [];
  const sourceTp = measure?.true_peak_db ?? null, exportTp = exp?.outputTruePeakDb ?? null;

  return <div className="cs-root" ref={root} role="region" aria-label={t('오디오 콘솔', 'Audio console')} tabIndex={-1} data-testid="console"
    data-playing={p.playing || undefined}
    onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); e.preventDefault(); p.onClose(); } }}>
    <header className="cs-top">
      <b className="cs-brand">THEIA <span>{t('콘솔', 'Console')}</span></b>
      <span className="cs-title">{p.project.title}</span>
      <span className="cs-grow"/>
      <Key label={p.playing ? t('일시정지', 'Pause') : t('재생', 'Play')} testId="cs-play" on={p.playing} tone="sel" onPress={p.onPlayToggle}>{p.playing ? <Pause aria-hidden="true"/> : <Play aria-hidden="true"/>}</Key>
      <output className="cs-clock" data-testid="cs-clock">{p.timeLabel}</output>
      <button type="button" className="cs-close" aria-label={t('콘솔 닫기 (Esc)', 'Close console (Esc)')} data-testid="cs-close" onClick={p.onClose}><X aria-hidden="true"/><span>Esc</span></button>
    </header>
    <div className="cs-deck">
      <section className="cs-bank" aria-label={t('부분에만 적용되는 채널', 'Channels that affect part of the video')}>
        <p className="cs-bank-legend">{t('채널 · 영상의 일부만 바뀝니다', 'Channels · change part of the video')}</p>
        <div className="cs-strips">
          {/* SELECTED CLIP */}
          <article className="cs-strip cs-strip-clip" data-testid="cs-strip-clip" data-selected={sel === 'clip' || undefined}>
            <Scribble name={clip ? 'CLIP' : '—'} title={t('선택 클립', 'Selected clip')} scope={t('이 클립만', 'This clip only')} tone="clip" selected={sel === 'clip'} onSelect={() => pick('clip')} testId="cs-scribble-clip"/>
            <div className="cs-row">
              <Key label={t('게이트 켜기', 'Gate on')} testId="cs-clip-gate-on" on={gate.on} disabled={clipOff} onPress={gate.toggle}>GATE</Key>
              <Key label={t('로우컷 켜기', 'Low cut on')} testId="cs-clip-hpf-on" on={hpf.on} disabled={clipOff} onPress={hpf.toggle}>LO CUT</Key>
            </div>
            <div className="cs-encs">
              {fxKnob('gateDb', 'gate_db', t('게이트', 'Gate'), t('게이트 임계값', 'Gate threshold'), { step: 1, reset: -45, unit: 'dB', stageOff: !gate.on })}
              {fxKnob('hpfHz', 'hpf_hz', t('로우컷', 'Low cut'), t('하이패스 주파수', 'High-pass frequency'), { step: 1, reset: 80, unit: 'Hz', log: true, stageOff: !hpf.on })}
              {fxKnob('lowShelfDb', 'low_shelf_db', 'LOW 120', t('저음 120 Hz', 'Low shelf 120 Hz'), { step: 0.5, reset: 0, unit: 'dB', bipolar: true })}
              {fxKnob('presenceDb', 'presence_db', 'PRES 3.5k', t('프레즌스 3.5 kHz', 'Presence 3.5 kHz'), { step: 0.5, reset: 0, unit: 'dB', bipolar: true })}
              {fxKnob('airDb', 'air_db', 'AIR 10k', t('에어 10 kHz', 'Air 10 kHz'), { step: 0.5, reset: 0, unit: 'dB', bipolar: true })}
              {compKnob('thresholdDb', 'comp_threshold_db', t('컴프', 'Comp'), t('컴프레서 임계값', 'Compressor threshold'), { step: 0.5, unit: 'dB' })}
              {fadeKnob('in')}{fadeKnob('out')}
            </div>
            <div className="cs-row">
              <Key label={t('컴프레서 켜기', 'Compressor on')} testId="cs-clip-comp-on" on={!!fx.comp} disabled={clipOff}
                onPress={() => { if (fx.comp) { memory.current.comp = fx.comp; fxCmd({ comp: false }); } else { const c = memory.current.comp; fxCmd(c ? { comp_threshold_db: c.thresholdDb, comp_ratio: c.ratio, comp_attack_ms: c.attackMs, comp_release_ms: c.releaseMs, comp_makeup_db: c.makeupDb } : { comp: true }); } }}>COMP</Key>
              <Key label={t('EQ 끄기', 'EQ off')} testId="cs-clip-eq-on" on={eqOn} disabled={clipOff || (!eqOn && !(memory.current.lowShelfDb || memory.current.presenceDb || memory.current.airDb))}
                onPress={() => { if (eqOn) { Object.assign(memory.current, { lowShelfDb: fx.lowShelfDb, presenceDb: fx.presenceDb, airDb: fx.airDb }); fxCmd({ clear: ['low_shelf_db', 'presence_db', 'air_db'] }); } else fxCmd({ low_shelf_db: memory.current.lowShelfDb ?? 0, presence_db: memory.current.presenceDb ?? 0, air_db: memory.current.airDb ?? 0 }); }}>EQ</Key>
            </div>
            <div className="cs-row">
              <Key label={t('이 클립 음소거', 'Mute this clip')} testId="cs-clip-mute" tone="mute" on={!!a?.muted} disabled={clipOff} onPress={() => audioCmd({ muted: !a?.muted })}>MUTE</Key>
              <Key label={t('선택', 'Select')} testId="cs-clip-sel" tone="sel" on={sel === 'clip'} onPress={() => pick('clip')}>SEL</Key>
            </div>
            <div className="cs-faderbay">
              <Fader value={a?.gainDb ?? 0} label={t('클립 볼륨', 'Clip volume')} testId="cs-clip-fader" disabled={clipOff}
                onLive={(v) => { if (clip) p.tap.previewPatch(clip.id, v === null ? null : { audio: clampAudio({ ...(a ?? {}), gainDb: v }, len) }); }}
                onCommit={(v) => { audioCmd({ gain_db: v }); if (clip) p.tap.previewPatch(clip.id, null); }}/>
              <div className="cs-meterbay"><Ladder id="clip" label={t('선택 클립 레벨', 'Selected clip level')}/><Ladder id="clipgr" gr label={t('컴프 감쇠', 'Comp reduction')}/></div>
            </div>
            <footer className="cs-strip-foot"><span>{clip ? (p.clipUnderPlayhead ? t('재생 위치', 'At playhead') : t('재생 위치 아님', 'Not at playhead')) : t('클립 없음', 'No clip')}</span><output data-read="clip">–</output></footer>
          </article>
          {/* TRACKS: no track level in the model; M and S are the track switches (the same set_track as the timeline headers). */}
          {scopes.filter((s) => s.kind === 'track').map((s) => <article key={s.id} className="cs-strip cs-strip-track" data-testid={`cs-strip-${s.id}`} data-selected={sel === s.id || undefined}>
            <Scribble name={s.name} title={t(s.label.ko, s.label.en)} scope={t(s.scope.ko, s.scope.en)} tone={s.id === 'a1' ? 'voice' : 'music'} selected={sel === s.id} onSelect={() => pick(s.id)} testId={`cs-scribble-${s.id}`}/>
            <p className="cs-placard">{s.id === 'a1'
              ? t('트랙 볼륨은 없습니다. 클립마다 CLIP 페이더로 맞춥니다. M·S는 트랙 스위치이고 S는 미리보기 전용입니다.', 'No track level: set each clip with the CLIP fader. M and S are the track switches; S is preview-only.')
              : t(`트랙 볼륨은 없습니다. 클립마다 타임라인 ${s.name}에서 맞춥니다. M·S는 트랙 스위치이고 S는 미리보기 전용입니다.`, `No track level: set each clip on the ${s.name} track. M and S are the track switches; S is preview-only.`)}</p>
            <div className="cs-row">
              {(['muted', 'solo'] as const).map((k) => { const track = s.name as 'A1' | 'A2' | 'A3', on = !!trackState(p.project, track)[k];
                return <Key key={k} label={k === 'muted' ? t(`${track} 음소거`, `Mute ${track}`) : t(`${track} 솔로 (미리보기 전용)`, `Solo ${track} (preview only)`)} testId={`cs-${s.id}-${k === 'muted' ? 'mute' : 'solo'}`} tone={k === 'muted' ? 'mute' : 'sel'} on={on} disabled={off} onPress={() => p.run([{ op: 'set_track', track, [k]: !on } as EditorCommand])}>{k === 'muted' ? 'M' : 'S'}</Key>; })}
              <Key label={t('선택', 'Select')} testId={`cs-${s.id}-sel`} tone="sel" on={sel === s.id} onPress={() => pick(s.id)}>SEL</Key>
            </div>
            <div className="cs-faderbay cs-faderbay-meter"><LadderScale/><Ladder id={s.id} label={`${s.name} ${t('레벨', 'level')}`} measured={s.id === 'a1' ? sourceTp : null}/></div>
            <footer className="cs-strip-foot"><span>{t('피크', 'Peak')}</span><output data-read={s.id}>–</output></footer>
          </article>)}
        </div>
      </section>

      <section className="cs-screen" aria-label={t('화면', 'Screen')} data-testid="cs-screen">
        <nav className="cs-views" aria-label={t('보기', 'Views')}>
          <span className="cs-views-who">{sel === 'clip' ? t('선택 클립 · 이 클립만', 'Selected clip · this clip only') : sel === 'main' ? t('메인 · 영상 전체', 'Main · whole video') : `${sel.toUpperCase()} · ${t(`${sel.toUpperCase()} 전체`, `All of ${sel.toUpperCase()}`)}`}</span>
          {(sel === 'clip' ? [['eq', 'EQ'], ['dyn', t('다이내믹', 'Dynamics')]] : sel === 'main' ? [['geq', 'GEQ'], ['loud', t('음량', 'Loudness')], ['status', t('상태', 'Status')]] : [['status', t('상태', 'Status')]]).map(([id, name]) =>
            <button key={id} type="button" className="cs-view" aria-pressed={page === id} data-testid={`cs-view-${id}`} onClick={() => setPage(id as typeof page)}>{name}</button>)}
        </nav>
        <div className="cs-glass">
          {sel === 'clip' && page === 'eq' && <div className="cs-page" data-testid="cs-page-eq">
            {clip ? <>
              <div className="cs-curve"><EqCurve fx={fx}/></div>
              <div className="cs-encs cs-encs-wide">
                {fxKnob('hpfHz', 'hpf_hz', t('로우컷', 'Low cut'), t('하이패스 주파수', 'High-pass frequency'), { step: 1, reset: 80, unit: 'Hz', log: true, stageOff: !hpf.on })}
                {fxKnob('lowShelfDb', 'low_shelf_db', 'LOW 120', t('저음 120 Hz', 'Low shelf 120 Hz'), { step: 0.5, reset: 0, unit: 'dB', bipolar: true })}
                {fxKnob('presenceDb', 'presence_db', 'PRES 3.5k', t('프레즌스 3.5 kHz', 'Presence 3.5 kHz'), { step: 0.5, reset: 0, unit: 'dB', bipolar: true })}
                {fxKnob('airDb', 'air_db', 'AIR 10k', t('에어 10 kHz', 'Air 10 kHz'), { step: 0.5, reset: 0, unit: 'dB', bipolar: true })}
                {fxKnob('deEss', 'de_ess', t('디에서', 'De-esser'), t('디에서 강도', 'De-esser amount'), { step: 0.05, reset: 0, pct: true })}
              </div>
              <p className="cs-note">{t('클립 EQ는 고정 3밴드(120 Hz 셸프 · 3.5 kHz 벨 · 10 kHz 셸프)와 로우컷입니다. 주파수·Q는 프로젝트에 없습니다.', 'Clip EQ is a fixed 3-band (120 Hz shelf, 3.5 kHz bell, 10 kHz shelf) plus low cut. Frequency and Q are not in the project.')}</p>
            </> : <p className="cs-note">{t('클립을 선택하세요', 'Select a clip')}</p>}
          </div>}
          {sel === 'clip' && page === 'dyn' && <div className="cs-page" data-testid="cs-page-dyn">
            {clip ? <>
              <div className="cs-encs cs-encs-wide">
                {fxKnob('gateDb', 'gate_db', t('게이트', 'Gate'), t('게이트 임계값', 'Gate threshold'), { step: 1, reset: -45, unit: 'dB', stageOff: !gate.on })}
                {fxKnob('denoise', 'denoise', t('노이즈', 'Denoise'), t('노이즈 제거', 'Noise reduction'), { step: 0.05, reset: 0, pct: true })}
                {compKnob('thresholdDb', 'comp_threshold_db', t('임계값', 'Threshold'), t('컴프레서 임계값', 'Compressor threshold'), { step: 0.5, unit: 'dB' })}
                {compKnob('ratio', 'comp_ratio', t('비율', 'Ratio'), t('컴프레서 비율', 'Compressor ratio'), { step: 0.1, unit: ':1' })}
                {compKnob('attackMs', 'comp_attack_ms', t('어택', 'Attack'), t('컴프레서 어택', 'Compressor attack'), { step: 0.1, unit: 'ms', log: true })}
                {compKnob('releaseMs', 'comp_release_ms', t('릴리즈', 'Release'), t('컴프레서 릴리즈', 'Compressor release'), { step: 1, unit: 'ms', log: true })}
                {compKnob('makeupDb', 'comp_makeup_db', t('메이크업', 'Make-up'), t('컴프레서 메이크업', 'Compressor make-up'), { step: 0.5, unit: 'dB' })}
              </div>
              <p className="cs-note">{t('게이트와 노이즈 제거는 미리보기에서 들리지 않고 내보낸 파일에만 적용됩니다.', 'Gate and noise reduction are not heard in preview; they apply to the export only.')}</p>
            </> : <p className="cs-note">{t('클립을 선택하세요', 'Select a clip')}</p>}
          </div>}
          {sel === 'main' && page === 'geq' && <div className="cs-page" data-testid="cs-page-geq">
            <GeqCurve geq={m.geq}/>
            <fieldset disabled={off} className="cs-geq" data-testid="master-geq">
              <MasterGeqBank value={m.geq} onChange={(v) => masterCmd(v ? { geq_bands: v.bands, geq_bypass: !!v.bypass } : { clear: ['geq'] })}/>
            </fieldset>
          </div>}
          {sel === 'main' && page === 'loud' && <div className="cs-page" data-testid="cs-page-loud">
            <LoudnessHistory sink={sink} active={p.playing} target={target} measured={exp?.outputLufs ?? measure?.integrated_lufs ?? null}/>
            <dl className="cs-figures">
              <div><dt>{t('단기 (미리보기)', 'Short-term (preview)')}</dt><dd data-read="lufs">–</dd><dd>LUFS</dd></div>
              <div><dt>{t('원본 적분', 'Source integrated')}</dt><dd data-testid="cs-src-lufs">{measure?.integrated_lufs != null ? fmtDb(measure.integrated_lufs) : '–'}</dd><dd>LUFS</dd></div>
              <div><dt>{t('마지막 내보내기', 'Last export')}</dt><dd data-testid="cs-exp-lufs">{exp?.outputLufs != null ? fmtDb(exp.outputLufs) : '–'}</dd><dd>LUFS</dd></div>
              <div><dt>{t('목표', 'Target')}</dt><dd>{target ?? t('끔', 'Off')}</dd><dd>LUFS</dd></div>
            </dl>
          </div>}
          {page === 'status' && <div className="cs-page" data-testid="cs-page-status">
            <div className="cs-status-head">
              <span>{t('소리 품질 점검 (원본 소리, 로컬 FFmpeg)', 'Audio quality check (source audio, local FFmpeg)')}</span>
              <button type="button" className="cs-view" data-testid="cs-measure" disabled={measured.status === 'running' || !p.projectId} onClick={() => void measured.run()}>{measured.status === 'running' ? t('측정 중…', 'Measuring…') : t('다시 측정', 'Measure again')}</button>
            </div>
            {(sel === 'a2' || sel === 'a3') && <p className="cs-note">{t('품질 점검은 클립의 원본 소리만 잽니다. 음악(A2)은 포함되지 않습니다.', 'The check measures the clips\' source audio only; music (A2) is not included.')}</p>}
            {measured.status === 'failed' && <p className="cs-note" role="alert">{measured.error}</p>}
            <ul className="cs-findings" data-testid="cs-findings">
              {measured.status === 'done' && !findings.length && <li data-severity="ok"><i/>{t('문제 없음', 'No problems found')}</li>}
              {findings.map((f) => <li key={f.code} data-severity={f.severity}><i/><b>{f.code.replace(/_/g, ' ')}</b><span>{f.message}</span></li>)}
            </ul>
            {measure && <dl className="cs-figures">
              <div><dt>{t('적분 음량', 'Integrated')}</dt><dd>{measure.integrated_lufs != null ? fmtDb(measure.integrated_lufs) : '–'}</dd><dd>LUFS</dd></div>
              <div><dt>{t('트루 피크', 'True peak')}</dt><dd>{measure.true_peak_db != null ? fmtDb(measure.true_peak_db) : '–'}</dd><dd>dBTP</dd></div>
              <div><dt>{t('잡음 바닥', 'Noise floor')}</dt><dd>{measure.noise_floor_db != null ? fmtDb(measure.noise_floor_db) : '–'}</dd><dd>dBFS</dd></div>
              <div><dt>{t('말소리', 'Speech')}</dt><dd>{measure.speech_level_db != null ? fmtDb(measure.speech_level_db) : '–'}</dd><dd>dBFS</dd></div>
            </dl>}
          </div>}
        </div>
      </section>

      {/* MAIN LR: the whole programme. */}
      <article className="cs-main" data-testid="cs-strip-main" data-selected={sel === 'main' || undefined} aria-label={t('메인 출력 · 영상 전체', 'Main output · whole video')}>
        <Scribble name="MAIN LR" title={t('메인 출력', 'Main output')} scope={t('영상 전체', 'Whole video')} tone="main" selected={sel === 'main'} onSelect={() => pick('main')} testId="cs-scribble-main"/>
        <div className="cs-main-body">
          <div className="cs-main-controls">
            <div className="cs-row">
              <Key label={t('리미터 켜기', 'Limiter on')} testId="cs-main-limiter-on" on={m.limiterDb !== undefined} disabled={off}
                onPress={() => { if (m.limiterDb !== undefined) { lastCeiling.current = m.limiterDb; masterCmd({ clear: ['limiter_db'] }); } else masterCmd({ limiter_db: lastCeiling.current }); }}>LIMIT</Key>
              <Key label={t('GEQ 바이패스', 'GEQ bypass')} testId="cs-main-geq-on" on={!!m.geq && !m.geq.bypass} disabled={off || !m.geq}
                onPress={() => { if (m.geq) masterCmd({ geq_bands: m.geq.bands, geq_bypass: !m.geq.bypass }); }}>GEQ</Key>
            </div>
            <div className="cs-encs">
              <Encoder legend={t('천장', 'Ceiling')} label={t('리미터 천장', 'Limiter ceiling')} testId="cs-main-limiter" value={m.limiterDb ?? lastCeiling.current} reset={-1} unit="dB"
                spec={{ min: MASTER_RANGE.limiterDb[0], max: MASTER_RANGE.limiterDb[1], step: 0.1 }} off={m.limiterDb === undefined} disabled={off}
                onCommit={(v) => masterCmd({ limiter_db: v })}/>
              <Encoder legend={t('스테레오 폭', 'Width')} label={t('스테레오 폭', 'Stereo width')} testId="cs-main-width" value={m.widthPct ?? 100} reset={100} unit="%"
                spec={{ min: MASTER_RANGE.widthPct[0], max: MASTER_RANGE.widthPct[1], step: 1 }} disabled={off}
                onCommit={(v) => masterCmd({ width_pct: v })}/>
            </div>
            <fieldset className="cs-target" disabled={off}>
              <legend className="cs-legend">{t('음량 목표 (내보내기)', 'Loudness target (export)')}</legend>
              {[null, ...LOUDNESS_TARGETS].map((v) => <Key key={String(v)} label={v === null ? t('음량 맞춤 끔', 'Loudness off') : `${v} LUFS`} testId={`cs-main-target-${v ?? 'off'}`} on={target === v}
                onPress={() => p.run([{ op: 'set_sequence', loudness_lufs: v as LoudnessTarget | null }])}>{v === null ? 'OFF' : fmtDb(v, 0)}</Key>)}
            </fieldset>
            <div className="cs-row">
              <Key label={t('영상 전체 음소거', 'Mute the whole video')} testId="cs-main-mute" tone="mute" on={!!p.project.muted} disabled={off} onPress={() => p.run([{ op: 'set_sequence', muted: !p.project.muted }])}>MUTE</Key>
              <Key label={t('선택', 'Select')} testId="cs-main-sel" tone="sel" on={sel === 'main'} onPress={() => pick('main')}>SEL</Key>
            </div>
            <p className="cs-placard">{t('메인 페이더는 없습니다. 출력 음량은 내보낼 때 음량 목표로 정해집니다.', 'No main fader: the output level is set by the loudness target at export.')}</p>
          </div>
          <div className="cs-main-meters">
            <LadderScale/>
            <div className="cs-pair"><Ladder id="mainL" label={t('메인 왼쪽', 'Main left')} measured={exportTp}/><span className="cs-legend">L</span></div>
            <div className="cs-pair"><Ladder id="mainR" label={t('메인 오른쪽', 'Main right')} measured={exportTp}/><span className="cs-legend">R</span></div>
            <div className="cs-pair"><Ladder id="gr" gr label={t('리미터 감쇠 (미리보기)', 'Limiter reduction (preview)')}/><span className="cs-legend">GR</span></div>
          </div>
        </div>
        <dl className="cs-main-reads">
          <div><dt>{t('피크', 'Peak')}</dt><dd data-read="main">–</dd></div>
          <div><dt>LUFS S</dt><dd data-read="lufs">–</dd></div>
          <div><dt>GR</dt><dd data-read="gr">–</dd></div>
          <div title={t('마지막 내보내기 파일에서 잰 값', 'Measured on the last exported file')}><dt>{t('내보내기', 'Export')} TP</dt><dd data-testid="cs-exp-tp">{exportTp != null ? fmtDb(exportTp) : '–'}</dd></div>
          <div title={t('마지막 내보내기 파일에서 잰 값', 'Measured on the last exported file')}><dt>{t('내보내기', 'Export')} LUFS</dt><dd>{exp?.outputLufs != null ? fmtDb(exp.outputLufs) : '–'}</dd></div>
          <div title={t('원본 소리에서 잰 값', 'Measured on the source audio')}><dt>{t('원본', 'Source')} TP</dt><dd>{sourceTp != null ? fmtDb(sourceTp) : '–'}</dd></div>
        </dl>
      </article>
    </div>
  </div>;
}

/** The 32-band master GEQ drawn as the sum response it produces (RBJ peaking, 48 kHz), 20 Hz .. 20 kHz, ±15 dB. */
function GeqCurve({ geq }: { geq: unknown }) {
  const W = 640, H = 120, R = 15;
  const d = useMemo(() => {
    const pts = 160, lo = Math.log(20), hi = Math.log(20000);
    return Array.from({ length: pts }, (_, i) => {
      const hz = Math.exp(lo + ((hi - lo) * i) / (pts - 1)), db = Math.max(-R, Math.min(R, geqResponseDb(geq, hz)));
      return `${i ? 'L' : 'M'}${((i / (pts - 1)) * W).toFixed(1)} ${(H / 2 - (db / R) * (H / 2 - 4)).toFixed(1)}`;
    }).join('');
  }, [geq]);
  const x = (hz: number) => (Math.log(hz / 20) / Math.log(1000)) * W;
  return <svg className="cs-geq-curve" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="GEQ response" data-testid="cs-geq-curve">
    {[100, 1000, 10000].map((hz) => <line key={hz} className="cs-grid" x1={x(hz)} x2={x(hz)} y1={0} y2={H}/>)}
    {[-12, -6, 6, 12].map((db) => <line key={db} className="cs-grid cs-grid-faint" x1={0} x2={W} y1={H / 2 - (db / R) * (H / 2 - 4)} y2={H / 2 - (db / R) * (H / 2 - 4)}/>)}
    <line className="cs-grid" x1={0} x2={W} y1={H / 2} y2={H / 2}/>
    {GEQ_BANDS_HZ.map((hz) => <line key={hz} className="cs-band-tick" x1={x(hz)} x2={x(hz)} y1={H - 4} y2={H}/>)}
    <path className="cs-curve-fill" d={`${d}L${W} ${H / 2}L0 ${H / 2}Z`}/>
    <path className="cs-curve-line" d={d}/>
  </svg>;
}

/** Short-term loudness over the last two minutes of playback (preview estimate) with the export target; dark when stopped. */
function LoudnessHistory({ sink, active, target, measured }: { sink: MeterSink; active: boolean; target: number | null; measured: number | null }) {
  const c = useRef<HTMLCanvasElement>(null);
  const draw = () => {
    const el = c.current, ctx = el?.getContext?.('2d'); if (!el || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(el.clientWidth * dpr)), h = Math.max(1, Math.round(el.clientHeight * dpr));
    if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
    ctx.clearRect(0, 0, w, h);
    const y = (lufs: number) => h - ((Math.max(-48, Math.min(0, lufs)) + 48) / 48) * h;
    ctx.strokeStyle = tokenColor(el, '--c-line-2'); ctx.lineWidth = 1;
    for (const l of [-12, -24, -36]) { ctx.beginPath(); ctx.moveTo(0, y(l)); ctx.lineTo(w, y(l)); ctx.stroke(); }
    if (target !== null) { ctx.setLineDash([6 * dpr, 4 * dpr]); ctx.strokeStyle = tokenColor(el, '--c-accent'); ctx.beginPath(); ctx.moveTo(0, y(target)); ctx.lineTo(w, y(target)); ctx.stroke(); ctx.setLineDash([]); }
    if (measured !== null) { ctx.strokeStyle = tokenColor(el, '--c-cs-legend'); ctx.setLineDash([2 * dpr, 3 * dpr]); ctx.beginPath(); ctx.moveTo(0, y(measured)); ctx.lineTo(w, y(measured)); ctx.stroke(); ctx.setLineDash([]); }
    const hs = sink.history; if (hs.length < 2) return;
    const t1 = hs[hs.length - 1]!.t, span = 120_000;
    ctx.strokeStyle = tokenColor(el, '--c-led-ok'); ctx.lineWidth = 2 * dpr; ctx.beginPath();
    hs.forEach((p, i) => { const x = w - ((t1 - p.t) / span) * w; if (i) ctx.lineTo(x, y(p.lufs)); else ctx.moveTo(x, y(p.lufs)); });
    ctx.stroke();
  };
  useFrameLoop(draw, active, 4);
  useEffect(draw); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="cs-history"><canvas ref={c} role="img" aria-label="Loudness history" data-testid="cs-loud-history"/><span className="cs-legend">−12</span><span className="cs-legend">−24</span><span className="cs-legend">−36</span></div>;
}
