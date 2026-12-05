import { describe, it, expect, vi } from 'vitest';
import { readPlanModelNames } from '../src/editor/plan-model-catalog.ts';
import type { ChatGptPlanRecord } from '../src/editor/chatgpt-account.ts';

// All credentials, content and responses in these tests are invented. No outbound network or Keychain.
const sample = (): ChatGptPlanRecord => ({ version: 1, issuer: 'https://auth.openai.com', subject: 'test-subject', clientId: 'oaiapp_sample', hostId: 'fake-installation',
  idToken: 'test-identity', accessToken: 'test-access', refreshToken: 'test-renew', tokenType: 'Bearer', scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'],
  savedAt: Date.now(), expiresAt: Date.now() + 3600000, idTokenExpiresAt: Date.now() + 3600000 });
const store = (grant: ChatGptPlanRecord | null = sample()) => ({ load: vi.fn(async () => grant) });
const signal = () => new AbortController().signal;

describe('explicit plan catalog, not inference', () => {
  it('requests only the official read endpoint and projects displayable, unique names in provider order', async () => {
    const rows = ['GPT Preview', 'Private', '<script>', 'GPT Preview', 'Reasoning (small)', 'test-access', 'test-subject', 'user@example.com'].map((display_name, i) => ({ display_name, visibility: i === 1 ? 'hide' : 'list', internal: 'never returned' }));
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: rows, private: true }));
    expect(await readPlanModelNames(store(), signal(), request)).toEqual(['GPT Preview', 'Reasoning (small)']);
    expect(request).toHaveBeenCalledTimes(1);
    const [target, init] = request.mock.calls[0]!;
    expect(target).toBe('https://api.openai.com/v1/models');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', headers: { authorization: 'Bearer test-access' } });
    expect(init?.body).toBeUndefined();
  });
  it('does not query when disconnected, expired, plan permissions are missing, or cancellation won', async () => {
    const transport = vi.fn<typeof fetch>();
    for (const grant of [null, { ...sample(), expiresAt: 1 }, { ...sample(), scopes: ['openid'] }, { ...sample(), accessToken: 'invalid\nheader' }]) {
      await expect(readPlanModelNames(store(grant), signal(), transport)).rejects.toThrow('plan_catalog_unavailable');
    }
    const cancelled = store();
    await expect(readPlanModelNames(cancelled, AbortSignal.abort(), transport)).rejects.toThrow('plan_catalog_unavailable');
    expect(cancelled.load).not.toHaveBeenCalled(); expect(transport).not.toHaveBeenCalled();
  });
  it('fails closed on redirects, unknown schemas, oversized streams or provider error content', async () => {
    for (const reply of [new Response('sensitive fixture', { status: 401 }), Response.redirect('https://example.invalid'), Response.json({ data: [] }), Response.json({ models: [], private: 'x'.repeat(8_500_000) }), new Response('{}')]) {
      await expect(readPlanModelNames(store(), signal(), vi.fn<typeof fetch>().mockResolvedValue(reply))).rejects.toThrow(/^plan_catalog_unavailable$/);
    }
  });
  it('accepts a real-sized catalog with per-model metadata (several hundred KB)', async () => {
    const models = Array.from({ length: 12 }, (_, i) => ({ slug: `m-${i}`, display_name: `Model ${i}`, visibility: 'list', metadata: 'x'.repeat(60_000) }));
    expect(await readPlanModelNames(store(), signal(), vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models })))).toHaveLength(12);
  });
  it('returns an empty catalog honestly and bounds a long list', async () => {
    for (const length of [0, 90]) {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: Array.from({length}, (_,i) => ({ visibility:'list', display_name:`Model ${i}` })) }));
      expect(await readPlanModelNames(store(), signal(), transport)).toHaveLength(Math.min(length,64));
    }
  });
});
