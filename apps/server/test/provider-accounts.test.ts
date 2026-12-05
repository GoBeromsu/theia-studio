import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUDIO_CLIENT_HEADERS } from '../src/local-guard.ts';
import { createProviderAccountCoordinator, registerProviderAccounts, safeLabel, type ProviderAccountCheck, type ProviderAccountDriver, type ProviderAccountOptions } from '../src/editor/provider-accounts.ts';

// Fastify injection and deferred fakes only: never import an adapter, open a browser or contact an account.
const web = STUDIO_CLIENT_HEADERS, root = '/editor/accounts';
const apps: FastifyInstance[] = [];
function mockDriver() {
  return {
    login: vi.fn<ProviderAccountDriver['login']>().mockResolvedValue(undefined),
    check: vi.fn<ProviderAccountDriver['check']>().mockResolvedValue('signed_out'),
  };
}
function fixture(driver: ProviderAccountDriver, options?: ProviderAccountOptions) {
  const app = Fastify(); apps.push(app);
  const accounts = registerProviderAccounts(app, driver, options);
  const get = () => app.inject({ url: root, headers: web });
  const post = (path: string) => app.inject({ method: 'POST', url: `${root}/${path}`, headers: web, payload: {} });
  return { app, accounts, get, post };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map(app => app.close())); });

describe('local provider accounts', () => {
  it('mount and mobile GET/HEAD polling never call the driver or persist account state', async () => {
    const d = mockDriver(), a = fixture(d);
    const initial = { providers: [{ id: 'claude', state: 'unknown' }, { id: 'openai', state: 'unknown' }] };
    for (let i = 0; i < 4; ++i) {
      const r = await a.get(); expect(r.statusCode).toBe(200); expect(r.json()).toEqual(initial); expect(r.headers['cache-control']).toBe('no-store');
    }
    expect((await a.app.inject({ method: 'HEAD', url: root, headers: web })).body).toBe('');
    expect(d.check).not.toHaveBeenCalled(); expect(d.login).not.toHaveBeenCalled();
    await a.post('claude/check');
    expect((await fixture(d).get()).json()).toEqual(initial);
    expect(d.check).toHaveBeenCalledTimes(1);
  });

  it('requires exactly the Studio web identity, even on reads or same-origin writes, before parsing JSON', async () => {
    const d = mockDriver(), { app } = fixture(d);
    for (const client of [undefined, 'agent', 'unknown', 'web, agent', 'WEB']) {
      const headers = { ...(client ? { 'x-studio-client': client } : {}), origin: 'http://localhost:80', 'content-type': 'application/json' };
      expect((await app.inject({ url: root, headers })).statusCode).toBe(403);
      for (const action of ['login', 'check', 'cancel', 'disconnect']) {
        const r = await app.inject({ method: 'POST', url: `${root}/openai/${action}`, headers, payload: 'malformed PRIVATE' });
        expect([r.statusCode, r.json()]).toEqual([403, { error: { code: 'owner_only' } }]);
      }
    }
    expect(d.check).not.toHaveBeenCalled(); expect(d.login).not.toHaveBeenCalled();
  });

  it('accepts only approved ids, actions and a closed empty JSON object; never echoes parser input or redirects', async () => {
    const d = mockDriver(), { app, post } = fixture(d);
    for (const bad of ['PRIVATE/login', 'toString/check', 'openai/PRIVATE', 'claude/disconnect', 'openai/logout']) {
      const r = await post(bad); expect([r.statusCode, r.json()]).toEqual([404, { error: { code: 'unsupported' } }]);
    }
    for (const action of ['login', 'check', 'cancel', 'disconnect']) {
      const r = await post(`openai/${action}?redirect=PRIVATE`); expect([r.statusCode, r.json()]).toEqual([400, { error: { code: 'invalid_request' } }]);
    }
    for (const payload of [undefined, 'null', 'true', '[]', '""', '{"token":"PRIVATE"}', '{"__proto__":{"a":1}}', 'PRIVATE malformed', ' '.repeat(300) + '{}']) {
      const r = await app.inject({ method: 'POST', url: `${root}/claude/login`, headers: { ...web, 'content-type': 'application/json' }, payload });
      expect([400, 413]).toContain(r.statusCode); expect(r.json()).toEqual({ error: { code: 'invalid_request' } }); expect(r.headers.location).toBeUndefined();
    }
    const wrong = await app.inject({ method: 'POST', url: `${root}/openai/check`, headers: { ...web, 'content-type': 'application/x-private' }, payload: '{}' });
    expect([wrong.statusCode, wrong.json()]).toEqual([415, { error: { code: 'invalid_request' } }]);
    expect(d.login).not.toHaveBeenCalled(); expect(d.check).not.toHaveBeenCalled();
  });

  it('a pending login owns verification; even successful completion requires a separate, affirmative provider check', async () => {
    const d = mockDriver(), flow = deferred<void>(), probe = deferred<ProviderAccountCheck>();
    d.login.mockReturnValue(flow.promise); d.check.mockReturnValue(probe.promise);
    const a = fixture(d);
    const login = await a.post('openai/login'); expect(login.statusCode).toBe(202);
    expect(login.json()).toEqual({ provider: { id: 'openai', state: 'pending', updatedAt: expect.any(String) } });
    for (const id of ['openai', 'claude']) {
      const r = await a.post(`${id}/login`); expect([r.statusCode, r.json()]).toEqual([409, { error: { code: 'busy' } }]);
    }
    expect((await a.post('openai/check')).statusCode).toBe(202); await a.get();
    expect(d.check).not.toHaveBeenCalled(); expect(d.login).toHaveBeenCalledTimes(1);
    flow.resolve(); await flush();
    expect(d.check.mock.calls).toEqual([['openai', d.login.mock.calls[0]![1]]]);
    expect((await a.get()).json().providers[1].state).toBe('pending');
    probe.resolve('signed_out'); await flush();
    expect((await a.get()).json().providers[1].state).toBe('signed_out');
    expect((await a.post('openai/login')).statusCode).toBe(409); // Fast failure/completion is not permission to repeatedly open windows.
    expect(d.login).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['signed_in', 'signed_in', undefined], ['signed_out', 'signed_out', undefined], ['different_auth', 'signed_out', 'different_auth'],
    ['not_installed', 'unavailable', 'not_installed'], ['unsupported', 'unavailable', 'unsupported'], ['provider_setup', 'unavailable', 'provider_setup'],
    ['failed', 'error', 'failed'], ['timed_out', 'error', 'timed_out'], ['cancelled', 'unknown', 'cancelled'], ['reauth_required', 'signed_out', 'reauth_required'],
  ] as const)('returns only a safe, timestamped status for %s', async (outcome, state, reason) => {
    const d = mockDriver(); d.check.mockResolvedValue(outcome); const a = fixture(d);
    const r = await a.post('claude/check'); expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ provider: { id: 'claude', state, ...(reason && { reason }), updatedAt: expect.stringMatching(/^\d{4}-.+Z$/) } });
    if (outcome === 'signed_in') { expect((await a.post('claude/login')).statusCode).toBe(200); expect(d.login).not.toHaveBeenCalled(); }
  });

  it('sanitizes malicious stderr, unknown driver returns, and a driver trying to claim sign-in directly from login', async () => {
    const d = mockDriver(), a = fixture(d, { loginCooldownMs: 0 });
    const privateError = Object.assign(new Error('PRIVATE fake CLI output'), { stderr: 'PRIVATE redirect or device code', token: 'PRIVATE' });
    d.check.mockRejectedValueOnce(privateError).mockResolvedValueOnce({ state: 'signed_in', extra: 'PRIVATE' } as unknown as ProviderAccountCheck);
    for (let i = 0; i < 2; i++) {
      const r = await a.post('claude/check'); expect(r.json()).toEqual({ provider: { id: 'claude', state: 'error', reason: 'failed', updatedAt: expect.any(String) } });
    }
    d.login.mockRejectedValueOnce(privateError).mockResolvedValueOnce('signed_in' as never).mockResolvedValueOnce('not_installed');
    for (const reason of ['failed', 'failed', 'not_installed']) {
      await a.post('claude/login'); await flush(); const r = await a.get();
      expect(r.json().providers[0].reason).toBe(reason); expect(r.body).not.toContain('PRIVATE'); expect(r.headers.location).toBeUndefined();
    }
    expect(d.check).toHaveBeenCalledTimes(2);
  });

  it('coalesces manual checks, releases all waiters on cancel, and rejects stale results after a new generation', async () => {
    const d = mockDriver(), stale = deferred<ProviderAccountCheck>(), started = deferred<void>();
    d.check.mockImplementationOnce(() => { started.resolve(); return stale.promise; }).mockResolvedValue('signed_out');
    const a = fixture(d); await a.app.ready();
    const pending = [a.post('claude/check'), a.post('claude/check')].map(p => p.then(r => r.json()));
    await started.promise; expect(d.check).toHaveBeenCalledTimes(1); expect((await a.post('claude/login')).statusCode).toBe(409);
    const cancelled = (await a.post('claude/cancel')).json(); expect(cancelled.provider).toMatchObject({ state: 'unknown', reason: 'cancelled' });
    expect(d.check.mock.calls[0]![1].aborted).toBe(true); expect(await Promise.all(pending)).toEqual([cancelled, cancelled]);
    expect((await a.post('claude/cancel')).json()).toEqual(cancelled);
    await a.post('claude/check'); stale.resolve('signed_in'); await flush();
    expect((await a.get()).json().providers[0].state).toBe('signed_out');
  });

  it('cancelling the login process suppresses its later post-exit check; cancelling verification aborts its signal', async () => {
    const d = mockDriver(), old = deferred<void>(), check = deferred<ProviderAccountCheck>();
    d.login.mockReturnValueOnce(old.promise); d.check.mockReturnValueOnce(check.promise);
    const a = fixture(d, { loginCooldownMs: 0 }); await a.post('openai/login'); await a.post('openai/cancel');
    expect(d.login.mock.calls[0]![1].aborted).toBe(true);
    await a.post('openai/login'); await flush(); expect(d.check).toHaveBeenCalledTimes(1);
    old.resolve(); await flush(); expect(d.check).toHaveBeenCalledTimes(1);
    await a.post('openai/cancel'); expect(d.check.mock.calls[0]![1].aborted).toBe(true);
    check.resolve('signed_in'); await flush(); expect((await a.get()).json().providers[1]).toMatchObject({ state: 'unknown', reason: 'cancelled' });
  });

  it('bounds login, verification and standalone checks even when their driver never observes abort', async () => {
    vi.useFakeTimers();
    const d = mockDriver(), old = deferred<void>(), verify = deferred<ProviderAccountCheck>();
    d.login.mockReturnValueOnce(old.promise); d.check.mockReturnValue(verify.promise);
    const c = createProviderAccountCoordinator(d, { loginTimeoutMs: 100, checkTimeoutMs: 20, loginCooldownMs: 0 });
    c.login('openai'); await vi.advanceTimersByTimeAsync(100);
    expect(c.row('openai')).toMatchObject({ state: 'error', reason: 'timed_out' }); expect(d.login.mock.calls[0]![1].aborted).toBe(true);
    old.resolve(); await Promise.resolve(); expect(d.check).not.toHaveBeenCalled();
    c.login('openai'); const pending = c.check('claude'); await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toBe('ok'); expect(c.list().providers.map(x => x.reason)).toEqual(['timed_out', 'timed_out']);
    for (const [, signal] of d.check.mock.calls) expect(signal.aborted).toBe(true);
    verify.resolve('signed_in'); await Promise.resolve(); expect(c.row('openai').state).toBe('error');
    expect(vi.getTimerCount()).toBe(0); c.close();
  });

  it('server close aborts both a pending login and an outstanding manual check, without follow-up I/O', async () => {
    const d = mockDriver(), login = deferred<void>(), check = deferred<ProviderAccountCheck>(), started = deferred<void>();
    d.login.mockReturnValue(login.promise); d.check.mockImplementation(() => { started.resolve(); return check.promise; });
    const a = fixture(d); await a.post('openai/login'); const pending = a.post('claude/check').then(r => r.json()); await started.promise;
    await a.app.close(); expect((await pending).provider.reason).toBe('cancelled');
    for (const [, signal] of [...d.login.mock.calls, ...d.check.mock.calls]) expect(signal.aborted).toBe(true);
    login.resolve(); check.resolve('signed_in'); await flush();
    expect(a.accounts.list().providers.map(p => p.reason)).toEqual(['cancelled', 'cancelled']);
    expect(a.accounts.login('claude')).toBe('busy'); expect(await a.accounts.check('claude')).toBe('busy'); expect(d.check).toHaveBeenCalledTimes(1);
  });

  it('only an opt-in driver can forget Theia-local sign-in; a refresh cannot restore OpenAI, Claude re-checks its private profile', async () => {
    const base = mockDriver(); expect((await fixture(base).post('openai/disconnect')).statusCode).toBe(404);
    const d = { ...base, disconnect: vi.fn<NonNullable<ProviderAccountDriver['disconnect']>>().mockResolvedValue(undefined) };
    const a = fixture(d); const check = deferred<ProviderAccountCheck>(), started = deferred<void>();
    d.check.mockImplementationOnce(() => { started.resolve(); return check.promise; }).mockResolvedValue('signed_in');
    await a.app.ready(); const pending = a.post('openai/check').then(r => r.json()); await started.promise;
    expect((await a.post('openai/disconnect')).statusCode).toBe(409); check.resolve('signed_in'); await pending;
    expect((await a.post('openai/disconnect')).json().provider.state).toBe('signed_out');
    expect((await a.post('openai/check')).json().provider.state).toBe('signed_out'); await a.post('openai/disconnect');
    expect(d.check).toHaveBeenCalledTimes(1); expect(d.disconnect).toHaveBeenCalledTimes(1);
    await a.post('openai/login'); await flush(); expect(a.accounts.row('openai').state).toBe('signed_in'); expect(d.check).toHaveBeenCalledTimes(2);
    expect((await a.post('claude/disconnect')).json().provider.state).toBe('signed_out');
    expect(d.disconnect).toHaveBeenLastCalledWith('claude', expect.any(AbortSignal));
  });

  it('leases verified OpenAI state exclusively to explicit actions, bounds the lease, and aborts it on server close', async () => {
    vi.useFakeTimers(); const d = { ...mockDriver(), disconnect: vi.fn<NonNullable<ProviderAccountDriver['disconnect']>>() };
    const c = createProviderAccountCoordinator(d, { checkTimeoutMs: 20 }); const late = deferred<string>();
    const op = vi.fn((_signal: AbortSignal) => late.promise);
    expect(await c.withSignedInOpenAI(op)).toEqual({ ok: false, reason: 'login_not_ready' }); expect(op).not.toHaveBeenCalled();
    d.check.mockResolvedValue('signed_in'); await c.check('openai');
    const run = c.withSignedInOpenAI(op);
    expect(await c.disconnect('openai')).toBe('busy'); expect(await c.check('openai')).toBe('busy'); expect(c.login('openai')).toBe('busy');
    expect(await c.withSignedInOpenAI(op)).toEqual({ ok: false, reason: 'busy' });
    await vi.advanceTimersByTimeAsync(20); expect(await run).toEqual({ ok: false, reason: 'timed_out' }); expect(op.mock.calls[0]![0].aborted).toBe(true);
    expect(await c.withSignedInOpenAI(async () => 'ok')).toEqual({ ok: true, value: 'ok' });
    expect(await c.withSignedInOpenAI(async () => { throw Error('PRIVATE'); })).toEqual({ ok: false, reason: 'failed' });
    const again = c.withSignedInOpenAI(op); c.close(); expect(await again).toEqual({ ok: false, reason: 'cancelled' });
    expect(op.mock.calls[1]![0].aborted).toBe(true); late.resolve('stale'); expect(c.row('openai').state).toBe('signed_in');
  });

  it('reports local forgetting separately from unconfirmed revocation and never rechecks the forgotten account', async () => {
    const d = { ...mockDriver(), disconnect: vi.fn<NonNullable<ProviderAccountDriver['disconnect']>>().mockResolvedValue('revocation_unconfirmed') };
    const a = fixture(d);
    const r = (await a.post('openai/disconnect')).json();
    expect(r.provider).toMatchObject({ id: 'openai', state: 'signed_out', reason: 'revocation_unconfirmed' });
    expect((await a.post('openai/check')).json()).toEqual(r); expect(d.check).not.toHaveBeenCalled();
  });

  it('an in-flight local disconnect excludes a new login and is abortable on close', async () => {
    const stop = deferred<void>(), started = deferred<void>();
    const d = { ...mockDriver(), disconnect: vi.fn<NonNullable<ProviderAccountDriver['disconnect']>>(() => { started.resolve(); return stop.promise; }) };
    const a = fixture(d); const pending = a.post('openai/disconnect').then(r => r.json()); await started.promise;
    expect((await a.post('openai/login')).statusCode).toBe(409); expect((await a.post('openai/check')).statusCode).toBe(202);
    await a.app.close(); expect((await pending).provider.reason).toBe('cancelled'); expect(d.disconnect.mock.calls[0]![1].aborted).toBe(true);
    stop.resolve(); await flush(); expect(a.accounts.row('openai').reason).toBe('cancelled'); expect(d.check).not.toHaveBeenCalled();
  });

  it('attaches only a sanitized display label to a verified sign-in and drops it on any other state', async () => {
    expect(safeLabel({ email: 'me@example.com', org: 'Studio Org', plan: 'Pro', token: 'x', sub: 'y' })).toEqual({ email: 'me@example.com', org: 'Studio Org', plan: 'Pro' });
    expect(safeLabel({ email: 'not an email', org: '<script>', plan: 'ultra-secret' })).toBeUndefined();
    const d = { ...mockDriver(), describe: vi.fn<NonNullable<ProviderAccountDriver['describe']>>().mockResolvedValue({ email: 'me@example.com', org: 'x\u0007' }) };
    const c = createProviderAccountCoordinator(d);
    d.check.mockResolvedValueOnce('signed_in'); await c.check('claude');
    expect(c.row('claude')).toMatchObject({ state: 'signed_in', account: { email: 'me@example.com' } });
    expect(c.row('claude').account).not.toHaveProperty('org');
    d.check.mockResolvedValueOnce('signed_out'); await c.check('claude');
    expect(c.row('claude')).not.toHaveProperty('account');
    d.describe.mockRejectedValueOnce(new Error('private')); d.check.mockResolvedValueOnce('signed_in'); await c.check('claude');
    expect(c.row('claude')).toMatchObject({ state: 'signed_in' }); expect(c.row('claude')).not.toHaveProperty('account');
    c.close();
  });
});
