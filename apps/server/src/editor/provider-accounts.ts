import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { STUDIO_CLIENT_HEADER, STUDIO_CLIENT_VALUE } from '../local-guard.ts';

const ids = ['claude', 'openai'] as const;
export type ProviderAccountId = typeof ids[number];
export type ProviderAccountFailure = 'not_installed' | 'unsupported' | 'different_auth' | 'provider_setup' | 'failed' | 'timed_out' | 'cancelled';
export type ProviderAccountCheck = 'signed_in' | 'signed_out' | 'reauth_required' | ProviderAccountFailure;
export type ProviderAccountDisconnect = void | 'revocation_unconfirmed' | ProviderAccountFailure;
export interface ProviderAccountDriver {
  /** Check the official account sign-in status, not just whether some other auth method is configured. */
  check(id: ProviderAccountId, signal: AbortSignal): Promise<ProviderAccountCheck>;
  /** Only on an explicit login. Wait for the official flow to finish; abort must stop the operation.
   * A void return requests verification. Never return output, identities, credentials or URLs. */
  login(id: ProviderAccountId, signal: AbortSignal): Promise<void | ProviderAccountFailure>;
  /** Optional: forget only Theia's own session (OpenAI registration, or Theia's private Claude profile). Never a global logout.
   * revocation_unconfirmed means the local session was cleared but its remote revocation was not confirmed. */
  disconnect?(id: ProviderAccountId, signal: AbortSignal): Promise<ProviderAccountDisconnect>;
  /** Optional: the signed-in account's display label, read locally right after a successful check.
   * Only an email, an organization name and a plan tier; never a token, subject or raw output. */
  describe?(id: ProviderAccountId, signal: AbortSignal): Promise<ProviderAccountLabel | null>;
  /** Optional read for a separately guarded, explicit owner action; never called by this coordinator. */
  models?(signal: AbortSignal): Promise<string[]>;
}
export interface ProviderAccountLabel { email?: string; org?: string; plan?: string }
const PLAN_TIERS = new Set(['Free', 'Go', 'Plus', 'Pro', 'Team', 'Business', 'Enterprise', 'Edu']);
/** Defence in depth: only short, printable display text with a plausible shape leaves the server. */
export function safeLabel(value: unknown): ProviderAccountLabel | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>, out: ProviderAccountLabel = {};
  if (typeof v.email === 'string' && /^[^\s@<>"']{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/.test(v.email)) out.email = v.email;
  if (typeof v.org === 'string' && /^[^\p{C}<>]{1,80}$/u.test(v.org.trim()) && v.org.trim()) out.org = v.org.trim();
  if (typeof v.plan === 'string' && PLAN_TIERS.has(v.plan)) out.plan = v.plan;
  return Object.keys(out).length ? out : undefined;
}
export interface ProviderAccount {
  id: ProviderAccountId;
  /** Display label of the signed-in account on this Mac (owner-only route). Absent unless state is signed_in. */
  account?: ProviderAccountLabel;
  state: 'unknown' | 'signed_out' | 'pending' | 'signed_in' | 'unavailable' | 'error';
  reason?: ProviderAccountFailure | 'busy' | 'reauth_required' | 'revocation_unconfirmed';
  updatedAt?: string;
}
export interface ProviderAccountOptions {
  loginTimeoutMs?: number;
  checkTimeoutMs?: number;
  loginCooldownMs?: number;
}

type Status = Pick<ProviderAccount, 'state' | 'reason' | 'account'>;
// Validate at runtime too. In particular, a login result can *never* confer signed_in.
function failure(value: unknown): Status {
  switch (value) {
    case 'not_installed': case 'unsupported': case 'provider_setup': return { state: 'unavailable', reason: value };
    case 'different_auth': return { state: 'signed_out', reason: value };
    case 'cancelled': return { state: 'unknown', reason: value };
    case 'timed_out': return { state: 'error', reason: value };
    default: return { state: 'error', reason: 'failed' };
  }
}

type UseResult<T> = { ok: true; value: T } | { ok: false; reason: 'login_not_ready' | 'busy' | 'failed' | 'timed_out' | 'cancelled' };
type Kind = 'login' | 'check' | 'disconnect';
interface Job {
  kind: Kind;
  stop: AbortController;
  timer: NodeJS.Timeout;
  deadline: number;
  done: Promise<void>;
  release: () => void;
}

/** One cache per server, not per project. No driver call at construction, poll, cancel or close. */
export function createProviderAccountCoordinator(driver: ProviderAccountDriver, options: ProviderAccountOptions = {}) {
  const records: Record<ProviderAccountId, ProviderAccount> = {
    claude: { id: 'claude', state: 'unknown' }, openai: { id: 'openai', state: 'unknown' },
  };
  const jobs = new Map<ProviderAccountId, Job>();
  const loginMs = options.loginTimeoutMs ?? 180_000, checkMs = options.checkTimeoutMs ?? 10_000;
  const cooldownMs = options.loginCooldownMs ?? 3_000;
  let nextLogin = 0, closed = false, forgotOpenAI = false;
  let stopOpenAIUse: ((reason: 'cancelled' | 'timed_out') => void) | undefined;
  function update(id: ProviderAccountId, status: Status) {
    const { account, ...rest } = status;
    records[id] = { id, ...rest, ...(rest.state === 'signed_in' && account ? { account } : {}), updatedAt: new Date().toISOString() };
  }
  function row(id: ProviderAccountId) { return { ...records[id] }; }
  function list() { return { providers: ids.map(row) }; }
  function finish(id: ProviderAccountId, job: Job, status: Status, abort = false) {
    if (jobs.get(id) !== job) return;
    jobs.delete(id); // Invalidate ownership before callbacks or late driver results can publish anything.
    clearTimeout(job.timer);
    update(id, status);
    if (abort) job.stop.abort();
    job.release(); // HTTP waiters do not depend on an uncooperative driver settling.
  }
  function live(id: ProviderAccountId, job: Job) {
    if (jobs.get(id) !== job) return false;
    if (Date.now() < job.deadline) return true;
    finish(id, job, failure('timed_out'), true);
    return false;
  }
  function start(id: ProviderAccountId, kind: Kind): Job {
    const stop = new AbortController();
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const duration = kind === 'login' ? loginMs : checkMs;
    const timeout = () => finish(id, job, failure('timed_out'), true);
    const job: Job = { kind, stop, done, release, deadline: Date.now() + duration, timer: setTimeout(timeout, duration).unref() };
    jobs.set(id, job);
    update(id, { state: 'pending' });
    void (async () => {
      try {
        if (!live(id, job)) return;
        if (kind === 'disconnect') {
          const outcome = await driver.disconnect!(id, stop.signal);
          if (live(id, job)) {
            if (outcome === undefined || outcome === 'revocation_unconfirmed') {
              if (id === 'openai') forgotOpenAI = true;
              finish(id, job, outcome === undefined ? { state: 'signed_out' } : { state: 'signed_out', reason: outcome });
            } else finish(id, job, failure(outcome));
          }
          return;
        }
        if (kind === 'login') {
          const outcome = await driver.login(id, stop.signal);
          if (!live(id, job)) return;
          if (outcome !== undefined) { finish(id, job, failure(outcome)); return; }
          // Verification gets its own short bound without extending the overall login deadline.
          job.deadline = Math.min(job.deadline, Date.now() + checkMs);
          clearTimeout(job.timer);
          job.timer = setTimeout(timeout, Math.max(0, job.deadline - Date.now())).unref();
        }
        const outcome = await driver.check(id, stop.signal);
        if (live(id, job)) {
          if (kind === 'login' && id === 'openai' && outcome === 'signed_in') forgotOpenAI = false;
          const status: Status = outcome === 'signed_in' || outcome === 'signed_out' ? { state: outcome }
            : outcome === 'reauth_required' ? { state: 'signed_out', reason: outcome } : failure(outcome);
          if (outcome === 'signed_in' && driver.describe) {
            // The label is cosmetic: a failed or slow read never changes the verified sign-in state.
            const account = await driver.describe(id, stop.signal).then(safeLabel, () => undefined);
            if (!live(id, job)) return;
            if (account) status.account = account;
          }
          finish(id, job, status);
        }
      } catch {
        // A CLI exception can contain command lines, codes or credentials. Do not inspect, log, or serialize it.
        if (live(id, job)) finish(id, job, failure('failed'));
      }
    })();
    return job;
  }
  function login(id: ProviderAccountId) {
    if (closed || jobs.has(id) || (id === 'openai' && stopOpenAIUse)) return 'busy';
    if (records[id].state === 'signed_in') return 'ok';
    if (Date.now() < nextLogin || [...jobs.values()].some(job => job.kind === 'login')) return 'busy';
    nextLogin = Date.now() + cooldownMs;
    start(id, 'login');
    return 'pending';
  }
  async function check(id: ProviderAccountId) {
    if (closed || (id === 'openai' && stopOpenAIUse)) return 'busy';
    const job = jobs.get(id);
    if (job && job.kind !== 'check') return 'pending'; // Lifecycle actions own the slot, including login verification.
    if (id === 'openai' && forgotOpenAI) {
      if (records.openai.state !== 'signed_out') update(id, { state: 'signed_out' });
      return 'ok'; // Never reattach another credential source after an explicit local disconnect.
    }
    await (job ?? start(id, 'check')).done;
    return 'ok';
  }
  async function disconnect(id: ProviderAccountId) {
    if (!driver.disconnect) return 'unsupported';
    if (closed || jobs.has(id) || (id === 'openai' && stopOpenAIUse)) return 'busy';
    if (id !== 'openai' || !forgotOpenAI) await start(id, 'disconnect').done;
    return 'ok';
  }
  /** Lease for a separately registered, explicit owner action. Its caller validates the operation's output. */
  async function withSignedInOpenAI<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<UseResult<T>> {
    if (closed || stopOpenAIUse || jobs.has('openai')) return { ok: false, reason: 'busy' };
    if (records.openai.state !== 'signed_in') return { ok: false, reason: 'login_not_ready' };
    return new Promise(resolve => {
      const stop = new AbortController();
      let settled = false;
      const complete = (result: UseResult<T>, abort = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopOpenAIUse = undefined;
        if (abort) stop.abort();
        resolve(result);
      };
      const cancelUse = (reason: 'cancelled' | 'timed_out') => complete({ ok: false, reason }, true);
      const timer = setTimeout(() => cancelUse('timed_out'), checkMs).unref();
      stopOpenAIUse = cancelUse;
      void (async () => {
        try { complete({ ok: true, value: await operation(stop.signal) }); }
        catch { complete({ ok: false, reason: 'failed' }); }
      })();
    });
  }
  function cancel(id: ProviderAccountId) {
    if (id === 'openai') stopOpenAIUse?.('cancelled');
    const job = jobs.get(id);
    if (job) finish(id, job, failure('cancelled'), true);
  }
  function close() {
    closed = true;
    ids.forEach(cancel);
  }
  return { list, row, login, check, cancel, disconnect, withSignedInOpenAI, close };
}

function reject(reply: FastifyReply, status: number, code: 'owner_only' | 'unsupported' | 'invalid_request' | 'busy' | 'failed') {
  return reply.header('cache-control', 'no-store').code(status).send({ error: { code } });
}
const knownId = (id: string): id is ProviderAccountId => id === 'claude' || id === 'openai';
const isEmptyObject = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;

/** Mount under registerLocalGuard. Its Origin fallback and `agent` allowance are not owner consent. */
export function registerProviderAccounts(app: FastifyInstance, driver: ProviderAccountDriver, options?: ProviderAccountOptions) {
  const accounts = createProviderAccountCoordinator(driver, options);
  const ownerOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers[STUDIO_CLIENT_HEADER] !== STUDIO_CLIENT_VALUE) return reject(reply, 403, 'owner_only');
  };
  app.get('/editor/accounts', { onRequest: ownerOnly }, async (_req, reply) => reply.header('cache-control', 'no-store').send(accounts.list()));
  app.post<{ Params: { id: string; action: string } }>('/editor/accounts/:id/:action', {
    bodyLimit: 256,
    onRequest: [ownerOnly, async (req, reply) => {
      if (req.url.includes('?')) return reject(reply, 400, 'invalid_request');
      const { id, action } = req.params;
      if (!knownId(id) || !['login', 'check', 'cancel', 'disconnect'].includes(action)) return reject(reply, 404, 'unsupported');
    }],
    // Parser errors can echo a fragment of the payload or Content-Type. Do not forward Fastify's text.
    errorHandler: (error, _req, reply) => {
      const status = error.statusCode;
      return status === 413 || status === 415 || status === 400 ? reject(reply, status, 'invalid_request') : reject(reply, 500, 'failed');
    },
  }, async (req, reply) => {
    if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json' || !isEmptyObject(req.body)) return reject(reply, 400, 'invalid_request');
    const { id, action } = req.params;
    if (!knownId(id)) return reject(reply, 404, 'unsupported');
    let result: 'ok' | 'pending' | 'busy' | 'unsupported' | void;
    switch (action) {
      case 'login': result = accounts.login(id); break;
      case 'check': result = await accounts.check(id); break;
      case 'cancel': result = accounts.cancel(id); break;
      case 'disconnect': result = await accounts.disconnect(id); break;
      default: return reject(reply, 404, 'unsupported');
    }
    if (result === 'busy') return reject(reply, 409, 'busy');
    if (result === 'unsupported') return reject(reply, 404, 'unsupported');
    return reply.header('cache-control', 'no-store').code(result === 'pending' ? 202 : 200).send({ provider: accounts.row(id) });
  });
  // Abort HTTP checks before Fastify drains active connections; also cover plugin teardown.
  app.addHook('preClose', async () => accounts.close());
  app.addHook('onClose', async () => accounts.close());
  return accounts;
}
