/** Agent settings: which subscription provider, model and effort each role uses.
 * File: <editor data root>/agent-settings.json = { roles: { <role>: { provider, model?, effort? } }, showAgentsAtWork, connections? }.
 * Strict validation (unknown keys, roles and providers are rejected), atomic write, no CLI launcher import:
 * reading settings never loads or spawns a provider. Model ids are checked by pattern only; an id the CLI does
 * not know fails at run time with a provider error. The model lists below are SUGGESTIONS, not an allow-list. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaError } from './media-errors.ts';

export const SETTING_ROLES = ['director', 'cut', 'audio', 'caption', 'motion', 'translate', 'color', 'shorts'] as const;
export type SettingRole = (typeof SETTING_ROLES)[number];
export const AGENT_PROVIDER_IDS = ['gjc-openai-codex', 'codex-chatgpt', 'claude-code', 'google-antigravity', 'omo'] as const;
export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgentEffort = (typeof AGENT_EFFORTS)[number];
export const AGENT_MODEL_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
export interface RoleSetting { provider: string; model?: string; effort?: AgentEffort }
/** Connections (connections.ts). Absent = every provider connected and inbound agents allowed (files written before this key).
 * `disconnected` lists provider ids the owner switched off; `inbound` false refuses the `agent` identity on /mcp and /editor/tools. */
export interface ConnectionSettings { disconnected: string[]; inbound: boolean }
export const CONNECTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export interface AgentSettings { roles: Partial<Record<SettingRole, RoleSetting>>; showAgentsAtWork: boolean; connections?: ConnectionSettings }
export const DEFAULT_AGENT_SETTINGS: AgentSettings = { roles: {}, showAgentsAtWork: true };
export const ROLE_TITLES: Record<SettingRole, string> = { director: '전체', cut: '컷', audio: '음성', caption: '자막', motion: '모션', translate: '번역', color: '색', shorts: '쇼츠' };

export interface ModelSuggestion { id: string; label: string; suggested: true }
/** How a connection is named in the UI: the subscription the owner pays for, and the CLI the call travels through.
 * "GJC" or "Claude Code" is the route, never the model. */
export type Subscription = 'ChatGPT' | 'Claude' | 'Google Antigravity';
export type ProviderVia = 'GJC' | 'Codex' | 'Claude Code' | 'agy' | 'OmO';
export interface ProviderCatalogRow { color: string; defaultModel: string; efforts: readonly AgentEffort[]; models: ModelSuggestion[]; subscription: Subscription | null; via: ProviderVia }
const m = (id: string, label: string): ModelSuggestion => ({ id, label, suggested: true });
/** Colours follow Editroom (MIT): Claude #D97757, ChatGPT #0FA37F, anything else hashed from its name. */
export const CLAUDE_COLOR = '#D97757', CHATGPT_COLOR = '#0FA37F';
/** Ids read on 2026-12-03 from `gjc --list-models openai-codex` (gjc 0.22.3) and `claude --help` (2.1.334, --model
 * aliases) + the official Claude Code model-config docs. Listed is not an entitlement. See docs/subscription-providers.md. */
const OPENAI_MODELS = [
  m('gpt-6.2-astra', 'GPT-6.2 Astra'), m('gpt-6-sol', 'GPT-6 Sol'), m('gpt-6-astra', 'GPT-6 Astra'), m('gpt-6-luna', 'GPT-6 Luna · 빠름'),
  m('gpt-6.2-sol', 'GPT-6.2 Sol'), m('gpt-6.1-sol', 'GPT-6.1 Sol'), m('gpt-6.1-terra', 'GPT-6.1 Terra'),
  m('gpt-5.6-sol', 'GPT-5.6 Sol'), m('gpt-5.6-terra', 'GPT-5.6 Terra'), m('gpt-5.6-luna', 'GPT-5.6 Luna'),
];
export const PROVIDER_CATALOG: Record<string, ProviderCatalogRow> = {
  'gjc-openai-codex': { color: CHATGPT_COLOR, defaultModel: 'gpt-6-sol', efforts: AGENT_EFFORTS, models: OPENAI_MODELS, subscription: 'ChatGPT', via: 'GJC' },
  'codex-chatgpt': { color: CHATGPT_COLOR, defaultModel: 'gpt-6-sol', efforts: ['low', 'medium', 'high'], models: OPENAI_MODELS, subscription: 'ChatGPT', via: 'Codex' },
  'claude-code': { color: CLAUDE_COLOR, defaultModel: 'opus', efforts: AGENT_EFFORTS, subscription: 'Claude', via: 'Claude Code', models: [
    m('opus', 'Opus · 최신 (별칭)'), m('sonnet', 'Sonnet · 최신 (별칭)'), m('fable', 'Fable · 최신 (별칭)'),
    m('claude-opus-5-5', 'Claude Opus 5.5'), m('claude-sonnet-5-5', 'Claude Sonnet 5.5'), m('claude-haiku-5-5', 'Claude Haiku 5.5'), m('claude-fable-5-2', 'Claude Fable 5.2'),
  ] },
  'google-antigravity': { color: '#4285F4', defaultModel: '', efforts: [], models: [], subscription: 'Google Antigravity', via: 'agy' },
  omo: { color: hashColor('omo'), defaultModel: '', efforts: [], models: [], subscription: null, via: 'OmO' },
};
/** Stable colour from a name: FNV-1a hue, fixed saturation and lightness, as #RRGGBB. */
export function hashColor(name: string): string {
  let h = 0x811c9dc5;
  for (const ch of name) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  const hue = h % 360, s = 0.55, l = 0.6, a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const k = (n + hue / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0'); };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}
export const providerColor = (id: string) => PROVIDER_CATALOG[id]?.color ?? hashColor(id);

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));
export const isSettingRole = (v: unknown): v is SettingRole => typeof v === 'string' && (SETTING_ROLES as readonly string[]).includes(v);
export const isEffort = (v: unknown): v is AgentEffort => typeof v === 'string' && (AGENT_EFFORTS as readonly string[]).includes(v);
export const isModelId = (v: unknown): v is string => typeof v === 'string' && AGENT_MODEL_RE.test(v);

/** One role mapping. `providers` is the accepted id list (the built-in four unless a caller knows better). */
export function parseRoleSetting(v: unknown, providers: readonly string[] = AGENT_PROVIDER_IDS, needProvider = true): string | RoleSetting {
  if (!plain(v) || !only(v, ['provider', 'model', 'effort'])) return 'provider, model, effort만 쓸 수 있습니다';
  if (v.provider === undefined ? needProvider : typeof v.provider !== 'string' || !providers.includes(v.provider)) return `provider는 ${providers.join(', ')} 중 하나여야 합니다`;
  if (v.model !== undefined && !isModelId(v.model)) return 'model은 영문, 숫자와 . _ : / - 로 된 1~80자여야 합니다';
  if (v.effort !== undefined && !isEffort(v.effort)) return `effort는 ${AGENT_EFFORTS.join(', ')} 중 하나여야 합니다`;
  const efforts = PROVIDER_CATALOG[v.provider as string]?.efforts;
  if (v.effort !== undefined && efforts?.length && !efforts.includes(v.effort as AgentEffort)) return `이 연결의 effort는 ${efforts.join(', ')} 중 하나여야 합니다`;
  return { ...(v.provider !== undefined ? { provider: v.provider as string } : {}), ...(v.model !== undefined ? { model: v.model as string } : {}), ...(v.effort !== undefined ? { effort: v.effort as AgentEffort } : {}) } as RoleSetting;
}
/** Strict: returns the normalised settings or a Korean reason. */
export function parseAgentSettings(v: unknown, providers: readonly string[] = AGENT_PROVIDER_IDS): { ok: true; settings: AgentSettings } | { ok: false; reason: string } {
  if (!plain(v) || !only(v, ['roles', 'showAgentsAtWork', 'connections']) || !plain(v.roles) || typeof v.showAgentsAtWork !== 'boolean') return { ok: false, reason: 'roles와 showAgentsAtWork만 가진 객체를 보내세요' };
  let connections: ConnectionSettings | undefined;
  if (v.connections !== undefined) {
    const c = v.connections;
    if (!plain(c) || !only(c, ['disconnected', 'inbound']) || typeof c.inbound !== 'boolean' || !Array.isArray(c.disconnected) || c.disconnected.length > 32 || !c.disconnected.every((x) => typeof x === 'string' && CONNECTION_ID_RE.test(x)))
      return { ok: false, reason: 'connections는 disconnected(연결 이름 목록)와 inbound(true/false)만 가질 수 있습니다' };
    connections = { disconnected: [...new Set(c.disconnected as string[])].sort(), inbound: c.inbound };
  }
  const roles: AgentSettings['roles'] = {};
  for (const id of SETTING_ROLES) { // fixed key order on disk
    if (v.roles[id] === undefined) continue;
    const r = parseRoleSetting(v.roles[id], providers);
    if (typeof r === 'string') return { ok: false, reason: `${id}: ${r}` };
    roles[id] = r;
  }
  const unknown = Object.keys(v.roles).find((k) => !isSettingRole(k));
  if (unknown !== undefined) return { ok: false, reason: `알 수 없는 담당 "${unknown.slice(0, 40)}"입니다. ${SETTING_ROLES.join(', ')}만 쓸 수 있습니다` };
  return { ok: true, settings: { roles, showAgentsAtWork: v.showAgentsAtWork, ...(connections ? { connections } : {}) } };
}
export const settingsPath = (root: string) => join(root, 'agent-settings.json');
/** A missing file is the default. A damaged file is an error, never silently replaced by defaults. */
export async function readAgentSettings(root: string): Promise<AgentSettings> {
  let raw: string;
  try { raw = await readFile(settingsPath(root), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(DEFAULT_AGENT_SETTINGS); throw e; }
  let v: unknown; try { v = JSON.parse(raw); } catch { v = null; }
  const p = parseAgentSettings(v);
  if (!p.ok) throw mediaError(500, 'agent_settings_damaged', `에이전트 설정 파일(agent-settings.json)을 읽을 수 없습니다: ${p.reason}. 파일을 고치거나 지운 뒤 다시 시도하세요.`);
  return p.settings;
}
/** Atomic: a full temp file in the same folder, then rename. A crash leaves the old file or the new one. */
export async function writeAgentSettings(root: string, settings: AgentSettings): Promise<void> {
  await mkdir(root, { recursive: true });
  const tmp = join(root, `.agent-settings-${randomUUID()}.tmp`);
  try { await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); await rename(tmp, settingsPath(root)); }
  catch (e) { await rm(tmp, { force: true }).catch(() => {}); throw e; }
}
/** Read-modify-write under one in-process queue per file, so a role save and a connection switch never overwrite each other. */
const queues = new Map<string, Promise<unknown>>();
export function updateAgentSettings(root: string, change: (current: AgentSettings) => AgentSettings): Promise<AgentSettings> {
  const key = settingsPath(root);
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => { const s = change(await readAgentSettings(root)); await writeAgentSettings(root, s); return s; });
  queues.set(key, next); void next.catch(() => {}).finally(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}
export const isDisconnected = (settings: AgentSettings, provider: string): boolean => settings.connections?.disconnected.includes(provider) === true;
/** The owner switched this connection off. Thrown instead of running it, and never answered by trying another provider. */
export function refuseDisconnected(settings: AgentSettings, provider: string | undefined | null, who = ''): void {
  if (!provider || !isDisconnected(settings, provider)) return;
  const c = PROVIDER_CATALOG[provider], name = c?.subscription ? `${c.subscription} · ${c.via}` : c?.via ?? provider;
  throw mediaError(409, 'provider_disconnected', `${who ? `${who} 담당의 ` : ''}${name} 연결을 끊어 둔 상태라 실행하지 않았습니다. 설정 > 에이전트 > 연결에서 다시 연결하거나 다른 연결을 배정하세요. 다른 연결로 자동 전환하지 않습니다.`);
}

export type Assignment = { provider: string; model?: string; effort?: AgentEffort };
/** Request override > saved mapping > recommended provider. The saved model and effort apply only while the
 * provider is the mapped one; another provider gets its own default (model left unset). Never picks a different provider on failure. */
export function assign(settings: AgentSettings, role: SettingRole, recommended: string | null, override: Partial<Assignment> = {}): Assignment | null {
  const saved = settings.roles[role];
  const provider = override.provider ?? saved?.provider ?? recommended;
  if (!provider) return null;
  const mine = saved?.provider === provider ? saved : undefined;
  // No model named anywhere = the provider's own configured default (server config), shown as defaultModel in the view.
  const model = override.model ?? mine?.model;
  const effort = override.effort ?? mine?.effort;
  return { provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}
export const SUBSCRIPTIONS: readonly Subscription[] = ['ChatGPT', 'Claude', 'Google Antigravity'];
/** Human label of a model id on a connection; an id that is not in the suggestions is shown as typed. */
export const modelLabel = (provider: string, model: string): string => PROVIDER_CATALOG[provider]?.models.find((x) => x.id === model)?.label ?? model;
export type ProviderRow = { id: string; label: string; available: boolean; detail: string; installed?: boolean; defaultModel?:string; listedModels?: { id: string; images:boolean; efforts:string[] }[]; blockedModels?: Record<string,string> };
/** Describes this app's transports, not an API's or interactive product's capabilities. */
function catalogView(p: ProviderRow) {
  const c = PROVIDER_CATALOG[p.id], model = p.defaultModel ?? c?.defaultModel ?? '';
  const models = (c?.models ?? []).filter(m => !p.listedModels || p.listedModels.some(l => l.id === m.id)).map(m => {
    const entry = p.listedModels?.find(l => l.id === m.id), reason = p.blockedModels?.[m.id];
    return {...m, ...(entry ? { frames: entry.images, efforts: entry.efforts } : {}), ...(reason ? { enabled: false, reason } : {})};
  });
  const bounded = ['gjc-openai-codex','codex-chatgpt','claude-code'].includes(p.id);
  return { ...p, color: providerColor(p.id), defaultModel: model, defaultModelLabel: modelLabel(p.id, model), efforts: [...(c?.efforts ?? [])], models, subscription: c?.subscription ?? null, via: c?.via ?? null,
    readiness: p.available ? 'ready' : p.installed === true ? 'installed-blocked' : p.installed === false ? 'not-detected' : 'unavailable',
    inputs: { text: bounded, frames: bounded, video: false } };
}
/** GET/PUT body: everything the settings screen needs in one response. */
export function settingsView(settings: AgentSettings, status: { providers: ProviderRow[]; recommended: string | null }) {
  const { connections: _connections, ...saved } = settings; // connections have their own route (connections.ts)
  return {
    settings: saved,
    providers: status.providers.map(catalogView),
    recommended: status.recommended,
    // Naming for the settings screen: pick a subscription, then a model. Display only; ids and behaviour are unchanged.
    subscriptions: SUBSCRIPTIONS.map((id) => ({ id, providers: status.providers.filter((p) => PROVIDER_CATALOG[p.id]?.subscription === id).map((p) => p.id) })).filter((x) => x.providers.length),
    roles: SETTING_ROLES.map((id) => { const assigned = assign(settings, id, status.recommended); return { id, title: ROLE_TITLES[id], assigned, ...(assigned ? { assignedLabel: { subscription: PROVIDER_CATALOG[assigned.provider]?.subscription ?? null, via: PROVIDER_CATALOG[assigned.provider]?.via ?? null, model: modelLabel(assigned.provider, assigned.model ?? status.providers.find(p => p.id === assigned.provider)?.defaultModel ?? PROVIDER_CATALOG[assigned.provider]?.defaultModel ?? '') } } : {}) }; }),
    efforts: [...AGENT_EFFORTS], modelPattern: AGENT_MODEL_RE.source,
  };
}
