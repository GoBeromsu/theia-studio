import Fastify from 'fastify';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerLocalGuard } from '../src/local-guard.ts';
import { registerProviderAccounts, type ProviderAccountDriver } from '../src/editor/provider-accounts.ts';
import { registerPlanModelRoute } from '../src/editor/plan-model-route.ts';

// A real loopback HTTP server with a fake provider. No browser, credential, user workspace or model is used.
describe('local account settings boundary', () => {
  const app = Fastify(); let base = '', authorized = false;
  const driver: ProviderAccountDriver = { check: vi.fn(async (id) => id === 'openai' && authorized ? 'signed_in' : 'signed_out'),
    login: vi.fn(async () => { authorized = true; }), disconnect: vi.fn(async () => { authorized = false; }) };
  const names = vi.fn(async () => ['GPT Demo', 'GPT Demo 2']);
  const post = (url: string, headers: Record<string,string> = {}, body = '{}') => fetch(base+url, {method:'POST', headers:{'content-type':'application/json','x-studio-client':'web',...headers},body});
  const status = () => fetch(`${base}/editor/accounts`, {headers:{'x-studio-client':'web'}});
  beforeAll(async () => { registerLocalGuard(app); const auth = registerProviderAccounts(app, driver); registerPlanModelRoute(app,auth,names); base = await app.listen({host:'127.0.0.1',port:0}); });
  afterAll(() => app.close());
  it('never touches accounts when loading; protects cache and actions from foreign UI or agent', async () => {
    expect((await status()).status).toBe(200); expect(driver.check).not.toHaveBeenCalled();
    expect((await fetch(`${base}/editor/accounts`)).status).toBe(403);
    for (const [key,value] of [['x-studio-client','agent'],['x-studio-client','other'],['origin','https://other.invalid'],['origin','http://localhost:1'],['sec-fetch-site','cross-site'],['sec-fetch-site','same-site']]) {
      expect((await post('/editor/accounts/openai/login',{[key!]:value!})).status).toBe(403);
    }
    // Fetch normalizes the Host header. Use an actual HTTP header for this synthetic loopback-only guard test.
    const refused = await new Promise<number | undefined>((resolve,reject) => {
      const req = httpRequest(`${base}/editor/accounts`, { headers: { Host:'other.invalid', 'x-studio-client':'web' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error',reject); req.end();
    });
    expect(refused).toBe(421);
    expect(driver.login).not.toHaveBeenCalled();
  });
  it('requires an explicit authorized click and returns catalog only, before and after disconnection', async () => {
    const models='/editor/accounts/openai/models'; expect((await post(models)).status).toBe(409);
    expect((await post(models, {'x-studio-client':'agent'})).status).toBe(403);
    expect((await post(models+'?unexpected=1')).status).toBe(400);
    const malformed = await post(models,{},'{"private-fixture":'); expect(malformed.status).toBe(400); expect(await malformed.text()).not.toContain('private-fixture');
    expect((await post(models,{},'{"input":"never"}')).status).toBe(400); expect(names).not.toHaveBeenCalled();
    const logged = await post('/editor/accounts/openai/login',{origin:base,'sec-fetch-site':'same-origin'}); expect(logged.status).toBe(202);
    await vi.waitFor(async () => expect((await (await status()).json()).providers).toContainEqual(expect.objectContaining({id:'openai',state:'signed_in'})));
    expect(names).not.toHaveBeenCalled();
    const catalog = await post(models); expect(catalog.status).toBe(200); expect(catalog.headers.get('cache-control')).toBe('no-store'); expect(await catalog.json()).toEqual({models:['GPT Demo','GPT Demo 2']});
    const removed = await post('/editor/accounts/openai/disconnect'); expect((await removed.json()).provider.state).toBe('signed_out');
    expect((await post(models)).status).toBe(409); expect(names).toHaveBeenCalledTimes(1);
  });
});
