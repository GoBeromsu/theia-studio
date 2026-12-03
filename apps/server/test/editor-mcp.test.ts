import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorProject } from '../../../contracts/editor.ts';
import { registerLocalGuard } from '../src/local-guard.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorRender } from '../src/editor/render.ts';
import { registerEditorTools } from '../src/editor/tools.ts';

const project: EditorProject = { version: 1, title: '바닷가', aspect: '16:9', muted: false, clips: [{ id: 'a', assetId: 'shore-1', inMs: 0, outMs: 7000 }], captions: [] };
let root: string; let app: FastifyInstance; let n = 0;
const post = (payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', ...headers }, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });
const rpc = async (method: string, params?: unknown) => (await post({ jsonrpc: '2.0', id: ++n, method, ...(params === undefined ? {} : { params }) })).json();
const tool = async (name: string, args: unknown = {}) => (await rpc('tools/call', { name, arguments: args })).result;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cutroom-mcp-'));
  app = Fastify();
  registerEditorMedia(app, root); registerEditorRender(app, root); registerEditorProjects(app, root);
  registerEditorTools(app, root, {
    analyzeSilence: async (_r, p) => p.clips.map((c) => ({ clipId: c.id, ranges: [{ startMs: 2000, endMs: 3000 }] })),
    analyzeLoudness: async (_r, p) => p.clips.map((c) => ({ clipId: c.id, integratedLufs: -20, truePeakDb: -3 })),
  });
  await app.ready();
});
afterEach(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });

describe('Cutroom MCP endpoint', () => {
  it('negotiates the protocol version and identifies itself', async () => {
    for (const v of ['2025-06-18', '2025-03-26', '2024-11-05']) {
      const r = await rpc('initialize', { protocolVersion: v, capabilities: {}, clientInfo: { name: 't', version: '0' } });
      expect(r).toMatchObject({ jsonrpc: '2.0', id: n, result: { protocolVersion: v, capabilities: { tools: {} }, serverInfo: { name: 'cutroom' } } });
    }
    expect((await rpc('initialize', { protocolVersion: '2099-01-01' })).result.protocolVersion).toBe('2025-06-18');
    expect((await rpc('ping')).result).toEqual({});
  });
  it('accepts notifications with 202 and an empty body', async () => {
    const r = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(r.statusCode).toBe(202); expect(r.body).toBe('');
  });
  it('lists tools with input schemas and readOnly / destructive annotations', async () => {
    const { tools } = (await rpc('tools/list')).result;
    expect(tools).toHaveLength(51);
    expect(tools.map((t: { name: string }) => t.name).slice(11)).toEqual(['list_folders', 'move_media', 'copy_to_drive', 'suggest_shorts', 'create_short', 'create_shorts', 'list_short_templates', 'make_thumbnail', 'thumbnail_candidates', 'recommend_shorts', 'recommend_thumbnails', 'use_thumbnail', 'list_versions', 'save_version', 'restore_version', 'search_moments', 'plan_glossary_graphics', 'search_icons', 'crew_capabilities', 'route_crew_prompt', 'list_crew_presets', 'apply_crew_preset', 'save_crew_preset', 'delete_crew_preset', 'run_crew_command', 'plan_graphic_placement', 'review_edit', 'preview_edit_plan', 'save_edit_plan', 'analyze_audio_quality', 'compare_audio', 'enhance_audio', 'plan_silence_cut', 'plan_captions', 'plan_cuts_external', 'list_tracks', 'place_clips', 'list_skills', 'run_skill', 'skill_status']);
    const by = Object.fromEntries(tools.map((t: { name: string }) => [t.name, t]));
    expect(by.get_project).toMatchObject({ title: '프로젝트 읽기', inputSchema: { type: 'object', required: ['project_id'] }, annotations: { readOnlyHint: true, destructiveHint: false, title: '프로젝트 읽기' } });
    expect(by.apply_commands.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(by.create_draft.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(by.apply_commands.inputSchema.properties.commands.items.anyOf).toHaveLength(37);
  });
  it('round trip: draft -> analyze_silence -> dry run -> apply -> read back', async () => {
    const id = (await app.inject({ method: 'POST', url: '/editor/projects', payload: { project } })).json().id as string;
    const original = readFileSync(join(root, 'projects', `${id}.json`));
    const draft = await tool('create_draft', { project_id: id });
    expect(draft.isError).toBe(false);
    expect(draft.content).toEqual([{ type: 'text', text: JSON.stringify(draft.structuredContent) }]);
    const did = draft.structuredContent.project_id as string;
    const silence = (await tool('analyze_silence', { project_id: did })).structuredContent;
    const range = silence.clips[0].ranges[0];
    const commands = [{ op: 'ripple_delete', start_ms: range.start_ms, end_ms: range.end_ms }];
    const dry = (await tool('apply_commands', { project_id: did, expected_revision: 1, commands, dry_run: true })).structuredContent;
    expect(dry).toMatchObject({ saved: false, revision: 1, duration_ms_before: 7000, duration_ms_after: 6000 });
    const done = await tool('apply_commands', { project_id: did, expected_revision: 1, commands });
    expect(done.isError).toBe(false);
    expect(done.structuredContent).toMatchObject({ saved: true, revision: 2, duration_ms_after: 6000, summary: dry.summary });
    const read = (await tool('get_project', { project_id: did })).structuredContent;
    expect(read).toMatchObject({ revision: 2, is_draft: true, source_id: id, duration_ms: 6000 });
    expect(read.sequence.clips).toHaveLength(2);
    expect(readFileSync(join(root, 'projects', `${id}.json`)).equals(original)).toBe(true);
  });
  it('reports tool failures as isError content and protocol failures as JSON-RPC errors', async () => {
    const id = (await app.inject({ method: 'POST', url: '/editor/projects', payload: { project } })).json().id as string;
    const refused = await tool('apply_commands', { project_id: id, expected_revision: 1, commands: [{ op: 'split_clip', at_ms: 1000 }] });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.error).toMatchObject({ code: 'original_protected', path: 'project_id' });
    expect(refused.structuredContent.error.hint).toContain('create_draft');
    expect(JSON.parse(refused.content[0].text)).toEqual(refused.structuredContent);
    expect((await rpc('tools/call', { name: 'import_media', arguments: {} })).error).toMatchObject({ code: -32602, data: { code: 'unknown_tool' } });
    expect((await rpc('resources/list')).error.code).toBe(-32601);
    const parse = await post('{"jsonrpc":');
    expect(parse.statusCode).toBe(400); expect(parse.json().error.code).toBe(-32700);
    for (const bad of [[{ jsonrpc: '2.0', id: 1, method: 'ping' }], { id: 1, method: 'ping' }, 'null'])
      expect((await post(bad)).json().error.code).toBe(-32600);
  });
  it('refuses foreign origins, oversized bodies and GET', async () => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    for (const origin of ['https://evil.example', 'http://127.0.0.1.evil.example:4317', 'null'])
      expect((await post(ping, { origin })).statusCode, origin).toBe(403);
    for (const origin of ['http://127.0.0.1:4317', 'http://localhost:5173'])
      expect((await post(ping, { origin })).statusCode, origin).toBe(200);
    const big = await post({ ...ping, params: { pad: 'x'.repeat(1_048_577) } });
    expect(big.statusCode).toBe(413);
    const get = await app.inject({ method: 'GET', url: '/mcp' });
    expect(get.statusCode).toBe(405); expect(get.headers.allow).toBe('POST');
  });
  it('works over real HTTP behind the server local guard with the documented header', async () => {
    const guarded = Fastify(); registerLocalGuard(guarded);
    registerEditorMedia(guarded, root); registerEditorRender(guarded, root); registerEditorProjects(guarded, root); registerEditorTools(guarded, root);
    await guarded.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${(guarded.server.address() as { port: number }).port}/mcp`;
    try {
      const send = (headers: Record<string, string>) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_media', arguments: {} } }) });
      const ok = await send({ 'x-studio-client': 'web' });
      expect(ok.status).toBe(200); expect(ok.headers.get('content-type')).toContain('application/json');
      const body = await ok.json();
      expect(body.result.isError).toBe(false);
      expect(body.result.structuredContent.media.some((m: { asset_id: string }) => m.asset_id === 'shore-1')).toBe(true);
      expect((await send({})).status).toBe(403); // the global guard: writes need the client header
      expect((await send({ 'x-studio-client': 'web', origin: 'https://evil.example' })).status).toBe(403);
    } finally { await guarded.close(); }
  });
});
