import { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Bot, Check, ChevronDown, Pencil, RotateCcw, Search, Trash2 } from 'lucide-react';
import type { ProjectRow } from '../../../../contracts/editor.ts';
import { ThemeSwitch } from './ThemeSwitch.tsx';
import { L, tr, useTheiaLocale, type TheiaLocale } from './theiaLocale.ts';
import {
  ACTIONS, KEY_GROUPS, comboFromEvent, displayCombo, isCustom, isMac, rebind, resetAction, resolveKeymap, searchActions,
  type KeyOverrides,
} from './keymap.ts';
import { SubscriptionConnections, subscriptionOf, useAgentSettings, viaOf, type AgentEffort, type AgentProvider, type AgentRole, type AgentSettings, type RoleSetting } from './agentSettings.tsx';
import { ConnectionsSection, STATE_LABEL } from './ConnectionsSection.tsx';
import { stateOf, useConnections, type ConnectionRow } from './connections.ts';
import { PRESET_KINDS, PRESET_KIND_LABEL, usePresets, type Preset, type PresetKind } from './presets.ts';
import {
  Button, Dialog, DialogBody, DialogContent, DialogFooter,
  EmptyState, Field, IconButton, Input, Segmented, Select, Switch, Tabs, TabsContent, TabsList, TabsTrigger, Tip, cn, toast,
} from './ui/index.ts';

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 프로젝트 열기: the saved projects; the one being edited is ticked. */
export function OpenProjectDialog({ rows, id, onOpen, onClose }: { rows: ProjectRow[]; id: string; onOpen: (id: string) => Promise<void>; onClose: () => void }) {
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
      <DialogContent title={tr('프로젝트 열기', 'Open project')} size="sm" data-testid="projects-dialog">
        {rows.length > 8 && (
          <div className="border-b border-line px-3.5 py-2">
            <Input aria-label={tr('프로젝트 검색', 'Search projects')} placeholder={tr('검색', 'Search')} value={query} onChange={(e) => setQuery(e.target.value)} />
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

export type SettingsTab = 'agents' | 'presets' | 'keys' | 'look';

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
  const saved = value?.model ?? '';
  const known = !saved || !!provider?.models.some((m) => m.id === saved);
  const [typing, setTyping] = useState(!known), [model, setModel] = useState(saved);
  useEffect(() => { setModel(saved); setTyping(!known); }, [saved, value?.provider]);
  const bad = model !== '' && !modelPattern.test(model);
  const commit = (m: string) => {
    if (!provider || (m !== '' && !modelPattern.test(m)) || m === saved) return;
    onChange({ provider: provider.id, ...(m ? { model: m } : {}), ...(value?.effort ? { effort: value.effort } : {}) });
  };
  // One entry per subscription: the provider already assigned if it belongs to it, else the first connected one.
  const subs = [...new Set(providers.map(subscriptionOf))].map((name) => {
    const all = providers.filter((p) => subscriptionOf(p) === name);
    const pick = all.find((p) => p.id === provider?.id) ?? all.find((p) => p.available) ?? all[0]!;
    return { name, pick, available: all.some((p) => p.available) };
  });
  const sub = provider ? subscriptionOf(provider) : undefined;
  const off = subs.filter((x) => !x.available);
  const how = [provider ? tr(`경유 ${viaOf(provider)}`, `via ${viaOf(provider)}`) : '', ...off.map((x) => tr(`${x.name}: ${(x.pick.detail || '연결 안 됨')}`, `${x.name}: ${(x.pick.detail || tr('연결 안 됨', 'Not connected'))}`))].filter(Boolean).join(' · ') || tr('연결 없음', 'No connection');
  const fallback = provider?.models.find((m) => m.id === provider.defaultModel)?.label ?? provider?.defaultModel ?? tr('기본', 'Default');
  return (
    <div role="row" data-testid={`agent-row-${role}`} className={COLS}>
      <span role="rowheader" className="text-sm text-foreground">{title}</span>
      <div role="cell" className="flex min-w-0 items-center gap-1.5">
        <span data-testid={`agent-status-${role}`} data-available={provider?.available ?? false} data-via={provider ? viaOf(provider) : undefined} aria-hidden="true"
          className={cn('size-2 shrink-0 rounded-full', provider?.available ? 'bg-ok' : 'bg-fg-3')} />
        <Tip label={how}>
          <span className="flex min-w-0 flex-1">
            <Select aria-label={tr(`${title} 구독`, `${title} subscription`)} data-testid={`agent-provider-${role}`} className="min-w-0 flex-1" value={sub} placeholder={tr('구독', 'Subscription')}
              options={subs.map((x) => ({ value: x.name, label: x.name, disabled: !x.available && x.name !== sub }))}
              onValueChange={(name) => { const next = subs.find((x) => x.name === name)?.pick; if (next && next.id !== provider?.id) onChange({ provider: next.id }); }} />
          </span>
        </Tip>
      </div>
      <div role="cell" className="flex min-w-0 items-center gap-1">
        {typing ? (
          <>
            <Input aria-label={tr(`${title} 모델 이름`, `${title} model name`)} data-testid={`agent-model-input-${role}`} value={model} placeholder={provider?.defaultModel || tr('기본', 'Default')} aria-invalid={bad || undefined}
              spellCheck={false} maxLength={80} disabled={!provider} autoFocus={known}
              onChange={(e) => setModel(e.target.value.trim())} onBlur={() => commit(model)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(model); } }} />
            <IconButton label={tr('목록에서 선택', 'Pick from list')} data-testid={`agent-models-${role}`} disabled={!provider?.models.length}
              onClick={() => { setTyping(false); if (!known) { setModel(''); commit(''); } else setModel(saved); }}><ChevronDown /></IconButton>
          </>
        ) : (
          <Select aria-label={tr(`${title} 모델`, `${title} model`)} data-testid={`agent-model-${role}`} className="min-w-0 flex-1" disabled={!provider} value={saved || 'default'}
            options={[{ value: 'default', label: tr(`기본 · ${fallback}`, `Default · ${fallback}`) }, ...(provider?.models ?? []).map((m) => ({ value: m.id, label: m.label + (m.enabled === false ? tr(' · 자동 편집 차단', ' · blocks auto edits') : ''), disabled: m.enabled === false })), { value: CUSTOM, label: tr('직접 입력', 'Custom') }]}
            onValueChange={(m) => { if (m === CUSTOM) { setModel(saved); setTyping(true); } else commit(m === 'default' ? '' : m); }} />
        )}
      </div>
      <div role="cell">
        <Select aria-label={tr(`${title} 추론 강도`, `${title} reasoning effort`)} data-testid={`agent-effort-${role}`} className="w-full" value={value?.effort ?? 'auto'} disabled={!provider || !provider.efforts.length}
          options={[{ value: 'auto', label: tr('기본', 'Default') }, ...(provider?.efforts ?? []).map((e) => ({ value: e, label: EFFORT_LABEL[e] ? tr(EFFORT_LABEL[e], EFFORT_EN[e]) : e }))]}
          onValueChange={(e) => { if (provider) onChange({ provider: provider.id, ...(value?.model ? { model: value.model } : {}), ...(e !== 'auto' ? { effort: e as AgentEffort } : {}) }); }} />
      </div>
      {connection && (
        <p role="note" data-testid={`agent-warning-${role}`} className="col-span-full text-xs text-warn">
          {tr(`${tr(...STATE_LABEL[stateOf(connection)])}: 이 담당에 배정한 연결이 꺼져 있어 실행하면 거절됩니다. 위 연결에서 다시 켜거나 다른 구독을 고르세요.`,
            `${tr(...STATE_LABEL[stateOf(connection)])}: the connection assigned to this role is switched off, so a run would be refused. Turn it back on above or pick another subscription.`)}
        </p>
      )}
    </div>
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
    <div className="flex flex-col gap-3">
    <ConnectionsSection />
    <div className="flex flex-col gap-3" data-testid="agent-settings">
      <div role="table" aria-label={tr('에이전트 배정', 'Agent assignment')} className="flex flex-col gap-1.5">
        <div role="row" className={cn(COLS, 'text-xs text-fg-2')}>
          <span role="columnheader">{tr('역할', 'Role')}</span><span role="columnheader">{tr('구독', 'Subscription')}</span><span role="columnheader">{tr('모델', 'Model')}</span><span role="columnheader">{tr('추론', 'Reasoning')}</span>
        </div>
        {data.roles.map((r) => (
          <AgentRow key={r.id} role={r.id} title={r.title} providers={data.providers} recommended={data.recommended} modelPattern={pattern}
            value={data.settings.roles[r.id] ?? null} connection={off(r.id)}
            onChange={(next) => put({ ...data.settings, roles: { ...data.settings.roles, [r.id]: next } })} />
        ))}
      </div>
      <SubscriptionConnections providers={data.providers} />
      <div className="flex items-center justify-between gap-2 border-t border-line pt-3 text-sm text-foreground">
        <span>{tr('작업 모습 보기', 'Show agents at work')}</span>
        <Switch data-testid="agents-at-work" aria-label={tr('작업 모습 보기', 'Show agents at work')} checked={data.settings.showAgentsAtWork}
          onCheckedChange={(v) => put({ ...data.settings, showAgentsAtWork: v })} />
      </div>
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
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="preset-settings">
      <Segmented aria-label={tr('프리셋 종류', 'Preset type')} data-testid="preset-kinds" value={kind} onValueChange={(k) => { setEditing(null); setKind(k); }}
        options={PRESET_KINDS.map((k) => ({ value: k, label: PRESET_KIND_LABEL[k] }))} />
      <div className="-mx-3.5 min-h-0 flex-1 overflow-auto px-3.5">
        {!rows.length && <EmptyState icon={<Bookmark />} title={tr('프리셋 없음', 'No presets')} />}
        {rows.map((p) => (
          <div key={p.id} className="flex h-7 items-center gap-1.5 text-sm" data-testid="preset-row" data-preset-id={p.id} data-builtin={p.builtin || undefined}>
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
      </div>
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
    <div className="flex min-h-0 flex-1 flex-col gap-2">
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
        className="-mx-3.5 min-h-0 flex-1 overflow-auto px-3.5"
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
            <section key={group} aria-label={group} className="mb-2">
              <h3 className="m-0 py-1.5 text-xs leading-none font-medium text-fg-2">{group}</h3>
              {rows.map((act) => {
                const keys = map[act.id] ?? [];
                return (
                  <div className="flex h-7 items-center gap-1.5 text-sm" key={act.id} data-testid={`key-row-${act.id}`}>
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
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** 설정: agent mapping, shortcuts (click a key, press the new combo), look. */
export function SettingsDialog({ tab, onTab, overrides, onChange, onClose }: {
  tab: SettingsTab; onTab: (t: SettingsTab) => void;
  overrides: KeyOverrides; onChange: (next: KeyOverrides) => void; onClose: () => void;
}) {
  const [capture, setCapture] = useState<{ id: string; slot: number } | null>(null);
  const live = useRef(capture);
  live.current = capture;
  const { locale, setLocale, t } = useTheiaLocale();
  const tl = (k: keyof typeof L) => t(L[k][0], L[k][1]);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={tl('settings')} size="lg" className="h-140" data-testid="settings-dialog"
        onEscapeKeyDown={(e) => { if (live.current) { e.preventDefault(); setCapture(null); } }}>
        <Tabs value={tab} onValueChange={(v) => { setCapture(null); onTab(v as SettingsTab); }} className="flex min-h-0 flex-1 flex-col">
          <TabsList className="px-3.5">
            <TabsTrigger value="agents" data-testid="settings-tab-agents">{tl('agents')}</TabsTrigger>
            <TabsTrigger value="presets" data-testid="settings-tab-presets">{tl('presets')}</TabsTrigger>
            <TabsTrigger value="keys" data-testid="settings-tab-keys">{tl('shortcuts')}</TabsTrigger>
            <TabsTrigger value="look" data-testid="settings-tab-look">{tl('look')}</TabsTrigger>
          </TabsList>
          <TabsContent value="agents" className="overflow-auto px-3.5 py-3"><AgentsTab /></TabsContent>
          <TabsContent value="presets" className="flex flex-col px-3.5 py-3 data-[state=inactive]:hidden"><PresetsTab /></TabsContent>
          <TabsContent value="keys" className="flex flex-col px-3.5 py-3 data-[state=inactive]:hidden">
            <KeysTab overrides={overrides} onChange={onChange} capture={capture} setCapture={setCapture} />
          </TabsContent>
          <TabsContent value="look" className="px-3.5 py-3">
            <div className="flex items-center justify-between gap-2 text-sm"><span>{tl('theme')}</span><ThemeSwitch /></div>
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-3 text-sm">
              <span>{tl('board')}</span>
              <Button asChild><a href="/board">{tl('open')}</a></Button>
            </div>
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-3 text-sm">
              <span>{tl('language')} · Language</span>
              <div role="radiogroup" aria-label="Language" className="flex gap-1" data-testid="settings-locale">
                {(['ko', 'en'] as TheiaLocale[]).map((l) => (
                  <Button key={l} role="radio" aria-checked={locale === l} data-testid={`settings-locale-${l}`}
                    variant={locale === l ? 'primary' : 'ghost'} onClick={() => setLocale(l)} lang={l}>
                    {l === 'ko' ? '한국어' : 'English'}
                  </Button>
                ))}
              </div>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
