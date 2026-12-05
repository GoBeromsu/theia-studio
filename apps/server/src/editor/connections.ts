/** Agent connections: connect, disconnect, see whether a connection is alive.
 *
 * OUTBOUND: The native transport reports local model-server readiness. Nothing is authenticated here and nothing
 * here starts a model. Only services that are actually supplied are listed or probed.
 * A disconnected provider is stored in agent-settings.json (`connections.disconnected`) and REFUSED where a run starts
 * (director.ts, crew.ts: 409 provider_disconnected), never replaced by another provider.
 *
 * INBOUND: an outside agent calls /mcp or /editor/tools with `x-studio-client: agent`. With the inbound switch off
 * that identity gets 403 agents_disconnected on every route, reads included. Last seen and a tool-call counter live in memory.
 *
 * Owner only: the `agent` identity is refused on every route of this file, so an agent cannot reconnect itself.
 * This is the same local-identity boundary as publishing (local-guard.ts): a local process can forge "web". */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LEGACY_PROVIDER_IDS, CONNECTION_ID_RE, PROVIDER_CATALOG, isDisconnected, isNativeProvider, providerLabel, readAgentSettings, updateAgentSettings, type AgentSettings } from './agent-settings.ts';
import { mediaError } from './media-errors.ts';

export type ConnectionState = 'connected' | 'setup_needed' | 'login_needed' | 'not_installed' | 'disconnected' | 'blocked';
export interface ConnectionRow {
  id: string; label: string; subscription: string | null; via: string | null;
  /** Present on local model-server rows; no CLI login or installation hint applies. */
  native?: true;
  /** null when the provider layer does not report it. */
  installed: boolean | null; available: boolean; enabled: boolean; detail: string;
  /** The terminal command the owner runs to install or log in. Never run here. Null when no command would connect it. */
  login_hint: string | null;
  /** ISO time of the last status probe, or null before the first one. */
  checked_at: string | null;
  state: ConnectionState;
}
export interface InboundView { enabled: boolean; last_seen_at: string | null; calls: number; mcp_url: string | null }
type RuntimeInfo = { runtime?: 'senpi' | 'pi'; modelTransport?: 'local-http' };
export interface ConnectionsView extends RuntimeInfo { providers: ConnectionRow[]; inbound: InboundView }
type Row = { id: string; label: string; available: boolean; detail: string; installed?: boolean };
export interface ConnectionServices {
  /** The director's provider list (status probes, cached by the layer). */
  available: () => Promise<{ providers: Row[]; recommended: string | null } & RuntimeInfo>;
  /** Probe one provider again now. Absent: the list is read again instead. */
  probe?: (id: string) => Promise<Row | null>;
  checkedAt?: () => Record<string, number>;
  /** Upper bound of one re-check. Default 10 s (the layer's own status commands stop at 8 s). */
  checkTimeoutMs?: number;
}

/** Backwards-compatible display for an explicitly injected CLI service only. No command is executed here. */
export const LOGIN_HINTS: Record<string, { install: string | null; login: string | null }> = {
  'gjc-openai-codex': { install: null, login: 'gjc auth-broker login openai-codex' },
  'codex-chatgpt': { install: 'brew install --cask codex', login: 'codex login' },
  'claude-code': { install: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude auth login' },
};
/** Routes this adapter never runs automatically (docs/subscription-providers.md): logging in would not connect them. */
const BLOCKED = new Set(['google-antigravity', 'omo']);
const AGENT = 'agent';
const OWNER_PATHS = /^\/editor\/agents\/connections(\/|$)/;
const INBOUND_PATHS = /^\/(mcp|editor\/tools)(\/|$)/;
const pathOf = (url: string) => url.split('?')[0] ?? '';
const iso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : null);
const inboundOn = (s: AgentSettings) => s.connections?.inbound !== false;

export function connectionRow(p: Row, settings: AgentSettings, checked: number | undefined): ConnectionRow {
  const c = PROVIDER_CATALOG[p.id], enabled = !isDisconnected(settings, p.id), hint = LOGIN_HINTS[p.id];
  const native = isNativeProvider(p.id);
  const state: ConnectionState = !enabled ? 'disconnected' : native ? (p.available ? 'connected' : 'setup_needed') : BLOCKED.has(p.id) ? 'blocked' : p.installed === false ? 'not_installed' : p.available ? 'connected' : 'login_needed';
  return {
    id: p.id, label: providerLabel(p), subscription: c?.subscription ?? null, via: c?.via ?? null, ...(native ? { native: true } : {}),
    installed: typeof p.installed === 'boolean' ? p.installed : null, available: p.available === true, enabled, detail: p.detail,
    login_hint: native || BLOCKED.has(p.id) || !hint ? null : p.installed === false ? hint.install : hint.login,
    checked_at: iso(checked), state,
  };
}

export function registerConnections(app: FastifyInstance, root: string, services: ConnectionServices) {
  const seen = { last: 0, calls: 0 };
  const listed = new Map<string, number>(); // fallback probe times when the layer reports none
  const noStore = (r: { header: (k: string, v: string) => unknown }) => r.header('Cache-Control', 'no-store');
  const refuse = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, code: string, message: string) => reply.code(403).send({ error: { code, message } });

  app.addHook('onRequest', async (req, reply) => {
    if (req.headers['x-studio-client'] !== AGENT) return;
    const path = pathOf(req.url);
    if (OWNER_PATHS.test(path)) return refuse(reply, 'owner_only', 'Agent connections are changed by the person in the editor; agents and the CLI cannot read or change them');
    // Switched off means every request that identifies as an agent is refused, not only the tool routes: the CLI workflow also
    // starts crew and finishing jobs under this identity.
    // Read per request: the file is the one source, so a switch flipped a moment ago (or by hand) holds at once. A damaged file fails closed.
    if (!inboundOn(await readAgentSettings(root)))
      return refuse(reply, 'agents_disconnected', 'The owner has disconnected external agents from this editor. Ask them to turn it on in Settings > Agents > Connections');
    seen.last = Date.now();
  });
  app.addHook('preHandler', async (req) => {
    if (req.headers['x-studio-client'] !== AGENT || req.method !== 'POST') return;
    const path = pathOf(req.url);
    if (/^\/editor\/tools\/[^/]+$/.test(path)) seen.calls += 1;
    else if (path === '/mcp' && mcpMethod(req) === 'tools/call') seen.calls += 1;
  });

  const mcpUrl = (req: FastifyRequest) => {
    const port = req.socket?.localPort, host = String(req.headers.host ?? '');
    return port ? `http://127.0.0.1:${port}/mcp` : /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(host) ? `http://${host}/mcp` : null;
  };
  const stamp = (id: string) => services.checkedAt?.()[id] ?? listed.get(id);
  const list = async () => {
    const status = await services.available(), now = Date.now();
    for (const p of status.providers) if (!listed.has(p.id)) listed.set(p.id, now);
    return status;
  };
  const view = async (req: FastifyRequest): Promise<ConnectionsView> => {
    const [{ providers, runtime, modelTransport }, settings] = await Promise.all([list(), readAgentSettings(root)]);
    return { ...(runtime ? { runtime } : {}), ...(modelTransport ? { modelTransport } : {}),
      providers: providers.map((p) => connectionRow(p, settings, stamp(p.id))), inbound: { enabled: inboundOn(settings), last_seen_at: iso(seen.last), calls: seen.calls, mcp_url: mcpUrl(req) } };
  };
  const known = async (id: string) => {
    if (!CONNECTION_ID_RE.test(id)) throw mediaError(404, 'connection_unknown', '알 수 없는 연결입니다. 연결 목록에 있는 이름을 쓰세요.');
    const { providers } = await list(), row = providers.find((p) => p.id === id);
    return { providers, row };
  };
  const flag = (body: unknown): boolean => {
    const b = body as Record<string, unknown> | null;
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== 1 || typeof b.enabled !== 'boolean') throw mediaError(400, 'connection_invalid', '{ "enabled": true } 또는 { "enabled": false }만 보낼 수 있습니다.');
    return b.enabled;
  };
  const withConnections = (s: AgentSettings, change: (c: { disconnected: string[]; inbound: boolean }) => void): AgentSettings => {
    const c = { disconnected: [...(s.connections?.disconnected ?? [])], inbound: inboundOn(s) };
    change(c); c.disconnected = [...new Set(c.disconnected)].sort();
    return { ...s, connections: c };
  };

  app.get('/editor/agents/connections', async (q, r) => { noStore(r); return view(q); });

  // Registered before /:id so the word "inbound" is never read as a provider id.
  app.put('/editor/agents/connections/inbound', { bodyLimit: 1024 }, async (q, r) => {
    const enabled = flag(q.body);
    await updateAgentSettings(root, (s) => withConnections(s, (c) => { c.inbound = enabled; }));
    noStore(r); return view(q);
  });

  app.put<{ Params: { id: string } }>('/editor/agents/connections/:id', { bodyLimit: 1024 }, async (q, r) => {
    const enabled = flag(q.body), id = q.params.id, { row } = await known(id);
    // An old client may PUT a saved switch. That affects only its stored flag, not the live provider list.
    if (!row && !isNativeProvider(id) && !(LEGACY_PROVIDER_IDS as readonly string[]).includes(id)) throw mediaError(404, 'connection_unknown', '알 수 없는 연결입니다. 연결 목록에 있는 이름을 쓰세요.');
    await updateAgentSettings(root, (s) => withConnections(s, (c) => { c.disconnected = enabled ? c.disconnected.filter((x) => x !== id) : [...c.disconnected, id]; }));
    noStore(r); return view(q);
  });

  app.post<{ Params: { id: string } }>('/editor/agents/connections/:id/check', { bodyLimit: 1024 }, async (q, r) => {
    const id = q.params.id, { row } = await known(id);
    if (!row) throw mediaError(404, 'connection_unknown', '알 수 없는 연결입니다. 연결 목록에 있는 이름을 쓰세요.');
    // Status only. An unlisted legacy id never reaches a probe. No prompt, no inference.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_ok, no) => { timer = setTimeout(() => no(mediaError(504, 'connection_check_timeout', '연결 확인이 제한 시간 안에 끝나지 않았습니다. 잠시 뒤 다시 확인하세요.')), services.checkTimeoutMs ?? 10_000); timer.unref(); });
    const probe = (async () => (services.probe ? await services.probe(id) : (await services.available()).providers.find((p) => p.id === id)) ?? null)();
    probe.catch(() => {}); // a probe that fails after the deadline must not become an unhandled rejection
    let fresh: Row | null;
    try { fresh = await Promise.race([probe, late]); } finally { clearTimeout(timer); }
    if (!fresh) throw mediaError(404, 'connection_unknown', '알 수 없는 연결입니다. 연결 목록에 있는 이름을 쓰세요.');
    listed.set(id, Date.now());
    noStore(r); return connectionRow({ ...row, ...fresh }, await readAgentSettings(root), stamp(id));
  });

  return { seen };
}

/** JSON-RPC method of an MCP body (mcp.ts keeps the body as raw text). Anything unreadable is not a tool call. */
function mcpMethod(req: FastifyRequest): string | null {
  try { const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; return b && typeof b === 'object' && typeof (b as { method?: unknown }).method === 'string' ? (b as { method: string }).method : null; }
  catch { return null; }
}
