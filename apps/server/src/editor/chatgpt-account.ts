/** Theia's local OSS ChatGPT plan connection. Not an application identity or inference client.
 * Protocol: https://developers.openai.com/siwc/token-sharing-open-source/sign-in
 * One registration per host store. Reauthorize that same client and subject, even after expiry;
 * switching requires explicit Disconnect. Disconnect attempts to revoke only this app's renewable
 * session and forgets the local record, never the host ID. No refresh, introspection or model call.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
// Production OpenID discovery revocation_endpoint; never follow metadata or redirects at runtime.
const REVOKE = `${ISSUER}/api/accounts/oauth/revoke`;
const RESOURCE = 'https://api.openai.com/v1';
const DYNAMIC = 'dynamic_agent_client';
const REQUESTED = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_NAMES: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
// profile/email are optional profile attributes, not evidence of permission to use the plan.
const REQUIRED = ['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'];
const LOOPBACK = '127.0.0.1';
const CALLBACK = '/auth/callback';
const LANDING = '/auth/complete';
/* Shown after both approval and refusal: it states no outcome, only where to read it. Inline style allowed by hash only. */
const LANDING_CSS = ":root{color-scheme:light dark;--bg:#f5f5f6;--card:#fff;--fg:#18181b;--muted:#6b6b73;--line:#e4e4e7}@media(prefers-color-scheme:dark){:root{--bg:#111214;--card:#1b1c1f;--fg:#f4f4f5;--muted:#a1a1aa;--line:#2a2b2f}}*{box-sizing:border-box;margin:0}body{min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Segoe UI',sans-serif;padding:24px}main{width:100%;max-width:360px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px 24px;text-align:center}.mark{width:40px;height:40px;margin:0 auto 16px;border-radius:10px;border:1px solid var(--line);display:grid;place-items:center;font-weight:600}h1{font-size:17px;font-weight:600}p{color:var(--muted);margin-top:6px}.en{margin-top:18px;padding-top:14px;border-top:1px solid var(--line);font-size:12px}";
const LANDING_CSP = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(LANDING_CSS).digest('base64')}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
const LANDING_HTML = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Theia · ChatGPT</title><style>${LANDING_CSS}</style><main><div class="mark" aria-hidden="true">T</div><h1>Theia로 돌아가세요</h1><p>이 탭은 닫아도 됩니다. 연결 결과는 Theia의 계정 연결 화면에 표시됩니다.</p><p class="en" lang="en">You can close this tab. The result appears in Theia under Connected accounts.</p></main></html>`;

export interface ChatGptPlanRecord {
  version: 1; issuer: typeof ISSUER; subject: string; clientId: string; hostId: string;
  idToken: string; accessToken: string; refreshToken: string; tokenType: 'Bearer'; scopes: string[];
  /** Milliseconds since Unix epoch. */
  savedAt: number; expiresAt: number; idTokenExpiresAt: number;
}
/** A trusted owner-only store outside the project. load is read-only. Only getOrCreateHostId may
 * initialize the independent stable host ID. save replaces one entire record atomically; clear must
 * preserve the host ID. Mutators must check signal immediately at their irreversible commit point
 * (not merely before preparing an async write), and leave the old record intact on failure/abort. */
export interface ChatGptAccountStore {
  getOrCreateHostId(signal: AbortSignal): Promise<string>;
  load(signal: AbortSignal): Promise<ChatGptPlanRecord | null>;
  save(record: ChatGptPlanRecord, signal: AbortSignal): Promise<void>;
  clear(signal: AbortSignal): Promise<void>;
}
export type ChatGptAccountFailure = 'unsupported' | 'different_auth' | 'provider_setup' | 'failed' | 'timed_out' | 'cancelled';
type DisconnectResult = void | ChatGptAccountFailure | 'revocation_unconfirmed';
export interface ChatGptAccountOptions {
  store: ChatGptAccountStore;
  openBrowser?: (url: string, signal: AbortSignal) => void | Promise<void>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}
class Failure extends Error {
  readonly code: ChatGptAccountFailure;
  constructor(code: ChatGptAccountFailure) { super(code); this.code = code; }
}
const fail = (code: ChatGptAccountFailure): never => { throw new Failure(code); };
const random = () => randomBytes(32).toString('base64url');
const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const opaque = (x: unknown, max = 65536): x is string => typeof x === 'string' && x.length > 0 && x.length <= max && /^[\x21-\x7e]+$/.test(x);
const issued = (x: unknown): x is string => opaque(x, 255) && x !== DYNAMIC && /^[A-Za-z0-9._~-]+$/.test(x);
const host = (x: unknown): x is string => opaque(x, 512) && /^(?:urn:uuid:[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|urn:ietf:params:oauth:jwk-thumbprint:[\w-]+:[\w-]+|did:key:[A-Za-z0-9]+)$/i.test(x);
const ms = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const permitted = (scopes: string[]) => REQUIRED.every(s => scopes.includes(s));
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
/** Shape/expiry sanity for data from the secure store, not a way to verify new provider tokens. */
export function isChatGptPlanRecord(r: unknown): r is ChatGptPlanRecord {
  return object(r) && r.version === 1 && r.issuer === ISSUER && issued(r.clientId) && host(r.hostId) && opaque(r.subject, 255)
    && opaque(r.idToken) && opaque(r.accessToken) && opaque(r.refreshToken) && r.tokenType === 'Bearer'
    && Array.isArray(r.scopes) && r.scopes.every(s => opaque(s, 256)) && permitted(r.scopes)
    && ms(r.savedAt) && ms(r.expiresAt) && ms(r.idTokenExpiresAt) && r.expiresAt > r.savedAt && r.idTokenExpiresAt > r.savedAt;
}

// Race even injected operations that ignore abort. The caller also checks again before any write;
// a late opener, fetch, JWKS verification, or store read cannot continue a cancelled transaction.
function interruptible<T>(signal: AbortSignal, start: () => PromiseLike<T> | T): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return start(); }).then(
      value => { signal.removeEventListener('abort', stop); resolve(value); },
      error => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}
function lifetime(caller: AbortSignal, timeoutMs: number) {
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort(new Failure('cancelled'));
  const expire = () => ctrl.abort(new Failure('timed_out'));
  const end = performance.now() + timeoutMs;
  const timer = setTimeout(expire, timeoutMs); timer.unref();
  caller.addEventListener('abort', cancel, { once: true }); if (caller.aborted) cancel();
  return { signal: ctrl.signal, cancel, guard() { if (performance.now() >= end) expire(); ctrl.signal.throwIfAborted(); },
    cleanup() { clearTimeout(timer); caller.removeEventListener('abort', cancel); } };
}
function outcome(error: unknown, signal: AbortSignal): ChatGptAccountFailure {
  const cause: unknown = signal.aborted ? signal.reason : error;
  return cause instanceof Failure ? cause.code : 'failed'; // never expose a token, URL, response or OS error
}
function openOnMac(url: string, signal: AbortSignal): Promise<void> {
  if (process.platform !== 'darwin') fail('unsupported');
  const target = new URL(url);
  if (target.origin + target.pathname !== AUTHORIZE || target.username || target.password || target.hash) fail('failed');
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/open', [target.href], { shell: false, stdio: 'ignore', signal });
    child.once('error', () => reject(new Failure('failed')));
    child.once('close', code => code === 0 ? resolve() : reject(new Failure('failed')));
  });
}

/** One IPv4-only listener per attempt, already listening when its URI is returned. The callback
 * redirects to a fixed, queryless local landing page even on rejection. Keep just that page briefly
 * available if the exchange finishes before the browser receives the 303; never redeem a replay. */
async function listener(signal: AbortSignal) {
  let receive!: (params: URLSearchParams) => void, rejectCallback!: (reason: unknown) => void;
  const callback = new Promise<URLSearchParams>((yes, no) => { receive = yes; rejectCallback = no; });
  void callback.catch(() => {});
  let redirectUri = '', authority = '', consumed = false, served = false, finished = false;
  let reap: NodeJS.Timeout | undefined;
  const page = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body);
  };
  const server = createServer({ maxHeaderSize: 16384, headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', req.url === LANDING ? LANDING_CSP : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Connection', 'close');
    if (req.socket.remoteAddress !== LOOPBACK || req.headers.host !== authority || req.method !== 'GET') return page(res, 404, 'Not found');
    if (req.url === LANDING && consumed) {
      served = true; page(res, 200, LANDING_HTML); if (finished) close(); return;
    }
    const raw = req.url ?? ''; const q = raw.indexOf('?');
    if ((q < 0 ? raw : raw.slice(0, q)) !== CALLBACK) return page(res, 404, 'Not found');
    res.writeHead(303, { Location: LANDING }); res.end();
    if (consumed || finished || signal.aborted) return;
    consumed = true;
    receive(new URLSearchParams(q < 0 ? '' : raw.slice(q + 1)));
  });
  const close = () => { clearTimeout(reap); server.close(); };
  const stop = () => { close(); server.closeAllConnections(); };
  // No default clientError handler/logging that could include a malformed request's raw packet.
  server.on('clientError', (_err, socket) => { socket.destroy(); });
  const onError = () => rejectCallback(new Failure('failed'));
  server.on('error', onError);
  signal.addEventListener('abort', stop, { once: true });
  try {
    await interruptible(signal, () => new Promise<void>((ok, no) => {
      server.once('error', no);
      server.listen({ host: LOOPBACK, port: 0, exclusive: true, signal }, () => { server.off('error', no); ok(); });
    }));
    const addr = server.address();
    if (!addr || typeof addr === 'string' || addr.address !== LOOPBACK) throw new Failure('failed');
    authority = `${LOOPBACK}:${addr.port}`; redirectUri = `http://${authority}${CALLBACK}`;
    return { redirectUri, callback, finish() {
      finished = true; rejectCallback(new Failure('cancelled')); signal.removeEventListener('abort', stop);
      if (!consumed || served || signal.aborted) close();
      else { server.unref(); reap = setTimeout(stop, 3000); reap.unref(); }
    } };
  } catch (e) { signal.removeEventListener('abort', stop); stop(); throw e; }
}

function singleton(params: URLSearchParams, name: string) {
  const values = params.getAll(name); if (values.length > 1) fail('failed'); return values[0];
}
function providerFailure(code: unknown): never {
  if (code === 'access_denied') return fail('cancelled');
  if (['invalid_scope', 'invalid_client', 'unauthorized_client', 'subscription_sharing_user_not_eligible'].includes(String(code))) return fail('provider_setup');
  return fail('failed');
}
function callbackGrant(params: URLSearchParams, state: string, prior: ChatGptPlanRecord | null) {
  const returned = singleton(params, 'state'); if (!returned || !same(state, returned)) fail('failed');
  const iss = singleton(params, 'iss'); if (iss !== undefined && iss !== ISSUER) fail('failed');
  const error = singleton(params, 'error'); if (error !== undefined) providerFailure(error);
  const code = singleton(params, 'code'), supplied = singleton(params, 'client_id');
  const id = supplied ?? prior?.clientId;
  if (!opaque(code, 8192) || !issued(id) || (prior && id !== prior.clientId)) throw new Failure('failed');
  return { code, clientId: id };
}
async function providerJson(transport: typeof fetch, url: typeof TOKEN | typeof JWKS, init: RequestInit, signal: AbortSignal) {
  return interruptible(signal, async () => {
    const res = await transport(url, { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal });
    signal.throwIfAborted();
    if (res.redirected || (res.url && res.url !== url) || (res.status >= 300 && res.status < 400)) fail('failed');
    if (Number(res.headers.get('content-length')) > 262144 || !res.body) throw new Failure('failed');
    // Limit untrusted JSON even on chunked transport. Never include the response text in errors.
    const reader = res.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
    try {
      for (;;) { signal.throwIfAborted(); const part = await interruptible(signal, () => reader.read()); if (part.done) break;
        length += part.value.length; if (length > 262144) fail('failed'); chunks.push(part.value); }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    let json: unknown; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('failed'); }
    if (!object(json)) throw new Failure('failed');
    if (res.status !== 200 || json.error !== undefined) {
      const code = object(json.error) ? json.error.code : json.error;
      if (res.status === 403) fail('provider_setup');
      providerFailure(code);
    }
    return json;
  });
}

export function createChatGptAccount(options: ChatGptAccountOptions) {
  const { store, openBrowser = openOnMac, fetch: transport = globalThis.fetch, now = Date.now, timeoutMs = 180000 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new RangeError('Invalid connection timeout');
  type Scope = ReturnType<typeof lifetime>;
  async function authorize(scope: Scope): Promise<void> {
    const { signal } = scope;
    const prior = await interruptible(signal, () => store.load(signal));
    if (prior !== null && !isChatGptPlanRecord(prior)) fail('provider_setup'); // never silently replace corrupt/foreign data
    const hostId = await interruptible(signal, () => store.getOrCreateHostId(signal));
    if (!host(hostId) || (prior && prior.hostId !== hostId)) fail('provider_setup');
    const state = random(), nonce = random(), verifier = random();
    const callback = await listener(signal);
    const opener = new AbortController(), openSignal = AbortSignal.any([signal, opener.signal]);
    try {
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({ client_id: prior?.clientId ?? DYNAMIC, ...(prior ? {} : { agent_name_hint: 'Theia' }),
        ext_agent_host_id: hostId, response_type: 'code', redirect_uri: callback.redirectUri, scope: REQUESTED, resource: RESOURCE,
        state, nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
      // Optional login hints intentionally omitted: no ID token/email in the system opener's argv.
      scope.guard();
      const [grant] = await Promise.all([interruptible(signal, () => callback.callback.then(p => callbackGrant(p, state, prior))), interruptible(openSignal, () => openBrowser(url.href, openSignal))]);
      const tokens = await providerJson(transport, TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: grant.clientId, code: grant.code, code_verifier: verifier,
          redirect_uri: callback.redirectUri, resource: RESOURCE }) }, signal);
      const savedAt = now();
      if (!opaque(tokens.id_token) || (tokens.client_id !== undefined && tokens.client_id !== grant.clientId)) throw new Failure('failed');
      const keys = await providerJson(transport, JWKS, { method: 'GET' }, signal);
      if (!Array.isArray(keys.keys) || keys.keys.length === 0 || keys.keys.length > 128) fail('failed');
      const idToken = tokens.id_token;
      const { payload } = await interruptible(signal, () => jwtVerify(idToken, createLocalJWKSet(keys as unknown as JSONWebKeySet), {
        algorithms: ['RS256'], issuer: ISSUER, audience: grant.clientId, currentDate: new Date(now()), requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
      }));
      if (!opaque(payload.sub, 255) || !opaque(payload.nonce, 256) || !same(payload.nonce, nonce) || !ms(payload.exp) || !ms(payload.iat)
          || payload.iat * 1000 > now() + 5000 || payload.iat >= payload.exp
          || (payload.azp !== undefined && payload.azp !== grant.clientId) || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== grant.clientId)) throw new Failure('failed');
      if (prior && prior.subject !== payload.sub) fail('different_auth');
      // A valid identity, or scopes echoed in the callback, do not grant Theia use of the plan.
      const scopes = typeof tokens.scope === 'string' ? [...new Set(tokens.scope.split(' ').filter(Boolean))] : [];
      if (!permitted(scopes)) fail('provider_setup');
      if (!opaque(tokens.access_token) || !opaque(tokens.refresh_token) || typeof tokens.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer' || !ms(tokens.expires_in)) throw new Failure('failed');
      const record: ChatGptPlanRecord = { version: 1, issuer: ISSUER, subject: payload.sub, clientId: grant.clientId, hostId, idToken,
        accessToken: tokens.access_token, refreshToken: tokens.refresh_token, tokenType: 'Bearer', scopes, savedAt,
        expiresAt: savedAt + tokens.expires_in * 1000, idTokenExpiresAt: payload.exp * 1000 };
      if (!isChatGptPlanRecord(record) || Math.min(record.expiresAt, record.idTokenExpiresAt) <= now()) fail('failed');
      scope.guard(); await interruptible(signal, () => { scope.guard(); return store.save(record, signal); });
    } finally { opener.abort(); callback.finish(); }
  }
  async function forget(scope: Scope): Promise<void | 'revocation_unconfirmed'> {
    const { signal } = scope; const record = await interruptible(signal, () => store.load(signal));
    let confirmed = record === null;
    if (isChatGptPlanRecord(record)) {
      for (let i = 0; i < 2; i++) {
        scope.guard();
        const window = AbortSignal.timeout(Math.max(1, Math.min(2000, Math.floor(timeoutMs / 6))));
        const attempt = AbortSignal.any([signal, window]);
        try {
          const response = await interruptible(attempt, () => transport(REVOKE, { method: 'POST', credentials: 'omit', redirect: 'error',
            cache: 'no-store', referrerPolicy: 'no-referrer', signal: attempt, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: record.refreshToken, token_type_hint: 'refresh_token', client_id: record.clientId }) }));
          void response.body?.cancel().catch(() => {});
          if (response.redirected || (response.url && response.url !== REVOKE)) break;
          confirmed = response.status === 200;
          if (confirmed || response.status < 500) break;
        } catch { scope.guard(); }
        if (i === 0) await interruptible(signal, () => new Promise<void>(ok => setTimeout(ok, Math.min(120, Math.floor(timeoutMs / 8)))));
      }
    }
    scope.guard(); await interruptible(signal, () => { scope.guard(); return store.clear(scope.signal); });
    if (!confirmed) return 'revocation_unconfirmed';
  }
  let active: { kind: 'login' | 'disconnect'; cancel: () => void; done: Promise<DisconnectResult> } | undefined;
  function mutate(kind: 'login', caller: AbortSignal): Promise<void | ChatGptAccountFailure>;
  function mutate(kind: 'disconnect', caller: AbortSignal): Promise<DisconnectResult>;
  function mutate(kind: 'login' | 'disconnect', caller: AbortSignal): Promise<DisconnectResult> {
    if (caller.aborted) return Promise.resolve('cancelled');
    const previous = active;
    if (previous && !(kind === 'disconnect' && previous.kind === 'login')) return Promise.resolve('failed');
    previous?.cancel();
    const scope = lifetime(caller, timeoutMs);
    const done = (async () => {
      try {
        if (previous) await interruptible(scope.signal, () => previous.done);
        scope.guard();
        if (kind === 'login') await authorize(scope);
        else return await forget(scope);
      } catch (e) { return outcome(e, scope.signal); }
      finally { scope.cleanup(); if (active?.cancel === scope.cancel) active = undefined; }
    })();
    active = { kind, cancel: scope.cancel, done }; return done;
  }
  async function cached(caller: AbortSignal): Promise<'signed_in' | 'signed_out' | 'reauth_required' | ChatGptAccountFailure> {
    const scope = lifetime(caller, timeoutMs);
    try {
      const r = await interruptible(scope.signal, () => store.load(scope.signal)); scope.guard();
      if (r === null) return 'signed_out';
      if (!isChatGptPlanRecord(r)) return 'provider_setup';
      return Math.min(r.expiresAt, r.idTokenExpiresAt) > now() ? 'signed_in' : 'reauth_required';
    } catch (e) { return outcome(e, scope.signal); } finally { scope.cleanup(); }
  }
  /** Display label from the ID token verified and sealed at sign-in. Read locally; no network, no token leaves. */
  async function describe(caller: AbortSignal): Promise<{ email?: string; plan?: string } | null> {
    const scope = lifetime(caller, timeoutMs);
    try {
      const r = await interruptible(scope.signal, () => store.load(scope.signal)); scope.guard();
      if (!r || !isChatGptPlanRecord(r)) return null;
      const part = r.idToken.split('.')[1];
      if (!part || part.length > 16_384) return null;
      const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (claims.sub !== r.subject) return null;
      const auth = claims['https://api.openai.com/auth'];
      const tier = auth && typeof auth === 'object' ? (auth as Record<string, unknown>).chatgpt_plan_type : undefined;
      const plan = typeof tier === 'string' ? PLAN_NAMES[tier.toLowerCase()] : undefined;
      return { ...(typeof claims.email === 'string' ? { email: claims.email } : {}), ...(plan ? { plan } : {}) };
    } catch { return null; } finally { scope.cleanup(); }
  }
  return {
    describe,
    async check(signal: AbortSignal) { const state = await cached(signal); return state === 'reauth_required' ? 'signed_out' : state; },
    /** Coordinator variant: a retained registration can be reauthorized or disconnected. */
    checkRegistration: cached,
    login: (signal: AbortSignal) => mutate('login', signal),
    disconnect: (signal: AbortSignal) => mutate('disconnect', signal),
  };
}
