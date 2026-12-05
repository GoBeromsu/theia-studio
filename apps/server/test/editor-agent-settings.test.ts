import Fastify from 'fastify';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import {
  AGENT_PROVIDER_IDS, DEFAULT_AGENT_SETTINGS, LEGACY_PROVIDER_IDS, PROVIDER_CATALOG, SETTING_ROLES, assign, hashColor, parseAgentSettings, providerColor,
  readAgentSettings, settingsForSave, settingsPath, settingsView, writeAgentSettings, type AgentSettings, type ProviderRow,
} from '../src/editor/agent-settings.ts';
import {
  CLAUDE_FORBIDDEN_ENV, DirectorProviderError, claudeArgs, claudeImageInput, claudeStreamParser, createDirectorProviderLayer, defaultConfig, pickClaudeLogin,
  type ProviderConfig,
} from '../src/editor/director-provider.ts';
import { registerEditorDirector, type DirectorJob, type DirectorServices } from '../src/editor/director.ts';

const clean: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });
const tmp = async (p: string) => { const d = await mkdtemp(join(tmpdir(), p)); clean.push(() => rm(d, { recursive: true, force: true })); return d; };
const good = (): AgentSettings => ({ roles: { director: { provider: 'gjc-openai-codex', model: 'gpt-6-sol', effort: 'medium' }, audio: { provider: 'gjc-openai-codex', model: 'gpt-6-astra' }, motion: { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'xhigh' }, shorts: { provider: 'claude-code' } }, showAgentsAtWork: false });

describe('agent settings: strict validation', () => {
  it('keeps legacy role files readable while the active ids name native local connections only', () => {
    expect(parseAgentSettings(good())).toEqual({ ok: true, settings: good() });
    expect(parseAgentSettings({ roles: {}, showAgentsAtWork: true })).toEqual({ ok: true, settings: DEFAULT_AGENT_SETTINGS });
    expect(SETTING_ROLES).toEqual(['director', 'cut', 'audio', 'caption', 'motion', 'translate', 'color', 'shorts']);
    expect(AGENT_PROVIDER_IDS).toEqual(['lmstudio-local', 'ollama-local']);
    expect(LEGACY_PROVIDER_IDS).toEqual(['gjc-openai-codex', 'codex-chatgpt', 'claude-code', 'google-antigravity', 'omo']);
    for (const provider of [...AGENT_PROVIDER_IDS, ...LEGACY_PROVIDER_IDS]) {
      expect(parseAgentSettings({ roles: { cut: { provider } }, showAgentsAtWork: true }).ok).toBe(true);
    }
    for (const model of ['opus', 'gpt-6.2-astra', 'openai-codex/gpt-6-sol', 'claude-opus-5-5:1m', 'A_b.C-9', 'x'.repeat(80)])
      expect(parseAgentSettings({ roles: { cut: { provider: 'claude-code', model } }, showAgentsAtWork: true }).ok, model).toBe(true);
  });
  it.each([
    ['unknown role', { roles: { editor: { provider: 'claude-code' } }, showAgentsAtWork: true }],
    ['unknown provider', { roles: { cut: { provider: 'openai-api' } }, showAgentsAtWork: true }],
    ['missing provider', { roles: { cut: { model: 'opus' } }, showAgentsAtWork: true }],
    ['model with a space', { roles: { cut: { provider: 'claude-code', model: 'opus 5.5' } }, showAgentsAtWork: true }],
    ['model with shell characters', { roles: { cut: { provider: 'claude-code', model: 'opus;rm' } }, showAgentsAtWork: true }],
    ['empty model', { roles: { cut: { provider: 'claude-code', model: '' } }, showAgentsAtWork: true }],
    ['model of 81 characters', { roles: { cut: { provider: 'claude-code', model: 'x'.repeat(81) } }, showAgentsAtWork: true }],
    ['unknown effort', { roles: { cut: { provider: 'claude-code', effort: 'ultra' } }, showAgentsAtWork: true }],
    ['an effort the connection does not have', { roles: { cut: { provider: 'codex-chatgpt', effort: 'xhigh' } }, showAgentsAtWork: true }],
    ['effort on a native model', { roles: { cut: { provider: 'ollama-local', effort: 'low' } }, showAgentsAtWork: true }],
    ['extra key in a role', { roles: { cut: { provider: 'claude-code', apiKey: 'sk-x' } }, showAgentsAtWork: true }],
    ['extra top-level key', { roles: {}, showAgentsAtWork: true, apiKey: 'sk-x' }],
    ['role that is not an object', { roles: { cut: 'claude-code' }, showAgentsAtWork: true }],
    ['roles as an array', { roles: [], showAgentsAtWork: true }],
    ['missing switch', { roles: {} }],
    ['switch that is not a boolean', { roles: {}, showAgentsAtWork: 'yes' }],
    ['not an object', null],
  ])('rejects %s with a Korean reason', (_n, v) => {
    const r = parseAgentSettings(v);
    expect(r.ok).toBe(false); if (!r.ok) expect(r.reason).toMatch(/[가-힣]/);
  });
  it('mapping: request override, then the saved mapping, then the recommended connection; the saved model stays with its provider', () => {
    const s = good();
    expect(assign(s, 'audio', 'claude-code')).toEqual({ provider: 'gjc-openai-codex', model: 'gpt-6-astra' });
    expect(assign(s, 'motion', null)).toEqual({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'xhigh' });
    expect(assign(s, 'cut', 'gjc-openai-codex')).toEqual({ provider: 'gjc-openai-codex' });
    expect(assign(s, 'cut', null)).toBeNull();
    expect(assign(s, 'motion', null, { model: 'sonnet' })).toEqual({ provider: 'claude-code', model: 'sonnet', effort: 'xhigh' });
    // Another provider for one run never inherits the saved model or effort of the mapped one.
    expect(assign(s, 'motion', null, { provider: 'gjc-openai-codex' })).toEqual({ provider: 'gjc-openai-codex' });
  });
  it('colours: Claude and ChatGPT fixed, others hashed from the name; suggestions are marked as suggestions', () => {
    expect(providerColor('claude-code')).toBe('#D97757'); expect(providerColor('gjc-openai-codex')).toBe('#0FA37F'); expect(providerColor('codex-chatgpt')).toBe('#0FA37F');
    expect(hashColor('gemini')).toMatch(/^#[0-9A-F]{6}$/); expect(hashColor('gemini')).toBe(hashColor('gemini')); expect(hashColor('gemini')).not.toBe(hashColor('omo'));
    const ids = (p: string) => PROVIDER_CATALOG[p]!.models.map((m) => m.id);
    expect(ids('gjc-openai-codex')).toEqual(expect.arrayContaining(['gpt-6-sol', 'gpt-6-astra', 'gpt-6.2-astra']));
    expect(ids('claude-code')).toEqual(expect.arrayContaining(['opus', 'sonnet', 'fable', 'claude-opus-5-5']));
    for (const p of Object.values(PROVIDER_CATALOG)) for (const m of p.models) { expect(m.suggested).toBe(true); expect(m.id).toMatch(/^[A-Za-z0-9._:/-]{1,80}$/); expect(m.label).toBeTruthy(); }
  });
});

describe('agent settings: file', () => {
  it('missing file = defaults; write is atomic, private and leaves no temp file', async () => {
    const root = await tmp('cutroom-settings-');
    expect(await readAgentSettings(root)).toEqual(DEFAULT_AGENT_SETTINGS);
    await writeAgentSettings(root, good());
    expect(await readAgentSettings(root)).toEqual(good());
    expect(await readdir(root)).toEqual(['agent-settings.json']);
    expect((await stat(settingsPath(root))).mode & 0o077).toBe(0);
    await writeAgentSettings(root, DEFAULT_AGENT_SETTINGS);
    expect(JSON.parse(await readFile(settingsPath(root), 'utf8'))).toEqual(DEFAULT_AGENT_SETTINGS);
  });
  it('a damaged or tampered file is an error, never silently replaced by defaults', async () => {
    const root = await tmp('cutroom-settings-');
    for (const raw of ['{not json', JSON.stringify({ roles: { cut: { provider: 'openai-api' } }, showAgentsAtWork: true }), JSON.stringify({ roles: {}, showAgentsAtWork: true, apiKey: 'sk-x' })]) {
      await writeFile(settingsPath(root), raw);
      await expect(readAgentSettings(root)).rejects.toMatchObject({ code: 'agent_settings_damaged' });
      expect(await readFile(settingsPath(root), 'utf8')).toBe(raw);
    }
  });
});

const literalModel = 'owner/local-model:8b@Q4_K_M';
const LOCAL_ROWS: ProviderRow[] = [
  { id: 'lmstudio-local', label: 'LM Studio', available: true, detail: 'ok', defaultModel: literalModel, listedModels: [
    { id: 'installed-but-not-selected', images: true, efforts: ['high'] }, { id: literalModel, images: false, efforts: [] },
  ] },
  { id: 'ollama-local', label: 'Ollama', available: false, detail: '설정 필요', listedModels: [] },
];

describe('native model catalog', () => {
  it('shows only the configured literal, never arbitrary installed models, reasoning efforts, subscriptions or invented defaults', () => {
    const v = settingsView(DEFAULT_AGENT_SETTINGS, { providers: LOCAL_ROWS, recommended: 'lmstudio-local' });
    expect(v.providers.map(p => p.id)).toEqual(AGENT_PROVIDER_IDS);
    expect(v.providers[0]).toMatchObject({ label: 'LM Studio · 로컬 모델', native: true, via: 'LM Studio', subscription: null,
      defaultModel: literalModel, defaultModelLabel: literalModel, efforts: [], models: [{ id: literalModel, label: literalModel, frames: false, efforts: [] }],
      inputs: { text: true, frames: false, video: false } });
    expect(v.providers[0]!.models[0]).not.toHaveProperty('suggested');
    expect(v.providers[1]).toMatchObject({ label: 'Ollama · 로컬 모델', native: true, via: 'Ollama', subscription: null, defaultModel: '', models: [], efforts: [], readiness: 'unavailable' });
    expect(v.efforts).toEqual([]); expect(v.subscriptions).toEqual([]);
    expect(new RegExp(v.modelPattern).test(literalModel)).toBe(true);
    for (const provider of ['ollama-local', 'claude-code']) expect(parseAgentSettings({roles: {cut: {provider, model: literalModel}}, showAgentsAtWork: true }).ok).toBe(false);
    expect(v.roles[0]).toMatchObject({ assigned: { provider: 'lmstudio-local' }, assignedLabel: { model: literalModel, via: 'LM Studio', subscription: null } });
    expect(JSON.stringify(v)).not.toContain('installed-but-not-selected');
    const unlisted = settingsView(DEFAULT_AGENT_SETTINGS, { providers: [{ ...LOCAL_ROWS[0]!, defaultModel: '' }], recommended: null });
    expect(unlisted.providers[0]).toMatchObject({ defaultModel: '', models: [], inputs: { frames: false } });
  });
  it('requires an exact configured model on new assignments but leaves obsolete owner choices alone on unrelated saves', () => {
    const old: AgentSettings = { roles: { cut: { provider: 'lmstudio-local', model: 'old-and-unloaded' }, director: { provider: 'claude-code', effort: 'high' } }, showAgentsAtWork: false, connections: { disconnected: ['codex-chatgpt'], inbound: false } };
    const unchanged = { ...old, showAgentsAtWork: true, connections: { disconnected: [], inbound: true } };
    expect(settingsForSave(old, unchanged, LOCAL_ROWS)).toEqual({ ...old, showAgentsAtWork: true });
    const change = (model: string) => ({ ...old, roles: { ...old.roles, audio: { provider: 'lmstudio-local', model } } });
    for (const id of ['installed-but-not-selected', literalModel.toLowerCase(), 'old-and-unloaded'])
      expect(() => settingsForSave(old, change(id), LOCAL_ROWS)).toThrow();
    expect(settingsForSave(old, change(literalModel), LOCAL_ROWS)).toEqual(change(literalModel));
    const newLegacy = { ...old, roles: { ...old.roles, audio: { provider: 'claude-code' } } };
    expect(() => settingsForSave(old, newLegacy, LOCAL_ROWS)).toThrow();
    expect(() => settingsForSave(old, newLegacy, [], { nativeOnly: true })).toThrow();
    expect(settingsForSave(old, unchanged, [], { nativeOnly: true })).toEqual({ ...old, showAgentsAtWork: true });
  });
});

const project = (): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'a', assetId: 'demoasset', inMs: 0, outMs: 1000 }], captions: [] });
describe('GET/PUT /editor/agents/settings and jobs that use the mapping', () => {
  async function setup(rows: (Pick<ProviderRow, 'id' | 'available'> & Partial<ProviderRow>)[] = [{ id: 'gjc-openai-codex', available: true }, { id: 'claude-code', available: false }, { id: 'codex-chatgpt', available: false }, { id: 'omo', available: false }]) {
    const root = await tmp('cutroom-settings-');
    const run = vi.fn(async (_req: Parameters<DirectorServices['run']>[0]) => ({ plan: { summary: '없음', commands: [] }, engine: 'fake' }));
    const services: DirectorServices = { providers: vi.fn(async () => ({ providers: rows.map((p) => ({ ...p, label: `L ${p.id}`, detail: p.available ? '연결됨' : '로그인 필요' })), recommended: rows.find((p) => p.available)?.id ?? null })), run, evidence: vi.fn(async () => ({ prompt: 'P', images: [] })) };
    const app = Fastify(); registerEditorDirector(app, root, services); clean.push(() => app.close());
    const url = '/editor/agents/settings';
    return { app, root, run, services, get: () => app.inject({ method: 'GET', url }), put: (payload: unknown) => app.inject({ method: 'PUT', url, payload: payload as Record<string, unknown> }) };
  }
  it('GET returns settings, every connection with availability and model suggestions, and the roles in one response', async () => {
    const c = await setup();
    const r = await c.get(); expect(r.statusCode).toBe(200); expect(r.headers['cache-control']).toBe('no-store');
    const v = r.json();
    expect(v.settings).toEqual(DEFAULT_AGENT_SETTINGS);
    expect(v.providers.map((p: any) => [p.id, p.available, p.color, p.defaultModel])).toEqual([['gjc-openai-codex', true, '#0FA37F', 'gpt-6-sol'], ['claude-code', false, '#D97757', 'opus'], ['codex-chatgpt', false, '#0FA37F', 'gpt-6-sol'], ['omo', false, expect.stringMatching(/^#/), '']]);
    expect(v.providers[1].detail).toBe('로그인 필요');
    expect(v.providers[1].models[0]).toEqual({ id: 'opus', label: expect.any(String), suggested: true });
    expect(v.providers[0].efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']); expect(v.providers[2].efforts).toEqual(['low', 'medium', 'high']);
    expect(v.recommended).toBe('gjc-openai-codex');
    expect(v.roles.map((x: any) => [x.id, x.title, x.assigned])).toEqual(SETTING_ROLES.map((id) => [id, expect.any(String), { provider: 'gjc-openai-codex' }]));
    expect(v.modelPattern).toBe('^[A-Za-z0-9._:/-]{1,80}$');
    expect(c.run).not.toHaveBeenCalled();
  });
  it('PUT saves a valid mapping and returns the new view; an invalid one changes nothing', async () => {
    const c = await setup();
    const ok = await c.put(good()); expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().settings).toEqual(good());
    expect(ok.json().roles.find((x: any) => x.id === 'motion').assigned).toEqual({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'xhigh' });
    expect((await c.get()).json().settings).toEqual(good());
    const before = await readFile(settingsPath(c.root), 'utf8');
    for (const bad of [{ ...good(), extra: 1 }, { roles: { nope: { provider: 'claude-code' } }, showAgentsAtWork: true }, { roles: { cut: { provider: 'test-verified' } }, showAgentsAtWork: true }, { roles: { cut: { provider: 'claude-code', model: 'a b' } }, showAgentsAtWork: true }, []]) {
      const r = await c.put(bad); expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(await readFile(settingsPath(c.root), 'utf8')).toBe(before);
    expect(await readdir(c.root)).toEqual(['agent-settings.json']);
  });
  const job = async (c: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>) => {
    const demo = fileURLToPath(new URL('../demo/', import.meta.url));
    const list = JSON.parse(await readFile(join(demo, 'manifest.json'), 'utf8')) as { id: string }[] | { assets: { id: string }[] };
    await mkdir(join(c.root, 'assets', 'demoasset'), { recursive: true });
    await copyFile(join(demo, 'shore-1.mp4'), join(c.root, 'assets', 'demoasset', 'media.mp4'));
    await writeFile(join(c.root, 'assets', 'demoasset', 'asset.json'), JSON.stringify({ ...(Array.isArray(list) ? list : list.assets).find((a) => a.id === 'shore-1')!, id: 'demoasset' }));
    const r = await c.app.inject({ method: 'POST', url: '/editor/director/jobs', payload: { project: project(), instruction: 'x', shareFrames: false, shareText: false, consent: true, ...body } });
    if (r.statusCode !== 202) return r;
    // Wait by the clock, not by a poll count: role jobs sample real frames and are slow while other test files render.
    for (const until = Date.now() + 150_000; ;) {
      const j = (await c.app.inject({ method: 'GET', url: `/editor/director/jobs/${r.json().id}` })).json<DirectorJob>(); if (['ready', 'failed', 'cancelled'].includes(j.status)) break;
      if (Date.now() > until) throw Error('fake never finished');
      await new Promise((res) => setTimeout(res, 10));
    }
    return r;
  };
  it('a director job without a provider uses the saved mapping; an explicit provider/model/effort wins; no mapping = recommended with no model sent', async () => {
    const c = await setup([{ id: 'gjc-openai-codex', available: true }, { id: 'claude-code', available: true }]);
    expect((await job(c, {})).statusCode).toBe(202);
    expect(c.run.mock.calls[0]![0]).toMatchObject({ provider: 'gjc-openai-codex' });
    expect('model' in c.run.mock.calls[0]![0]).toBe(false); expect('effort' in c.run.mock.calls[0]![0]).toBe(false);
    await c.put({ roles: { director: { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high' } }, showAgentsAtWork: true });
    await job(c, {});
    expect(c.run.mock.calls[1]![0]).toMatchObject({ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    await job(c, { model: 'sonnet' });
    expect(c.run.mock.calls[2]![0]).toMatchObject({ provider: 'claude-code', model: 'sonnet', effort: 'high' });
    await job(c, { provider: 'gjc-openai-codex', effort: 'max' });
    expect(c.run.mock.calls[3]![0]).toMatchObject({ provider: 'gjc-openai-codex', effort: 'max' }); expect('model' in c.run.mock.calls[3]![0]).toBe(false);
    for (const bad of [{ model: 'a b' }, { effort: 'ultra' }, { provider: '' }]) expect((await job(c, bad)).statusCode).toBe(400);
    expect(c.run).toHaveBeenCalledTimes(4);
  });
  it('old CLI roles stay readable and fail closed until an owner picks native; old model and effort are not inherited', async () => {
    const c = await setup(LOCAL_ROWS);
    const old: AgentSettings = { roles: { director: { provider: 'claude-code', model: 'opus', effort: 'max' } }, showAgentsAtWork: true, connections: { disconnected: ['codex-chatgpt'], inbound: false } };
    const bytes = JSON.stringify(old); await writeFile(settingsPath(c.root), bytes);
    const v = (await c.get()).json(); expect(v.settings.roles).toEqual(old.roles);
    expect(v.roles.find((r: {id: string}) => r.id === 'director').assigned).toEqual(old.roles.director);
    expect((await job(c, {})).statusCode).toBe(409); expect(c.run).not.toHaveBeenCalled();
    expect(await readFile(settingsPath(c.root), 'utf8')).toBe(bytes);
    // A harmless full PUT from a prior client preserves the absent provider and disconnected list.
    expect((await c.put({ roles: old.roles, showAgentsAtWork: false })).statusCode).toBe(200);
    expect(await readAgentSettings(c.root)).toEqual({ ...old, showAgentsAtWork: false });
    const next = (model?: string) => ({ roles: { director: { provider: 'lmstudio-local', ...(model ? {model} : {}) } }, showAgentsAtWork: false });
    const invalid = await c.put(next('installed-but-not-selected')); expect(invalid.statusCode, invalid.body).toBe(400);
    expect((await readAgentSettings(c.root)).roles).toEqual(old.roles);
    expect((await job(c, { provider: 'lmstudio-local' })).statusCode).toBe(202);
    expect(c.run.mock.calls[0]![0]).not.toHaveProperty('effort'); expect(c.run.mock.calls[0]![0].model).not.toBe('opus');
    expect((await readAgentSettings(c.root)).roles).toEqual(old.roles); // one-run override is not a migration
    expect((await c.put(next(literalModel))).statusCode).toBe(200);
    expect(await readAgentSettings(c.root)).toEqual({ ...next(literalModel), connections: old.connections });
    expect((await job(c, {})).statusCode).toBe(202); expect(c.run.mock.calls[1]![0]).toMatchObject({ provider: 'lmstudio-local', model: literalModel });
  });
  it('a mapped connection that is not available stops the job; nothing else is tried', async () => {
    const c = await setup();
    await c.put({ roles: { director: { provider: 'claude-code' } }, showAgentsAtWork: true });
    const r = await job(c, {}); expect(r.statusCode).toBe(409); expect(r.body).toContain('로그인 필요');
    expect(c.run).not.toHaveBeenCalled();
    expect((await job(c, { provider: 'gjc-openai-codex' })).statusCode).toBe(202);
  });
});

describe('claude-code: argv, login and stream rules (no inference, fake CLI only)', () => {
  it('argv: print mode with no tools, no MCP, no settings, no session, no prompt and no secrets', () => {
    const a = claudeArgs('opus', 'high', { type: 'object' }, false);
    expect(a).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--effort', 'high', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--safe-mode', '--disable-slash-commands', '--no-session-persistence', '--no-chrome', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      '--system-prompt', expect.stringContaining('You have no tools'), '--json-schema', '{"type":"object"}']);
    expect(claudeArgs('claude-opus-5-5', 'max', {}, true).slice(4, 6)).toEqual(['--input-format', 'stream-json']);
    for (const f of ['--bare', '--fallback-model', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--allowedTools', '--add-dir', '--settings', '--continue', '--resume', '--plugin-dir']) expect(a).not.toContain(f);
    for (const [m, e] of [['../x', 'high'], ['a b', 'high'], ['-p', 'high'], ['opus', 'ultra'], ['', 'high']] as const) expect(() => claudeArgs(m, e, {}, false)).toThrow(DirectorProviderError);
  });
  it('login: only a claude.ai subscription on the first-party API counts, and identity never reaches the detail', () => {
    const on = pickClaudeLogin(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'secret-person@example.com', orgName: 'Secret Org', subscriptionType: 'max' }));
    expect(on.ok).toBe(true); expect(on.detail).toMatch(/구독/); expect(on.detail).not.toMatch(/example\.com|Secret Org/);
    for (const j of [{ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }, { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' }, { loggedIn: true, authMethod: 'console' }, { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'bedrock' }, { loggedIn: 'true', authMethod: 'claude.ai' }, {}, null]) {
      const r = pickClaudeLogin(JSON.stringify(j)); expect(r.ok, JSON.stringify(j)).toBe(false); expect(r.detail).toMatch(/[가-힣]/);
    }
    expect(pickClaudeLogin('not json').ok).toBe(false);
  });
  const init = (o: Record<string, unknown> = {}) => JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'claude-opus-5-5', apiKeySource: 'none', ...o });
  const result = (o: Record<string, unknown> = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{"a":1}', ...o });
  it('stream: structured output or one JSON text; the reported model must be the one asked for', () => {
    const p = claudeStreamParser('opus'); p.onLine('garbage'); p.onLine(init()); p.onLine(JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: '{"a":1}' }] } })); p.onLine(result());
    expect(p.result()).toEqual({ a: 1 });
    const s = claudeStreamParser('claude-opus-5-5'); s.onLine(init({ tools: ['StructuredOutput'] })); s.onLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: {} }] } })); s.onLine(result({ result: '', structured_output: { summary: 's', commands: [] } }));
    expect(s.result()).toEqual({ summary: 's', commands: [] });
    expect(() => claudeStreamParser('opus').result()).toThrow(expect.objectContaining({ code: 'director_provider_failed' }));
    const t = claudeStreamParser('opus'); t.onLine(result({ result: 'hello' })); expect(() => t.result()).toThrow(expect.objectContaining({ code: 'director_provider_bad_reply' }));
  });
  it.each([
    ['a built-in tool is present', init({ tools: ['Bash'] })], ['an MCP server is present', init({ mcp_servers: [{ name: 'x' }] })], ['an API key is the credential', init({ apiKeySource: 'ANTHROPIC_API_KEY' })],
    ['another model answers', init({ model: 'claude-sonnet-5' })],
    ['a tool is called', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } })],
    ['a server tool is called', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'server_tool_use', name: 'web_search' }] } })],
    ['the model changes mid-run', JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [] } })],
  ])('stream aborts when %s', (_n, line) => { expect(() => claudeStreamParser('opus').onLine(line)).toThrow(expect.objectContaining({ code: 'director_provider_policy' })); });
  it('stream maps quota and login failures to the fixed Korean errors without raw text', () => {
    const q = claudeStreamParser('opus'); q.onLine(result({ is_error: true, result: "You've hit your usage limit for someone@example.com" }));
    try { q.result(); throw 0; } catch (e) { expect((e as DirectorProviderError).code).toBe('director_provider_quota'); expect((e as Error).message).not.toMatch(/example/); }
    const a = claudeStreamParser('opus'); a.onLine(result({ subtype: 'error_during_execution', is_error: true, result: 'Invalid API key · Please run /login' }));
    expect(() => a.result()).toThrow(expect.objectContaining({ code: 'director_provider_auth' }));
  });

  const FAKE = String.raw`
const fs=require("fs"),dir=__dirname,args=process.argv.slice(2);
const mode=fs.existsSync(dir+"/mode")?fs.readFileSync(dir+"/mode","utf8").trim():"ok";
const log=(k,v)=>fs.appendFileSync(dir+"/calls.jsonl",JSON.stringify({k,v})+"\n");
log("call",{args,cwd:process.cwd(),env:Object.keys(process.env).sort()});
const out=s=>process.stdout.write(s+"\n");
if(args[0]==="--version"){out(mode==="old"?"1.0.9 (Claude Code)":"2.1.334 (Claude Code)");process.exit(0);}
if(args[0]==="auth"){const off=mode==="loggedout";out(JSON.stringify(off?{loggedIn:false,authMethod:"none",apiProvider:"firstParty"}:{loggedIn:true,authMethod:mode==="apikey"?"api_key":"claude.ai",apiProvider:"firstParty",email:"secret-person@example.com",subscriptionType:"max"},null,2));process.exit(off?1:0);}
let stdin="";try{stdin=fs.readFileSync(0,"utf8");}catch{}
log("stdin",stdin);
if(mode==="hang"){fs.writeFileSync(dir+"/child.pid",String(process.pid));setInterval(()=>{},1000);return;}
const model=args[args.indexOf("--model")+1];
out(JSON.stringify({type:"system",subtype:"init",tools:mode==="tools"?["Bash"]:[],mcp_servers:[],model:"claude-"+model+"-x",apiKeySource:"none"}));
if(mode==="tools"){setInterval(()=>{},1000);return;}
if(mode==="quota"){out(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"usage limit reached"}));process.exit(1);}
out(JSON.stringify({type:"assistant",message:{model:"claude-"+model+"-x",content:[{type:"text",text:"ok"}]}}));
out(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"",structured_output:{summary:"s",commands:[]}}));`;
  describe('layer with a fake claude binary', () => {
    let bin = '', work = '';
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
    const cfg = (o: Partial<ProviderConfig> = {}): ProviderConfig => ({ ...defaultConfig({}), claudePath: join(bin, 'claude'), gjcPath: join(bin, 'nope'), codexPath: join(bin, 'nope'), trust: async (p) => (p === join(bin, 'claude') ? p : null), runTimeoutMs: 10_000, statusTimeoutMs: 5_000, killGraceMs: 300, ...o });
    const calls = async () => { try { return (await readFile(join(bin, 'calls.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
    const run = (layer: ReturnType<typeof createDirectorProviderLayer>, o: { model?: string; effort?: string; images?: string[]; signal?: AbortSignal } = {}) =>
      layer.runDirectorProvider({ provider: 'claude-code', prompt: 'PROMPT_BODY_7Q 자막을 정리해 주세요', images: o.images ?? [], schema: { type: 'object' }, cwd: work, signal: o.signal ?? new AbortController().signal, ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}) });
    const claude = async (layer: ReturnType<typeof createDirectorProviderLayer>) => (await layer.agentProviders()).providers.find((p) => p.id === 'claude-code')!;
    beforeEach(async () => {
      bin = await mkdtemp(join(tmpdir(), 'cutroom-claude-bin-')); work = await mkdtemp(join(tmpdir(), 'cutroom-claude-work-'));
      await writeFile(join(bin, 'claude'), `#!${process.execPath}\n${FAKE}`); await chmod(join(bin, 'claude'), 0o755);
      await writeFile(join(work, 'f1.jpg'), JPEG);
      process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak';
    });
    afterEach(async () => { delete process.env.ANTHROPIC_API_KEY; await rm(bin, { recursive: true, force: true }); await rm(work, { recursive: true, force: true }); });

    it('status: listed second, available with a subscription login, identity never exposed; the original list keeps its three rows', async () => {
      const layer = createDirectorProviderLayer(cfg());
      const s = await layer.agentProviders();
      expect(s.providers.map((p) => [p.id, p.available])).toEqual([['gjc-openai-codex', false], ['claude-code', true], ['codex-chatgpt', false], ['google-antigravity', false], ['omo', false]]);
      expect(s.recommended).toBe('claude-code');
      expect(JSON.stringify(s)).not.toMatch(/example\.com|sk-ant/);
      expect((await layer.directorProviders()).providers.map((p) => p.id)).toEqual(['gjc-openai-codex', 'codex-chatgpt', 'omo']);
      const seen = (await calls()).filter((x) => x.k === 'call').map((x) => x.v.args.join(' '));
      expect(seen).toEqual(['--version', 'auth status --json']); // status never runs a prompt
    });
    it('off when logged out, on an API-key login, on an unverified version or an untrusted binary', async () => {
      for (const mode of ['loggedout', 'apikey', 'old']) {
        await writeFile(join(bin, 'mode'), mode);
        const p = await claude(createDirectorProviderLayer(cfg())); expect(p.available, mode).toBe(false); expect(p.detail).toMatch(/[가-힣]/);
        await expect(run(createDirectorProviderLayer(cfg()))).rejects.toMatchObject({ code: 'director_provider_unavailable' });
      }
      await writeFile(join(bin, 'mode'), 'ok');
      expect((await claude(createDirectorProviderLayer(cfg({ trust: async () => null })))).available).toBe(false);
      expect((await calls()).some((x) => x.k === 'call' && x.v.args[0] === '-p')).toBe(false);
    });
    it.each(CLAUDE_FORBIDDEN_ENV.map((k) => [k]))('off without spawning anything when the server environment has %s', async (name) => {
      const c = cfg(); expect(c.claudeForbiddenEnv).toEqual([]);
      const withKey = { ...c, claudeForbiddenEnv: defaultConfig({ [name]: 'secret-value-123' }).claudeForbiddenEnv };
      expect(withKey.claudeForbiddenEnv).toEqual([name]);
      const layer = createDirectorProviderLayer(withKey);
      const p = await claude(layer);
      expect(p.available).toBe(false); expect(p.detail).toContain(name); expect(p.detail).toMatch(/구독/); expect(p.detail).not.toContain('secret-value-123');
      await expect(run(layer)).rejects.toMatchObject({ code: 'director_provider_unavailable' });
      expect(await calls()).toEqual([]);
    });
    it('rejects Fable alias and full ID on a Max OAuth login before sending a prompt',async()=>{
      const layer=createDirectorProviderLayer(cfg());
      for(const model of ['fable','claude-fable-5-2']) await expect(run(layer,{model})).rejects.toMatchObject({code:'director_provider_unavailable'});
      expect((await calls()).some(x=>x.k==='call'&&x.v.args[0]==='-p')).toBe(false);
    });
    it('runs pinned: prompt on stdin only, scratch cwd, allowlisted env without any ANTHROPIC_* key, scratch removed', async () => {
      const r = await run(createDirectorProviderLayer(cfg()), { model: 'claude-opus-5-5', effort: 'xhigh' });
      expect(r).toEqual({ plan: { summary: 's', commands: [] }, engine: 'claude-code/claude-opus-5-5' });
      const all = await calls(); const c = all.find((x) => x.k === 'call' && x.v.args[0] === '-p')!.v;
      expect(c.args).toEqual(claudeArgs('claude-opus-5-5', 'xhigh', { type: 'object' }, false));
      expect(c.args.join(' ')).not.toContain('PROMPT_BODY_7Q');
      expect(all.find((x) => x.k === 'stdin' && x.v)!.v).toBe('PROMPT_BODY_7Q 자막을 정리해 주세요');
      expect(c.env.every((k: string) => /^(HOME|USER|LOGNAME|PATH|LANG|TMPDIR|NO_COLOR|TERM|DISABLE_[A-Z_]+|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|__CF_USER_TEXT_ENCODING)$/.test(k)), c.env.join()).toBe(true);
      expect(c.env.join()).not.toMatch(/ANTHROPIC|BEDROCK|VERTEX|OPENAI/);
      expect(c.cwd).toContain('.provider-');
      expect((await readdir(work)).filter((n) => n.startsWith('.provider-'))).toEqual([]);
    });
    it('default model is the configured one; stills travel as base64 blocks on stdin; bad options never spawn', async () => {
      const layer = createDirectorProviderLayer(cfg());
      expect((await run(layer, { images: [join(work, 'f1.jpg')] })).engine).toBe('claude-code/opus');
      const all = await calls(); const c = all.find((x) => x.k === 'call' && x.v.args[0] === '-p')!.v;
      expect(c.args.slice(4, 6)).toEqual(['--input-format', 'stream-json']);
      const msg = JSON.parse(all.find((x) => x.k === 'stdin' && x.v)!.v);
      expect(msg.message.content.map((x: any) => x.type)).toEqual(['image', 'text']);
      expect(msg.message.content[0].source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: JPEG.toString('base64') });
      expect(JSON.parse(await claudeImageInput('p', [join(work, 'f1.jpg')])).message.content[1]).toEqual({ type: 'text', text: 'p' });
      const before = (await calls()).length;
      for (const o of [{ model: 'bad model' }, { model: '../x' }, { effort: 'ultra' }]) await expect(run(layer, o)).rejects.toMatchObject({ code: 'director_provider_option' });
      expect((await calls()).filter((x) => x.k === 'call' && x.v.args[0] === '-p')).toHaveLength(1);
      expect((await calls()).length).toBeGreaterThanOrEqual(before);
    });
    it('kills the run when a tool shows up, maps quota, and cancel/timeout stop the process', async () => {
      await writeFile(join(bin, 'mode'), 'tools');
      await expect(run(createDirectorProviderLayer(cfg()))).rejects.toMatchObject({ code: 'director_provider_policy' });
      await writeFile(join(bin, 'mode'), 'quota');
      await expect(run(createDirectorProviderLayer(cfg()))).rejects.toMatchObject({ code: 'director_provider_quota' });
      await writeFile(join(bin, 'mode'), 'hang');
      await expect(run(createDirectorProviderLayer(cfg({ runTimeoutMs: 600 })))).rejects.toMatchObject({ code: 'director_provider_timeout' });
      const ac = new AbortController(); await rm(join(bin, 'child.pid'), { force: true });
      const p = run(createDirectorProviderLayer(cfg()), { signal: ac.signal });
      // By the clock, not a poll count: several fake CLI processes start before the hang, slowly when other test files render.
      for (const until = Date.now() + 120_000; Date.now() < until;) { try { if ((await readFile(join(bin, 'child.pid'), 'utf8')).length) break; } catch { /* not written yet */ } await new Promise((r) => setTimeout(r, 25)); }
      const pid = Number(await readFile(join(bin, 'child.pid'), 'utf8')); ac.abort();
      await expect(p).rejects.toMatchObject({ code: 'director_provider_cancelled' });
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 30_000, interval: 50 });
    });
    it('GJC accepts a per-run model and the wider effort list, and still refuses odd ids', async () => {
      const { gjcArgs } = await import('../src/editor/director-provider.ts');
      expect(gjcArgs('gpt-6-astra', 3, 'xhigh', [], 'p').slice(3, 5)).toEqual(['--model', 'openai-codex/gpt-6-astra']);
      expect(gjcArgs('gpt-6-astra', 3, 'max', [], 'p')).toContain('max');
      for (const [m, e] of [['GPT-6', 'low'], ['openai/gpt-6', 'low'], ['gpt-6-sol', 'ultra']] as const) expect(() => gjcArgs(m, 3, e, [], 'p')).toThrow(DirectorProviderError);
    });
  });
});

describe('runMapped: one mapped provider call for a role owned by another module (shorts)', () => {
  async function setup(hold = false) {
    const root = await tmp('cutroom-mapped-'); let open: (() => void) | undefined;
    const run = vi.fn(async (req: Parameters<DirectorServices['run']>[0]) => { if (hold) await new Promise<void>((res, rej) => { open = res; req.signal.addEventListener('abort', () => rej(new Error('x'))); }); return { plan: { picks: [] }, engine: 'fake' }; });
    const services: DirectorServices = { providers: async () => ({ providers: [{ id: 'gjc-openai-codex', available: true, label: 'g', detail: 'ok' }, { id: 'claude-code', available: false, label: 'c', detail: '로그인 필요' }], recommended: 'gjc-openai-codex' }), run, evidence: vi.fn(async () => ({ prompt: 'P', images: [] })) };
    const app = Fastify(); const { runMapped } = registerEditorDirector(app, root, services); clean.push(() => app.close());
    return { app, root, run, runMapped, open: () => open?.() };
  }
  const req = { role: 'shorts' as const, prompt: 'P', schema: { type: 'object' }, consent: true as const };
  it('uses the shorts mapping, a scratch folder that is removed, and refuses without consent', async () => {
    const c = await setup();
    await writeAgentSettings(c.root, { roles: { shorts: { provider: 'gjc-openai-codex', model: 'gpt-6-luna', effort: 'low' } }, showAgentsAtWork: true });
    const r = await c.runMapped({ ...req, images: async (dir) => { await writeFile(join(dir, 'a.jpg'), 'x'); return [join(dir, 'a.jpg')]; } });
    expect(r).toEqual({ plan: { picks: [] }, engine: 'fake', provider: 'gjc-openai-codex', model: 'gpt-6-luna' });
    const sent = c.run.mock.calls[0]![0];
    expect(sent).toMatchObject({ provider: 'gjc-openai-codex', model: 'gpt-6-luna', effort: 'low', prompt: 'P' }); expect(sent.images).toHaveLength(1);
    await expect(stat(sent.cwd)).rejects.toThrow();
    await expect(c.runMapped({ ...req, consent: false as unknown as true })).rejects.toMatchObject({ code: 'director_consent' });
    await expect(c.runMapped({ ...req, override: { provider: 'claude-code' } })).rejects.toMatchObject({ code: 'director_unavailable' });
    expect(c.run).toHaveBeenCalledTimes(1);
  });
  it('shares the single flight and can be cancelled', async () => {
    const c = await setup(true);
    const p = c.runMapped(req); await vi.waitFor(() => expect(c.run).toHaveBeenCalledTimes(1));
    await expect(c.runMapped(req)).rejects.toMatchObject({ code: 'director_busy' });
    c.open(); await p;
    const ac = new AbortController(); const q = c.runMapped({ ...req, signal: ac.signal }); await vi.waitFor(() => expect(c.run).toHaveBeenCalledTimes(2)); ac.abort();
    await expect(q).rejects.toMatchObject({ code: 'director_cancelled' });
    // The flight is free again: the next call starts (and is released here).
    const n = c.runMapped(req); await vi.waitFor(() => expect(c.run).toHaveBeenCalledTimes(3)); c.open(); await expect(n).resolves.toMatchObject({ provider: 'gjc-openai-codex' });
    expect(c.run).toHaveBeenCalledTimes(3);
  });
});
