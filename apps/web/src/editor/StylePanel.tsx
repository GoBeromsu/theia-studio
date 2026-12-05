import { useState } from 'react';
import { BookmarkPlus, Check, Sparkles } from 'lucide-react';
import { MAX_STYLE_EDIT, type EditorProject, type EditorStyleProfile } from '../../../../contracts/editor.ts';
import { MOTION_ROLE_KINDS as GRAPHIC_KINDS, GRAPHIC_STYLES, GRAPHIC_TEMPLATES, type EditorGraphicKind, type EditorGraphicStyle } from '../../../../contracts/editor-motion.ts';
import { GraphicPreview } from './MotionOverlay.tsx';
import { usePresets, type Preset } from './presets.ts';
import { useStudio } from './studioShared.ts';
import glossary from './glossary.json';
import { useTheiaLocale } from './theiaLocale.ts';

import { Button, Field, IconButton, Input, Popover, PopoverContent, PopoverTrigger, Segmented, Select, Tip, cn, toast } from './ui/index.ts';

export interface GlossaryTerm { id: string; group: 'cut' | 'pacing' | 'graphic' | 'shorts'; ko: string; en: string; tip: string }
export const GLOSSARY = glossary as GlossaryTerm[];
export const GLOSSARY_GROUPS: readonly { id: GlossaryTerm['group']; label: string }[] = [
  { id: 'cut', label: '컷' }, { id: 'pacing', label: '페이싱' }, { id: 'graphic', label: '그래픽' }, { id: 'shorts', label: '쇼츠' },
];
const GROUP_EN: Record<GlossaryTerm['group'], string> = { cut: 'Cut', pacing: 'Pacing', graphic: 'Graphics', shorts: 'Shorts' };
const STYLE_NAME: Record<EditorGraphicStyle, string> = { clean: '기본', bold: '굵게', box: '박스' };
const STYLE_NAME_EN: Record<EditorGraphicStyle, string> = { clean: 'Clean', bold: 'Bold', box: 'Box' };
type Density = NonNullable<EditorStyleProfile['density']>;
const DENSITY: readonly { value: Density; label: string; name: string; en: string; nameEn: string }[] = [
  { value: 'sparse', label: '적게', name: '꼭 필요한 곳만', en: 'Sparse', nameEn: 'Only where needed' }, { value: 'normal', label: '보통', name: '장면마다 한두 개', en: 'Normal', nameEn: 'One or two per scene' }, { value: 'rich', label: '많이', name: '강조마다 그래픽', en: 'Rich', nameEn: 'A graphic per emphasis' },
];
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
const chip = 'inline-flex h-(--h-ctl) cursor-pointer items-center gap-1 rounded-md bg-raise px-2.5 text-sm leading-none whitespace-nowrap text-fg-2 outline-none select-none transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-1 aria-pressed:bg-selected aria-pressed:pl-2 aria-pressed:text-selected-fg disabled:cursor-default disabled:opacity-40 [&_svg]:size-3 [&_svg]:shrink-0';
/** Muted section header with an optional trailing value, shared by every block of the panel. */
const head = 'flex h-6 items-center justify-between gap-2';
const headText = 'm-0 text-xs leading-none font-medium text-fg-2';
/** Settings-style row: label on the left, control on the right. */
const row = 'flex min-h-8 items-center justify-between gap-2';

/** Toggle chip: kit-less because the kit has no multi-select chip; the reset keyed on data-ui removes the legacy button look. On = selected fill plus a check, so the state never rests on colour alone. */
function Chip({ on, label, tip, ...props }: { on: boolean; label: string; tip?: string } & Omit<React.ComponentProps<'button'>, 'children'>) {
  const b = <button type="button" data-ui="chip" aria-pressed={on} className={chip} {...props}>{on && <Check aria-hidden="true" />}{label}</button>;
  return tip ? <Tip label={tip}>{b}</Tip> : b;
}

/** Order-stable toggle: kinds follow the catalogue order so the saved profile does not depend on click order. */
export function toggleKind(style: EditorStyleProfile, kind: EditorGraphicKind): EditorGraphicKind[] {
  const now = style.graphics ?? [...GRAPHIC_KINDS];
  const next = now.includes(kind) ? now.filter((k) => k !== kind) : [...now, kind];
  return GRAPHIC_KINDS.filter((k) => next.includes(k));
}
/** The set_style command that moves `from` to `to` (only changed fields; defaults are cleared, not stored). */
export function styleCommand(to: EditorStyleProfile): { op: 'set_style'; graphics?: EditorGraphicKind[]; graphic_style?: string; edit?: string[]; density?: Density; clear?: string[] } {
  const all = to.graphics === undefined || (to.graphics.length === GRAPHIC_KINDS.length && GRAPHIC_KINDS.every((k) => to.graphics!.includes(k)));
  const clear = [...(all ? ['graphics'] : []), ...(!to.graphicStyle || to.graphicStyle === 'clean' ? ['graphic_style'] : []), ...(!to.edit?.length ? ['edit'] : []), ...(!to.density || to.density === 'normal' ? ['density'] : [])];
  return {
    op: 'set_style',
    ...(all ? {} : { graphics: to.graphics }),
    ...(to.graphicStyle && to.graphicStyle !== 'clean' ? { graphic_style: to.graphicStyle } : {}),
    ...(to.edit?.length ? { edit: to.edit } : {}),
    ...(to.density && to.density !== 'normal' ? { density: to.density } : {}),
    ...(clear.length ? { clear } : {}),
  };
}

/** 스타일: what the motion agent may add and how the edit should feel. Saved as project.style; Auto runs the motion agent with it. */
export function StylePanel({ project, onAuto }: {
  project: EditorProject;
  /** Starts the motion agent on the crew composer; false = could not start. Omitted = no agent surface. */
  onAuto?: () => boolean | Promise<boolean>;
}) {
  const { t } = useTheiaLocale();
  const s = useStudio(), presets = usePresets('style-profile');
  const style = project.style ?? {};
  const [hover, setHover] = useState<EditorGraphicKind | null>(null), [group, setGroup] = useState<GlossaryTerm['group']>('cut');
  const [saving, setSaving] = useState(false), [name, setName] = useState(''), [busy, setBusy] = useState(false);
  const readonly = !s.writable;
  const kinds = style.graphics ?? GRAPHIC_KINDS, look = style.graphicStyle ?? 'clean', edit = style.edit ?? [];
  const write = (next: EditorStyleProfile) => { s.runCommands([styleCommand(next)], { keepMarks: true, live: true }); };
  const shown = hover ?? kinds[0] ?? 'title';
  const toggleEdit = (id: string) => {
    if (!edit.includes(id) && edit.length >= MAX_STYLE_EDIT) { toast(t(`스타일은 ${MAX_STYLE_EDIT}개까지`, `Up to ${MAX_STYLE_EDIT} styles`)); return; }
    write({ ...style, edit: edit.includes(id) ? edit.filter((x) => x !== id) : [...edit, id] });
  };
  const apply = (p: Preset) => {
    const v = p.value as EditorStyleProfile;
    write({ ...(Array.isArray(v.graphics) ? { graphics: v.graphics } : {}), ...(v.graphicStyle ? { graphicStyle: v.graphicStyle } : {}), ...(Array.isArray(v.edit) ? { edit: v.edit.filter((id) => GLOSSARY.some((g) => g.id === id)).slice(0, MAX_STYLE_EDIT) } : {}), ...(v.density ? { density: v.density } : {}) });
  };
  const save = async () => {
    if (!name.trim()) return;
    try { await presets.save(name, { ...style }); setSaving(false); setName(''); toast(t('프리셋 저장됨', 'Preset saved')); } catch (e) { toast.error(text(e)); }
  };
  const auto = async () => {
    if (!onAuto || busy) return;
    setBusy(true);
    try { if (!(await onAuto())) toast(t('지금은 시작할 수 없습니다', 'Cannot start right now')); } catch (e) { toast.error(text(e)); } finally { setBusy(false); }
  };
  return (
    <div className="ed-tool-body" data-testid="style-panel">
      <div className="ed-panel-bar">
        {presets.ready && presets.presets.length > 0 && (
          <Select aria-label={t('스타일 프리셋', 'Style preset')} data-testid="style-preset" className="min-w-0 flex-1" placeholder={t('프리셋', 'Preset')} value={undefined} disabled={readonly}
            options={presets.presets.map((p) => ({ value: p.id, label: p.name }))}
            onValueChange={(id) => { const p = presets.presets.find((x) => x.id === id); if (p) apply(p); }} />
        )}
        <span className="ed-grow" />
        {presets.ready && (
          <Popover open={saving} onOpenChange={setSaving}>
            <PopoverTrigger asChild><IconButton label={t('프리셋으로 저장', 'Save as preset')} data-testid="style-save-preset"><BookmarkPlus /></IconButton></PopoverTrigger>
            <PopoverContent align="end" className="w-56 p-2">
              <form className="flex items-end gap-1.5" onSubmit={(e) => { e.preventDefault(); void save(); }}>
                <Field label={t('이름', 'Name')} className="min-w-0 flex-1"><Input autoFocus data-testid="style-preset-name" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} /></Field>
                <Button type="submit" disabled={!name.trim()}>{t('저장', 'Save')}</Button>
              </form>
            </PopoverContent>
          </Popover>
        )}
        <Tip label={t('프로필대로 모션 그래픽 추가', 'Add motion graphics from the profile')}>
          <span className="inline-flex">
            <Button variant="primary" data-testid="style-auto" disabled={!onAuto || readonly || busy || !project.clips.length || !kinds.length} onClick={() => void auto()}><Sparkles />Auto</Button>
          </span>
        </Tip>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-2.5 pt-1 pb-4">
        <section aria-label={t('그래픽', 'Graphics')} className="flex flex-col gap-2">
          <div className={head}><h3 className={headText}>{t('그래픽', 'Graphics')}</h3></div>
          <div className="flex flex-wrap gap-1" data-testid="style-kinds" onPointerLeave={() => setHover(null)}>
            {GRAPHIC_KINDS.map((k) => (
              <Chip key={k} on={kinds.includes(k)} label={GRAPHIC_TEMPLATES[k].title} tip={GRAPHIC_TEMPLATES[k].hint} data-testid={`style-kind-${k}`} disabled={readonly}
                onPointerEnter={() => setHover(k)} onFocus={() => setHover(k)} onBlur={() => setHover(null)} onClick={() => write({ ...style, graphics: toggleKind(style, k) })} />
            ))}
          </div>
          <div className={cn('overflow-hidden rounded-lg border border-line bg-field', !kinds.length && !hover && 'opacity-40')} data-testid="style-preview" data-kind={shown}>
            <GraphicPreview kind={shown} style={look} aspect="16:9" play={!!hover} />
          </div>
          <div className="flex flex-col">
            <div className={row}>
              <span className="text-sm text-fg-2">{t('모양', 'Shape')}</span>
              <Segmented aria-label={t('그래픽 모양', 'Graphic shape')} data-testid="style-look" value={look} disabled={readonly} onValueChange={(v) => write({ ...style, graphicStyle: v })}
                options={GRAPHIC_STYLES.map((v) => ({ value: v, label: t(STYLE_NAME[v], STYLE_NAME_EN[v]) }))} />
            </div>
            <div className={row}>
              <span className="text-sm text-fg-2">{t('밀도', 'Density')}</span>
              <Segmented aria-label={t('그래픽 밀도', 'Graphic density')} data-testid="style-density" value={style.density ?? 'normal'} disabled={readonly} onValueChange={(v) => write({ ...style, density: v })}
                options={DENSITY.map((d) => ({ value: d.value, label: t(d.label, d.en), name: t(d.name, d.nameEn) }))} />
            </div>
          </div>
        </section>
        <section aria-label={t('편집 스타일', 'Edit style')} className="flex flex-col gap-2 border-t border-line pt-3">
          <div className={head}>
            <h3 className={headText}>{t('편집 스타일', 'Edit style')}</h3>
            <span className="text-xs text-fg-3 tabular-nums" data-testid="style-edit-count">{edit.length} / {MAX_STYLE_EDIT}</span>
          </div>
          <Segmented aria-label={t('용어 묶음', 'Term group')} data-testid="style-groups" fill value={group} onValueChange={setGroup}
            options={GLOSSARY_GROUPS.map((g) => ({ value: g.id, label: t(g.label, GROUP_EN[g.id]) }))} />
          <div className="flex flex-wrap gap-1" data-testid="style-edit">
            {GLOSSARY.filter((g) => g.group === group).map((g) => (
              <Chip key={g.id} on={edit.includes(g.id)} label={t(g.ko, g.en)} tip={g.tip} data-testid={`style-term-${g.id}`} disabled={readonly} onClick={() => toggleEdit(g.id)} />
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
