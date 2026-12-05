import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../lib/api.ts';
import { nativeVia, type RuntimeInfo } from './nativeModels.ts';
import { ExternalLink } from 'lucide-react';
import { Button, Tip } from './ui/index.ts';

/** Shapes of GET/PUT /editor/agents/settings (apps/server/src/editor/agent-settings.ts settingsView). */
export type AgentRole = 'director' | 'cut' | 'audio' | 'caption' | 'motion' | 'shorts' | 'translate' | 'color';
export type AgentEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface RoleSetting { provider: string; model?: string; effort?: AgentEffort }
export interface AgentSettings { roles: Partial<Record<AgentRole, RoleSetting>>; showAgentsAtWork: boolean }
export interface AgentProvider {
  id: string; label: string; available: boolean; detail: string; color: string; defaultModel: string;
  efforts: AgentEffort[]; models: { id: string; label: string; suggested?: boolean; enabled?: boolean; reason?: string; frames?: boolean; efforts?: string[] }[];
  listedModels?: { id: string; images?: boolean; efforts?: string[] }[];
  /** Whose plan pays for it (agents3). Absent on an older API: derived from the id by `subscriptionOf`. */
  subscription?: string | null;
  readiness?: 'ready' | 'installed-blocked' | 'not-detected' | 'unavailable' | 'setup_needed';
  inputs?: { text: boolean; frames: boolean; video: boolean };
  /** Local model service, or the route name on a legacy connection. */
  via?: string;
}
export const subscriptionOf = (p: Pick<AgentProvider, 'id' | 'label' | 'subscription'>): string =>
  nativeVia(p.id) || p.subscription || (/^(gjc|codex|openai|chatgpt)/i.test(p.id) ? 'ChatGPT' : /^claude/i.test(p.id) ? 'Claude' : p.id === 'google-antigravity' ? 'Google Antigravity' : p.label);
export const viaOf = (p: Pick<AgentProvider, 'id' | 'label' | 'via'>): string =>
  p.via || nativeVia(p.id) || (/^gjc/i.test(p.id) ? 'GJC' : /^codex/i.test(p.id) ? 'Codex' : /^claude/i.test(p.id) ? 'Claude Code' : p.id === 'google-antigravity' ? 'agy' : p.label);
/** Native choices are server-discovered, not arbitrary model strings. */
export function modelsFor(p: AgentProvider): AgentProvider['models'] {
  if (!nativeVia(p.id)) return p.models ?? [];
  const rows = p.listedModels?.map(m => ({id:m.id, label:m.id, ...p.models?.find(x => x.id === m.id)})) ?? p.models ?? [];
  return rows.length || !p.available || !p.defaultModel ? rows : [{id:p.defaultModel, label:p.defaultModel}];
}
export const modelUsable = (p: AgentProvider | undefined | null, model?: string) => !!p?.available && (!nativeVia(p.id) || modelsFor(p).some(m => m.id === (model || p.defaultModel) && m.enabled !== false));
export interface AgentSettingsData extends RuntimeInfo {
  settings: AgentSettings;
  providers: AgentProvider[];
  recommended: string | null;
  roles: { id: AgentRole; title: string; assigned: RoleSetting | null }[];
  efforts: AgentEffort[];
  modelPattern: string;
}
export interface AgentSettingsValue {
  /** null while loading or when the server has no settings route (older API): features that need it hide. */
  data: AgentSettingsData | null;
  loading?: boolean;
  managed?: boolean;
  /** Saves at once. Resolves with the server's view; rejects with the server's message (the caller toasts). */
  save: (next: AgentSettings) => Promise<AgentSettingsData>;
  reload: () => Promise<void>;
}

const none: AgentSettingsValue = { data: null, save: () => Promise.reject(new Error('에이전트 설정을 사용할 수 없습니다')), reload: async () => {} };
const Ctx = createContext<AgentSettingsValue>(none);

const valid = (v: unknown): v is AgentSettingsData => {
  const d = v as AgentSettingsData | null;
  return !!d && typeof d === 'object' && !!d.settings && typeof d.settings.roles === 'object' && Array.isArray(d.providers) && Array.isArray(d.roles);
};

/** Replay just this interaction against the last confirmed save, not the stale whole form. */
export function mergeSettingsEdit(base: AgentSettings, edit: AgentSettings, latest: AgentSettings): AgentSettings {
  const roles = {...latest.roles};
  for (const role of new Set([...Object.keys(base.roles),...Object.keys(edit.roles)]) as Set<AgentRole>) {
    const a=base.roles[role], b=edit.roles[role];
    if (a?.provider === b?.provider && a?.model === b?.model && a?.effort === b?.effort) continue;
    if (b) roles[role]=b; else delete roles[role];
  }
  return {roles,showAgentsAtWork:base.showAgentsAtWork===edit.showAgentsAtWork ? latest.showAgentsAtWork : edit.showAgentsAtWork};
}
export function AgentSettingsProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<AgentSettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0), confirmed = useRef<AgentSettingsData | null>(null), writes = useRef<Promise<unknown>>(Promise.resolve());
  const reload = useCallback(async () => {
    const n = ++seq.current;
    try {
      const d = await api.get<unknown>('/editor/agents/settings');
      if (n === seq.current) { confirmed.current = valid(d) ? d : null; setData(confirmed.current); }
    } catch {
      if (n === seq.current) setData(null);
    } finally { if (n === seq.current) setLoading(false); }
  }, []);
  const save = useCallback(async (next: AgentSettings) => {
    const n = ++seq.current;
    const base = data?.settings;
    const write = writes.current.then(async () => {
      const latest=confirmed.current?.settings;
      const d=await api.put<unknown>('/editor/agents/settings', base && latest ? mergeSettingsEdit(base,next,latest) : next);
      if (!valid(d)) throw new Error('설정을 저장하지 못했습니다');
      confirmed.current=d; if (n === seq.current) setData(d); return d;
    });
    writes.current=write.catch(()=>{}); return write;
  }, [data]);
  useEffect(() => { void reload(); }, [reload]);
  const value = useMemo(() => ({ data, save, reload, loading, managed:true }), [data, save, reload, loading]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAgentSettings(): AgentSettingsValue {
  return useContext(Ctx);
}

/** The provider + model a role runs with right now (saved mapping, else the recommended provider's default). */
export function assignedModel(data: AgentSettingsData | null, role: AgentRole): { providerId: string; provider: AgentProvider | null; model: string; effort?: AgentEffort } | null {
  const a = data?.settings.roles[role] ?? data?.roles.find((r) => r.id === role)?.assigned ?? (data?.recommended ? {provider:data.recommended} : null);
  if (!data || !a) return null;
  const provider = data.providers.find((p) => p.id === a.provider) ?? null;
  return { providerId:a.provider, provider, model: a.model || provider?.defaultModel || '', ...(a.effort ? { effort: a.effort } : {}) };
}

/** A blocked automatic route is never a hidden fallback. Manual launch does not change any role setting. */
export function SubscriptionConnections({ providers }: { providers: AgentProvider[] }) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const agy = providers.find(x => x.id === 'google-antigravity');
  if (!agy) return null;
  const open = async () => {
    setBusy(true);
    try { const result = await api.post<{opened:boolean;shared:boolean}>('/editor/agents/antigravity/open');
      if (result.opened !== true || result.shared !== false) throw new Error('앱 열기 요청을 확인하지 못했습니다.');
      setMessage('앱 열기를 요청했습니다. 편집 자료는 보내지 않았습니다.');
    } catch (e) { setMessage(e instanceof Error ? e.message : '앱을 열지 못했습니다.'); } finally { setBusy(false); }
  };
  return <section aria-label="구독 연결 상태" className="grid gap-1.5 border-t border-line pt-2 text-xs text-fg-2">
    {providers.filter(p=>p.inputs && p.subscription).map(p=><div key={p.id} className="flex flex-wrap items-center gap-x-2" title={p.detail}>
      <span className="text-foreground">{subscriptionOf(p)} · {viaOf(p)}</span>
      <span>{p.available ? '연결 준비됨' : p.readiness==='installed-blocked' ? '설치됨 · 실행 차단' : p.readiness==='not-detected' ? 'CLI 미확인' : '연결 안 됨'}</span>
      {p.available && <span>{p.inputs?.frames ? '텍스트·정지 프레임' : '텍스트'} · 동영상 파일 미지원</span>}
    </div>)}
    {providers.find(p=>p.id==='claude-code')?.models.find(m=>m.id==='fable')?.reason && <span>{providers.find(p=>p.id==='claude-code')!.models.find(m=>m.id==='fable')!.reason}</span>}
    <span>{agy.detail}</span>
    <Tip label="편집 자료를 보내지 않고 Google Antigravity 앱만 엽니다."><Button className="justify-self-start" disabled={busy} onClick={()=>void open()}><ExternalLink/>Antigravity 수동으로 열기</Button></Tip>
    {message && <span role="status">{message}</span>}
  </section>;
}
