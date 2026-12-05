/** Offline protocol tests: generated test-only RSA keys, fake issuer transport and an ephemeral
 * IPv4 loopback callback. Never launches a real browser or contacts an external host. */
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { createChatGptAccount, type ChatGptAccountStore, type ChatGptPlanRecord } from '../src/editor/chatgpt-account.ts';

const ISS = 'https://auth.openai.com', AUTH = `${ISS}/api/accounts/authorize`, TOKEN = `${ISS}/api/accounts/oauth/token`, JWKS = `${ISS}/.well-known/jwks.json`, REVOKE = `${ISS}/api/accounts/oauth/revoke`;
const CLIENT = 'oaiapp_test_registration', GRANT = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const START = Date.UTC(2030, 0, 1), signal = () => new AbortController().signal;
let signing: CryptoKey, unrelated: CryptoKey, jwk: JWK;
beforeAll(async () => {
  const [a, b] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
  signing = a.privateKey; unrelated = b.privateKey; jwk = { ...await exportJWK(a.publicKey), alg: 'RS256', kid: 'test-key', use: 'sig' };
});
function gate() { let open!: () => void; const wait = new Promise<void>(yes => { open = yes; }); return { open, wait }; }
type Stage = 'open' | 'exchange' | 'jwks' | 'save';
interface Knobs {
  pause?: Stage; timeoutMs?: number; replay?: boolean; sign?: 'wrong-key' | 'HS256'; key?: string;
  callback?: (p: URLSearchParams) => void; claims?: (p: JWTPayload) => void; tokens?: (p: Record<string, unknown>) => void;
  tokenResponse?: () => Response; jwksResponse?: () => Response; revokeStatus?: number;
}
function fixture(options: Knobs = {}) {
  const hostId = `urn:uuid:${randomUUID()}`; let time = START, record: ChatGptPlanRecord | null = null;
  const urls: URL[] = [], routes: string[] = [], posted: URLSearchParams[] = [], pages: { location: string | null; status: number; text: string; policy: string | null; referrer: string | null }[] = [];
  const callbacks: string[] = [], commits: string[] = [], requests: RequestInit[] = [], revoked: URLSearchParams[] = [];
  const entered = gate(), release = gate(); let hostCalls = 0, saves = 0;
  const pause = async (at: Stage) => { if (options.pause === at) { entered.open(); await release.wait; } };
  const store: ChatGptAccountStore = {
    async getOrCreateHostId() { hostCalls++; return hostId; }, async load() { return record; },
    async save(r, s) { saves++; await pause('save'); s.throwIfAborted(); record = structuredClone(r); commits.push('save'); },
    async clear(s) { s.throwIfAborted(); record = null; commits.push('clear'); },
  };
  const account = createChatGptAccount({ store, now: () => time, timeoutMs: options.timeoutMs ?? 4000,
    async openBrowser(raw, s) {
      const url = new URL(raw); urls.push(url); const p = url.searchParams;
      const dest = new URL(p.get('redirect_uri')!);
      // A typo in production MUST NOT make this test perform an external request.
      if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(dest.href)) throw new Error('Not an exact loopback callback');
      await pause('open'); if (s.aborted) return;
      dest.search = new URLSearchParams({ state: p.get('state')!, code: 'synthetic-code', scope: GRANT, ...(p.get('client_id') === 'dynamic_agent_client' ? { client_id: CLIENT } : {}) }).toString();
      options.callback?.(dest.searchParams);
      const got = await fetch(dest, { redirect: 'manual' }); const location = got.headers.get('location');
      callbacks.push(String(got.status));
      if (options.replay) { const again = await fetch(dest, { redirect: 'manual' }); callbacks.push(String(again.status)); }
      if (location === '/auth/complete') {
        const landing = await fetch(`${dest.origin}/auth/complete`, { redirect: 'error' });
        pages.push({ location, status: landing.status, text: await landing.text(), policy: landing.headers.get('content-security-policy'), referrer: got.headers.get('referrer-policy') });
      }
    },
    async fetch(input, init = {}) {
      const url = String(input); routes.push(url); requests.push(init);
      if (url === JWKS) { await pause('jwks'); return options.jwksResponse?.() ?? Response.json({ keys: [jwk] }); }
      if (url === REVOKE) { revoked.push(new URLSearchParams(init.body as URLSearchParams)); return new Response(null, { status: options.revokeStatus ?? 200 }); }
      if (url !== TOKEN) throw new Error('Unexpected issuer endpoint');
      const form = new URLSearchParams(init.body as URLSearchParams); posted.push(form);
      await pause('exchange'); if (options.tokenResponse) return options.tokenResponse();
      const payload: JWTPayload = { iss: ISS, aud: CLIENT, sub: 'test-subject', nonce: urls.at(-1)!.searchParams.get('nonce'), iat: Math.floor(time / 1000), exp: Math.floor(time / 1000) + 600 };
      options.claims?.(payload);
      const signer = new SignJWT(payload).setProtectedHeader({ alg: options.sign === 'HS256' ? 'HS256' : 'RS256', kid: options.key ?? 'test-key' });
      const id = await signer.sign(options.sign === 'HS256' ? new Uint8Array(32).fill(1) : options.sign === 'wrong-key' ? unrelated : signing);
      const response: Record<string, unknown> = { id_token: id, access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 300, token_type: 'Bearer', scope: GRANT };
      options.tokens?.(response); return Response.json(response);
    },
  });
  return { account, options, hostId, urls, posted, routes, pages, callbacks, commits, requests, entered, release, revoked,
    get record() { return record; }, get hostCalls() { return hostCalls; }, get saves() { return saves; }, elapse(ms: number) { time += ms; } };
}

describe('independent local ChatGPT plan connection', () => {
  it('completes dynamic public registration with PKCE, verified grant and a private, clean bilingual landing page', async () => {
    const h = fixture({ replay: true }); expect(await h.account.check(signal())).toBe('signed_out'); expect(h.hostCalls).toBe(0);
    expect(await h.account.login(signal())).toBeUndefined(); expect(h.commits).toEqual(['save']); expect(h.saves).toBe(1);
    const url = h.urls[0]!, auth = url.searchParams, form = h.posted[0]!;
    expect(`${url.origin}${url.pathname}`).toBe(AUTH);
    expect(Object.fromEntries(auth)).toMatchObject({ client_id: 'dynamic_agent_client', agent_name_hint: 'Theia', ext_agent_host_id: h.hostId,
      response_type: 'code', resource: 'https://api.openai.com/v1', scope: GRANT, code_challenge_method: 'S256' });
    expect(auth.get('state')).toMatch(/^[\w-]{43}$/); expect(auth.get('nonce')).toMatch(/^[\w-]{43}$/); expect(auth.get('nonce')).not.toBe(auth.get('state'));
    expect(auth.get('code_challenge')).toBe(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'));
    expect([...form.keys()].sort()).toEqual(['client_id','code','code_verifier','grant_type','redirect_uri','resource']);
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: 'authorization_code', client_id: CLIENT, code: 'synthetic-code', redirect_uri: auth.get('redirect_uri'), resource: auth.get('resource') });
    expect(h.routes).toEqual([TOKEN, JWKS]); expect(h.requests.every(x => x.redirect === 'error' && x.credentials === 'omit')).toBe(true);
    expect(h.callbacks).toEqual(['303', '303']); expect(h.pages[0]).toMatchObject({ location: '/auth/complete', status: 200, referrer: 'no-referrer' });
    expect(h.pages[0]!.policy).toContain("default-src 'none'"); expect(h.pages[0]!.text).toContain('lang="ko"'); expect(h.pages[0]!.text).not.toMatch(/https?:|synthetic-|<script|<img/);
    expect(h.record?.clientId).toBe(CLIENT); expect(h.record?.subject).toBe('test-subject'); expect(h.record?.expiresAt).toBe(START + 300000);
    expect(await h.account.check(signal())).toBe('signed_in'); h.elapse(300000); expect(await h.account.check(signal())).toBe('signed_out');
    expect(await h.account.checkRegistration(signal())).toBe('reauth_required'); expect(h.routes).toEqual([TOKEN, JWKS]); expect(h.commits).toEqual(['save']);
  });
  it('reauthorizes an expired registration with the same client/host and fresh challenge, state and nonce; no PII in opener', async () => {
    const h = fixture(); await h.account.login(signal()); h.elapse(300001);
    expect(await h.account.login(signal())).toBeUndefined();
    const first = h.urls[0]!.searchParams, again = h.urls[1]!.searchParams;
    expect(again.get('client_id')).toBe(CLIENT); expect(again.get('ext_agent_host_id')).toBe(first.get('ext_agent_host_id'));
    for (const field of ['state','nonce','code_challenge']) expect(again.get(field)).not.toBe(first.get(field));
    for (const field of ['agent_name_hint','login_hint','id_token_hint','client_secret','prompt']) expect(again.has(field)).toBe(false);
    expect(h.posted[1]!.get('client_id')).toBe(CLIENT); expect(h.commits).toEqual(['save','save']);
  });
  it.each<[string, (p: URLSearchParams) => void, string]>([
    ['no state', p => p.delete('state'), 'failed'], ['wrong state', p => p.set('state','stale'), 'failed'], ['duplicate state', p => p.append('state', p.get('state')!), 'failed'],
    ['missing new client', p => p.delete('client_id'), 'failed'], ['placeholder client', p => p.set('client_id','dynamic_agent_client'), 'failed'],
    ['duplicate client', p => p.append('client_id', CLIENT), 'failed'], ['missing code', p => p.delete('code'), 'failed'], ['issuer mixup', p => p.set('iss','https://invalid.test'), 'failed'],
    ['denial even with code', p => p.set('error','access_denied'), 'cancelled'], ['ineligible', p => p.set('error','subscription_sharing_user_not_eligible'), 'provider_setup'],
    ['bad state before denial', p => { p.set('state','wrong'); p.set('error','access_denied'); }, 'failed'],
  ])('rejects %s before token exchange', async (_tag, callback, failure) => {
    const h = fixture({ callback }); expect(await h.account.login(signal())).toBe(failure); expect(h.routes).toEqual([]); expect(h.saves).toBe(0);
  });
  it.each<[string, Knobs]>([
    ['wrong nonce', { claims: p => { p.nonce = 'wrong'; } }], ['wrong issuer', { claims: p => { p.iss = 'https://other.invalid'; } }],
    ['wrong audience', { claims: p => { p.aud = 'wrong'; } }], ['ambiguous audience', { claims: p => { p.aud = [CLIENT, 'other']; } }],
    ['foreign azp', { claims: p => { p.azp = 'other'; } }], ['missing subject', { claims: p => { delete p.sub; } }],
    ['expired token', { claims: p => { p.exp = Math.floor(START / 1000); } }], ['future issuance', { claims: p => { p.iat! += 60; } }],
    ['foreign signature', { sign: 'wrong-key' }], ['wrong algorithm', { sign: 'HS256' }], ['unknown signing key', { key: 'not-published' }],
    ['redirecting JWKS', { jwksResponse: () => Response.redirect('https://invalid.test/keys') }],
  ])('rejects ID token with %s', async (_tag, options) => {
    const h = fixture(options); expect(await h.account.login(signal())).toBe('failed'); expect(h.routes).toEqual([TOKEN, JWKS]); expect(h.saves).toBe(0);
  });
  it.each(['missing','identity-only','openid','resource.invoke','offline_access','chatgpt.tokens.use.direct'])('never saves identity without required token-response scopes: %s', async variant => {
    const h = fixture({ tokens: t => { if (variant === 'missing') delete t.scope; else t.scope = variant === 'identity-only' ? 'openid profile email' : GRANT.split(' ').filter(x => x !== variant).join(' '); } });
    expect(await h.account.login(signal())).toBe('provider_setup'); expect(h.saves).toBe(0); expect(await h.account.check(signal())).toBe('signed_out');
  });
  it('accepts a verified plan without optional profile/email attributes', async () => {
    const h = fixture({ tokens: t => { t.scope = 'openid offline_access resource.invoke chatgpt.tokens.use.direct'; } });
    expect(await h.account.login(signal())).toBeUndefined(); expect(await h.account.check(signal())).toBe('signed_in'); expect(h.saves).toBe(1);
  });
  it.each<[string, (p: Record<string, unknown>) => void]>([
    ['conflicting token client ID', p => { p.client_id = 'oaiapp_other'; }], ['missing access token', p => { delete p.access_token; }],
    ['missing refresh token', p => { delete p.refresh_token; }], ['wrong token type', p => { p.token_type = 'Basic'; }],
    ['nonpositive lifetime', p => { p.expires_in = 0; }], ['overflowing expiry', p => { p.expires_in = Number.MAX_SAFE_INTEGER; }],
  ])('does not save incomplete or inconsistent credentials: %s', async (_tag, tokens) => {
    const h = fixture({ tokens }); expect(await h.account.login(signal())).toBe('failed'); expect(h.saves).toBe(0);
  });
  it('never starts an already aborted check, login or disconnect', async () => {
    const h = fixture(), aborted = AbortSignal.abort();
    expect(await h.account.check(aborted)).toBe('cancelled'); expect(await h.account.login(aborted)).toBe('cancelled');
    expect(await h.account.disconnect(aborted)).toBe('cancelled'); expect(h.hostCalls).toBe(0); expect(h.routes).toEqual([]); expect(h.urls).toEqual([]); expect(h.commits).toEqual([]);
  });
  it.each<[string, () => Response, string]>([
    ['invalid grant', () => Response.json({ error: 'invalid_grant' }, { status: 400 }), 'failed'],
    ['ineligible', () => Response.json({ error: { code: 'subscription_sharing_user_not_eligible' } }, { status: 403 }), 'provider_setup'],
    ['redirect', () => Response.redirect('https://invalid.test/token', 307), 'failed'],
  ])('fails closed on exchange %s without retrying codes', async (_tag, tokenResponse, result) => {
    const h = fixture({ tokenResponse }); expect(await h.account.login(signal())).toBe(result); expect(h.routes).toEqual([TOKEN]); expect(h.saves).toBe(0);
  });
  it('does not replace the prior subject/client, or accept replay from a previous attempt', async () => {
    const h = fixture(); await h.account.login(signal()); const old = h.record; h.elapse(300001);
    h.options.claims = p => { p.sub = 'different-person'; }; expect(await h.account.login(signal())).toBe('different_auth');
    delete h.options.claims; h.options.callback = p => p.set('client_id','oaiapp_other'); expect(await h.account.login(signal())).toBe('failed');
    h.options.callback = p => p.set('state', h.urls[0]!.searchParams.get('state')!); expect(await h.account.login(signal())).toBe('failed');
    expect(h.record === old).toBe(true); expect(h.saves).toBe(1); expect(h.posted).toHaveLength(2);
  });
  it.each<Stage>(['open','exchange','jwks','save'])('cancels promptly during %s and cannot commit a late result', async pause => {
    const h = fixture(); await h.account.login(signal()); const original = h.record; h.options.pause = pause;
    const controller = new AbortController(); const job = h.account.login(controller.signal); await h.entered.wait;
    expect(await h.account.login(signal())).toBe('failed'); controller.abort(); expect(await job).toBe('cancelled');
    h.release.open(); await tick(); await tick(); expect(h.record === original).toBe(true); expect(h.commits).toEqual(['save']);
  });
  it('times out an opener that ignores abort; closing the listener prevents a late callback', async () => {
    const h = fixture({ pause: 'open', timeoutMs: 80 }); const job = h.account.login(signal()); await h.entered.wait;
    expect(await job).toBe('timed_out'); h.release.open(); const uri = h.urls[0]!.searchParams.get('redirect_uri')!;
    expect(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(uri)).toBe(true);
    await expect(fetch(uri, { redirect: 'error' })).rejects.toThrow(); expect(h.commits).toEqual([]); expect(h.routes).toEqual([]);
  });
  it('times out an uncooperative token exchange; late resolution never reaches JWKS or store', async () => {
    const h = fixture({ pause: 'exchange', timeoutMs: 100 }); const job = h.account.login(signal()); await h.entered.wait;
    expect(await job).toBe('timed_out'); h.release.open(); await tick(); expect(h.routes).toEqual([TOKEN]); expect(h.saves).toBe(0);
  });
  it('disconnects only this registration, stops pending login, and starts fresh only upon explicit switch', async () => {
    const h = fixture(); await h.account.login(signal()); h.options.pause = 'jwks'; const queued = h.account.login(signal()); await h.entered.wait;
    expect(await h.account.disconnect(signal())).toBeUndefined(); expect(await queued).toBe('cancelled'); h.release.open(); await tick();
    expect(h.revoked).toHaveLength(1); expect(Object.fromEntries(h.revoked[0]!)).toEqual({ token: 'synthetic-refresh', token_type_hint: 'refresh_token', client_id: CLIENT });
    expect(h.requests.at(-1)?.redirect).toBe('error'); expect(h.record).toBeNull(); expect(await h.account.checkRegistration(signal())).toBe('signed_out');
    delete h.options.pause; expect(await h.account.login(signal())).toBeUndefined(); expect(h.urls.at(-1)!.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(h.urls.at(-1)!.searchParams.get('ext_agent_host_id')).toBe(h.hostId); expect(h.commits).toEqual(['save','clear','save']);
  });
  it.each([[503, 2], [307, 1], [400, 1]])('forgets locally and reports unconfirmed revocation on HTTP %i', async (revokeStatus, calls) => {
    const h = fixture({ revokeStatus }); await h.account.login(signal()); expect(await h.account.disconnect(signal())).toBe('revocation_unconfirmed');
    expect(h.revoked).toHaveLength(calls); expect(h.record).toBeNull(); expect(await h.account.check(signal())).toBe('signed_out');
  });
});
