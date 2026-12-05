/** The only use of an authorized ChatGPT plan in this release is the owner's explicit request for model
 * names. No project, prompt, chosen model, usage estimate or API/CLI credential enters this request. */
import type { ChatGptAccountStore } from './chatgpt-account.ts';
import { isPlanModelName, PLAN_MODEL_LIMIT } from '../../../../contracts/plan-model-display.ts';

const CATALOG = 'https://api.openai.com/v1/models';
// The real account catalog carries per-model metadata and is several hundred KB; keep a bound well above it.
const MAX_BYTES = 8 * 1024 * 1024;
const unavailable = () => new Error('plan_catalog_unavailable');

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json') || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > MAX_BYTES) throw unavailable();
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readPlanModelNames(store: Pick<ChatGptAccountStore, 'load'>, signal: AbortSignal, transport: typeof fetch = fetch): Promise<string[]> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    deadline.throwIfAborted();
    const grant = await store.load(deadline);
    if (!grant || grant.issuer !== 'https://auth.openai.com' || grant.tokenType !== 'Bearer' ||
        !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now() ||
        !['chatgpt.tokens.use.direct', 'resource.invoke'].every(scope => grant.scopes.includes(scope)) ||
        !/^[\x21-\x7e]{1,65536}$/.test(grant.accessToken)) throw unavailable();
    deadline.throwIfAborted();
    const result = await transport(CATALOG, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { accept: 'application/json', authorization: `Bearer ${grant.accessToken}` }, signal: deadline });
    const payload = await boundedJson(result, deadline);
    if (!payload || typeof payload !== 'object' || !('models' in payload) || !Array.isArray(payload.models)) throw unavailable();
    const names = new Set<string>();
    const sensitive = [grant.subject, grant.clientId, grant.hostId, grant.accessToken, grant.refreshToken, grant.idToken].filter(Boolean);
    for (const item of payload.models) {
      if (!item || item.visibility !== 'list' || typeof item.display_name !== 'string') continue;
      const name = item.display_name.trim();
      if (!isPlanModelName(name) || sensitive.some(value => name.includes(value))) continue;
      names.add(name);
      if (names.size === PLAN_MODEL_LIMIT) break;
    }
    deadline.throwIfAborted();
    return [...names];
  } catch { throw unavailable(); } // Fetch/provider/storage errors never leave this boundary.
}
