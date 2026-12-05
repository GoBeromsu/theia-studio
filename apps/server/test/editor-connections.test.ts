// Agent connections: list, re-check, connect/disconnect, the inbound switch, and the owner-only boundary.
// No real CLI: every provider is a fake service. No network beyond app.inject.
import Fastify from 'fastify';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { parseAgentSettings, readAgentSettings, settingsPath } from '../src/editor/agent-settings.ts';
import { LOGIN_HINTS, connectionRow, registerConnections } from '../src/editor/connections.ts';
import { createDirectorProviderLayer, defaultConfig } from '../src/editor/director-provider.ts';
import { registerEditorDirector, type DirectorServices } from '../src/editor/director.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorTools } from '../src/editor/tools.ts';
import { registerLocalGuard } from '../src/local-guard.ts';

const project: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c1', assetId: 'shore-1', inMs: 1000, outMs: 6500 }], captions: [] };
const plan = { summary: '짧게', segments: [{ clip: 0, inMs: 1100, outMs: 5100, reason: 'x' }], graphics: [], captions: [] };
const clean: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });

type Fake = { id: string; available: boolean; installed?: boolean; detail?: string };
const FOUR: Fake[] = [{ id: 'gjc-openai-codex', available: true, installed: true }, { id: 'claude-code', available: false, installed: true, detail: '로그인 필요' }, { id: 'codex-chatgpt', available: false, installed: false }, { id: 'google-antigravity', available: false, installed: true }];
async function setup(o: { providers?: Fake[]; services?: Partial<DirectorServices>; tools?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cutroom-conn-'));
  const list = o.providers ?? FOUR;
  const run = vi.fn(async () => ({ plan, engine: 'fake' }));
  const providers = vi.fn(async () => ({ providers: list.map((p) => ({ label: p.id, detail: p.detail ?? (p.available ? 'ok' : '확인 필요'), ...p })), recommended: list.find((p) => p.available)?.id ?? null }));
  const app = Fastify(); registerLocalGuard(app);
  const director = registerEditorDirector(app, root, { providers, run, evidence: async () => ({ prompt: 'p', images: [] }), ...o.services });
  if (o.tools !== false) { registerEditorProjects(app, root); registerEditorTools(app, root, { analyzeSilence: async () => [], analyzeLoudness: async () => [] }); }
  const base = await app.listen({ host: '127.0.0.1', port: 0 }); // ephemeral loopback port: the local guard needs a real socket
  clean.push(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, client = 'web') => {
    const r = await fetch(base + url, { method, headers: { 'x-studio-client': client, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    const body = await r.text();
    return { statusCode: r.status, body, headers: { 'cache-control': r.headers.get('cache-control') }, json: () => JSON.parse(body) };
  };
  const view = async () => (await call('GET', '/editor/agents/connections')).json();
  return { app, root, base, run, providers, director, call, view };
}
const CONN = '/editor/agents/connections';
// Hook refusals answer { error: { code } }; route errors pass through Fastify's default serializer here (the real app wraps them the same way as every editor route).
const codeOf = (r: { json: () => { code?: string; error?: { code?: string } | string } }) => { const j = r.json(); return typeof j.error === 'object' ? j.error?.code : j.code; };
const messageOf = (r: { json: () => { message?: string } }) => r.json().message ?? '';

describe('GET /editor/agents/connections', () => {
  it('lists every provider with its state, route, login hint and probe time, plus the inbound block', async () => {
    const c = await setup();
    const r = await c.call('GET', CONN); expect(r.statusCode).toBe(200); expect(r.headers['cache-control']).toBe('no-store');
    const v = r.json();
    expect(v.providers.map((p: { id: string }) => p.id)).toEqual(FOUR.map((p) => p.id));
    for (const p of v.providers) expect(Object.keys(p).sort()).toEqual(['available', 'checked_at', 'detail', 'enabled', 'id', 'installed', 'label', 'login_hint', 'state', 'subscription', 'via']);
    const by = Object.fromEntries(v.providers.map((p: { id: string }) => [p.id, p]));
    expect(by['gjc-openai-codex']).toMatchObject({ subscription: 'ChatGPT', via: 'GJC', installed: true, available: true, enabled: true, state: 'connected', login_hint: LOGIN_HINTS['gjc-openai-codex']!.login });
    expect(by['claude-code']).toMatchObject({ subscription: 'Claude', via: 'Claude Code', available: false, enabled: true, state: 'login_needed', login_hint: 'claude auth login', detail: '로그인 필요' });
    expect(by['codex-chatgpt']).toMatchObject({ installed: false, state: 'not_installed', login_hint: 'brew install --cask codex' });
    expect(by['google-antigravity']).toMatchObject({ state: 'blocked', login_hint: null, available: false });
    for (const p of v.providers) expect(Number.isNaN(Date.parse(p.checked_at))).toBe(false);
    expect(v.inbound).toEqual({ enabled: true, last_seen_at: null, calls: 0, mcp_url: `${c.base}/mcp` });
    expect(c.run).not.toHaveBeenCalled();
    expect(await readdir(c.root)).not.toContain('agent-settings.json'); // reading writes nothing
  });
  it('reports native setup instead of login, probes only live native rows, and preserves legacy switches without advertising their CLI', async () => {
    const sources: Fake[] = [{ id: 'lmstudio-local', available: false, installed: false, detail: '모델 서버 설정 필요' }, { id: 'ollama-local', available: true }];
    const probe = vi.fn(async (id: string) => ({ id, available: true, label: id, detail: 'ok' }));
    const c = await setup({ providers: sources, services: {probe} });
    const old = { roles: { audio: { provider: 'claude-code', model: 'opus', effort: 'max' } }, showAgentsAtWork: false, connections: { disconnected: ['claude-code'], inbound: false } };
    const bytes = JSON.stringify(old); await writeFile(settingsPath(c.root), bytes);
    const v = await c.view(); expect(v.providers).toHaveLength(2);
    expect(v.providers[0]).toMatchObject({ id: 'lmstudio-local', label: 'LM Studio · 로컬 모델', native: true, via: 'LM Studio', subscription: null, state: 'setup_needed', login_hint: null });
    expect(v.providers[1]).toMatchObject({ id: 'ollama-local', label: 'Ollama · 로컬 모델', native: true, via: 'Ollama', subscription: null, state: 'connected', login_hint: null });
    expect(JSON.stringify(v.providers)).not.toMatch(/구독|claude|gjc|login_needed|brew|codex/i);
    expect(await readFile(settingsPath(c.root), 'utf8')).toBe(bytes);
    expect((await c.call('POST', `${CONN}/claude-code/check`)).statusCode).toBe(404); expect(probe).not.toHaveBeenCalled();
    expect((await c.call('POST', `${CONN}/lmstudio-local/check`)).json()).toMatchObject({ state: 'connected', login_hint: null });
    expect(probe.mock.calls).toEqual([['lmstudio-local']]);
    const off = await c.call('PUT', `${CONN}/ollama-local`, {enabled: false}); expect(off.statusCode).toBe(200);
    expect(off.json().providers[1]).toMatchObject({ state: 'disconnected', enabled: false, native: true });
    expect(await readAgentSettings(c.root)).toEqual({ ...old, connections: { disconnected: ['claude-code', 'ollama-local'], inbound: false } });
    // A legacy PUT changes only its own old switch. It cannot add a row, run a CLI or rewrite a role.
    const legacy = await c.call('PUT', `${CONN}/claude-code`, {enabled: true}); expect(legacy.statusCode).toBe(200);
    expect(legacy.json().providers.map((p: {id: string}) => p.id)).toEqual(sources.map(p => p.id));
    expect(await readAgentSettings(c.root)).toEqual({ ...old, connections: {disconnected: ['ollama-local'], inbound: false} });
    expect(c.run).not.toHaveBeenCalled();
  });
  it('passes the actual runtime and model transport through when the status service supplies them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutroom-conn-runtime-')), app = Fastify();
    clean.push(async () => { await app.close(); await rm(root, {recursive: true, force: true}); });
    registerConnections(app, root, {available: async () => ({ providers: [], recommended: null, runtime: 'pi', modelTransport: 'local-http' })});
    expect((await app.inject(CONN)).json()).toMatchObject({ providers: [], runtime: 'pi', modelTransport: 'local-http' });
  });
  it('an unknown provider id has no catalog names and no hint; installed is null when not reported', () => {
    expect(connectionRow({ id: 'test-x', label: 'T', available: true, detail: 'd' }, { roles: {}, showAgentsAtWork: true }, undefined))
      .toEqual({ id: 'test-x', label: 'T', subscription: null, via: null, installed: null, available: true, enabled: true, detail: 'd', login_hint: null, checked_at: null, state: 'connected' });
  });
  it('login hints carry no secret-looking text', () => {
    for (const h of Object.values(LOGIN_HINTS)) for (const cmd of [h.install, h.login]) if (cmd) expect(cmd).not.toMatch(/token|key|secret|password|sk-|@/i);
  });
});

describe('POST /editor/agents/connections/:id/check', () => {
  it('probes that one provider now, returns its row and never starts a model call', async () => {
    let logged = false;
    const probe = vi.fn(async (id: string) => ({ id, label: id, available: logged, installed: true, detail: logged ? 'ok' : '로그인 필요' }));
    const c = await setup({ services: { probe } });
    logged = true;
    const r = await c.call('POST', `${CONN}/claude-code/check`); expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ id: 'claude-code', available: true, state: 'connected', enabled: true, via: 'Claude Code' });
    expect(Date.now() - Date.parse(r.json().checked_at)).toBeLessThan(5000);
    expect(probe.mock.calls).toEqual([['claude-code']]);
    expect(c.run).not.toHaveBeenCalled();
  });
  it('without a probe service it reads the list again; an unknown id is 404 and probes nothing', async () => {
    const c = await setup(); const before = c.providers.mock.calls.length;
    expect((await c.call('POST', `${CONN}/gjc-openai-codex/check`)).json()).toMatchObject({ id: 'gjc-openai-codex', state: 'connected' });
    expect(c.providers.mock.calls.length).toBeGreaterThan(before);
    const probe = vi.fn(); const d = await setup({ services: { probe } });
    for (const id of ['nope', 'omo', 'BAD%20ID']) { const r = await d.call('POST', `${CONN}/${id}/check`); expect(r.statusCode, id).toBe(404); expect(codeOf(r)).toBe('connection_unknown'); }
    expect(probe).not.toHaveBeenCalled();
  });
  it('is bounded: a probe that hangs answers 504 connection_check_timeout', async () => {
    const c = await setup({ tools: false });
    const app = Fastify(); clean.push(() => app.close());
    registerConnections(app, c.root, { available: async () => ({ providers: [{ id: 'claude-code', label: 'c', available: false, detail: '' }], recommended: null }), probe: () => new Promise(() => {}), checkTimeoutMs: 30 });
    const r = await app.inject({ method: 'POST', url: `${CONN}/claude-code/check` });
    expect(r.statusCode).toBe(504); expect(codeOf(r)).toBe('connection_check_timeout');
  });
  it('the real provider layer re-probes with status commands only and never exposes the credential row', async () => {
    const spawned: string[][] = [];
    const layer = createDirectorProviderLayer({ ...defaultConfig({}), trust: async () => null }, ((file: string, args: string[]) => { spawned.push([file, ...args]); throw new Error('no spawn in tests'); }) as never);
    expect(await layer.probeAgentProvider('not-a-provider')).toBeNull();
    const row = await layer.probeAgentProvider('claude-code');
    expect(row).toMatchObject({ id: 'claude-code', available: false, installed: false }); expect(row).not.toHaveProperty('credentialId');
    expect(await layer.probeAgentProvider('google-antigravity')).toMatchObject({ available: false, installed: false });
    expect(spawned).toEqual([]); // an untrusted binary is never run
    expect(Object.keys(layer.agentProviderCheckedAt()).sort()).toEqual(['claude-code', 'google-antigravity']);
  });
});

describe('PUT /editor/agents/connections/:id', () => {
  it('disconnects and reconnects, stored atomically in agent-settings.json next to the role mapping', async () => {
    const c = await setup();
    await c.call('PUT', '/editor/agents/settings', { roles: { cut: { provider: 'claude-code', model: 'opus' } }, showAgentsAtWork: false });
    const off = await c.call('PUT', `${CONN}/claude-code`, { enabled: false }); expect(off.statusCode, off.body).toBe(200);
    expect(off.json().providers.find((p: { id: string }) => p.id === 'claude-code')).toMatchObject({ enabled: false, state: 'disconnected' });
    const disk = JSON.parse(await readFile(settingsPath(c.root), 'utf8'));
    expect(disk).toEqual({ roles: { cut: { provider: 'claude-code', model: 'opus' } }, showAgentsAtWork: false, connections: { disconnected: ['claude-code'], inbound: true } });
    expect((await readdir(c.root)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    // A later role save neither drops nor may change the connection state.
    const saved = await c.call('PUT', '/editor/agents/settings', { roles: {}, showAgentsAtWork: true, connections: { disconnected: [], inbound: false } });
    expect(saved.statusCode).toBe(200); expect(saved.json().settings).toEqual({ roles: {}, showAgentsAtWork: true });
    expect((await readAgentSettings(c.root)).connections).toEqual({ disconnected: ['claude-code'], inbound: true });
    const on = await c.call('PUT', `${CONN}/claude-code`, { enabled: true });
    expect(on.json().providers.find((p: { id: string }) => p.id === 'claude-code')).toMatchObject({ enabled: true, state: 'login_needed' });
    expect((await readAgentSettings(c.root)).connections).toEqual({ disconnected: [], inbound: true });
  });
  it('rejects a bad body or an unknown id and writes nothing; a file without the key means connected', async () => {
    const c = await setup();
    for (const body of [{}, { enabled: 'no' }, { enabled: false, extra: 1 }, [], null]) { const r = await c.call('PUT', `${CONN}/claude-code`, body); expect(r.statusCode, JSON.stringify(body)).toBe(400); }
    expect(codeOf(await c.call('PUT', `${CONN}/openai-api`, { enabled: false }))).toBe('connection_unknown');
    expect(await readdir(c.root)).not.toContain('agent-settings.json');
    await writeFile(settingsPath(c.root), JSON.stringify({ roles: {}, showAgentsAtWork: true }));
    const v = await c.view(); expect(v.providers.every((p: { enabled: boolean }) => p.enabled)).toBe(true); expect(v.inbound.enabled).toBe(true);
  });
  it('the settings file stays strict about the connections key', () => {
    const base = { roles: {}, showAgentsAtWork: true };
    expect(parseAgentSettings({ ...base, connections: { disconnected: ['claude-code', 'claude-code'], inbound: false } })).toEqual({ ok: true, settings: { ...base, connections: { disconnected: ['claude-code'], inbound: false } } });
    for (const bad of [{ disconnected: [] }, { inbound: true }, { disconnected: ['Bad Id'], inbound: true }, { disconnected: [], inbound: true, token: 'x' }, { disconnected: 'claude-code', inbound: true }, []])
      expect(parseAgentSettings({ ...base, connections: bad }).ok, JSON.stringify(bad)).toBe(false);
  });
  it('concurrent switches do not lose each other', async () => {
    const c = await setup();
    await Promise.all([c.call('PUT', `${CONN}/claude-code`, { enabled: false }), c.call('PUT', `${CONN}/codex-chatgpt`, { enabled: false }), c.call('PUT', `${CONN}/inbound`, { enabled: false }), c.call('PUT', '/editor/agents/settings', { roles: { audio: { provider: 'gjc-openai-codex' } }, showAgentsAtWork: true })]);
    expect(await readAgentSettings(c.root)).toEqual({ roles: { audio: { provider: 'gjc-openai-codex' } }, showAgentsAtWork: true, connections: { disconnected: ['claude-code', 'codex-chatgpt'], inbound: false } });
  });
});

describe('a disconnected provider is refused where a run starts', () => {
  const TWO: Fake[] = [{ id: 'gjc-openai-codex', available: true }, { id: 'claude-code', available: true }];
  const brief = { project, instruction: '4초로', shareText: false, shareFrames: false, consent: true };
  it('director: 409 provider_disconnected for the recommended, the saved and the requested provider; no run, no other provider', async () => {
    const c = await setup({ providers: TWO, tools: false });
    await c.call('PUT', `${CONN}/gjc-openai-codex`, { enabled: false });
    for (const body of [brief, { ...brief, provider: 'gjc-openai-codex' }, { ...brief, role: 'cut' }]) {
      const r = await c.call('POST', '/editor/director/jobs', body);
      expect(r.statusCode, r.body).toBe(409); expect(codeOf(r)).toBe('provider_disconnected'); expect(messageOf(r)).toContain('자동 전환하지 않습니다');
    }
    expect(c.run).not.toHaveBeenCalled();
    // The flight was released: an explicit pick of the connected provider still runs, on that provider only.
    const ok = await c.call('POST', '/editor/director/jobs', { ...brief, provider: 'claude-code' }); expect(ok.statusCode, ok.body).toBe(202);
    await vi.waitFor(() => expect(c.run).toHaveBeenCalledTimes(1));
    expect((c.run.mock.calls[0] as unknown as [{ provider: string }])[0].provider).toBe('claude-code');
    await vi.waitFor(async () => expect((await c.call('GET', `/editor/director/jobs/${ok.json().id}`)).json().status).not.toMatch(/queued|analyzing|planning/));
    await c.call('PUT', `${CONN}/gjc-openai-codex`, { enabled: true });
    expect((await c.call('POST', '/editor/director/jobs', brief)).statusCode).toBe(202);
  });
  it('director: a saved mapping to a disconnected provider is refused, not rerouted to the recommended one', async () => {
    const c = await setup({ providers: TWO, tools: false });
    await c.call('PUT', '/editor/agents/settings', { roles: { director: { provider: 'claude-code' } }, showAgentsAtWork: true });
    await c.call('PUT', `${CONN}/claude-code`, { enabled: false });
    const r = await c.call('POST', '/editor/director/jobs', brief);
    expect(r.statusCode).toBe(409); expect(codeOf(r)).toBe('provider_disconnected'); expect(c.run).not.toHaveBeenCalled();
  });
  it('crew: one role on a disconnected provider refuses the whole start', async () => {
    const c = await setup({ providers: TWO, tools: false });
    await c.call('PUT', '/editor/agents/settings', { roles: { audio: { provider: 'claude-code' } }, showAgentsAtWork: true });
    await c.call('PUT', `${CONN}/claude-code`, { enabled: false });
    const body = { project, roles: ['cut', 'audio'], instruction: '정리', shareFrames: false, shareText: false, consent: true };
    const r = await c.call('POST', '/editor/crew/jobs', body);
    expect(r.statusCode, r.body).toBe(409); expect(codeOf(r)).toBe('provider_disconnected'); expect(messageOf(r)).toContain('음성');
    const o = await c.call('POST', '/editor/crew/jobs', { ...body, roles: ['cut'], overrides: { cut: { provider: 'claude-code' } } });
    expect(o.statusCode, o.body).toBe(409); expect(codeOf(o)).toBe('provider_disconnected');
    expect(c.run).not.toHaveBeenCalled();
    // Released: the next start is not answered with director_busy.
    expect(codeOf(await c.call('POST', '/editor/crew/jobs', body))).toBe('provider_disconnected');
  });
  it('mapped runs (shorts) and their readiness check refuse too', async () => {
    const c = await setup({ providers: TWO, tools: false });
    await c.call('PUT', `${CONN}/gjc-openai-codex`, { enabled: false });
    await expect(c.director.ready('shorts')).rejects.toMatchObject({ code: 'provider_disconnected' });
    await expect(c.director.runMapped({ role: 'shorts', prompt: 'p', schema: {}, consent: true })).rejects.toMatchObject({ code: 'provider_disconnected' });
    await expect(c.director.ready('shorts', { provider: 'claude-code' })).resolves.toBeUndefined();
    expect(c.run).not.toHaveBeenCalled();
  });
});

describe('inbound agents (MCP and CLI)', () => {
  const rpc = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });
  it('counts agent tool calls and remembers when an agent was last seen; the editor itself is not counted', async () => {
    const c = await setup();
    expect((await c.call('GET', '/editor/tools', undefined, 'agent')).statusCode).toBe(200);
    let v = (await c.view()).inbound; expect(v.calls).toBe(0); expect(Date.now() - Date.parse(v.last_seen_at)).toBeLessThan(5000);
    expect((await c.call('POST', '/mcp', rpc('tools/list'), 'agent')).statusCode).toBe(200);
    expect((await c.view()).inbound.calls).toBe(0);
    expect((await c.call('POST', '/mcp', rpc('tools/call', { name: 'list_projects', arguments: {} }), 'agent')).statusCode).toBe(200);
    expect((await c.call('POST', '/editor/tools/list_projects', {}, 'agent')).statusCode).toBe(200);
    expect((await c.call('POST', '/editor/tools/list_projects', {}, 'web')).statusCode).toBe(200);
    v = (await c.view()).inbound; expect(v.calls).toBe(2);
  });
  it('switched off: the agent identity gets 403 agents_disconnected on /mcp and /editor/tools, reads included; the owner still works', async () => {
    const c = await setup();
    const off = await c.call('PUT', `${CONN}/inbound`, { enabled: false }); expect(off.statusCode, off.body).toBe(200); expect(off.json().inbound.enabled).toBe(false);
    for (const [method, url, body] of [['GET', '/editor/tools'], ['GET', '/editor/tools?x=1'], ['POST', '/editor/tools/list_projects', {}], ['POST', '/mcp', rpc('tools/list')], ['POST', '/mcp', rpc('tools/call', { name: 'list_projects' })], ['GET', '/mcp']] as const) {
      const r = await c.call(method, url, body, 'agent');
      expect(r.statusCode, `${method} ${url}`).toBe(403); expect(codeOf(r)).toBe('agents_disconnected');
    }
    expect((await c.view()).inbound).toMatchObject({ enabled: false, calls: 0, last_seen_at: null });
    expect((await c.call('POST', '/editor/tools/list_projects', {}, 'web')).statusCode).toBe(200);
    expect((await c.call('GET', '/editor/tools')).statusCode).toBe(200);
    await c.call('PUT', `${CONN}/inbound`, { enabled: true });
    expect((await c.call('GET', '/editor/tools', undefined, 'agent')).statusCode).toBe(200);
    for (const body of [{}, { enabled: 1 }, { enabled: true, x: 1 }]) expect((await c.call('PUT', `${CONN}/inbound`, body)).statusCode).toBe(400);
  });
  it('a damaged settings file fails closed for agents', async () => {
    const c = await setup(); await writeFile(settingsPath(c.root), '{nope');
    expect((await c.call('GET', '/editor/tools', undefined, 'agent')).statusCode).toBe(500);
  });
  it('publishing stays refused for agents whatever the switch says', async () => {
    const c = await setup();
    for (const enabled of [true, false]) {
      await c.call('PUT', `${CONN}/inbound`, { enabled });
      const r = await c.call('POST', '/editor/publish', {}, 'agent'); expect(r.statusCode).toBe(403); expect(codeOf(r)).toBe('owner_only');
    }
  });
});

describe('owner only: an agent cannot read or change connections', () => {
  it('every connections route answers the agent identity with 403 owner_only and changes nothing', async () => {
    const probe = vi.fn(); const c = await setup({ services: { probe } });
    await c.call('PUT', `${CONN}/inbound`, { enabled: false }); await c.call('PUT', `${CONN}/claude-code`, { enabled: false });
    const before = await readFile(settingsPath(c.root), 'utf8');
    for (const [method, url, body] of [['GET', CONN], ['GET', `${CONN}?x=1`], ['PUT', `${CONN}/inbound`, { enabled: true }], ['PUT', `${CONN}/claude-code`, { enabled: true }], ['POST', `${CONN}/claude-code/check`, {}], ['PUT', `${CONN}/`, { enabled: true }]] as const) {
      const r = await c.call(method, url, body, 'agent');
      expect(r.statusCode, `${method} ${url}`).toBe(403); expect(codeOf(r)).toBe('owner_only');
    }
    expect(await readFile(settingsPath(c.root), 'utf8')).toBe(before); expect(probe).not.toHaveBeenCalled();
    // A write with no identity at all is stopped by the local guard, as everywhere else.
    const anon = await fetch(`${c.base}${CONN}/inbound`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"enabled":true}' });
    expect(anon.status).toBe(403);
  });
});

describe('inbound switch covers every agent-identified request', () => {
  it('switched off: crew, director and project routes also refuse the agent identity; the owner still passes the switch', async () => {
    const c = await setup();
    expect((await c.call('PUT', `${CONN}/inbound`, { enabled: false })).statusCode).toBe(200);
    for (const [method, url, body] of [['GET', '/editor/projects'], ['POST', '/editor/crew/plan', {}], ['GET', '/editor/director/status'], ['GET', '/editor/agents/settings']] as const) {
      const r = await c.call(method, url, body, 'agent');
      expect(r.statusCode, `${method} ${url}`).toBe(403); expect(codeOf(r), url).toBe('agents_disconnected');
      expect(codeOf(await c.call(method, url, body, 'web')), `owner ${url}`).not.toBe('agents_disconnected');
    }
  });
});
