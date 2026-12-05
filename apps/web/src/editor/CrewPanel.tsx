import type { JobReceipt } from '../../../../contracts/editor-presence.ts';
import { withReceipts } from './agentPresenceSchedule.ts';
import { theiaBaseFingerprint } from './theiaAgentReview.ts';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Clock, Languages, LoaderCircle, Pencil } from 'lucide-react';
import { CAPTION_LANGS, type CaptionLang, type EditorProject } from '../../../../contracts/editor.ts';
import { api, errorText } from '../lib/api.ts';
import { mappingHint, nativeCatalog, nativeVia, runtimeOf, type RuntimeInfo } from './nativeModels.ts';
import { useConnections } from './connections.ts';
import { modelsFor, modelUsable, assignedModel as assigned, subscriptionOf, useAgentSettings, viaOf, type AgentEffort, type AgentProvider, type AgentRole, type AgentSettingsData } from './agentSettings.tsx';
import {
  DirectorPanel,
  agentJobPath,
  TheiaAgentHeader,
  ContextTurnConsent,
  useContextGrant,
  ErrorRow,
  IdeaMenu,
  ROLE_COPY,
  ROLE_IDS,
  RunButton,
  ShareToggles,
  restoreFromDirector,
  sanitizeForDirector,
  type ChangeGroup,
  type DirectorProposal,
  type DirectorRoleId,
} from './DirectorPanel.tsx';
import './dock.css';
import './crew.css';
import { tr, useTheiaLocale } from './theiaLocale.ts';
import { CREW_LANGS, explainCrewRoute, resolveCrewRoles, routeCrewPrompt, type CrewPreset, type CrewRole } from '../../../../contracts/crew-command.ts';
import { Button, Checkbox, Field, Input, Popover, PopoverContent, PopoverTrigger, Select, Textarea, Tip, cn } from './ui/index.ts';

/* Crew composer: the default view of the 에이전트 tab. Role chips (multi-select) → ONE crew job (POST /editor/crew/jobs),
 * one model call per selected role. 전체 is exclusive and runs the single whole-edit director (DirectorPanel).
 * Nothing is sent before 맡기기; polling exists only for a job this tab started. */

export type CrewLane = 'video' | 'audio' | 'caption' | 'graphic' | 'music' | 'marker';
export type CrewStep = { op: string; summary: string; target?: { clipId?: string; seqStartMs?: number; seqEndMs?: number; lane: CrewLane } };
/** `partial`: some windows of a long run failed and the rest are in the proposal. The server may add states: anything unknown is shown as neutral, never as a failure. */
export type CrewAgentState = 'waiting' | 'thinking' | 'acting' | 'done' | 'partial' | 'failed';
/** Provider calls of one role: long footage is worked in windows, one call each. */
export type CrewCalls = { planned: number; done: number };
export type CrewAgent = { role: string; title: string; provider: string; model: string; color: string; state: CrewAgentState; activity: string; steps: CrewStep[]; error?: string; calls?: CrewCalls; failedWindows?: number[] };
export type CrewJob = { id: string; projectId?:string; contextTurns?:2; maxProviderCalls?:number; providerCalls?:number; events?:JobReceipt[]; status: 'running' | 'ready' | 'failed' | 'cancelled'; message: string; agents: CrewAgent[]; proposal?: DirectorProposal; error?: string };
export type CrewOverride = { provider?: string; model?: string; effort?: AgentEffort };
export type CrewRequest = {
  projectId?:string;
  baseFingerprint?: string;
  contextTurns?: 2;
  project: EditorProject;
  roles: DirectorRoleId[];
  instruction: string;
  shareFrames: boolean;
  shareText: boolean;
  consent: true;
  overrides?: Partial<Record<DirectorRoleId, CrewOverride>>;
  /** Target languages, only with the translate role. */
  languages?: CaptionLang[];
};

/** Translation targets with their own names. */
export const LANGUAGE_NAMES: Record<CaptionLang, string> = { en: 'English', ko: '한국어', ja: '日本語', zh: '中文', es: 'Español', de: 'Deutsch', fr: 'Français', vi: 'Tiếng Việt', id: 'Bahasa Indonesia', pt: 'Português' };
/** English when the captions look Korean, Korean otherwise. */
export function defaultLanguage(p: Pick<EditorProject, 'captions'>): CaptionLang {
  const text = p.captions.map((c) => c.text).join('').replace(/[\s\d\p{P}]/gu, '');
  const hangul = text.match(/[\uac00-\ud7a3]/g)?.length ?? 0;
  return text.length > 0 && hangul / text.length > 0.3 ? 'en' : 'ko';
}
const cleanLanguages = (v: readonly string[]) => CAPTION_LANGS.filter((l) => v.includes(l));

/* Cost before running: POST /editor/crew/plan answers with the provider calls per role (no provider is touched). */
export type CrewPlan = { total: number; rows: { role: string; planned: number }[]; estimated?: boolean };
const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** Defensive read of the plan; null when it does not describe the asked roles. */
export function parsePlan(v: unknown, roles: readonly string[]): CrewPlan | null {
  const list = (v as { calls?: unknown } | null)?.calls;
  if (!Array.isArray(list)) return null;
  const rows = roles.flatMap((role) => {
    const planned = count((list.find((x) => (x as { role?: unknown } | null)?.role === role) as { planned?: unknown } | undefined)?.planned);
    return planned === null ? [] : [{ role, planned }];
  });
  if (rows.length !== roles.length) return null;
  return { total: count((v as { total?: unknown }).total) ?? rows.reduce((n, r) => n + r.planned, 0), rows };
}
/** No plan route (older API) or no answer yet: one call per role. */
export const fallbackPlan = (roles: readonly string[]): CrewPlan => ({ total: roles.length, rows: roles.map((role) => ({ role, planned: 1 })), estimated: true });
/** Tooltip of the cost: calls per role ("컷 1 · 번역 3"). */
export const planTip = (plan: CrewPlan) => plan.rows.map((r) => `${ROLE_COPY[r.role as DirectorRoleId]?.label ?? r.role} ${r.planned}`).join(' · ') || tr('호출 없음', 'No calls');
/** Window progress of an agent ("2/3"); '' when it works in one call. */
export function callProgress(a: Pick<CrewAgent, 'calls'>) {
  const planned = count(a.calls?.planned), done = count(a.calls?.done);
  return planned !== null && planned > 1 ? `${Math.min(done ?? 0, planned)}/${planned}` : '';
}

const assignedModel = (data: AgentSettingsData | null, role: DirectorRoleId) => assigned(data, role as AgentRole);
/** Pill text: what the owner pays for (not the transport) · the model's human label. */
export function pillLabel(p: AgentProvider | null | undefined, model: string) {
  const label = p?.models.find((m) => m.id === model)?.label || model;
  return [p ? subscriptionOf(p) : '', label].filter(Boolean).join(' · ') || tr('기본', 'Default');
}

const MODEL_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
const cleanOverride = (o: CrewOverride | undefined): CrewOverride | null => {
  if (!o) return null;
  const out: CrewOverride = {};
  if (o.provider) out.provider = o.provider;
  if (o.model && MODEL_RE.test(o.model)) out.model = o.model;
  if (o.effort) out.effort = o.effort;
  return Object.keys(out).length ? out : null;
};
/** Crew requests use a fixed role order and sanitized project. These switches govern what this composer can ask
 * to share for a job. The server narrows evidence again for every selected role and window. Overrides are per role.
 * Translation needs the caption words: without the text opt-in (or a language) the translate role is left out. */
export function crewRequest(
  p: EditorProject,
  roles: readonly DirectorRoleId[],
  instruction: string,
  share: { text: boolean; frames: boolean },
  overrides: Partial<Record<DirectorRoleId, CrewOverride>> = {},
  languages: readonly string[] = [],
  contextTurns?: 2,
): CrewRequest {
  const langs = cleanLanguages(languages);
  const picked = ROLE_IDS.filter((r) => roles.includes(r) && (r !== 'translate' || (share.text && langs.length > 0)));
  const shareText = share.text && (picked.includes('caption') || picked.includes('translate')),
    shareFrames = share.frames && picked.includes('motion');
  const over = Object.fromEntries(picked.flatMap((r) => { const o = cleanOverride(overrides[r]); return o ? [[r, o]] : []; }));
  return {
    project: sanitizeForDirector(p, shareText),
    roles: picked,
    instruction: instruction.trim(),
    shareFrames,
    shareText,
    consent: true,
    ...(contextTurns === 2 ? { contextTurns } : {}),
    ...(Object.keys(over).length ? { overrides: over } : {}),
    ...(picked.includes('translate') ? { languages: langs } : {}),
  };
}

/** What another surface (스타일 tab Auto) may ask of the mounted composer. */
export type StartCrewOptions = { roles: readonly string[]; message?: string; languages?: readonly string[] };
let mounted: ((o: StartCrewOptions) => boolean) | null = null;
/** Select the roles, fill the request and start ONE crew run on the mounted composer (the same consent, plan and
 * proposal path as the button). false = not started (no composer, busy, blocked, or no usable role). */
export function startCrew(o: StartCrewOptions): boolean {
  return mounted ? mounted(o) : false;
}
/** Changes grouped per agent for the proposal view; a failed agent keeps its row with the hint. */
export function crewGroups(job: Pick<CrewJob, 'agents'>): ChangeGroup[] {
  return job.agents.map((a) => ({ title: a.title, color: a.color, lines: a.steps.map((s) => s.summary), ...((a.state === 'failed' || a.state === 'partial') && a.error ? { error: a.error } : {}) }));
}
const STATE_LABEL: Record<CrewAgentState, string> = { waiting: '대기', thinking: '구상', acting: '편집', done: '완료', partial: '일부 완료', failed: '실패' };
const STATE_EN: Record<CrewAgentState, string> = { waiting: 'Waiting', thinking: 'Planning', acting: 'Editing', done: 'Done', partial: 'Partly done', failed: 'Failed' };
export const ACTIVITY_REVERT_MS = 1500;
/** Text beside an agent: its latest edit while it is fresh, else the state's own phrase. */
export function activityText(a: Pick<CrewAgent, 'activity' | 'state'>, flash: string | null) {
  return flash ?? (a.activity || (STATE_LABEL[a.state] ? tr(STATE_LABEL[a.state], STATE_EN[a.state]) : ''));
}

function StateIcon({ state }: { state: CrewAgentState }) {
  const c = 'size-3.5 shrink-0';
  if (state === 'waiting') return <Clock className={cn(c, 'text-fg-3')} aria-label={tr('대기', 'Waiting')} />;
  if (state === 'thinking') return <LoaderCircle className={cn(c, 'dk-spin text-fg-2')} aria-label={tr('구상 중', 'Planning')} />;
  if (state === 'acting') return <Pencil className={cn(c, 'text-fg')} aria-label={tr('편집 중', 'Editing')} />;
  if (state === 'done') return <Check className={cn(c, 'text-ok')} aria-label={tr('완료', 'Done')} />;
  if (state === 'partial') return <CircleAlert className={cn(c, 'text-warn')} aria-label={tr('일부 완료', 'Partly done')} />;
  if (state === 'failed') return <CircleAlert className={cn(c, 'text-danger')} aria-label={tr('실패', 'Failed')} />;
  // A state this build does not know: neutral, not an error.
  return <Clock className={cn(c, 'text-fg-3')} aria-label={tr('상태 알 수 없음', 'Unknown state')} />;
}
const pill = 'h-5 min-w-0 max-w-32 truncate rounded-full border border-line px-1.5 text-xs leading-none text-fg-2';

function AgentRow({ agent, data }: { agent: CrewAgent; data: AgentSettingsData | null }) {
  const provider = data?.providers.find((x) => x.id === agent.provider) ?? null;
  const label = agent.model || provider ? pillLabel(provider, agent.model) : '',
    progress = callProgress(agent);
  const [flash, setFlash] = useState<string | null>(null);
  const seen = useRef(agent.steps.length);
  useEffect(() => {
    if (agent.steps.length <= seen.current) {
      seen.current = agent.steps.length;
      return;
    }
    seen.current = agent.steps.length;
    setFlash(agent.steps[agent.steps.length - 1]!.summary);
    const t = setTimeout(() => setFlash(null), ACTIVITY_REVERT_MS);
    return () => clearTimeout(t);
  }, [agent.steps.length]);
  const failed = agent.state === 'failed';
  return (
    <li className="flex h-(--h-ctl) min-w-0 items-center gap-1.5 text-sm" data-testid={'crew-agent-' + agent.role} data-state={agent.state}>
      <i className="size-2 shrink-0 rounded-full" style={{ background: agent.color }} />
      <span className="shrink-0 font-medium text-fg">{agent.title}</span>
      {label && <span className={cn(pill, 'inline-flex items-center')} data-testid="crew-agent-model">{label}</span>}
      {progress && <span className="shrink-0 text-xs text-fg-2 tabular-nums" data-testid="crew-progress" aria-label={tr(`구간 ${progress}`, `Segment ${progress}`)}>{progress}</span>}
      <span className={cn('min-w-0 flex-1 truncate text-xs', failed ? 'text-danger' : agent.state === 'partial' ? 'text-warn' : 'text-fg-2')} data-testid="crew-activity" title={failed || agent.state === 'partial' ? agent.error : undefined}>
        {failed ? agent.error || agent.activity : activityText(agent, flash)}
      </span>
      <StateIcon state={agent.state} />
    </li>
  );
}

export function ModelPill(p: { role: DirectorRoleId; data: AgentSettingsData; value: CrewOverride | undefined; disabled: boolean; onChange: (v: CrewOverride | undefined) => void; /** Test id prefix; the centre composer mounts its own pills. */ idPrefix?: string }) {
  const pid = p.idPrefix ?? 'crew';
  const mapped = assignedModel(p.data, p.role);
  const providerId = p.value?.provider ?? mapped?.providerId ?? p.data.recommended ?? '';
  const provider = p.data.providers.find((x) => x.id === providerId) ?? null;
  const model = p.value?.model ?? (p.value?.provider ? provider?.defaultModel : (mapped?.model ?? provider?.defaultModel)) ?? '';
  const effort = p.value?.effort ?? (p.value?.provider ? undefined : mapped?.effort);
  const set = (next: CrewOverride) => p.onChange({ ...p.value, ...next });
  const subs = p.data.providers;
  const native = nativeCatalog(subs);
  const shown = provider ? pillLabel(provider, model) : providerId ? providerId + tr(' · 사용 불가', ' · unavailable') : tr('모델 선택', 'Select model');
  const twice = (x: AgentProvider) => subs.filter((y) => subscriptionOf(y) === subscriptionOf(x)).length > 1;
  return (
    <Popover>
      <Tip label={shown} side="top">
        <PopoverTrigger asChild>
          <Button variant="ghost" className={cn(pill, 'shrink justify-start', p.value && 'border-line-2 text-fg')} data-testid={pid + '-model-' + p.role} aria-label={tr(`${ROLE_COPY[p.role].label} 모델 ${shown}`, `${ROLE_COPY[p.role].label} model ${shown}`)} disabled={p.disabled}>
            <span className="min-w-0 truncate">{shown}</span>
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent className="flex flex-col gap-2.5" data-testid={pid + '-override'}>
        <Field label={native ? tr('로컬 모델 연결', 'Local model connection') : tr('구독', 'Subscription')}>
          <Select
            aria-label={native ? tr('로컬 모델 연결', 'Local model connection') : tr('구독', 'Subscription')}
            data-testid={pid + '-override-provider'}
            placeholder={tr('연결 없음', 'No connection')}
            value={providerId || undefined}
            onValueChange={(v) => p.onChange({ provider: v })}
            options={[...(providerId && !provider ? [{value:providerId, label:providerId, disabled:true}] : []), ...subs.map((x) => ({ value: x.id, label: subscriptionOf(x) + (twice(x) ? ` · ${viaOf(x)}` : ''), disabled: !x.available }))]}
          />
        </Field>
        <Tip label={tr('이 담당이 쓸 모델', 'Model for this role')} side="left">
          <Field label={tr('모델', 'Model')}>
            {native ? <Select data-testid={pid + '-override-model'} aria-label={tr('모델', 'Model')} value={model || undefined} disabled={!provider?.available} placeholder={tr('모델 없음', 'No model')} options={provider ? modelsFor(provider).map(m => ({value:m.id, label:m.label, disabled:m.enabled === false})) : []} onValueChange={v => p.onChange({provider:providerId, model:v})} /> : <><Input data-testid={pid + '-override-model'} aria-label={tr('모델', 'Model')} list={pid + '-models-' + p.role} placeholder={provider?.defaultModel || tr('기본', 'Default')} maxLength={80} value={p.value?.model ?? ''} aria-invalid={!!p.value?.model && !MODEL_RE.test(p.value.model)} onChange={(e) => set({ model: e.target.value.trim() || undefined })} />
            <datalist id={pid + '-models-' + p.role}>{provider?.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</datalist></>}
          </Field>
        </Tip>
        {native && providerId && !modelUsable(provider, model) && <p className="text-xs text-warn">{mappingHint(providerId)}</p>}
        {!!provider?.efforts.length && (
          <Tip label={tr('높을수록 느리고 사용량 증가', 'Higher is slower and uses more')} side="left">
            <Field label={tr('추론', 'Reasoning')}>
              <Select aria-label={tr('추론', 'Reasoning')} data-testid={pid + '-override-effort'} placeholder={tr('기본', 'Default')} value={effort} onValueChange={(v) => set({ effort: v })} options={provider.efforts.map((e) => ({ value: e, label: e }))} />
            </Field>
          </Tip>
        )}
        <Button variant="ghost" className="self-end" disabled={!p.value} onClick={() => p.onChange(undefined)}>
          {tr('기본값', 'Defaults')}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

function LanguagePicker(p: { value: CaptionLang[]; disabled: boolean; onChange: (v: CaptionLang[]) => void }) {
  return (
    <Popover>
      <Tip label={tr('번역할 언어', 'Target languages')} side="top">
        <PopoverTrigger asChild>
          <Button variant="ghost" className="shrink-0 px-1.5" data-testid="crew-languages" aria-label={tr(`번역할 언어 ${p.value.map((l) => LANGUAGE_NAMES[l]).join(', ') || '없음'}`, `Target languages ${p.value.map((l) => LANGUAGE_NAMES[l]).join(', ') || tr('없음', 'None')}`)} disabled={p.disabled}>
            <Languages />
            <span className="max-w-16 truncate">{p.value.join(' ') || '–'}</span>
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent side="top" className="grid grid-cols-2 gap-x-3 gap-y-1.5" role="group" aria-label={tr('번역할 언어', 'Target languages')} data-testid="crew-language-list">
        {CAPTION_LANGS.map((l) => (
          <label key={l} className="flex min-w-0 cursor-pointer items-center gap-1.5 text-sm text-fg">
            <Checkbox data-testid={'crew-language-' + l} checked={p.value.includes(l)} onCheckedChange={(on) => p.onChange(CAPTION_LANGS.filter((x) => (x === l ? on === true : p.value.includes(x))))} />
            <span className="truncate" lang={l}>{LANGUAGE_NAMES[l]}</span>
          </label>
        ))}
      </PopoverContent>
    </Popover>
  );
}

type Props = {
  project: EditorProject;
  projectId: string;
  /** Local tool busy or a proposal under review: nothing may start. */
  blocked: boolean;
  latest: () => EditorProject | null;
  onBusy: (busy: boolean) => void;
  /** Every poll of a running crew (and null when it is cleared): the timeline replays `agents[].steps`. */
  onCrewChange?: (job: CrewJob | null) => void;
  onPreview: (proposal: DirectorProposal, base: EditorProject) => boolean;
  onCreate: (project: EditorProject) => Promise<void>;
  /** Tests: poll interval and plan debounce. */
  pollMs?: number;
  planMs?: number;
};
type Choice = 'all' | DirectorRoleId[];

/* Prompt presets: crew tools over REST (/editor/tools/*_crew_preset). A missing route (older server, tool not
 * registered) hides the presets; routing still works locally from the shared module. */
const tool = <T,>(name: string, args: Record<string, unknown> = {}) => api.post<T>('/editor/tools/' + name, args);
export function PresetMenu(p: { prompt: string; roles: DirectorRoleId[] | null; languages: CaptionLang[]; disabled: boolean; onApply: (x: CrewPreset) => void; /** Test id prefix; the centre composer mounts a second menu. */ idPrefix?: string }) {
  const id = p.idPrefix ?? 'crew';
  const { t } = useTheiaLocale();
  const [list, setList] = useState<CrewPreset[] | null>(null), [name, setName] = useState(''), [err, setErr] = useState('');
  const load = () => tool<{ presets: CrewPreset[] }>('list_crew_presets').then((r) => setList(Array.isArray(r?.presets) ? r.presets : [])).catch(() => setList(null));
  useEffect(() => { void load(); }, []);
  if (!list) return null;
  const save = async () => {
    setErr('');
    try { await tool('save_crew_preset', { name: name.trim(), prompt: p.prompt, ...(p.roles ? { roles: p.roles } : {}), ...(p.roles?.includes('translate') && p.languages.length ? { languages: p.languages } : {}) }); setName(''); await load(); }
    catch (e) { setErr(errorText(e)); }
  };
  const remove = async (x: CrewPreset) => { setErr(''); try { await tool('delete_crew_preset', { id: x.id }); await load(); } catch (e) { setErr(errorText(e)); } };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" className="shrink-0 px-1.5" data-testid={id + '-presets'} disabled={p.disabled}>{t('프리셋', 'Presets')}</Button>
      </PopoverTrigger>
      <PopoverContent side="top" className="crew-presets flex flex-col gap-1.5" data-testid={id + '-preset-list'}>
        {!list.length && <span className="text-xs text-fg-2">{t('저장한 프리셋 없음', 'No saved presets')}</span>}
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {list.map((x) => (
            <li key={x.id} className="flex min-w-0 items-center gap-1">
              <Button variant="ghost" className="min-w-0 flex-1 justify-start truncate" data-testid={id + '-preset-apply-' + x.id} title={x.prompt} onClick={() => p.onApply(x)}>{x.name}</Button>
              <span className="crew-preset-roles">{x.roles ? x.roles.map((r) => ROLE_COPY[r as DirectorRoleId]?.label ?? r).join('·') : t('자동', 'Auto')}</span>
              <Button variant="ghost" className="px-1" data-testid={id + '-preset-delete-' + x.id} aria-label={t(tr(`${x.name} 삭제`, `Remove ${x.name}`), `Delete ${x.name}`)} onClick={() => void remove(x)}>×</Button>
            </li>
          ))}
        </ul>
        <div className="flex min-w-0 items-center gap-1">
          <Input data-testid={id + '-preset-name'} aria-label={t('프리셋 이름', 'Preset name')} placeholder={t('이름', 'Name')} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          <Button variant="ghost" data-testid={id + '-preset-save'} disabled={!name.trim() || !p.prompt.trim()} onClick={() => void save()}>{t('저장', 'Save')}</Button>
        </div>
        <small className="text-xs text-fg-3">{t('요청·담당·언어만 저장합니다. 공유와 동의는 실행할 때마다 직접 켭니다.', 'Saves prompt, roles and languages only. Sharing and consent are chosen on each run.')}</small>
        {err && <small className="text-xs text-danger" data-testid={id + '-preset-error'}>{err}</small>}
      </PopoverContent>
    </Popover>
  );
}
type Ask = { roles: DirectorRoleId[]; brief: string; text: boolean; frames: boolean; languages: CaptionLang[]; contextTurns?: 2 };

export type CrewControllerProps = Omit<Props, 'onCreate'>;
/** The ONE crew composer state machine: prompt, routing, roles, sharing opt-ins, plan (cost), start / poll / cancel and
 * the proposal hand-off. CrewPanel (right dock) and PromptComposer (centre) are two views of the same instance when
 * they sit under a CrewControllerProvider; a lone CrewPanel creates its own. */
export function useCrewController({ project, projectId, blocked, latest, onBusy, onCrewChange, onPreview, pollMs = 700, planMs = 400 }: CrewControllerProps) {
  const { data, loading } = useAgentSettings();
  const connections = useConnections();
  const [choice, setChoice] = useState<Choice>(['cut']);
  /** true: typing the prompt re-routes the roles. A chip click is a manual override and switches it off. */
  const [auto, setAuto] = useState(true);
  const [draft, setDraft] = useState<string | null>(null),
    [shareText, setShareText] = useState(false),
    [shareFrames, setShareFrames] = useState(false),
    [picked, setPicked] = useState<CaptionLang[] | null>(null),
    [overrides, setOverrides] = useState<Partial<Record<DirectorRoleId, CrewOverride>>>({});
  const [job, setJob] = useState<CrewJob | null>(null),
    [running, setRunning] = useState(false),
    [error, setError] = useState<{ message: string; stale?: boolean } | null>(null),
    [directorBusy, setDirectorBusy] = useState(false),
    [planned, setPlanned] = useState<{ key: string; base: EditorProject; plan: CrewPlan } | null>(null);
  const run = useRef(0),
    jobId = useRef<{id:string; projectId?:string} | null>(null),
    pendingStart = useRef<{cancelledAt:number|null} | null>(null),
    lastProject = useRef(projectId),
    crewRef = useRef(onCrewChange),
    busyRef = useRef(onBusy),
    planOff = useRef(false);
  crewRef.current = onCrewChange;
  busyRef.current = onBusy;
  const all = choice === 'all';
  const roles = all ? [] : ROLE_IDS.filter((r) => choice.includes(r));
  const busy = running || directorBusy;
  useEffect(() => busyRef.current(busy), [busy]);
  const brief = draft ?? (roles[0] ? ROLE_COPY[roles[0]].presets[0]!.text : '');
  const languages = picked ?? [defaultLanguage(project)];
  const translating = roles.includes('translate');
  const route = routeCrewPrompt(brief), resolved = resolveCrewRoles(route, auto ? null : (roles as CrewRole[]));
  function typed(text: string) {
    setDraft(text);
    if (!auto || busy) return;
    const r = routeCrewPrompt(text);
    // No match: keep the current roles (never a guessed default). Sharing is never switched on by routing.
    if (r.roles.length) setChoice(r.roles as DirectorRoleId[]);
    if (r.languages.length) setPicked(r.languages as CaptionLang[]);
  }
  function applyPreset(x: CrewPreset) {
    if (busy) return;
    setError(null);
    setDraft(x.prompt);
    const r = resolveCrewRoles(routeCrewPrompt(x.prompt), x.roles);
    setAuto(!x.roles);
    if (r.roles.length) setChoice(r.roles as DirectorRoleId[]);
    const langs = (x.languages?.length ? x.languages : routeCrewPrompt(x.prompt).languages).filter((l) => (CREW_LANGS as readonly string[]).includes(l)) as CaptionLang[];
    if (langs.length) setPicked(langs);
  }
  const [pin,setPin]=useState<number|null>(null); const pinned=useRef<number|null>(null), observedId=useRef<string|null>(null);
  const report = (j: CrewJob | null) => {
    if((j?.id??null)!==observedId.current){pinned.current=null;setPin(null);observedId.current=j?.id??null;}
    setJob(j);
    crewRef.current?.(j?.events ? {...j,agents:withReceipts(j.agents,j.events,j.status==='running',pinned.current)}:j);
  };

  function toggle(id: DirectorRoleId | 'all') {
    if (busy) return;
    setError(null);
    setAuto(false);
    if (id === 'all') return setChoice('all');
    const cur = choice === 'all' ? [] : choice;
    const next = cur.includes(id) ? cur.filter((r) => r !== id) : [...cur, id];
    if (!next.length) return;
    // Translation works on the caption words, so picking it switches the text opt-in on (the toggle says why).
    if (id === 'translate' && next.includes('translate')) setShareText(true);
    setChoice(next);
  }
  function cancel(message = '', stale = false) {
    run.current++;
    if (pendingStart.current) pendingStart.current.cancelledAt = run.current;
    const job = jobId.current;
    jobId.current = null;
    if (job) { const gen=run.current;void api.delete<CrewJob>(agentJobPath('crew', job.id, job.projectId)).then(j=>{if(run.current===gen && j.events) report(j);}).catch(e=>{if(run.current===gen)setError({message:errorText(e)});}); }
    setRunning(false);
    report(null);
    setError(message ? { message, stale } : null);
  }
  // Observe jobs from another tab or the local CLI; reconnect never applies a proposal or cancels a server job.
  useEffect(()=>{let disposed=false,timer:ReturnType<typeof setTimeout>;const previous=lastProject.current;
    lastProject.current=projectId; if(previous!==projectId){setShareText(false);setShareFrames(false);setPicked(null);setError(null);setRunning(false);report(null);}
    let lastKey='';const discover=async()=>{const gen=run.current;
      try{if(!jobId.current){const result=await api.get<{job:CrewJob|null}>('/editor/crew/jobs/latest?projectId='+encodeURIComponent(projectId));
        if(disposed||gen!==run.current||jobId.current)return;const j=result?.job;
        if(j&&j.projectId===projectId){const key=[j.id,j.status,j.events?.at(-1)?.seq].join(':');if(key!==lastKey){lastKey=key;report(j);} }else if(result?.job===null&&lastKey){lastKey='';report(null);}
      }}catch{/* Lost connection: keep last receipt as history; never submit another job. */}finally{if(!disposed)timer=setTimeout(discover,Math.max(1200,pollMs));}};
    void discover();return()=>{disposed=true;clearTimeout(timer);run.current++;jobId.current=null;};
  },[projectId,pollMs]);

  // Cost line: ask the local server how many provider calls this selection means. Local only, no provider, debounced.
  const textOn = shareText && (roles.includes('caption') || translating),
    framesOn = shareFrames && roles.includes('motion');
  const planKey = all || !project.clips.length || (translating && !textOn) ? '' : JSON.stringify([projectId, roles, textOn, framesOn, translating ? languages : []]);
  const planDoc = useRef(project);
  planDoc.current = project;
  useEffect(() => {
    if (!planKey || planOff.current || busy) return;
    let live = true;
    const t = setTimeout(() => {
      const base = planDoc.current;
      const { consent: _c, overrides: _o, instruction: _i, ...body } = crewRequest(base, roles, '', { text: textOn, frames: framesOn }, {}, languages);
      api
        .post<unknown>('/editor/crew/plan', body)
        .then((v) => {
          const plan = parsePlan(v, body.roles);
          if (live && plan) setPlanned({ key: planKey, base, plan });
        })
        .catch((e) => {
          // Older API without the route: keep the one-call-per-role estimate and stop asking.
          if ((e as { status?: number } | null)?.status === 404) planOff.current = true;
        });
    }, planMs);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [planKey, busy, project]);
  const plan = planned && planned.key === planKey && planned.base === project ? planned.plan : fallbackPlan(roles);

  function unavailableRole(selected: readonly DirectorRoleId[]) {
    return selected.find(r => {
      if (!data) return false;
      const mapped = assignedModel(data,r), override = overrides[r];
      const id = override?.provider ?? mapped?.providerId;
      const p = data.providers.find(x => x.id === id), model = override?.model ?? (id === mapped?.providerId ? mapped?.model : undefined);
      return !modelUsable(p, model) || (!!nativeVia(id) && !!(override?.effort ?? (id === mapped?.providerId ? mapped?.effort : undefined))) || connections.data?.providers.find(x => x.id === id)?.enabled === false;
    });
  }
  async function start(ask: Ask = { roles, brief, text: shareText, frames: shareFrames, languages }) {
    if (loading || busy || blocked || !ask.roles.length || !ask.brief.trim() || !project.clips.length) return false;
    const base = project,
      index = ++run.current,
      live = () => run.current === index;
    const body = crewRequest(base, ask.roles, ask.brief, { text: ask.text, frames: ask.frames }, overrides, ask.languages, ask.contextTurns);
    if (!body.roles.length || unavailableRole(body.roles)) return false;
    const attempt = {cancelledAt:null as number|null};
    pendingStart.current = attempt;
    setError(null);
    setRunning(true);
    report(null);
    const done = () => {
      jobId.current = null;
      setRunning(false);
      setShareText(false);
      setShareFrames(false);
    };
    void (async () => {
      try {
        const baseFingerprint = await theiaBaseFingerprint(base);
        if (!live()) return;
        if (latest() !== base) { done(); return setError({ stale: true, message: tr('편집본이 바뀌어서 모델을 호출하지 않았습니다.', 'The edit changed. No model call was made.') }); }
        let j = await api.post<CrewJob>('/editor/crew/jobs', {...body, projectId, nativeOnly:true, ...(baseFingerprint ? {baseFingerprint} : {})});
        if (!live()) {
          // An explicit stop can arrive after the POST, before its job id is known. A project switch alone is not a stop.
          if (attempt.cancelledAt !== null && j.status === 'running' && (j.projectId === undefined || j.projectId === projectId)) {
            try { await api.delete(agentJobPath('crew', j.id, j.projectId)); }
            catch (e) { if (run.current === attempt.cancelledAt) setError({message:errorText(e)}); }
          }
          return;
        }
        if (pendingStart.current === attempt) pendingStart.current = null;
        if (j.projectId !== undefined && j.projectId !== projectId) { done(); return setError({stale:true,message:tr('다른 프로젝트의 크루 응답을 열지 않았습니다.', 'Ignored a crew response for a different project.')}); }
        // Current servers echo the submitted project id. An old unscoped start keeps its historical by-id URL.
        const job = {id:j.id, projectId:j.projectId};
        jobId.current = job;
        report(j);
        while (j.status === 'running') {
          await new Promise((r) => setTimeout(r, pollMs));
          if (!live()) return;
          j = await api.get<CrewJob>(agentJobPath('crew', job.id, job.projectId));
          if (!live()) return;
          if (j.id !== job.id || (j.projectId !== undefined && j.projectId !== projectId)) { done(); return setError({stale:true,message:tr('다른 프로젝트의 크루 응답을 열지 않았습니다.', 'Ignored a crew response for a different project.')}); }
          report(j);
        }
        done();
        if (j.status === 'cancelled') return;
        if (j.status === 'failed' || !j.proposal) return setError({ message: j.error || j.message || tr('크루가 편집안을 만들지 못했습니다. 원본은 그대로입니다.', 'The crew could not make an edit. The original is unchanged.') });
        if (latest() !== base) return setError({ stale: true, message: tr('작업 중에 편집본이 바뀌어서 결과를 버렸습니다.', 'The edit changed during the run, so the result was discarded.') });
        const restored = restoreFromDirector(base, j.proposal.project);
        if (!restored) return setError({ message: tr('크루가 이 프로젝트에 맞지 않는 편집안을 돌려주었습니다. 원본은 그대로입니다.', 'The crew returned an edit that does not fit this project. The original is unchanged.') });
        const { role: _r, ...plain } = j.proposal;
        if (!onPreview({ ...plain, project: restored, role: body.roles.map((r) => ROLE_COPY[r].label).join('·'), groups: crewGroups(j) }, base))
          setError({ message: tr('편집안을 띄울 수 없습니다. 다른 제안을 먼저 적용하거나 취소하세요.', 'Cannot show the edit. Apply or cancel the other proposal first.') });
      } catch (e) {
        if (!live()) return;
        done();
        setError({ message: errorText(e) });
      } finally {
        if (pendingStart.current === attempt) pendingStart.current = null;
      }
    })();
    return true;
  }
  // startCrew(): the same path as the button, with the asked roles and request shown in the composer.
  const startRef = useRef<(o: StartCrewOptions) => boolean>(() => false);
  startRef.current = (o) => {
    const asked = ROLE_IDS.filter((r) => o.roles.includes(r));
    if (loading || busy || blocked || !asked.length || !project.clips.length) return false;
    const text = (o.message ?? '').trim() || ROLE_COPY[asked[0]!].presets[0]!.text;
    const langs = o.languages ? CAPTION_LANGS.filter((l) => o.languages!.includes(l)) : languages;
    // A caller cannot opt in to sharing: translation runs only when the owner already switched the text toggle on.
    const usable = asked.filter((r) => r !== 'translate' || (shareText && langs.length > 0));
    if (!usable.length || unavailableRole(usable)) return false;
    setChoice(usable);
    setAuto(false);
    setDraft(text);
    if (o.languages) setPicked(langs);
    void start({ roles: usable, brief: text, text: shareText, frames: shareFrames, languages: langs });
    return true;
  };
  useEffect(() => {
    const fn = (o: StartCrewOptions) => startRef.current(o);
    mounted = fn;
    return () => {
      if (mounted === fn) mounted = null;
    };
  }, []);

  const unavailable = unavailableRole(roles);
  const why = !project.clips.length
    ? tr('클립 없음', 'No clips')
    : blocked && !busy
      ? tr('제안 검토 중', 'Reviewing proposal')
      : unavailable
        ? (nativeCatalog(data?.providers) ? mappingHint(overrides[unavailable]?.provider ?? assignedModel(data, unavailable)?.providerId ?? ROLE_COPY[unavailable].label) : tr(`${ROLE_COPY[unavailable].label} 모델 연결 없음`, `${ROLE_COPY[unavailable].label}: no model connection`))
        : translating && !project.captions.length
          ? tr('번역할 자막 없음', 'No captions to translate')
          : translating && !shareText
            ? tr('번역은 자막 글자 필요', 'Translation needs caption text')
            : translating && !languages.length
              ? tr('번역할 언어 없음', 'No target language')
              : !brief.trim()
                ? tr('요청을 입력하세요', 'Enter a request')
                : '';
  const disabled = !!loading || busy || blocked || !roles.length || !!why;
  const working = job?.agents.filter((a) => a.state === 'thinking' || a.state === 'acting') ?? [];
  const who = working.length === 1 ? working[0]!.title : working.length > 1 ? tr(`${working.length}명 작업`, `${working.length} working`) : tr('준비', 'Ready');
  const autoRoute = () => { if (busy) return; setAuto(true); if (route.roles.length) setChoice(route.roles as DirectorRoleId[]); };
  const togglePin = (seq: number) => { pinned.current = pin === seq ? null : seq; setPin(pinned.current); report(job); };
  return {
    data, draft, all, roles, busy, running, brief, languages, translating, route, resolved, auto, overrides, shareText, shareFrames, job, error, plan, why, disabled, unavailable, who, pin,
    typed, applyPreset, toggle, cancel, start, autoRoute, togglePin, setOverrides, setShareText, setShareFrames, setPicked, setDraft, setError, setDirectorBusy,
    awaitingJob: running && !jobId.current,
  };
}
export type CrewController = ReturnType<typeof useCrewController>;
const CrewCtx = createContext<CrewController | null>(null);
/** Share one controller between the dock panel and the centre composer. */
export function CrewControllerProvider({ children, ...props }: CrewControllerProps & { children: ReactNode }) {
  return <CrewCtx.Provider value={useCrewController(props)}>{children}</CrewCtx.Provider>;
}
/** The shared controller, or null outside a provider. */
export const useCrew = () => useContext(CrewCtx);

export function CrewPanel(props: Props) {
  const shared = useContext(CrewCtx);
  return shared ? <CrewView {...props} c={shared} /> : <OwnCrewPanel {...props} />;
}
function OwnCrewPanel(props: Props) {
  return <CrewView {...props} c={useCrewController(props)} />;
}
function CrewView({ c, project, projectId, blocked, latest, onPreview, onCreate }: Props & { c: CrewController }) {
  const { locale, t } = useTheiaLocale();
  const { data, all, roles, busy, running, brief, languages, translating, route, resolved, auto, overrides, shareText, shareFrames, job, error, plan, why, disabled, who, pin,
    typed, applyPreset, toggle, cancel, start, setOverrides, setShareText, setShareFrames, setPicked, setDraft, setError, setDirectorBusy } = c;
  // A dock grant belongs to this request, not to chat/style/another project or a later retry.
  const grant = useContextGrant(project, JSON.stringify([projectId, brief, roles, overrides, roles.map(r => assignedModel(data,r)?.providerId), data?.settings.roles, plan.total, plan.estimated, languages, shareText, shareFrames, busy, all]));
  const startHere = () => {
    const turns = grant.allowed && !plan.estimated ? 2 as const : undefined;
    grant.set(false);
    void start({roles, brief, text:shareText, frames:shareFrames, languages, contextTurns:turns});
  };
  const native = nativeCatalog(data?.providers);
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo | null>(null);
  const reportedRuntime = runtimeOf(data);
  useEffect(() => {
    if (!native || reportedRuntime) return;
    let current = true;
    void api.get<RuntimeInfo>('/editor/director/status').then(s => { if(current) setRuntimeInfo(s); }).catch(() => {});
    return () => { current=false; };
  },[native, reportedRuntime]);
  const projectedCalls = plan.total * (grant.allowed ? 2 : 1);
  const liveCap = running && job?.contextTurns === 2 ? count(job.maxProviderCalls) : null;
  const liveUsage = liveCap !== null ? t(`모델 ${count(job?.providerCalls) ?? 0} / 최대 ${liveCap}회`, `${count(job?.providerCalls) ?? 0} of ${liveCap} model calls`) : null;
  const budgetTip = liveUsage ?? (grant.allowed ? t(`재분할 포함 최대 ${projectedCalls}회`, `Up to ${projectedCalls} calls, splits included`) : planTip(plan));

  return (
    <section className="flex min-w-0 flex-col gap-2 p-2.5" aria-label={tr('에이전트 크루', 'Agent crew')} data-testid="crew-panel">
      {!all && <TheiaAgentHeader native={native} runtimeInfo={reportedRuntime ? data : runtimeInfo} key={projectId} projectId={projectId} project={project} latest={latest} onPreview={onPreview} blocked={blocked || busy} />}
      <div className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-0.5" role="group" aria-label={tr('맡길 담당', 'Roles to assign')} data-testid="agent-roles">
        {ROLE_IDS.map((id) => (
          <span key={id} className="flex min-w-0 items-center gap-0.5">
            <Button variant="ghost" className="shrink-0 px-2" data-testid={'agent-role-' + id} aria-pressed={!all && roles.includes(id)} disabled={busy} onClick={() => toggle(id)}>
              {ROLE_COPY[id].label}
            </Button>
            {data && <ModelPill role={id} data={data} value={overrides[id]} disabled={busy} onChange={(v) => setOverrides((o) => ({ ...o, [id]: v }))} />}
          </span>
        ))}
        <Tip label={tr('한 번에 전체 편집', 'Full edit in one go')} side="top">
          <Button variant="ghost" className="justify-self-start px-2" data-testid="agent-role-all" aria-pressed={all} disabled={busy} onClick={() => toggle('all')}>
            {tr('전체', 'All')}
          </Button>
        </Tip>
      </div>
      {all && <DirectorPanel project={project} projectId={projectId} blocked={blocked || running} latest={latest} onBusy={setDirectorBusy} onPreview={onPreview} onCreate={onCreate} />}
      {!all && (
        <>
          <Textarea data-testid="crew-brief" aria-label={tr('편집 요청', 'Edit request')} placeholder={tr('요청', 'Request')} value={brief} maxLength={1000} rows={3} disabled={busy} onChange={(e) => typed(e.target.value)} />
          <div className="crew-route" data-testid="crew-route" data-source={resolved.source} aria-live="polite">
            <Button variant="ghost" className="crew-route-mode" data-testid="crew-auto" aria-pressed={auto} disabled={busy} title={t('요청 글에 맞춰 담당을 고릅니다. 담당 버튼을 누르면 수동입니다.', 'Pick roles from the prompt. Clicking a role switches to manual.')} onClick={c.autoRoute}>
              {auto ? t('자동 배정', 'Auto-route') : t('수동 · 자동으로', 'Manual · auto')}
            </Button>
            <ul data-testid="crew-route-why">{explainCrewRoute(route, locale).map((l) => <li key={l}>{l}</li>)}</ul>
            {resolved.source === 'manual' && (resolved.added.length > 0 || resolved.removed.length > 0) && (
              <small data-testid="crew-route-override">{t('수동', 'Manual')}: {[...resolved.added.map((r) => '+' + ROLE_COPY[r as DirectorRoleId].label), ...resolved.removed.map((r) => '−' + ROLE_COPY[r as DirectorRoleId].label)].join(' ')}</small>
            )}
          </div>
          <ContextTurnConsent allowed={grant.allowed} set={grant.set} disabled={busy || !!plan.estimated} needsPlan={plan.estimated} windowed />
          <div className="flex min-w-0 items-center gap-1">
            <PresetMenu prompt={brief} roles={auto ? null : roles} languages={languages} disabled={busy} onApply={applyPreset} />
            <IdeaMenu groups={roles.map((r) => ({ label: ROLE_COPY[r].label, items: ROLE_COPY[r].presets }))} disabled={busy} onPick={setDraft} />
            <ShareToggles
              frames={shareFrames}
              text={shareText}
              onFrames={roles.includes('motion') ? setShareFrames : undefined}
              onText={roles.includes('caption') || translating ? setShareText : undefined}
              textWhy={translating ? tr('번역에 필요', 'Needed for translation') : undefined}
              disabled={busy}
            />
            {translating && <LanguagePicker value={languages} disabled={busy} onChange={setPicked} />}
            <RunButton
              running={running}
              preparing={c.awaitingJob}
              who={who}
              calls={projectedCalls}
              costHint={grant.allowed ? budgetTip : !native && data?.providers.some(p => p.subscription) ? t(`구독 호출 ${projectedCalls}회`, `${projectedCalls} subscription calls`) : undefined}
              disabled={disabled}
              reason={why}
              label={tr(`${roles.map((r) => ROLE_COPY[r].label).join('·')} 담당에게 맡기기`, `Assign to ${roles.map((r) => ROLE_COPY[r].label).join('·')}`)}
              onStart={startHere}
              onStop={() => cancel()}
            />
            <Tip label={budgetTip} side="top">
              <span className="shrink-0 text-xs text-fg-2 tabular-nums" tabIndex={0} data-testid="crew-cost" data-estimated={plan.estimated ? '' : undefined} aria-label={liveUsage ?? (grant.allowed ? budgetTip : tr(`모델 호출 ${plan.total}회: ${planTip(plan)}`, `${plan.total} model calls: ${planTip(plan)}`))}>
                {liveUsage ?? (grant.allowed ? t(`최대 ${projectedCalls}회`, `Up to ${projectedCalls} calls`) : tr(`호출 ${plan.total}회`, `${plan.total} calls`))}
              </span>
            </Tip>
          </div>
          {job && job.agents.length > 0 && (
            <ul className="m-0 flex list-none flex-col p-0" aria-label={tr('담당별 진행', 'Progress by role')} aria-live="polite" data-testid="crew-agents">
              {job.agents.map((a) => <AgentRow key={a.role} agent={a} data={data} />)}
            </ul>
          )}
          {!!job?.events?.length && <details className="ed-receipt-log" data-testid="crew-receipts"><summary title={tr('서버에서 관측한 작업 기록을 펼칩니다.', 'Expands the job log observed on the server.')}>{tr('작업 기록', 'Job log')} <b>{job.events.length}</b><span>{job.status==='running'?tr('실시간', 'Live'):tr('지난 작업', 'Past job')}</span></summary>
            <ol>{[...job.events].reverse().map(e=><li key={e.seq}><button type="button" title={e.target?tr('재생 헤드를 옮기지 않고 이 기록의 위치를 표시합니다.', 'Marks this entry\'s position without moving the playhead.'):tr('위치가 없는 작업 기록입니다.', 'This log entry has no position.')} disabled={!e.target} aria-pressed={pin===e.seq} onClick={()=>c.togglePin(e.seq)}><small>#{e.seq}</small><span>{e.role?job.agents.find(a=>a.role===e.role)?.title+' · ':''}{e.kind==='command.validated'?tr('명령 검증 · ', 'Command check · '):''}{e.label}</span>{e.target?.seqStartMs!==undefined&&<time>{(e.target.seqStartMs/1000).toFixed(1)}s</time>}</button></li>)}</ol></details>}
          {error && <ErrorRow message={error.message} testid={error.stale ? 'director-stale' : 'director-error'} onRetry={startHere} retryDisabled={disabled} onClose={() => setError(null)} />}
        </>
      )}
    </section>
  );
}
