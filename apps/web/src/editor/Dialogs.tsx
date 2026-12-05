import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Bookmark, Bot, Check, ChevronDown, Keyboard, Monitor, Pencil, RotateCcw, Search, Trash2, UserRound } from 'lucide-react';
import { SettingsNav, SettingsNavGroup, SettingsNavItem, SettingsPage, SettingsRow, SettingsSection } from './SettingsShell.tsx';
import type { ProjectRow } from '../../../../contracts/editor.ts';
import { ThemeSwitch } from './ThemeSwitch.tsx';
import { setLayout, useEditorLayout, isLayout } from './layoutMode.ts';
import { AUTO_EDIT_KEY, autoEditOn, setAutoEdit } from './chatThread.ts';
import { L, tr, useTheiaLocale, type TheiaLocale } from './theiaLocale.ts';
import {
  ACTIONS, KEY_GROUPS, comboFromEvent, displayCombo, isCustom, isMac, rebind, resetAction, resolveKeymap, searchActions,
  type KeyOverrides,
} from './keymap.ts';
import { SubscriptionConnections, modelsFor, modelUsable, subscriptionOf, useAgentSettings, viaOf, type AgentEffort, type AgentProvider, type AgentRole, type AgentSettings, type RoleSetting } from './agentSettings.tsx';
import { ConnectionsSection, STATE_LABEL } from './ConnectionsSection.tsx';
import { ProviderAccounts, accountsCopy } from './ProviderAccounts.tsx';
import { mappingHint, nativeCatalog, nativeIntro, nativeVia } from './nativeModels.ts';
import { stateOf, useConnections, type ConnectionRow } from './connections.ts';
import { PRESET_KINDS, PRESET_KIND_LABEL, usePresets, type Preset, type PresetKind } from './presets.ts';
import {
  Button, Dialog, DialogBody, DialogContent, DialogFooter,
  EmptyState, Field, IconButton, Input, Segmented, Select, Switch, Tabs, TabsContent, Tip, cn, toast,
} from './ui/index.ts';

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 프로젝트 열기: the saved projects; the one being edited is ticked. */
export function OpenProjectDialog({ rows, id, onOpen, onClose, sessions = false }: { sessions?: boolean; rows: ProjectRow[]; id: string; onOpen: (id: string) => Promise<void>; onClose: () => void }) {
  const [working, setWorking] = useState(false), [query, setQuery] = useState('');
  const shown = rows.filter((r) => r.title.toLowerCase().includes(query.trim().toLowerCase()));
  const open = async (target: string) => {
    if (working) return;
    if (target === id) return onClose();
    setWorking(true);
    try { await onOpen(target); onClose(); } catch (e) { toast.error(text(e)); } finally { setWorking(false); }
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={sessions ? tr('세션 열기', 'Open session') : tr('프로젝트 열기', 'Open project')} size="sm" data-testid="projects-dialog">
        {rows.length > 8 && (
          <div className="border-b border-line px-3.5 py-2">
            <Input aria-label={sessions ? tr('세션 검색', 'Search sessions') : tr('프로젝트 검색', 'Search projects')} placeholder={tr('검색', 'Search')} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
        )}
        <DialogBody className="flex max-h-[50vh] flex-col gap-px p-1.5">
          {shown.map((r) => (
            <Button key={r.id} variant="ghost" className="w-full justify-between text-foreground" disabled={working} aria-current={r.id === id ? 'true' : undefined}
              data-autofocus={r.id === id ? '' : undefined} onClick={() => void open(r.id)}>
              <span className="truncate">{r.title}</span>
              {r.id === id && <Check aria-hidden="true" className="text-fg-2" />}
            </Button>
          ))}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** One text field + save: project name, marker name, new folder. */
export function NameDialog({ title, label, value, maxLength, testId, onSave, onDelete, onClose, allowEmpty = false }: {
  title: string; label: string; value: string; maxLength: number; testId?: string; allowEmpty?: boolean;
  onSave: (name: string) => void | Promise<void>; onDelete?: () => void; onClose: () => void;
}) {
  const [name, setName] = useState(value), [busy, setBusy] = useState(false);
  const ok = allowEmpty || !!name.trim();
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={title} size="sm">
        <form onSubmit={async (e) => {
          e.preventDefault();
          if (!ok || busy) return;
          setBusy(true);
          try { await onSave(name.trim()); } catch (err) { toast.error(text(err)); } finally { setBusy(false); }
        }}>
          <DialogBody>
            <Field label={label}>
              <Input data-autofocus data-testid={testId} value={name} maxLength={maxLength} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
            </Field>
          </DialogBody>
          <DialogFooter>
            {onDelete && <Button variant="danger" className="mr-auto" data-testid={testId ? `${testId.replace(/-name$/, '')}-delete` : undefined} onClick={onDelete}>{tr('삭제', 'Delete')}</Button>}
            <Button type="submit" variant="primary" disabled={!ok || busy}>{tr('저장', 'Save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Rename or delete the marker at the playhead. */
export function MarkerDialog({ label, onSave, onDelete, onClose }: { label: string; onSave: (label: string) => void; onDelete: () => void; onClose: () => void }) {
  return <NameDialog title={tr('마커', 'Marker')} label={tr('이름', 'Name')} value={label} maxLength={80} testId="marker-name" allowEmpty onSave={onSave} onDelete={onDelete} onClose={onClose} />;
}

// ---------------------------------------------------------------------------------------------
// Settings

export type SettingsTab = 'agents' | 'accounts' | 'presets' | 'keys' | 'look';

const EFFORT_LABEL: Record<AgentEffort, string> = { low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대' };
const EFFORT_EN: Record<AgentEffort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Max' };
const COLS = 'grid grid-cols-[56px_minmax(0,1fr)_minmax(0,1.4fr)_104px] items-center gap-2';
const CUSTOM = '__custom';

function AgentRow({ role, title, providers, value, recommended, modelPattern, connection, onChange }: {
  /** The assigned provider's connection row, when it cannot run right now (disconnected by the owner). */
  connection?: ConnectionRow;
  role: AgentRole; title: string; providers: AgentProvider[]; value: RoleSetting | null; recommended: string | null; modelPattern: RegExp;
  onChange: (next: RoleSetting) => void;
}) {
  const provider = providers.find((p) => p.id === (value?.provider ?? recommended)) ?? null;
  const local = nativeCatalog(providers), native = !!nativeVia(provider?.id), choices = provider ? modelsFor(provider) : [];
  const missing = !!value?.provider && !provider;
  const saved = value?.model ?? '';
  const known = !saved || choices.some((m) => m.id === saved);
  const [typing, setTyping] = useState(!known), [model, setModel] = useState(saved);
  useEffect(() => { setModel(saved); setTyping(!known); }, [saved, value?.provider]);
  const bad = model !== '' && !modelPattern.test(model);
  const commit = (m: string) => {
    if (!provider || (m !== '' && !modelPattern.test(m)) || m === saved) return;
    onChange({ provider: provider.id, ...(m ? { model: m } : {}), ...(!native && value?.effort ? { effort: value.effort } : {}) });
  };
  // One entry per subscription: the provider already assigned if it belongs to it, else the first connected one.
  const subs = [...new Set(providers.map(subscriptionOf))].map((name) => {
    const all = providers.filter((p) => subscriptionOf(p) === name);
    const pick = all.find((p) => p.id === provider?.id) ?? all.find((p) => p.available) ?? all[0]!;
    return { name, pick, available: all.some((p) => p.available) };
  });
  const sub = provider ? subscriptionOf(provider) : value?.provider;
  const off = subs.filter((x) => !x.available);
  const how = [provider ? tr(`경유 ${viaOf(provider)}`, `via ${viaOf(provider)}`) : '', ...off.map((x) => tr(`${x.name}: ${(x.pick.detail || '연결 안 됨')}`, `${x.name}: ${(x.pick.detail || tr('연결 안 됨', 'Not connected'))}`))].filter(Boolean).join(' · ') || tr('연결 없음', 'No connection');
  const fallback = choices.find((m) => m.id === provider?.defaultModel)?.label ?? provider?.defaultModel ?? tr('기본', 'Default');
  return (
    <div role="row" data-testid={`agent-row-${role}`} className={COLS}>
      <span role="rowheader" className="text-sm text-foreground">{title}</span>
      <div role="cell" className="flex min-w-0 items-center gap-1.5">
        <span data-testid={`agent-status-${role}`} data-available={provider?.available ?? false} data-via={provider ? viaOf(provider) : undefined} aria-hidden="true"
          className={cn('size-2 shrink-0 rounded-full', provider?.available ? 'bg-ok' : 'bg-fg-3')} />
        <Tip label={how}>
          <span className="flex min-w-0 flex-1">
            <Select aria-label={local ? tr(`${title} 모델 연결`, `${title} model connection`) : tr(`${title} 구독`, `${title} subscription`)} data-testid={`agent-provider-${role}`} className="min-w-0 flex-1" value={sub} placeholder={local ? tr('모델 연결', 'Model connection') : tr('구독', 'Subscription')}
              options={[...(missing && sub ? [{value:sub, label:sub, disabled:true}] : []), ...subs.map((x) => ({ value: x.name, label: x.name, disabled: !x.available }))]}
              onValueChange={(name) => { const next = subs.find((x) => x.name === name)?.pick; if (next && next.id !== provider?.id) onChange({ provider: next.id }); }} />
          </span>
        </Tip>
      </div>
      <div role="cell" className="flex min-w-0 items-center gap-1">
        {typing && !native && !missing ? (
          <>
            <Input aria-label={tr(`${title} 모델 이름`, `${title} model name`)} data-testid={`agent-model-input-${role}`} value={model} placeholder={provider?.defaultModel || tr('기본', 'Default')} aria-invalid={bad || undefined}
              spellCheck={false} maxLength={80} disabled={!provider} autoFocus={known}
              onChange={(e) => setModel(e.target.value.trim())} onBlur={() => commit(model)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(model); } }} />
            <IconButton label={tr('목록에서 선택', 'Pick from list')} data-testid={`agent-models-${role}`} disabled={!provider?.models.length}
              onClick={() => { setTyping(false); if (!known) { setModel(''); commit(''); } else setModel(saved); }}><ChevronDown /></IconButton>
          </>
        ) : (
          <Select aria-label={tr(`${title} 모델`, `${title} model`)} data-testid={`agent-model-${role}`} className="min-w-0 flex-1" disabled={!provider || (native && !provider.available)} value={saved || 'default'}
            options={[{ value: 'default', label: tr(`기본 · ${fallback}`, `Default · ${fallback}`) }, ...(native && saved && !known ? [{value:saved, label:saved + tr(' · 사용 불가', ' · unavailable'), disabled:true}] : []), ...choices.map((m) => ({ value: m.id, label: m.label + (m.enabled === false ? tr(' · 자동 편집 차단', ' · blocks auto edits') : ''), disabled: m.enabled === false })), ...(native || missing ? [] : [{ value: CUSTOM, label: tr('직접 입력', 'Custom') }])]}
            onValueChange={(m) => { if (m === CUSTOM) { setModel(saved); setTyping(true); } else commit(m === 'default' ? '' : m); }} />
        )}
      </div>
      <div role="cell">
        <Select aria-label={tr(`${title} 추론 강도`, `${title} reasoning effort`)} data-testid={`agent-effort-${role}`} className="w-full" value={value?.effort ?? 'auto'} disabled={!provider || !provider.efforts.length}
          options={[{ value: 'auto', label: tr('기본', 'Default') }, ...(provider?.efforts ?? []).map((e) => ({ value: e, label: EFFORT_LABEL[e] ? tr(EFFORT_LABEL[e], EFFORT_EN[e]) : e }))]}
          onValueChange={(e) => { if (provider) onChange({ provider: provider.id, ...(value?.model ? { model: value.model } : {}), ...(e !== 'auto' ? { effort: e as AgentEffort } : {}) }); }} />
      </div>
      {local && value && (!modelUsable(provider, saved) || (native && value.effort)) && <p role="note" data-testid={`agent-mapping-${role}`} className="col-span-full text-xs text-warn">{mappingHint([value.provider, saved, value.effort].filter(Boolean).join(' · '))}</p>}
      {connection && (
        <p role="note" data-testid={`agent-warning-${role}`} className="col-span-full text-xs text-warn">
          {tr(`${tr(...STATE_LABEL[stateOf(connection)])}: 이 담당에 배정한 연결이 꺼져 있어 실행하면 거절됩니다. 위 연결에서 다시 켜거나 다른 모델 연결을 고르세요.`,
            `${tr(...STATE_LABEL[stateOf(connection)])}: the connection assigned to this role is switched off, so a run would be refused. Turn it back on above or pick another model connection.`)}
        </p>
      )}
    </div>
  );
}

function EditorWorkflowSettings() {
  const id = useId();
  const [enabled, setEnabled] = useState(autoEditOn);
  useEffect(() => {
    const sync = (e: StorageEvent) => { if (e.key === AUTO_EDIT_KEY || e.key === null) setEnabled(autoEditOn()); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  return (
    <SettingsSection title={tr('편집 워크플로', 'Editor workflow')}>
      <SettingsRow label={<label id={`${id}-label`} htmlFor={id}>{tr('가져온 영상 자동 편집', 'Auto edit imported clips')}</label>}
        description={<span id={`${id}-help`}>{tr('빈 프로젝트에 첫 영상 클립을 가져오면 자동 편집을 시작합니다. 이 브라우저의 기본값은 켜짐입니다.', 'Start Auto edit when you import the first video clips into an empty project. On by default in this browser.')}</span>}
        control={<Switch id={id} aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} checked={enabled} onCheckedChange={(on) => { setAutoEdit(on); setEnabled(on); }} />} />
    </SettingsSection>
  );
}

function AgentsTab() {
  const { data, save, reload } = useAgentSettings();
  const connections = useConnections();
  const pattern = useMemo(() => { try { return new RegExp(data?.modelPattern ?? '.'); } catch { return /./; } }, [data?.modelPattern]);
  if (!data) return <EmptyState icon={<Bot />} title={tr('에이전트 연결 없음', 'No agent connections')} action={<Button onClick={() => void reload()}><RotateCcw />{tr('다시 확인', 'Check again')}</Button>} />;
  const put = (next: AgentSettings) => { save(next).catch((e) => toast.error(tr(`설정 저장 실패: ${text(e)}`, `Settings save failed: ${text(e)}`))); };
  // The provider a role would run on right now; shown as a warning when the owner disconnected it.
  const off = (role: AgentRole) => { const row = connections.data?.providers.find((p) => p.id === (data.settings.roles[role]?.provider ?? data.recommended)); return row && !row.enabled ? row : undefined; };
  return (
    <div className="flex flex-col gap-6">
    <ConnectionsSection />
    {!connections.data && nativeCatalog(data.providers) && <p className="text-xs text-fg-2">{nativeIntro()}</p>}
    <div className="flex flex-col gap-3" data-testid="agent-settings">
      <h3 className="text-sm font-medium text-foreground">{tr('역할별 모델', 'Model per role')}</h3>
      <div role="table" aria-label={tr('에이전트 배정', 'Agent assignment')} data-ui="settings-card" className="-mt-1 flex flex-col gap-1.5 rounded-lg border border-line px-4 py-3">
        <div role="row" className={cn(COLS, 'text-xs text-fg-2')}>
          <span role="columnheader">{tr('역할', 'Role')}</span><span role="columnheader">{nativeCatalog(data.providers) ? tr('모델 연결', 'Model connection') : tr('구독', 'Subscription')}</span><span role="columnheader">{tr('모델', 'Model')}</span><span role="columnheader">{tr('추론', 'Reasoning')}</span>
        </div>
        {data.roles.map((r) => (
          <AgentRow key={r.id} role={r.id} title={r.title} providers={data.providers} recommended={data.recommended} modelPattern={pattern}
            value={data.settings.roles[r.id] ?? null} connection={off(r.id)}
            onChange={(next) => put({ ...data.settings, roles: { ...data.settings.roles, [r.id]: next } })} />
        ))}
      </div>
      <SubscriptionConnections providers={data.providers} />
      <SettingsSection title={tr('표시', 'Display')}>
        <SettingsRow label={tr('작업 모습 보기', 'Show agents at work')} description={tr('편집 중에 에이전트가 무엇을 하는지 편집실에 보여 줍니다.', 'Show what each agent is doing while it edits.')}
          control={<Switch data-testid="agents-at-work" aria-label={tr('작업 모습 보기', 'Show agents at work')} checked={data.settings.showAgentsAtWork}
            onCheckedChange={(v) => put({ ...data.settings, showAgentsAtWork: v })} />} />
      </SettingsSection>
    </div>
    </div>
  );
}

/** Saved presets of every kind: rename in place (Enter), delete. Built-ins are listed read-only. */
function PresetsTab() {
  const lib = usePresets();
  const [kind, setKind] = useState<PresetKind>('audio-fx'), [editing, setEditing] = useState<string | null>(null), [name, setName] = useState('');
  if (!lib.ready) return <EmptyState icon={<Bookmark />} title={tr('프리셋 없음', 'No presets')} />;
  const rows = lib.presets.filter((p) => p.kind === kind);
  const rename = (p: Preset) => {
    setEditing(null);
    if (name.trim() && name.trim() !== p.name) lib.rename(p, name).catch((e) => toast.error(text(e)));
  };
  return (
    <div className="flex flex-col gap-3" data-testid="preset-settings">
      <Segmented aria-label={tr('프리셋 종류', 'Preset type')} data-testid="preset-kinds" value={kind} onValueChange={(k) => { setEditing(null); setKind(k); }}
        options={PRESET_KINDS.map((k) => ({ value: k, label: PRESET_KIND_LABEL[k] }))} />
      <SettingsSection title={PRESET_KIND_LABEL[kind]}>
        {!rows.length && <EmptyState icon={<Bookmark />} title={tr('프리셋 없음', 'No presets')} />}
        {rows.map((p) => (
          <div key={p.id} className="flex h-10 items-center gap-1.5 px-3 text-sm" data-testid="preset-row" data-preset-id={p.id} data-builtin={p.builtin || undefined}>
            {editing === p.id ? (
              <Input aria-label={tr('프리셋 이름', 'Preset name')} data-testid="preset-name" autoFocus maxLength={40} className="min-w-0 flex-1" value={name} onChange={(e) => setName(e.target.value)}
                onBlur={() => rename(p)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); rename(p); } else if (e.key === 'Escape') { e.stopPropagation(); setEditing(null); } }} />
            ) : p.tooltip ? (
              <Tip label={p.tooltip}><span tabIndex={0} className="min-w-0 flex-1 truncate outline-none">{p.name}</span></Tip>
            ) : <span className="min-w-0 flex-1 truncate">{p.name}</span>}
            {p.builtin ? <span className="text-xs text-fg-3">{tr('기본', 'Default')}</span> : editing !== p.id && (
              <>
                <IconButton label={tr('이름 바꾸기', 'Rename')} data-testid="preset-rename" onClick={() => { setName(p.name); setEditing(p.id); }}><Pencil /></IconButton>
                <IconButton label={tr('삭제', 'Delete')} data-testid="preset-delete" onClick={() => { lib.remove(p).catch((e) => toast.error(text(e))); }}><Trash2 /></IconButton>
              </>
            )}
          </div>
        ))}
      </SettingsSection>
    </div>
  );
}

function KeysTab({ overrides, onChange, capture, setCapture }: {
  overrides: KeyOverrides; onChange: (next: KeyOverrides) => void;
  capture: { id: string; slot: number } | null; setCapture: (c: { id: string; slot: number } | null) => void;
}) {
  const mac = isMac();
  const [error, setError] = useState(''), [query, setQuery] = useState('');
  const map = resolveKeymap(overrides);
  const found = useMemo(() => (query.trim() ? searchActions(ACTIONS, query) : ACTIONS), [query]);
  const settle = (r: ReturnType<typeof rebind>) => {
    if (r.ok) { setError(''); onChange(r.overrides); } else setError(r.message);
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" />
          <Input aria-label={tr('단축키 검색', 'Search shortcuts')} data-testid="key-search" placeholder={tr('검색', 'Search')} className="pl-7" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <Button data-testid="key-reset-all" disabled={!Object.keys(overrides).length} onClick={() => { setError(''); setCapture(null); onChange({}); }}>
          <RotateCcw />{tr('기본값', 'Defaults')}
        </Button>
      </div>
      {error && <p role="alert" data-testid="key-error" className="m-0 text-sm text-danger">{error}</p>}
      <div
        className="flex flex-col gap-5"
        data-testid="keymap"
        onKeyDownCapture={(e) => {
          if (!capture) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') { setCapture(null); setError(''); return; }
          const combo = comboFromEvent(e.nativeEvent, mac);
          if (!combo) return; // a bare modifier: keep waiting
          settle(rebind(overrides, capture.id, capture.slot, combo, mac));
          setCapture(null);
        }}
      >
        {KEY_GROUPS.map((group) => {
          const rows = found.filter((x) => x.group === group);
          if (!rows.length) return null;
          return (
            <SettingsSection key={group} aria-label={group} title={group}>
              {rows.map((act) => {
                const keys = map[act.id] ?? [];
                return (
                  <div className="flex h-10 items-center gap-1.5 px-3 text-sm" key={act.id} data-testid={`key-row-${act.id}`}>
                    <span className="min-w-0 flex-1 truncate">{act.title}</span>
                    {isCustom(overrides, act.id) && (
                      <IconButton label={tr('기본값으로', 'Reset to default')} data-testid={`key-reset-${act.id}`} onClick={() => settle(resetAction(overrides, act.id, mac))}><RotateCcw /></IconButton>
                    )}
                    {[...keys, ...(keys.length < 2 ? [''] : [])].map((combo, slot) => {
                      const on = capture?.id === act.id && capture.slot === slot;
                      return (
                        <Button key={slot} variant={combo || on ? 'secondary' : 'ghost'} className={cn('h-5.5 min-w-9 px-1.5 text-xs', on && 'bg-selected text-selected-fg')}
                          data-testid={`key-chip-${act.id}-${slot}`} aria-pressed={on}
                          aria-label={tr(`${act.title} 키 ${combo ? displayCombo(combo, mac) : '추가'}`, `${act.title} key ${combo ? displayCombo(combo, mac) : tr('추가', 'Add')}`)}
                          onClick={() => { setError(''); setCapture(on ? null : { id: act.id, slot }); }}>
                          {on ? tr('입력…', 'Press keys…') : combo ? displayCombo(combo, mac) : '+'}
                        </Button>
                      );
                    })}
                  </div>
                );
              })}
            </SettingsSection>
          );
        })}
      </div>
    </div>
  );
}

/** 설정: the usual SaaS settings layout. Sections are grouped in a list on the left (Personal, Editor);
 * each opens a page with its title, purpose and cards of label-left, control-right rows. */
export function SettingsDialog({ tab, onTab, overrides, onChange, onClose }: {
  tab: SettingsTab; onTab: (t: SettingsTab) => void;
  overrides: KeyOverrides; onChange: (next: KeyOverrides) => void; onClose: () => void;
}) {
  const [capture, setCapture] = useState<{ id: string; slot: number } | null>(null);
  const live = useRef(capture);
  const accountsTab = useRef<HTMLButtonElement>(null);
  live.current = capture;
  const { locale, setLocale, t } = useTheiaLocale();
  const tl = (k: keyof typeof L) => t(L[k][0], L[k][1]);
  const accounts = accountsCopy(t);
  const panel = 'min-h-0 flex-1 overflow-auto data-[state=inactive]:hidden';
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={tl('settings')} closeLabel={t('닫기', 'Close')} size="lg" className="h-160 w-240" data-testid="settings-dialog"
        onEscapeKeyDown={(e) => { if (live.current) { e.preventDefault(); setCapture(null); } }}>
        <Tabs orientation="vertical" value={tab} onValueChange={(v) => { setCapture(null); onTab(v as SettingsTab); }} className="flex min-h-0 flex-1 flex-col md:flex-row">
          <SettingsNav aria-label={t('설정 항목', 'Settings sections')}>
            <SettingsNavGroup label={t('개인', 'Personal')} />
            <SettingsNavItem value="look" icon={<Monitor />} data-testid="settings-tab-look">{tl('look')}</SettingsNavItem>
            <SettingsNavItem ref={accountsTab} value="accounts" icon={<UserRound />} data-autofocus={tab === 'accounts' ? '' : undefined} data-testid="settings-tab-accounts">{t('계정', 'Accounts')}</SettingsNavItem>
            <SettingsNavGroup label={t('편집기', 'Editor')} />
            <SettingsNavItem value="agents" icon={<Bot />} data-testid="settings-tab-agents">{tl('agents')}</SettingsNavItem>
            <SettingsNavItem value="presets" icon={<Bookmark />} data-testid="settings-tab-presets">{tl('presets')}</SettingsNavItem>
            <SettingsNavItem value="keys" icon={<Keyboard />} data-testid="settings-tab-keys">{tl('shortcuts')}</SettingsNavItem>
          </SettingsNav>
          <TabsContent value="look" className={panel}>
            <SettingsPage title={tl('look')} description={t('이 Mac에서 Theia가 보이는 방식을 정합니다.', 'How Theia looks on this Mac.')}>
              <SettingsSection title={t('인터페이스', 'Interface')}>
                <SettingsRow label={tl('theme')} description={t('편집실은 여기서 고른 테마를 유지합니다.', 'The editor keeps the theme you choose here.')} control={<ThemeSwitch />} />
                <SettingsRow label={t('편집기 배치', 'Editor layout')} description={t('에이전트: 왼쪽 세션, 가운데 채팅, 오른쪽 영상. 편집 중심: 왼쪽 도구, 가운데 모니터, 오른쪽 결과.', 'Agent: sessions, chat in the middle, video on the right. Editing: tools, monitor in the middle, results on the right.')} control={<LayoutSwitch />} />
                <SettingsRow label={<>{tl('language')} · Language</>} description={t('메뉴와 안내 문구의 언어입니다.', 'Language for menus and messages.')} control={
                  <div role="radiogroup" aria-label="Language" className="flex gap-1" data-testid="settings-locale">
                    {(['ko', 'en'] as TheiaLocale[]).map((l) => (
                      <Button key={l} role="radio" aria-checked={locale === l} data-testid={`settings-locale-${l}`}
                        variant={locale === l ? 'primary' : 'ghost'} onClick={() => setLocale(l)} lang={l}>
                        {l === 'ko' ? '한국어' : 'English'}
                      </Button>
                    ))}
                  </div>} />
              </SettingsSection>
              <SettingsSection title={t('바로가기', 'Shortcuts to other screens')}>
                <SettingsRow label={tl('board')} description={t('주문부터 게시까지 제작 진행 상황을 봅니다.', 'Follow production from order to publishing.')}
                  control={<Button asChild><a href="/board">{tl('open')}</a></Button>} />
              </SettingsSection>
            </SettingsPage>
          </TabsContent>
          <TabsContent value="accounts" className={panel}>
            <SettingsPage title={accounts.title} description={accounts.intro}><ProviderAccounts embedded /></SettingsPage>
          </TabsContent>
          <TabsContent value="agents" className={panel}>
            <SettingsPage title={tl('agents')} description={t('자동 편집을 언제 시작할지 정하고, 편집과 제작을 맡을 모델을 역할별로 배정합니다.', 'Choose when Auto edit starts and which model handles each editing and production role.')}>
              <EditorWorkflowSettings />
              <SettingsSection>
                <SettingsRow label={t('Claude · OpenAI 계정', 'Claude and OpenAI accounts')} description={t('계정 로그인은 계정 연결에서 따로 관리합니다. 로그인해도 배정은 바뀌지 않습니다.', 'Sign-in is managed under Accounts and does not change these assignments.')}
                  control={<Button variant="ghost" onClick={() => accountsTab.current?.focus()}>{t('Claude · OpenAI 계정 로그인', 'Claude and OpenAI sign-in')}<ArrowRight aria-hidden="true" /></Button>} />
              </SettingsSection>
              <AgentsTab />
            </SettingsPage>
          </TabsContent>
          <TabsContent value="presets" className={panel}>
            <SettingsPage title={tl('presets')} description={t('저장한 프리셋의 이름을 바꾸거나 지웁니다. 기본 프리셋은 바꿀 수 없습니다.', 'Rename or delete saved presets. Built-in presets are read-only.')}><PresetsTab /></SettingsPage>
          </TabsContent>
          <TabsContent value="keys" className={panel}>
            <SettingsPage title={tl('shortcuts')} description={t('키를 누르고 새 조합을 입력하면 바뀝니다. Esc로 취소합니다.', 'Click a key, then press the new combination. Esc cancels.')}>
              <KeysTab overrides={overrides} onChange={onChange} capture={capture} setCapture={setCapture} />
            </SettingsPage>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function LayoutSwitch() {
  const layout = useEditorLayout();
  return <Segmented aria-label={tr('편집기 배치', 'Editor layout')} data-testid="settings-layout" value={layout}
    onValueChange={(v) => { if (isLayout(v)) setLayout(v); }}
    options={[{ value: 'agent', label: tr('에이전트', 'Agent') }, { value: 'classic', label: tr('편집 중심', 'Editing') }]} />;
}
