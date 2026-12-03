// @vitest-environment jsdom
import './ui/test-dom.ts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionsSection } from './ConnectionsSection.tsx';
import { AgentSettingsProvider, type AgentSettingsData } from './agentSettings.tsx';
import { mcpConfig, providerDisconnected, resetConnectionsForTest, stateOf, useConnections, validConnections, type ConnectionRow, type ConnectionsData } from './connections.ts';
import { SettingsDialog } from './Dialogs.tsx';
import { setLocale } from './theiaLocale.ts';
import { UIProvider } from './ui/index.ts';

const row = (id: string, over: Partial<ConnectionRow>): ConnectionRow => ({ id, label: id, subscription: null, via: null, installed: true, available: false, enabled: true, detail: '', login_hint: null, checked_at: '2026-12-03T08:00:00.000Z', state: 'login_needed', ...over });
const base = (): ConnectionsData => ({
  providers: [
    row('gjc-openai-codex', { subscription: 'ChatGPT', via: 'GJC', available: true, state: 'connected', login_hint: 'gjc auth-broker login openai-codex' }),
    row('claude-code', { subscription: 'Claude', via: 'Claude Code', state: 'login_needed', detail: 'Claude 로그인을 확인할 수 없습니다.', login_hint: 'claude auth login' }),
    row('codex-chatgpt', { subscription: 'ChatGPT', via: 'Codex', installed: false, state: 'not_installed', login_hint: 'brew install --cask codex' }),
    row('google-antigravity', { subscription: 'Google Antigravity', via: 'agy', state: 'blocked', detail: 'agy 자동 편집 차단' }),
  ],
  inbound: { enabled: true, last_seen_at: null, calls: 0, mcp_url: 'http://127.0.0.1:4999/mcp' },
});
type Sent = { method: string; path: string; body?: unknown };
/** A tiny in-memory copy of the server routes. */
function serve(state: ConnectionsData = base(), opts: { checked?: Partial<ConnectionRow>; fail?: boolean; settings?: AgentSettingsData } = {}) {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^\/api/, ''), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, path, ...(body === undefined ? {} : { body }) });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (path === '/editor/agents/settings') return json(opts.settings ?? null);
    if (opts.fail && method !== 'GET') return json({ error: { code: 'connection_unknown', message: '알 수 없는 연결입니다' } }, 404);
    const m = /^\/editor\/agents\/connections(?:\/([^/]+))?(\/check)?$/.exec(path);
    if (!m) return json({ error: { code: 'not_found', message: 'x' } }, 404);
    if (m[2]) { const p = state.providers.find((x) => x.id === m[1])!; Object.assign(p, opts.checked, { checked_at: '2026-12-03T09:30:00.000Z' }); return json(p); }
    if (method === 'PUT' && m[1] === 'inbound') state.inbound.enabled = body.enabled;
    else if (method === 'PUT') { const p = state.providers.find((x) => x.id === m[1])!; p.enabled = body.enabled; p.state = body.enabled ? 'login_needed' : 'disconnected'; }
    return json(state);
  }));
  return sent;
}
const show = () => render(<UIProvider><ConnectionsSection /></UIProvider>);
const writes = (sent: Sent[]) => sent.filter((s) => s.method !== 'GET');
let clip: ReturnType<typeof vi.fn>;
beforeEach(() => { resetConnectionsForTest(); setLocale('ko'); clip = vi.fn(async () => {}); Object.defineProperty(navigator, 'clipboard', { value: { writeText: clip }, configurable: true }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setLocale('ko'); });

describe('연결 section', () => {
  it('one row per provider: status word, route, last check, and the hint only where a command helps', async () => {
    const sent = serve(); show();
    await screen.findByTestId('agent-connections');
    const word = (id: string) => screen.getByTestId(`connection-state-${id}`).textContent;
    expect([word('gjc-openai-codex'), word('claude-code'), word('codex-chatgpt'), word('google-antigravity')]).toEqual(['연결됨', '로그인 필요', '설치 안 됨', '차단됨']);
    expect(screen.getByTestId('connection-gjc-openai-codex').textContent).toContain('ChatGPT · GJC');
    expect(screen.getByTestId('connection-claude-code').textContent).toContain('Claude · Claude Code');
    expect(screen.getByTestId('connection-claude-code').textContent).toContain('Claude 로그인을 확인할 수 없습니다.');
    expect(screen.getByTestId('connection-checked-claude-code').textContent).toMatch(/확인 .*\d/);
    expect(screen.getByTestId('connection-hint-claude-code').textContent).toBe('claude auth login');
    expect(screen.getByTestId('connection-codex-chatgpt').textContent).toContain('터미널에서 설치');
    expect(screen.getByTestId('connection-hint-codex-chatgpt').textContent).toBe('brew install --cask codex');
    expect(screen.queryByTestId('connection-hint-gjc-openai-codex')).toBeNull(); // connected: nothing to type
    expect(screen.queryByTestId('connection-hint-google-antigravity')).toBeNull(); // blocked: no command would connect it
    for (const p of base().providers) { expect(screen.getByTestId(`connection-check-${p.id}`).textContent).toBe('다시 확인'); expect(screen.getByTestId(`connection-switch-${p.id}`).getAttribute('aria-label')).toMatch(/연결$/); }
    expect(writes(sent)).toEqual([]); // opening the section checks nothing and changes nothing
    for (const b of screen.getAllByRole('button')) expect(b.getAttribute('aria-label') || b.textContent).toBeTruthy();
    // Every control carries a one-sentence teaching tip (inspectKit Teach: data-tip, at most 60 characters).
    const tips = [...screen.getByTestId('agent-connections').querySelectorAll('[data-tip]')].map((e) => e.getAttribute('data-tip')!);
    expect(tips).toHaveLength(4 * 2 + 2 + 2); // check + switch per provider, two command copies, MCP copy + inbound switch
    for (const tip of tips) { expect(tip.length, tip).toBeLessThanOrEqual(60); expect(tip).toMatch(/[가-힣]/); }
  });
  it('다시 확인 probes that one provider and shows the fresh row', async () => {
    const sent = serve(base(), { checked: { available: true, state: 'connected' } }); show();
    fireEvent.click(await screen.findByTestId('connection-check-claude-code'));
    await waitFor(() => expect(screen.getByTestId('connection-state-claude-code').textContent).toBe('연결됨'));
    expect(writes(sent)).toEqual([{ method: 'POST', path: '/editor/agents/connections/claude-code/check' }]);
    expect(screen.queryByTestId('connection-hint-claude-code')).toBeNull();
    expect(screen.getByTestId('connection-state-gjc-openai-codex').textContent).toBe('연결됨');
  });
  it('the switch disconnects and reconnects through the server', async () => {
    const sent = serve(); show();
    const sw = await screen.findByTestId('connection-switch-claude-code');
    expect(sw.getAttribute('data-state')).toBe('checked');
    fireEvent.click(sw);
    await waitFor(() => expect(screen.getByTestId('connection-state-claude-code').textContent).toBe('연결 끊음'));
    expect(screen.getByTestId('connection-switch-claude-code').getAttribute('data-state')).toBe('unchecked');
    fireEvent.click(screen.getByTestId('connection-switch-claude-code'));
    await waitFor(() => expect(screen.getByTestId('connection-state-claude-code').textContent).toBe('로그인 필요'));
    expect(writes(sent)).toEqual([{ method: 'PUT', path: '/editor/agents/connections/claude-code', body: { enabled: false } }, { method: 'PUT', path: '/editor/agents/connections/claude-code', body: { enabled: true } }]);
  });
  it('a refused change leaves the row as it was', async () => {
    serve(base(), { fail: true }); show();
    fireEvent.click(await screen.findByTestId('connection-switch-claude-code'));
    await waitFor(() => expect(document.body.textContent).toContain('연결 변경 실패'));
    expect(screen.getByTestId('connection-state-claude-code').textContent).toBe('로그인 필요');
  });
  it('copies the login command and never runs it', async () => {
    const sent = serve(); show();
    fireEvent.click(await screen.findByTestId('connection-copy-claude-code'));
    await waitFor(() => expect(clip).toHaveBeenCalledWith('claude auth login'));
    expect(writes(sent)).toEqual([]);
  });
  it('외부 에이전트: switch, last seen, call count and the MCP config', async () => {
    const state = base(); state.inbound = { enabled: true, last_seen_at: '2026-12-03T08:15:00.000Z', calls: 7, mcp_url: 'http://127.0.0.1:4999/mcp' };
    const sent = serve(state); show();
    const seen = await screen.findByTestId('connection-inbound-seen');
    expect(seen.textContent).toContain('도구 호출 7회'); expect(seen.textContent).toMatch(/마지막 접속 .*2026/); expect(seen.textContent).toContain('http://127.0.0.1:4999/mcp');
    expect(screen.getByTestId('connection-inbound').textContent).toContain('외부 에이전트 (MCP · CLI)');
    fireEvent.click(screen.getByTestId('connection-inbound-copy'));
    await waitFor(() => expect(clip).toHaveBeenCalledTimes(1));
    expect(JSON.parse(clip.mock.calls[0]![0] as string)).toEqual({ mcpServers: { theia: { type: 'http', url: 'http://127.0.0.1:4999/mcp', headers: { 'x-studio-client': 'agent' } } } });
    fireEvent.click(screen.getByTestId('connection-inbound-switch'));
    await waitFor(() => expect(screen.getByTestId('connection-inbound-state').textContent).toBe('연결 끊음'));
    expect(writes(sent)).toEqual([{ method: 'PUT', path: '/editor/agents/connections/inbound', body: { enabled: false } }]);
  });
  it('English labels follow the locale', async () => {
    serve(); setLocale('en'); show();
    await screen.findByTestId('agent-connections');
    expect(['gjc-openai-codex', 'claude-code', 'codex-chatgpt', 'google-antigravity'].map((id) => screen.getByTestId(`connection-state-${id}`).textContent)).toEqual(['Connected', 'Login needed', 'Not installed', 'Blocked']);
    expect(screen.getByTestId('connection-check-claude-code').textContent).toBe('Check again');
    expect(screen.getByTestId('connection-inbound').textContent).toContain('External agents (MCP · CLI)');
    expect(screen.getByTestId('connection-inbound-seen').textContent).toContain('0 tool calls');
  });
  it('renders nothing against a server without the route', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'x' } }), { status: 404 })));
    show(); await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByTestId('agent-connections')).toBeNull();
  });
});

describe('useConnections and helpers', () => {
  it('keeps the agreed signature and shares one state between callers', async () => {
    serve();
    const seen: ReturnType<typeof useConnections>[] = [];
    function A() { seen[0] = useConnections(); return null; }
    function B() { seen[1] = useConnections(); return null; }
    render(<><A /><B /></>);
    await waitFor(() => expect(seen[1]!.data?.providers).toHaveLength(4));
    expect(Object.keys(seen[0]!).sort()).toEqual(['check', 'data', 'refresh', 'setEnabled']);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1); // one read for both
    await seen[0]!.setEnabled('gjc-openai-codex', false);
    await waitFor(() => expect(providerDisconnected(seen[1]!.data, 'gjc-openai-codex')).toBe(true));
    expect((await seen[1]!.check('claude-code')).checked_at).toBe('2026-12-03T09:30:00.000Z');
    await seen[0]!.refresh(); expect(seen[0]!.setEnabled).toBe(seen[1]!.setEnabled);
  });
  it('validates the response, derives a state for an older row and builds the MCP config', () => {
    expect(validConnections(base())).toBe(true);
    for (const bad of [null, {}, { providers: [], inbound: null }, { providers: [{ id: 'x' }], inbound: { enabled: true } }]) expect(validConnections(bad)).toBe(false);
    const old = (o: Partial<ConnectionRow>) => stateOf({ ...row('x', o), state: undefined as never });
    expect([old({ enabled: false }), old({ installed: false }), old({ available: true }), old({})]).toEqual(['disconnected', 'not_installed', 'connected', 'login_needed']);
    expect(providerDisconnected(null, 'x')).toBe(false); expect(providerDisconnected(base(), 'unknown')).toBe(false); expect(providerDisconnected(base(), null)).toBe(false);
    expect(mcpConfig('http://127.0.0.1:1/mcp')).not.toMatch(/token|secret|key/i);
  });
});

describe('Settings > Agents', () => {
  const settings: AgentSettingsData = {
    settings: { roles: { cut: { provider: 'claude-code', model: 'sonnet' } }, showAgentsAtWork: true },
    providers: [
      { id: 'claude-code', label: 'Claude Code', available: true, detail: '', color: '#D97757', defaultModel: 'sonnet', efforts: ['low', 'high'], models: [{ id: 'sonnet', label: 'Sonnet', suggested: true }] },
      { id: 'gjc-openai-codex', label: 'ChatGPT', available: true, detail: '', color: '#0FA37F', defaultModel: 'gpt', efforts: [], models: [] },
    ],
    recommended: 'gjc-openai-codex',
    roles: [{ id: 'cut', title: '컷', assigned: { provider: 'claude-code', model: 'sonnet' } }, { id: 'audio', title: '음성', assigned: { provider: 'gjc-openai-codex' } }],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], modelPattern: '^[A-Za-z0-9._:/-]{1,80}$',
  };
  const noop = () => {};
  it('shows the section above the role table and warns on a role whose connection is switched off', async () => {
    const state = base(); state.providers[1] = { ...state.providers[1]!, enabled: false, state: 'disconnected' };
    serve(state, { settings });
    render(<UIProvider><AgentSettingsProvider><SettingsDialog tab="agents" onTab={noop} overrides={{}} onChange={noop} onClose={noop} /></AgentSettingsProvider></UIProvider>);
    const warning = await screen.findByTestId('agent-warning-cut');
    expect(warning.textContent).toContain('연결 끊음'); expect(warning.textContent).toContain('거절됩니다');
    expect(screen.queryByTestId('agent-warning-audio')).toBeNull(); // recommended provider is still connected
    const section = screen.getByTestId('agent-connections'), table = screen.getByTestId('agent-settings');
    expect(section.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Reconnecting clears the warning without reopening the dialog.
    fireEvent.click(screen.getByTestId('connection-switch-claude-code'));
    await waitFor(() => expect(screen.queryByTestId('agent-warning-cut')).toBeNull());
  });
});
