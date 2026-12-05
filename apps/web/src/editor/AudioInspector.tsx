import { MasterGeqBank } from './MasterGeqBank.tsx';
import { tr } from './theiaLocale.ts';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Save, VolumeX } from 'lucide-react';
import type { EditorClip, EditorProject } from '../../../../contracts/editor.ts';
import {
  AUDIO_FX_PRESETS, AUDIO_MAX_DB, AUDIO_MAX_FADE_MS, AUDIO_MIN_DB, AUDIO_STEP_DB, CLEAN_FX, COMP_DEFAULT, COMP_RANGE, FX_RANGE, LOUDNESS_TARGETS, MASTER_RANGE,
  activeAudio, activeFx, activeMaster, clampAudio, clampFx, type EditorAudio, type EditorAudioComp, type EditorAudioFx, type LoudnessTarget,
} from '../../../../contracts/editor-audio.ts';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import { gainLabel } from './timelineTransport.ts';
import { EqCurve, FreqAxis } from './EqCurve.tsx';
import { ReductionMeter } from './Meters.tsx';
import { Param, Teach } from './inspectKit.tsx';
import type { MonitorPatch, MonitorTap } from './monitorTap.ts';
import type { Presets } from './presets.ts';
import { Button, Field, Input, Popover, PopoverContent, PopoverTrigger, Segmented, Select, Switch, toast } from './ui/index.ts';
import './audio-inspector.css';

export type Run = (commands: EditorCommand[]) => unknown;
export type Preview = (patch: MonitorPatch) => void;
type FxCommand = Extract<EditorCommand, { op: 'set_audio_fx' }>;
const FX_FIELD = { hpf_hz: 'hpfHz', low_shelf_db: 'lowShelfDb', presence_db: 'presenceDb', air_db: 'airDb', de_ess: 'deEss', denoise: 'denoise', gate_db: 'gateDb' } as const;
const COMP_FIELD = { comp_threshold_db: 'thresholdDb', comp_ratio: 'ratio', comp_attack_ms: 'attackMs', comp_release_ms: 'releaseMs', comp_makeup_db: 'makeupDb' } as const;
type FxField = keyof typeof FX_FIELD;
type CompField = keyof typeof COMP_FIELD;
/** ONE command that makes a clip's chain exactly `fx` (absent stages are cleared). */
export function fxCommand(clipId: string, fx: EditorAudioFx | null | undefined): FxCommand {
  const f = clampFx(fx ?? {}), cmd: FxCommand = { op: 'set_audio_fx', clip_id: clipId }, clear: string[] = [];
  for (const k of Object.keys(FX_FIELD) as FxField[]) { const v = f[FX_FIELD[k]]; if (v === undefined) clear.push(k); else cmd[k] = v; }
  if (f.comp) for (const k of Object.keys(COMP_FIELD) as CompField[]) cmd[k] = f.comp[COMP_FIELD[k]];
  else cmd.comp = false;
  if (clear.length) cmd.clear = clear;
  return cmd;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const seconds = (ms: number) => (ms / 1000).toFixed(1);
/** While dragging, the volume slider sticks to 0 dB within this distance. Keys still reach ±0.5. */
const ZERO_MAGNET_DB = 0.5;

/** A numeric field in seconds that commits once: on blur, Enter or a spinner step (the native `change`). */
export function FadeField({ label, tip, testId, ms, maxMs, disabled, onCommit }: {
  label: string; tip: string; testId: string; ms: number; maxMs: number; disabled: boolean; onCommit: (ms: number) => void;
}) {
  const [text, setText] = useState(seconds(ms)), input = useRef<HTMLInputElement>(null), commit = useRef(onCommit);
  commit.current = onCommit;
  useEffect(() => { setText(seconds(ms)); }, [ms]);
  useEffect(() => {
    const el = input.current; if (!el) return;
    const done = () => {
      const v = Number(el.value), next = el.value.trim() === '' || !Number.isFinite(v) ? ms : Math.min(maxMs, Math.max(0, Math.round(v * 10) * 100));
      setText(seconds(next));
      if (next !== ms) commit.current(next);
    };
    el.addEventListener('change', done);
    return () => el.removeEventListener('change', done);
  }, [ms, maxMs]);
  return <Teach name={label} tip={tip} side="right">
    <Field label={label} hint={tr('초', 's')}>
      <Input ref={input} type="number" inputMode="decimal" min={0} max={maxMs / 1000} step={0.1} value={text} disabled={disabled} data-testid={testId}
        onChange={e => setText(e.currentTarget.value)}/>
    </Field>
  </Teach>;
}

/** Volume, mute and audio fades. `onChange` gets only the fields of one gesture. */
function Levels({ clip, off, onChange, onLive }: {
  clip: Pick<EditorClip, 'audio' | 'inMs' | 'outMs'>; off: boolean;
  onChange: (patch: Partial<Pick<EditorAudio, 'gainDb' | 'muted' | 'fadeInMs' | 'fadeOutMs'>>) => void; onLive?: (gainDb: number | null) => void;
}) {
  const sliderId = useId(), slider = useRef<HTMLInputElement>(null);
  const a = activeAudio(clip), length = Math.max(0, clip.outMs - clip.inMs);
  const gainDb = a?.gainDb ?? 0, muted = !!a?.muted, fadeInMs = a?.fadeInMs ?? 0, fadeOutMs = a?.fadeOutMs ?? 0;
  const [live, setLive] = useState<number | null>(null), pointer = useRef(false);
  const shown = live ?? gainDb;
  const latest = useRef({ onChange, gainDb, onLive });
  latest.current = { onChange, gainDb, onLive };
  // The native `change` fires once when a drag is released (and per key step): that is the commit.
  useEffect(() => {
    const el = slider.current; if (!el) return;
    const done = () => {
      let v = Number(el.value);
      if (pointer.current && Math.abs(v) <= ZERO_MAGNET_DB) v = 0;
      pointer.current = false;
      setLive(null); latest.current.onLive?.(null);
      if (v !== latest.current.gainDb) latest.current.onChange({ gainDb: v });
    };
    el.addEventListener('change', done);
    return () => el.removeEventListener('change', done);
  }, []);
  const maxFade = Math.min(AUDIO_MAX_FADE_MS, length);
  return <div className="ed-strip-stage">
    <div className="ed-strip-head">
      <span>{tr('볼륨', 'Volume')}</span>
      <output className="ed-audio-value" htmlFor={sliderId} data-testid="audio-gain-value">{gainLabel(shown, 1)}</output>
      <Teach name={tr('음소거', 'Mute')} tip={tr('이 클립의 소리를 완전히 꺼서 현장음이 필요 없는 B롤 컷에 씁니다.', 'Silences this clip, for B-roll without live sound.')} side="right">
        <Button variant="ghost" size="icon" aria-label={tr('음소거', 'Mute')} aria-pressed={muted} data-testid="audio-mute" disabled={off} onClick={() => onChange({ muted: !muted })}><VolumeX /></Button>
      </Teach>
    </div>
    <Teach name={tr('볼륨', 'Volume')} tip={tr('클립 전체 음량을 올리거나 내려 문장마다 다른 크기를 먼저 맞춥니다.', 'Raises or lowers the whole clip to even out levels.')} side="right">
      <input id={sliderId} ref={slider} type="range" className="ed-range" aria-label={tr('볼륨', 'Volume')} data-testid="audio-gain" min={AUDIO_MIN_DB} max={AUDIO_MAX_DB} step={AUDIO_STEP_DB}
        value={shown} disabled={off} aria-valuetext={gainLabel(shown, 1)}
        onPointerDown={() => { pointer.current = true; }}
        onKeyDown={() => { pointer.current = false; }}
        onChange={e => { const v = Number(e.currentTarget.value), next = pointer.current && Math.abs(v) <= ZERO_MAGNET_DB ? 0 : v; setLive(next); onLive?.(next); }}
        onDoubleClick={() => { pointer.current = false; setLive(null); onLive?.(null); if (gainDb !== 0) onChange({ gainDb: 0 }); }}/>
    </Teach>
    <div className="ed-fader-scale" aria-hidden="true"><span>{AUDIO_MIN_DB}</span><span>0 dB</span><span>+{AUDIO_MAX_DB}</span></div>
    <div className="ed-audio-fades">
      <FadeField label={tr('페이드 인', 'Fade in')} tip={tr('클립 시작에서 소리를 서서히 키워 컷에서 나는 딱 소리를 막습니다.', 'Ramps sound up at the start to avoid a click.')} testId="audio-fade-in" ms={fadeInMs} maxMs={maxFade} disabled={off}
        onCommit={ms => onChange({ fadeInMs: ms, fadeOutMs: Math.min(fadeOutMs, length - ms) })}/>
      <FadeField label={tr('페이드 아웃', 'Fade out')} tip={tr('클립 끝에서 소리를 서서히 줄여 갑자기 끊기는 느낌을 없앱니다.', 'Ramps sound down at the end so it never cuts off.')} testId="audio-fade-out" ms={fadeOutMs} maxMs={Math.max(0, Math.min(maxFade, length - fadeInMs))} disabled={off}
        onCommit={ms => onChange({ fadeOutMs: ms })}/>
    </div>
  </div>;
}

/** The old 볼륨/음소거/페이드 panel with the whole-value `onChange` (kept for callers that have not moved to
 * ClipInspector). It passes `fx` and `clean` through untouched. */
export function AudioInspector({ clip, hasAudio, onChange, disabled = false }: {
  clip: Pick<EditorClip, 'audio' | 'inMs' | 'outMs'>; hasAudio: boolean; onChange: (audio: EditorAudio) => void; disabled?: boolean;
}) {
  const a = activeAudio(clip), off = disabled || !hasAudio;
  return <section className="ed-audio" aria-label={tr('오디오', 'Audio')} data-testid="audio-inspector" data-disabled={off || undefined}>
    {!hasAudio && <span className="ed-audio-note" data-testid="audio-none">{tr('없음', 'None')}</span>}
    <Levels clip={clip} off={off} onChange={(patch) => onChange(clampAudio({ ...(a ?? {}), ...patch }, clip.outMs - clip.inMs))}/>
  </section>;
}

/** Disclosure for controls most edits never need. It opens by itself while one of them is `active` (set away from its
 * default); the owner's own click wins after that. The body stays mounted (hidden), so values and tests keep their nodes. */
export function More({ label, tip, testId, active, children }: { label: string; tip: string; testId: string; active: boolean; children: ReactNode }) {
  const [picked, setPicked] = useState<boolean | null>(null), body = useId(), open = picked ?? active;
  return <>
    <Teach name={label} tip={tip} side="right">
      <Button variant="ghost" size="sm" className="-ml-1 justify-start gap-1 self-start px-1 font-normal text-fg-2" aria-expanded={open} aria-controls={body} data-testid={testId} data-active={active || undefined} onClick={() => setPicked(!open)}>
        <ChevronRight className={open ? 'rotate-90 transition-transform' : 'transition-transform'}/>{label}{active && !open ? <span className="size-1 rounded-full bg-fg-2" aria-hidden="true"/> : null}
      </Button>
    </Teach>
    <div id={body} hidden={!open} className={open ? 'flex min-w-0 flex-col gap-1' : undefined}>{children}</div>
  </>;
}

interface StageProps { name: string; id: string; on: boolean; disabled: boolean; exportOnly?: boolean; /** Rarely needed stage: its controls fold away while it is off. */ advanced?: boolean; onToggle: (on: boolean) => void; children: ReactNode }
function Stage({ name, id, on, disabled, exportOnly, advanced, onToggle, children }: StageProps) {
  const [picked, setPicked] = useState<boolean | null>(null), body = useId(), open = !advanced || (picked ?? on);
  return <div className="ed-strip-stage" data-on={on} data-testid={`stage-${id}`} data-open={open}>
    <div className="ed-strip-head">
      <Teach name={tr(`${name} 켜기`, `${name} on`)} tip={tr(`${name} 단계만 끄고 켜서 이 단계가 만든 차이를 듣습니다.`, `Toggle ${name} alone to hear what it changes.`)} side="right">
        <span className="inline-flex"><Switch aria-label={tr(`${name} 켜기`, `${name} on`)} data-testid={`fx-${id}-on`} checked={on} disabled={disabled} onCheckedChange={(v) => { if (v) setPicked(null); onToggle(v); }}/></span>
      </Teach>
      <span>{name}</span>
      {exportOnly ? <Teach tip={tr('이 단계는 미리보기에서 들리지 않고 내보낸 파일에만 적용됩니다.', 'Not heard in preview; applied only to the export.')} side="right"><span className="ed-strip-note">{tr('내보내기', 'Export')}</span></Teach> : null}
      {advanced ? <Teach name={tr(`${name} 세부`, `${name} details`)} tip={tr('이 단계의 세부 값을 펼치거나 접습니다.', 'Shows or hides this stage\'s controls.')} side="right">
        <Button variant="ghost" size="icon" className="ml-auto" aria-label={tr(`${name} 세부`, `${name} details`)} aria-expanded={open} aria-controls={body} data-testid={`stage-${id}-more`} onClick={() => setPicked(!open)}><ChevronRight className={open ? 'rotate-90 transition-transform' : 'transition-transform'}/></Button>
      </Teach> : null}
    </div>
    {advanced ? <div id={body} hidden={!open} className={open ? 'flex min-w-0 flex-col gap-1' : undefined}>{children}</div> : children}
  </div>;
}

const DEFAULT_ON: Required<Pick<EditorAudioFx, 'gateDb' | 'hpfHz' | 'denoise' | 'deEss'>> = { gateDb: -45, hpfHz: 80, denoise: 0.3, deEss: 0.4 };
const PRESET_CUSTOM_TIP = '자주 쓰는 체인을 한 번에 불러오며 직접 만진 값은 사용자 설정으로 남습니다.';

/** Per-clip channel strip in signal order: gate, high-pass, denoise, de-esser, EQ, compressor, then volume and fades.
 * Every edit is one command batch per gesture; a drag previews through `preview` first. */
export function AudioStrip({ clip, hasAudio, run, preview, tap, presets, disabled = false }: {
  clip: EditorClip; hasAudio: boolean; run: Run; preview: Preview; tap: Pick<MonitorTap, 'reduction'>; presets?: Presets; disabled?: boolean;
}) {
  const a = activeAudio(clip), fx: EditorAudioFx = a?.fx ?? {}, off = disabled || !hasAudio;
  // What a stage had before it was switched off, so switching it on again restores it.
  const memory = useRef<EditorAudioFx>({});
  const [ab, setAb] = useState(false), [name, setName] = useState(''), [saving, setSaving] = useState(false);
  useEffect(() => () => preview(null), [clip.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { memory.current = {}; setAb(false); }, [clip.id]);
  const send = (cmd: Omit<FxCommand, 'op' | 'clip_id'>) => { run([{ op: 'set_audio_fx', clip_id: clip.id, ...cmd }]); if (!ab) preview(null); };
  const liveFx = (next: EditorAudioFx | null) => { if (!ab) preview(next ? { audio: { ...(a ?? {}), fx: clampFx(next) } } : null); };
  const num = (key: 'gateDb' | 'hpfHz' | 'denoise' | 'deEss' | 'lowShelfDb' | 'presenceDb' | 'airDb', field: FxField, label: string, tip: string, o: { step: number; reset: number; unit?: string; log?: boolean; shown?: number }) =>
    <Param label={label} tip={tip} testId={`fx-${field.replace(/_/g, '-')}`} value={fx[key] ?? o.shown ?? 0} min={FX_RANGE[key][0]} max={FX_RANGE[key][1]} step={o.step} reset={o.reset} unit={o.unit} log={o.log} disabled={off}
      onLive={(v) => liveFx(v === null ? null : { ...fx, [key]: v })} onCommit={(v) => send({ [field]: v })}/>;
  const toggle = (key: 'gateDb' | 'hpfHz' | 'denoise' | 'deEss', field: FxField) => (on: boolean) => {
    if (on) send({ [field]: memory.current[key] ?? DEFAULT_ON[key] });
    else { memory.current[key] = fx[key]; send({ clear: [field] }); }
  };
  const eqOn = !!(fx.lowShelfDb || fx.presenceDb || fx.airDb), eqMem = memory.current.lowShelfDb || memory.current.presenceDb || memory.current.airDb;
  const comp = fx.comp ?? memory.current.comp ?? COMP_DEFAULT;
  const compParam = (key: keyof EditorAudioComp, field: CompField, label: string, tip: string, o: { step: number; unit?: string; log?: boolean }) =>
    <Param label={label} tip={tip} testId={`fx-${field.replace(/_/g, '-')}`} value={comp[key]} min={COMP_RANGE[key][0]} max={COMP_RANGE[key][1]} step={o.step} reset={COMP_DEFAULT[key]} unit={o.unit} log={o.log} disabled={off}
      onLive={(v) => liveFx(v === null ? null : { ...fx, comp: { ...comp, [key]: v } })} onCommit={(v) => send({ [field]: v })}/>;

  const saved = (presets?.ready ? presets.presets : []).filter((p) => !p.builtin && p.kind === 'audio-fx');
  const options = [...AUDIO_FX_PRESETS.map((p) => ({ value: `b:${p.id}`, label: p.title })), ...saved.map((p) => ({ value: `u:${p.id}`, label: p.name }))];
  const now = activeFx(fx) ?? {};
  const current = AUDIO_FX_PRESETS.find((p) => same(activeFx(p.fx) ?? {}, now)) ?? null, currentSaved = current ? null : saved.find((p) => same(activeFx(clampFx(p.value)) ?? {}, now)) ?? null;
  const pick = (v: string) => {
    if (v.startsWith('b:')) run([{ op: 'set_audio_fx', clip_id: clip.id, preset: v.slice(2) }]);
    else { const p = saved.find((x) => `u:${x.id}` === v); if (p) run([fxCommand(clip.id, clampFx(p.value))]); }
  };
  const save = async () => {
    if (!presets || !name.trim()) return;
    try { await presets.save(name, now as Record<string, unknown>); toast(tr('프리셋을 저장했습니다', 'Preset saved')); setName(''); setSaving(false); }
    catch (e) { toast.error(e instanceof Error ? e.message : tr('저장하지 못했습니다', 'Could not save')); }
  };
  const legacy = a?.clean;
  return <div className="ed-strip ed-audio-desk" data-presence-clip={clip.id} data-testid="audio-inspector" data-disabled={off || undefined}>
    {!hasAudio && <span className="ed-audio-note" data-testid="audio-none">{tr('없음', 'None')}</span>}
    <header className="ed-audio-bus" title={tr('선택한 클립의 음량과 효과를 조절합니다.', 'Adjusts the selected clip\'s level and effects.')}><b>A1</b><span>{tr('클립 채널', 'Clip channel')}</span><output>{seconds(clip.outMs-clip.inMs)} s</output></header>
    <Levels clip={clip} off={off}
      onLive={(g) => { if (!ab) preview(g === null ? null : { audio: clampAudio({ ...(a ?? {}), gainDb: g }, clip.outMs - clip.inMs) }); }}
      onChange={(p) => run([{ op: 'set_audio', clip_id: clip.id, ...(p.gainDb !== undefined ? { gain_db: p.gainDb } : {}), ...(p.muted !== undefined ? { muted: p.muted } : {}), ...(p.fadeInMs !== undefined ? { fade_in_ms: p.fadeInMs } : {}), ...(p.fadeOutMs !== undefined ? { fade_out_ms: p.fadeOutMs } : {}) }])}/>
    <div className="ed-strip-top">
      <Teach name={tr('프리셋', 'Preset')} tip={current?.tip ?? tr(PRESET_CUSTOM_TIP, 'Loads a common chain; your own edits stay as Custom.')} side="right">
        <span className="flex min-w-0 flex-1"><Select aria-label={tr('오디오 프리셋', 'Audio preset')} data-testid="fx-preset" className="min-w-0 flex-1" placeholder={tr('사용자 설정', 'Custom')} disabled={off}
          value={current ? `b:${current.id}` : currentSaved ? `u:${currentSaved.id}` : undefined} options={options} onValueChange={pick}/></span>
      </Teach>
      {presets?.ready ? <Popover open={saving} onOpenChange={setSaving}>
        <Teach name={tr('프리셋으로 저장', 'Save as preset')} tip={tr('지금 체인에 이름을 붙여 저장해 다른 클립과 프로젝트에서 다시 씁니다.', 'Names this chain to reuse in other clips and projects.')} side="right">
          <PopoverTrigger asChild><Button variant="ghost" size="icon" aria-label={tr('프리셋으로 저장', 'Save as preset')} data-testid="fx-preset-save" disabled={off}><Save/></Button></PopoverTrigger>
        </Teach>
        <PopoverContent align="end" className="flex w-56 items-center gap-2 p-2">
          <Input aria-label={tr('프리셋 이름', 'Preset name')} placeholder={tr('이름', 'Name')} maxLength={40} value={name} data-testid="fx-preset-name" onChange={(e) => setName(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}/>
          <Button variant="primary" disabled={!name.trim()} data-testid="fx-preset-save-ok" onClick={() => void save()}>{tr('저장', 'Save')}</Button>
        </PopoverContent>
      </Popover> : null}
      <Teach name={tr('A/B 비교', 'A/B compare')} tip={tr('효과를 잠시 끄고 원음과 번갈아 들어 과하게 만졌는지 확인합니다.', 'Bypasses effects to compare against the dry sound.')} side="right">
        <Button variant="ghost" className="px-1.5" aria-label={tr('A/B 비교', 'A/B compare')} aria-pressed={ab} data-testid="fx-ab" disabled={off} onClick={() => { preview(ab ? null : { bypassFx: true }); setAb(!ab); }}>A/B</Button>
      </Teach>
    </div>
    {legacy ? <Teach name={tr('채널 스트립으로', 'To channel strip')} tip={tr('예전 음성 다듬기 설정을 같은 값의 채널 스트립으로 옮겨 직접 조절합니다.', 'Moves legacy voice cleanup into an editable channel strip.')} side="right">
      <Button data-testid="fx-from-clean" disabled={off} onClick={() => run([fxCommand(clip.id, { ...CLEAN_FX[legacy], ...fx }), { op: 'set_audio', clip_id: clip.id, clean: 'off' }])}>{tr('채널 스트립으로', 'To channel strip')}</Button>
    </Teach> : null}
    <Stage name={tr('게이트', 'Gate')} id="gate" on={fx.gateDb !== undefined} disabled={off} exportOnly advanced onToggle={toggle('gateDb', 'gate_db')}>
      {num('gateDb', 'gate_db', tr('임계값', 'Threshold'), tr('이 레벨보다 작은 소리를 줄여 말 사이의 숨소리와 배경 잡음을 가립니다.', 'Lowers sound below this level to hide breaths and noise.'), { step: 1, reset: DEFAULT_ON.gateDb, unit: 'dB', shown: memory.current.gateDb ?? DEFAULT_ON.gateDb })}
    </Stage>
    <Stage name={tr('하이패스', 'High-pass')} id="hpf" on={fx.hpfHz !== undefined} disabled={off} onToggle={toggle('hpfHz', 'hpf_hz')}>
      {num('hpfHz', 'hpf_hz', tr('컷오프', 'Cutoff'), tr('이 주파수 아래를 잘라 바람과 차량의 웅웅거림을 걷어 내고 목소리를 맑게 합니다.', 'Cuts below this frequency to remove wind and rumble.'), { step: 1, reset: DEFAULT_ON.hpfHz, unit: 'Hz', log: true, shown: memory.current.hpfHz ?? DEFAULT_ON.hpfHz })}
    </Stage>
    <Stage name={tr('노이즈 제거', 'Noise reduction')} id="denoise" on={!!fx.denoise} disabled={off} exportOnly advanced onToggle={toggle('denoise', 'denoise')}>
      {num('denoise', 'denoise', tr('강도', 'Amount'), tr('일정하게 깔린 배경 잡음을 줄이며 과하면 물속 같은 소리가 나니 조금만 씁니다.', 'Reduces steady background noise; too much sounds watery.'), { step: 0.05, reset: 0 })}
    </Stage>
    <Stage name={tr('디에서', 'De-esser')} id="deess" on={!!fx.deEss} disabled={off} advanced onToggle={toggle('deEss', 'de_ess')}>
      {num('deEss', 'de_ess', tr('강도', 'Amount'), tr('쉭쉭거리는 치찰음을 눌러 날카로운 ㅅ·ㅊ 소리가 귀에 거슬릴 때 씁니다.', 'Tames harsh sibilance on S and SH sounds.'), { step: 0.05, reset: 0 })}
    </Stage>
    <Stage name="EQ" id="eq" on={eqOn} disabled={off || (!eqOn && !eqMem)} onToggle={(on) => {
      if (on) send({ low_shelf_db: memory.current.lowShelfDb ?? 0, presence_db: memory.current.presenceDb ?? 0, air_db: memory.current.airDb ?? 0 });
      else { Object.assign(memory.current, { lowShelfDb: fx.lowShelfDb, presenceDb: fx.presenceDb, airDb: fx.airDb }); send({ clear: ['low_shelf_db', 'presence_db', 'air_db'] }); }
    }}>
      <Teach name={tr('응답 곡선', 'Response curve')} tip={tr('지금 필터와 EQ가 주파수마다 소리를 얼마나 올리고 깎는지 보여 줍니다.', 'Shows how the filters and EQ boost or cut each frequency.')} side="right">
        <div className="ed-eq-box"><EqCurve fx={fx}/><FreqAxis/></div>
      </Teach>
      {num('lowShelfDb', 'low_shelf_db', tr('저음', 'Low'), tr('120 Hz 아래 저음을 올리거나 내려 목소리의 두께와 웅웅거림을 조절합니다.', 'Boosts or cuts below 120 Hz for body or less boom.'), { step: 0.5, reset: 0, unit: 'dB' })}
      {num('presenceDb', 'presence_db', tr('프레즌스', 'Presence'), tr('3.5 kHz 부근을 올려 먹먹한 목소리를 또렷하게 앞으로 당깁니다.', 'Lifts around 3.5 kHz to bring a muffled voice forward.'), { step: 0.5, reset: 0, unit: 'dB' })}
      {num('airDb', 'air_db', tr('에어', 'Air'), tr('10 kHz 위 고음을 살려 소리에 공기감과 선명함을 더합니다.', 'Lifts above 10 kHz for air and clarity.'), { step: 0.5, reset: 0, unit: 'dB' })}
    </Stage>
    <Stage name={tr('컴프레서', 'Compressor')} id="comp" on={!!fx.comp} disabled={off} onToggle={(on) => {
      if (on) { const m = memory.current.comp; send(m ? { comp_threshold_db: m.thresholdDb, comp_ratio: m.ratio, comp_attack_ms: m.attackMs, comp_release_ms: m.releaseMs, comp_makeup_db: m.makeupDb } : { comp: true }); }
      else { memory.current.comp = fx.comp; send({ comp: false }); }
    }}>
      {compParam('thresholdDb', 'comp_threshold_db', tr('임계값', 'Threshold'), tr('이 레벨을 넘는 소리부터 누르며 리덕션이 3~6 dB가 되도록 맞춥니다.', 'Compresses above this level; aim for 3–6 dB reduction.'), { step: 0.5, unit: 'dB' })}
      {compParam('ratio', 'comp_ratio', tr('비율', 'Ratio'), tr('임계값을 넘은 소리를 얼마나 세게 누를지 정하며 대사는 3:1에서 시작합니다.', 'How hard to compress; start at 3:1 for speech.'), { step: 0.1, unit: ':1' })}
      <More label={tr('타이밍 · 메이크업', 'Timing · make-up')} tip={tr('어택과 릴리즈, 메이크업처럼 가끔 만지는 값을 펼칩니다.', 'Shows attack, release and make-up.')} testId="fx-comp-more"
        active={!!fx.comp && (fx.comp.attackMs !== COMP_DEFAULT.attackMs || fx.comp.releaseMs !== COMP_DEFAULT.releaseMs || fx.comp.makeupDb !== COMP_DEFAULT.makeupDb)}>
        {compParam('attackMs', 'comp_attack_ms', tr('어택', 'Attack'), tr('누르기 시작하는 속도이며 빠르면 답답해지고 느리면 말의 첫소리가 살아납니다.', 'How fast it clamps; slower keeps the start of words.'), { step: 0.1, unit: 'ms', log: true })}
        {compParam('releaseMs', 'comp_release_ms', tr('릴리즈', 'Release'), tr('누르던 것을 푸는 속도이며 음량이 숨 쉬듯 출렁이면 더 길게 둡니다.', 'How fast it lets go; lengthen it if the level pumps.'), { step: 1, unit: 'ms', log: true })}
        {compParam('makeupDb', 'comp_makeup_db', tr('메이크업', 'Make-up'), tr('눌러서 작아진 음량을 다시 올려 끄고 켠 소리가 같은 크기가 되게 맞춥니다.', 'Restores level lost to compression so A/B matches.'), { step: 0.5, unit: 'dB' })}
      </More>
      <ReductionMeter tap={tap}/>
    </Stage>

  </div>;
}

type Target = 'off' | `${LoudnessTarget}`;
const TARGETS: { value: Target; label: string }[] = [{ value: 'off', label: '끔' }, ...LOUDNESS_TARGETS.map((t) => ({ value: `${t}` as Target, label: `−${-t}` }))];
/** Master bus: stereo width, limiter ceiling and the export loudness target. */
export function MasterStrip({ project, run, disabled = false }: { project: EditorProject; run: Run; disabled?: boolean }) {
  const m = activeMaster(project) ?? {}, last = useRef(-1);
  const target: Target = project.loudness ? `${project.loudness.targetLufs}` : 'off';
  return <div className="ed-strip" data-testid="master-inspector"><header className="ed-audio-bus" title={tr('프로젝트 전체의 출력 설정입니다.', 'Output settings for the whole project.')}><b>OUT</b><span>{tr('마스터 출력', 'Master output')}</span></header>
    <div className="ed-strip-stage">
      <Param label={tr('스테레오 폭', 'Stereo width')} tip={tr('좌우 폭을 넓히거나 모노로 좁히며 대사 위주 영상은 100 그대로 둡니다.', 'Widens or narrows to mono; keep 100 for dialogue.')} testId="master-width" value={m.widthPct ?? 100} min={MASTER_RANGE.widthPct[0]} max={MASTER_RANGE.widthPct[1]} step={1} reset={100} unit="%" disabled={disabled}
        onCommit={(v) => run([{ op: 'set_master', width_pct: v }])}/>
    </div>
    <fieldset disabled={disabled} className="m-0 min-w-0 border-0 p-0" data-testid="master-geq">
      <MasterGeqBank value={m.geq} onChange={(v) => run([v ? { op: 'set_master', geq_bands: v.bands, geq_bypass: !!v.bypass } : { op: 'set_master', clear: ['geq'] }])}/>
    </fieldset>
    <div className="ed-strip-stage" data-on={m.limiterDb !== undefined}>
      <div className="ed-strip-head">
        <Teach name={tr('리미터 켜기', 'Limiter on')} tip={tr('리미터 단계만 끄고 켜서 이 단계가 만든 차이를 듣습니다.', 'Toggle the limiter alone to hear what it changes.')} side="right">
          <span className="inline-flex"><Switch aria-label={tr('리미터 켜기', 'Limiter on')} data-testid="master-limiter-on" checked={m.limiterDb !== undefined} disabled={disabled}
            onCheckedChange={(on) => { if (on) run([{ op: 'set_master', limiter_db: last.current }]); else { last.current = m.limiterDb ?? -1; run([{ op: 'set_master', clear: ['limiter_db'] }]); } }}/></span>
        </Teach>
        <span>{tr('리미터', 'Limiter')}</span>
      </div>
      <Param label={tr('천장', 'Ceiling')} tip={tr('이 천장을 넘는 피크를 막으며 보통 −1 dB에 두고 맨 마지막에 겁니다.', 'Stops peaks above this; usually −1 dB, last in chain.')} testId="master-limiter" value={m.limiterDb ?? last.current} min={MASTER_RANGE.limiterDb[0]} max={MASTER_RANGE.limiterDb[1]} step={0.1} reset={-1} unit="dB" disabled={disabled}
        onCommit={(v) => run([{ op: 'set_master', limiter_db: v }])}/>
    </div>
    <div className="ed-strip-stage">
      <div className="ed-strip-head">
        <span>{tr('음량 목표', 'Loudness target')}</span>
        <span className="ed-strip-note">LUFS</span>
        <Teach name={tr('음량 목표', 'Loudness target')} tip={tr('내보낼 때 전체 음량을 목표에 맞추며 −14는 유튜브에서 널리 쓰는 기준입니다.', 'Normalises loudness on export; −14 is common for YouTube.')} side="right">
          <Segmented<Target> aria-label={tr('음량 목표', 'Loudness target')} data-testid="master-loudness" className="ml-auto" value={target} disabled={disabled} options={TARGETS.map((o) => (o.value === 'off' ? { ...o, label: tr(o.label, 'Off') } : o))}
            onValueChange={(v) => run([{ op: 'set_sequence', loudness_lufs: v === 'off' ? null : (Number(v) as LoudnessTarget) }])}/>
        </Teach>
      </div>
    </div>
  </div>;
}
