/** Agent connections, shared by the Settings dialog and the prompt composer.
 * Shapes of /editor/agents/connections (apps/server/src/editor/connections.ts). One store for the whole tab: a switch
 * flipped in Settings is seen by every `useConnections()` caller at once. Nothing here starts a model call.
 *
 * STABLE SIGNATURE: useConnections() -> { data, refresh, setEnabled, check }. */
import { useEffect, useSyncExternalStore } from 'react';
import { nativeVia } from './nativeModels.ts';
import { api } from '../lib/api.ts';

export type ConnectionState = 'connected' | 'setup_needed' | 'login_needed' | 'not_installed' | 'disconnected' | 'blocked';
export interface ConnectionRow {
  id: string; label: string; subscription: string | null; via: string | null;
  installed: boolean | null; available: boolean; enabled: boolean; detail: string;
  /** Terminal command the owner runs to install or log in; the app never runs it. */
  login_hint: string | null;
  /** ISO time of the last status probe. */
  checked_at: string | null;
  state: ConnectionState;
}
export interface InboundConnection { enabled: boolean; last_seen_at: string | null; calls: number; mcp_url: string | null }
export interface ConnectionsData { providers: ConnectionRow[]; inbound: InboundConnection }
export interface ConnectionsValue {
  /** null while loading or when the server has no connections route (older API). */
  data: ConnectionsData | null;
  /** Reads the list again (cached status on the server; use `check` to probe one provider now). */
  refresh: () => Promise<void>;
  /** Connect or disconnect a provider by id, or external agents with the id 'inbound'. Rejects with the server's message. */
  setEnabled: (id: string, enabled: boolean) => Promise<ConnectionsData>;
  /** Probe one provider again now. Never a model call. Resolves with its fresh row. */
  check: (id: string) => Promise<ConnectionRow>;
}
export const INBOUND_ID = 'inbound';
const PATH = '/editor/agents/connections';

const validRow = (p: unknown): p is ConnectionRow => !!p && typeof p === 'object' && typeof (p as ConnectionRow).id === 'string' && typeof (p as ConnectionRow).enabled === 'boolean' && typeof (p as ConnectionRow).available === 'boolean';
export const validConnections = (v: unknown): v is ConnectionsData => {
  const d = v as ConnectionsData | null;
  return !!d && typeof d === 'object' && Array.isArray(d.providers) && d.providers.every(validRow) && !!d.inbound && typeof d.inbound.enabled === 'boolean';
};
/** Server state when present; derived for a row from an older server. */
export const stateOf = (p: ConnectionRow): ConnectionState =>
  p.state ?? (!p.enabled ? 'disconnected' : nativeVia(p.id) ? (p.available ? 'connected' : 'setup_needed') : p.installed === false ? 'not_installed' : p.available ? 'connected' : 'login_needed');
/** True when a role assigned to this provider id would be refused or cannot run. Unknown id or no data: false (no false alarm). */
export const providerDisconnected = (data: ConnectionsData | null, id: string | null | undefined): boolean =>
  !!id && data?.providers.find((p) => p.id === id)?.enabled === false;
/** What an MCP client needs to reach this editor as an agent. No secret: the header is an identity, not a credential. */
export const mcpConfig = (url: string): string =>
  JSON.stringify({ mcpServers: { theia: { type: 'http', url, headers: { 'x-studio-client': 'agent' } } } }, null, 2);

let data: ConnectionsData | null = null, seq = 0, loaded = false;
const listeners = new Set<() => void>();
const set = (next: ConnectionsData | null) => { data = next; listeners.forEach((f) => f()); };
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
const get = () => data;

async function refresh(): Promise<void> {
  const n = ++seq; loaded = true;
  try { const d = await api.get<unknown>(PATH); if (n === seq) set(validConnections(d) ? d : null); }
  catch { if (n === seq) set(null); }
}
async function setEnabled(id: string, enabled: boolean): Promise<ConnectionsData> {
  const n = ++seq;
  const d = await api.put<unknown>(`${PATH}/${encodeURIComponent(id)}`, { enabled });
  if (!validConnections(d)) throw new Error('연결 상태를 저장하지 못했습니다');
  if (n === seq) set(d);
  return d;
}
async function check(id: string): Promise<ConnectionRow> {
  const row = await api.post<unknown>(`${PATH}/${encodeURIComponent(id)}/check`);
  if (!validRow(row)) throw new Error('연결 상태를 확인하지 못했습니다');
  if (data) set({ ...data, providers: data.providers.map((p) => (p.id === row.id ? row : p)) });
  return row;
}
const actions = { refresh, setEnabled, check };

export function useConnections(needed = true): ConnectionsValue {
  const current = useSyncExternalStore(subscribe, get, get);
  useEffect(() => { if (needed && !loaded) void refresh(); }, [needed]);
  return { data: current, ...actions };
}
/** Tests only: forget the shared state between cases. */
export function resetConnectionsForTest(): void { data = null; seq++; loaded = false; listeners.forEach((f) => f()); }
