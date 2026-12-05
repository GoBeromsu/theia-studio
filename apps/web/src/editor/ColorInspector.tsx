import { useEffect, useId, useRef, useState } from 'react';
import type { EditorAsset, EditorClip } from '../../../../contracts/editor.ts';
import { activeAudio, AUDIO_MAX_FADE_MS } from '../../../../contracts/editor-audio.ts';
import type { EditorCommand } from '../../../../contracts/editor-commands.ts';
import { GRADE_KEYS, GRADE_RANGE, LOOKS, VIDEO_FADE_MAX_MS, activeGrade, clampGrade, gradeSvg, validLook, validVideoFade, type EditorGrade, type GradeKey } from '../../../../contracts/editor-grade.ts';
import { FadeField, More, type Preview, type Run } from './AudioInspector.tsx';
import { Param, Teach, useFrameLoop, useStored } from './inspectKit.tsx';
import type { MonitorTap } from './monitorTap.ts';
import { Scopes } from './Scopes.tsx';
import { Button, Input, Switch } from './ui/index.ts';
import { tr, useTheiaLocale } from './theiaLocale.ts';
import { presetGrade, useGradePresets } from './gradePresets.ts';

const GRADE_UI: Record<GradeKey, { label: string; en: string; tip: string; tipEn: string; step: number; unit?: string; unitEn?: string }> = {
  exposure: { label: '노출', en: 'Exposure', tip: '전체 밝기를 스톱 단위로 올리거나 내리며 보정할 때 가장 먼저 맞춥니다.', tipEn: 'Raises or lowers overall brightness in stops; set this first.', step: 0.05, unit: '스톱', unitEn: 'stops' },
  contrast: { label: '대비', en: 'Contrast', tip: '밝고 어두운 차이를 키워 입체감을 주며 화면이 밋밋할 때 올립니다.', tipEn: 'Widens the gap between lights and darks when the picture looks flat.', step: 1 },
  saturation: { label: '채도', en: 'Saturation', tip: '모든 색의 진하기를 바꾸며 피부가 붉게 뜨면 조금 내립니다.', tipEn: 'Changes the intensity of all colours; lower it if skin turns red.', step: 1 },
  temperature: { label: '색온도', en: 'Temperature', tip: '화면을 따뜻하게 또는 차갑게 옮겨 누렇거나 푸른 쏠림을 바로잡습니다.', tipEn: 'Shifts warmer or cooler to correct a yellow or blue cast (white balance).', step: 1 },
  tint: { label: '틴트', en: 'Tint', tip: '초록과 자홍 사이를 옮겨 형광등 아래에서 생긴 색 쏠림을 잡습니다.', tipEn: 'Shifts between green and magenta to fix fluorescent-light casts.', step: 1 },
  lift: { label: '리프트', en: 'Lift', tip: '가장 어두운 검정을 띄워 필름처럼 바랜 느낌을 줄 때 씁니다.', tipEn: 'Raises the deepest blacks for a faded, filmic look.', step: 1 },
};
/** Corrections most clips never need: folded away until one of them is set. */
const FINE_KEYS: readonly GradeKey[] = ['tint', 'lift'];
export const NO_LOOK_TIP = '룩을 벗기고 직접 만진 보정값만 남깁니다.';
/** Every command that makes a clip's colour exactly this grade + look. */
export function gradeCommands(clipId: string, grade: EditorGrade | null | undefined, look: string | null | undefined): EditorCommand[] {
  const g = clampGrade(grade);
  return [
    { op: 'set_grade', clip_id: clipId, ...Object.fromEntries(GRADE_KEYS.map((k) => [k, g[k] ?? 0])) } as EditorCommand,
    { op: 'set_look', clip_id: clipId, look: validLook(look) ? look : 'none' },
  ];
}

/** The contract's SVG filter (`gradeSvg`) as React elements; the same primitives the monitor preview uses. */
function GradeFilter({ id, grade, look }: { id: string; grade: EditorGrade | null; look: string | null }) {
  const s = gradeSvg({ grade: grade ?? undefined, look: look ?? undefined });
  if (!s) return null;
  return <filter id={id} colorInterpolationFilters="sRGB">
    {s.gain ? <feComponentTransfer><feFuncR type="linear" slope={s.gain[0]} intercept={0}/><feFuncG type="linear" slope={s.gain[1]} intercept={0}/><feFuncB type="linear" slope={s.gain[2]} intercept={0}/></feComponentTransfer> : null}
    {s.matrix ? <feColorMatrix type="matrix" values={s.matrix}/> : null}
    {s.curve ? <feComponentTransfer>
      <feFuncR type="gamma" amplitude={s.curve[0]!.amplitude} exponent={s.curve[0]!.exponent} offset={s.curve[0]!.offset}/>
      <feFuncG type="gamma" amplitude={s.curve[1]!.amplitude} exponent={s.curve[1]!.exponent} offset={s.curve[1]!.offset}/>
      <feFuncB type="gamma" amplitude={s.curve[2]!.amplitude} exponent={s.curve[2]!.exponent} offset={s.curve[2]!.offset}/>
    </feComponentTransfer> : null}
  </filter>;
}
const THUMB_W = 96, THUMB_FPS = 4;
/** 없음 + the eight looks, each a thumbnail of the current monitor frame (the poster until a frame is readable)
 * drawn through the look's filter with the clip's own grade added, exactly like the picture will look. */
function LooksGrid({ grade, look, poster, tap, disabled, onPick }: {
  grade: EditorGrade | null; look: string | null; poster?: string; tap: Pick<MonitorTap, 'frame'>; disabled: boolean; onPick: (look: string) => void;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, ''), canvases = useRef<(HTMLCanvasElement | null)[]>([]), drawn = useRef(''), image = useRef<HTMLImageElement | null>(null);
  useEffect(() => {
    if (!poster || typeof Image === 'undefined') { image.current = null; return; }
    const img = new Image(); img.onload = () => { image.current = img; drawn.current = ''; }; img.src = poster;
  }, [poster]);
  useFrameLoop(() => {
    const el = tap.frame(), video = el instanceof HTMLVideoElement ? el : null;
    const live = video ? video.readyState >= 2 && video.videoWidth > 0 : !!el && el.width > 0;
    const src: CanvasImageSource | null = live ? el : image.current, w = video && live ? video.videoWidth : live && el ? el.width : image.current?.naturalWidth ?? 0, h = video && live ? video.videoHeight : live && el ? el.height : image.current?.naturalHeight ?? 0;
    const key = !src ? 'none' : video && live ? `${video.currentSrc}|${video.currentTime}` : live ? `c${performance.now()}` : `p${poster}`;
    if (key === drawn.current) return;
    drawn.current = key;
    for (const c of canvases.current) {
      const ctx = c?.getContext?.('2d');
      if (!c || !ctx) continue;
      const ch = w && h ? Math.round((THUMB_W * h) / w) : Math.round((THUMB_W * 9) / 16);
      if (c.width !== THUMB_W || c.height !== ch) { c.width = THUMB_W; c.height = ch; }
      ctx.clearRect(0, 0, c.width, c.height);
      if (src && w && h) try { ctx.drawImage(src, 0, 0, c.width, c.height); } catch { /* frame not ready */ }
    }
  }, true, THUMB_FPS);
  const items = [{ id: 'none', title: tr('없음', 'None'), tip: tr(NO_LOOK_TIP, 'Removes the look and keeps only your own adjustments.') }, ...LOOKS];
  return <div className="ed-looks" role="radiogroup" aria-label={tr('룩', 'Looks')} data-testid="looks">
    <svg className="ed-looks-defs" aria-hidden="true" focusable="false">
      <defs>{items.map((l) => <GradeFilter key={l.id} id={`${uid}-${l.id}`} grade={grade} look={l.id === 'none' ? null : l.id}/>)}</defs>
    </svg>
    {items.map((l, i) => {
      const on = (look ?? 'none') === l.id, filtered = !!gradeSvg({ grade: grade ?? undefined, look: l.id === 'none' ? undefined : l.id });
      return <Teach key={l.id} name={l.title} tip={l.tip} side="top">
        <button type="button" data-ui="look" role="radio" aria-checked={on} aria-label={l.title} className="ed-look" disabled={disabled} data-testid={`look-${l.id}`} onClick={() => { if (!on) onPick(l.id); }}>
          <span className="ed-look-in">
            <canvas ref={(e) => { canvases.current[i] = e; }} style={filtered ? { filter: `url(#${uid}-${l.id})` } : undefined}/>
            <span>{l.title}</span>
          </span>
        </button>
      </Teach>;
    })}
  </div>;
}

const VIDEO_IN_TIP = '클립을 검은 화면에서 서서히 밝혀 영상이나 장면의 시작에 씁니다.';
const VIDEO_OUT_TIP = '클립을 검은 화면으로 서서히 어둡게 해 영상이나 장면을 맺을 때 씁니다.';
/** Per-clip colour: six grade sliders, looks, scopes and fades. One command batch per gesture. */
export function ColorInspector({ clip, asset, run, preview, tap, disabled = false }: {
  clip: EditorClip; asset?: Pick<EditorAsset, 'posterUrl' | 'hasAudio'>; run: Run; preview: Preview; tap: Pick<MonitorTap, 'frame'>; disabled?: boolean;
}) {
  const grade = activeGrade(clip.grade), look = validLook(clip.look) ? clip.look : null, length = Math.max(0, clip.outMs - clip.inMs);
  const [live, setLive] = useState<EditorGrade | null>(null);
  useEffect(() => { setLive(null); return () => preview(null); }, [clip.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const { t } = useTheiaLocale();
  // Snapshot of the clip's colour when it was selected: 되돌리기 restores exactly this.
  const [origin, setOrigin] = useState<{ id: string; grade: EditorGrade | null; look: string | null }>({ id: clip.id, grade, look });
  if (origin.id !== clip.id) setOrigin({ id: clip.id, grade, look });
  const [before, setBefore] = useState(false);
  useEffect(() => { setBefore(false); }, [clip.id]);
  const [scopesOn, setScopesOn] = useStored<'on' | 'off'>('grade-scopes', 'on');
  const { presets, save, rename, remove } = useGradePresets();
  const [presetName, setPresetName] = useState(''), [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const shown = live ?? grade;
  // 전/후 only changes the monitor preview (and scopes): the saved clip is untouched.
  const toggleBefore = (on: boolean) => { setBefore(on); preview(on ? { grade: undefined, look: undefined } : null); };
  const changed = JSON.stringify(activeGrade(origin.grade)) !== JSON.stringify(grade) || (origin.look ?? null) !== look;
  const applyColour = (g: EditorGrade | null, l: string | null) => { setBefore(false); preview(null); run(gradeCommands(clip.id, g, l)); };
  const fade = validVideoFade(clip.videoFade, length) ? clip.videoFade : {}, vIn = fade.inMs ?? 0, vOut = fade.outMs ?? 0;
  const audio = activeAudio(clip), aIn = audio?.fadeInMs ?? 0, aOut = audio?.fadeOutMs ?? 0, hasAudio = asset?.hasAudio !== false;
  const [mode, setMode] = useStored<'together' | 'apart'>('fade-apart', 'together');
  // Fades that already differ are shown apart, whatever was remembered.
  const apart = mode === 'apart' || (hasAudio && (vIn !== aIn || vOut !== aOut));
  const maxV = Math.min(VIDEO_FADE_MAX_MS, length), maxA = Math.min(AUDIO_MAX_FADE_MS, length);
  const setFade = (edge: 'in' | 'out', ms: number, target: 'video' | 'audio' | 'both') => {
    const pair = (oldIn: number, oldOut: number, max: number) => {
      const i = edge === 'in' ? Math.min(ms, max) : Math.min(oldIn, max), o = Math.min(edge === 'out' ? Math.min(ms, max) : oldOut, length - i);
      return { fade_in_ms: i, fade_out_ms: Math.max(0, o) };
    };
    run([
      ...(target !== 'audio' ? [{ op: 'set_video_fade', clip_id: clip.id, ...pair(vIn, vOut, maxV) } as EditorCommand] : []),
      ...(target !== 'video' && hasAudio ? [{ op: 'set_audio', clip_id: clip.id, ...pair(aIn, aOut, target === 'both' ? maxV : maxA) } as EditorCommand] : []),
    ]);
  };
  return <div className="ed-color" data-testid="color-inspector">
    <div className="ed-strip-stage">
      {[GRADE_KEYS.filter((k) => !FINE_KEYS.includes(k)), FINE_KEYS].map((keys, fine) => { const rows = keys.map((k) => <Param key={k} label={t(GRADE_UI[k].label, GRADE_UI[k].en)} tip={t(GRADE_UI[k].tip, GRADE_UI[k].tipEn)} testId={`grade-${k}`} value={shown?.[k] ?? 0} min={GRADE_RANGE[k][0]} max={GRADE_RANGE[k][1]} step={GRADE_UI[k].step} reset={0} unit={GRADE_UI[k].unit && t(GRADE_UI[k].unit!, GRADE_UI[k].unitEn ?? GRADE_UI[k].unit!)} disabled={disabled || before}
        onLive={(v) => { if (before) return; const next = v === null ? null : clampGrade({ ...(grade ?? {}), [k]: v }); setLive(next); preview(next ? { grade: next } : null); }}
        onCommit={(v) => run([{ op: 'set_grade', clip_id: clip.id, [k]: v } as EditorCommand])}/>);
        return fine ? <More key="fine" label={t('틴트 · 리프트', 'Tint · lift')} tip={t('가끔 쓰는 틴트와 리프트 보정을 펼칩니다.', 'Shows the tint and lift corrections.')} testId="grade-more" active={FINE_KEYS.some((k) => !!shown?.[k])}>{rows}</More> : rows; })}
    </div>
    <div className="ed-strip-stage" data-testid="grade-compare">
      <div className="ed-strip-head">
        <span>{t('전/후 비교', 'Before / after')}</span>
        <Teach name={t('보정 전 보기', 'Show before')} tip={t('클립은 그대로 두고 미리보기만 보정 전으로 바꿉니다.', 'Shows the ungraded preview; the clip is unchanged.')} side="top"><span className="inline-flex ml-auto"><Switch aria-label={t('보정 전 보기', 'Show before')} data-testid="grade-before" checked={before} disabled={disabled} onCheckedChange={toggleBefore}/></span></Teach>
        <Teach name={t('되돌리기', 'Restore')} tip={t('이 클립을 선택했을 때의 색으로 되돌립니다.', 'Restores the colour this clip had when selected.')} side="top"><span className="inline-flex"><Button variant="ghost" data-testid="grade-restore" disabled={disabled || !changed} onClick={() => applyColour(origin.grade, origin.look)}>{t('되돌리기', 'Restore')}</Button></span></Teach>
      </div>
    </div>
    <div className="ed-strip-stage" data-testid="grade-presets">
      <More label={presets.length ? t(`그레이드 프리셋 ${presets.length}`, `Grade presets ${presets.length}`) : t('그레이드 프리셋', 'Grade presets')} tip={t('현재 색을 저장하거나 저장한 프리셋을 적용합니다.', 'Save the current colour or apply a saved preset.')} testId="grade-presets-more" active={!!renaming || !!presetName}>
      <form className="flex gap-1" onSubmit={(e) => { e.preventDefault(); if (save(presetName, grade, look)) setPresetName(''); }}>
        <Teach name={t('프리셋 이름', 'Preset name')} tip={t('현재 색을 이 이름으로 저장해 다른 클립과 프로젝트에 씁니다.', 'Saves the current colour for any clip or project.')} side="top"><Input aria-label={t('프리셋 이름', 'Preset name')} data-testid="grade-preset-name" value={presetName} maxLength={40} placeholder={t('현재 색 저장', 'Save current colour')} onChange={(e) => setPresetName(e.target.value)} disabled={disabled}/></Teach>
        <Teach name={t('저장', 'Save')} tip={t('현재 보정값과 룩을 프리셋으로 저장합니다.', 'Saves the current grade and look as a preset.')} side="top"><span className="inline-flex"><Button type="submit" data-testid="grade-preset-save" disabled={disabled || !presetName.trim()}>{t('저장', 'Save')}</Button></span></Teach>
      </form>
      <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="grade-preset-list">
        {presets.map((p) => <li key={p.id} className="flex items-center gap-1" data-testid="grade-preset">
          {renaming?.id === p.id
            ? <form className="flex flex-1 gap-1" onSubmit={(e) => { e.preventDefault(); if (rename(p.id, renaming.name)) setRenaming(null); }}>
                <Input aria-label={t('새 이름', 'New name')} data-testid="grade-preset-rename-input" value={renaming.name} maxLength={40} onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}/>
                <Button type="submit" variant="ghost">{t('확인', 'OK')}</Button>
                <Button type="button" variant="ghost" onClick={() => setRenaming(null)}>{t('취소', 'Cancel')}</Button>
              </form>
            : <>
                <span className="min-w-0 flex-1 truncate" lang="">{p.name}</span>
                <Teach name={t('적용', 'Apply')} tip={t('이 프리셋의 보정값과 룩으로 클립 색을 바꿉니다.', 'Replaces the clip colour with this preset.')} side="top"><span className="inline-flex"><Button variant="ghost" data-testid="grade-preset-apply" disabled={disabled} onClick={() => applyColour(presetGrade(p), p.look)}>{t('적용', 'Apply')}</Button></span></Teach>
                <Teach name={t('이름 변경', 'Rename')} tip={t('프리셋 이름만 바꿉니다.', 'Renames the preset only.')} side="top"><span className="inline-flex"><Button variant="ghost" data-testid="grade-preset-rename" disabled={disabled} onClick={() => setRenaming({ id: p.id, name: p.name })}>{t('이름 변경', 'Rename')}</Button></span></Teach>
                <Teach name={t('삭제', 'Delete')} tip={t('이 브라우저에서 프리셋을 지웁니다.', 'Deletes the preset from this browser.')} side="top"><span className="inline-flex"><Button variant="ghost" data-testid="grade-preset-delete" disabled={disabled} onClick={() => remove(p.id)}>{t('삭제', 'Delete')}</Button></span></Teach>
              </>}
        </li>)}
      </ul>
      </More>
    </div>
    <LooksGrid grade={shown} look={look} poster={asset?.posterUrl} tap={tap} disabled={disabled} onPick={(id) => run([{ op: 'set_look', clip_id: clip.id, look: id }])}/>
    <div className="ed-strip-stage" data-testid="grade-settings">
      <div className="ed-strip-head">
        <span>{t('그레이딩 설정', 'Grading settings')}</span>
        <span className="ed-strip-note ml-auto">{t('스코프 표시', 'Show scopes')}</span>
        <Teach name={t('스코프 표시', 'Show scopes')} tip={t('스코프는 미리보기 화면을 읽으며 방송 측정이 아닙니다.', 'Scopes read the preview picture, not a broadcast meter.')} side="top"><span className="inline-flex"><Switch aria-label={t('스코프 표시', 'Show scopes')} data-testid="grade-scopes-toggle" checked={scopesOn === 'on'} disabled={disabled} onCheckedChange={(on) => setScopesOn(on ? 'on' : 'off')}/></span></Teach>
      </div>
      {scopesOn === 'on' ? <Scopes tap={tap} grade={before ? null : shown} look={before ? null : look}/> : null}
    </div>
    <div className="ed-strip-stage" data-testid="fades">
      <div className="ed-strip-head">
        <span>{t('페이드', 'Fades')}</span>
        <span className="ed-strip-note ml-auto">{t('따로', 'Separate')}</span>
        <Teach name={t('따로', 'Separate')} tip={t('화면과 소리의 페이드 길이를 따로 정해 소리를 먼저 빼거나 늦게 뺄 때 씁니다.', 'Set picture and sound fades separately.')} side="right">
          <span className="inline-flex"><Switch aria-label={t('화면과 소리 따로', 'Picture and sound separately')} data-testid="fade-apart" checked={apart} disabled={disabled || !hasAudio} onCheckedChange={(on) => setMode(on ? 'apart' : 'together')}/></span>
        </Teach>
      </div>
      <div className="ed-audio-fades">
        <FadeField label={apart ? t('화면 인', 'Picture in') : t('페이드 인', 'Fade in')} tip={t(VIDEO_IN_TIP, 'Fades the clip up from black.')} testId="video-fade-in" ms={vIn} maxMs={maxV} disabled={disabled} onCommit={(ms) => setFade('in', ms, apart ? 'video' : 'both')}/>
        <FadeField label={apart ? t('화면 아웃', 'Picture out') : t('페이드 아웃', 'Fade out')} tip={t(VIDEO_OUT_TIP, 'Fades the clip down to black.')} testId="video-fade-out" ms={vOut} maxMs={Math.max(0, Math.min(maxV, length - vIn))} disabled={disabled} onCommit={(ms) => setFade('out', ms, apart ? 'video' : 'both')}/>
        {apart && hasAudio ? <>
          <FadeField label={t('소리 인', 'Sound in')} tip={t('클립 시작에서 소리를 서서히 키워 컷에서 나는 딱 소리를 막습니다.', 'Fades sound up to avoid a click at the cut.')} testId="color-audio-fade-in" ms={aIn} maxMs={maxA} disabled={disabled} onCommit={(ms) => setFade('in', ms, 'audio')}/>
          <FadeField label={t('소리 아웃', 'Sound out')} tip={t('클립 끝에서 소리를 서서히 줄여 갑자기 끊기는 느낌을 없앱니다.', 'Fades sound down so it does not cut off abruptly.')} testId="color-audio-fade-out" ms={aOut} maxMs={Math.max(0, Math.min(maxA, length - aIn))} disabled={disabled} onCommit={(ms) => setFade('out', ms, 'audio')}/>
        </> : null}
      </div>
    </div>
  </div>;
}
