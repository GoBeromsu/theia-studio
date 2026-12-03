// The CLI and MCP clients identify as "agent": tools work, every publishing route refuses them, and the legacy
// owner routes outside /editor and /mcp stay closed to that identity.
import Fastify from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { registerLocalGuard } from '../src/local-guard.ts';

const app = Fastify();
let base = '';
beforeAll(async () => {
  registerLocalGuard(app);
  for (const url of ['/editor/tools/get_project', '/mcp', '/editor/publish', '/editor/publish/public/confirm', '/editor/publish/channel', '/editor/thumbnails/abc/publish', '/videos/v1/approval'])
    app.post(url, async () => ({ ok: true }));
  app.get('/editor/publish/status', async () => ({ ok: true }));
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(() => app.close());
const send = (path: string, client: string, method = 'POST') =>
  fetch(base + path, { method, headers: { 'x-studio-client': client, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) });

it('agent identity reaches tools and MCP', async () => {
  for (const path of ['/editor/tools/get_project', '/mcp']) expect((await send(path, 'agent')).status, path).toBe(200);
});
it('agent identity is refused on every publishing route, including reads and a query string', async () => {
  for (const path of ['/editor/publish', '/editor/publish/public/confirm', '/editor/publish/channel', '/editor/thumbnails/abc/publish', '/editor/publish?x=1']) {
    const r = await send(path, 'agent');
    expect(r.status, path).toBe(403);
    expect((await r.json()).error.code).toBe('owner_only');
  }
  expect((await send('/editor/publish/status', 'agent', 'GET')).status).toBe(403);
});
it('agent identity does not open the legacy owner routes; the editor itself still passes', async () => {
  expect((await send('/videos/v1/approval', 'agent')).status).toBe(403);
  expect((await send('/videos/v1/approval', 'web')).status).toBe(200);
  expect((await send('/editor/publish/public/confirm', 'web')).status).toBe(200);
});
