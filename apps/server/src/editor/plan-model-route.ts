import type { FastifyInstance } from 'fastify';
import { STUDIO_CLIENT_HEADER, STUDIO_CLIENT_VALUE } from '../local-guard.ts';
import type { registerProviderAccounts } from './provider-accounts.ts';
import { isPlanModelName, PLAN_MODEL_LIMIT } from '../../../../contracts/plan-model-display.ts';

/** Kept outside the editing tool registry. The global loopback/Origin guard precedes this local UI guard. */
export function registerPlanModelRoute(app: FastifyInstance, accounts: Pick<ReturnType<typeof registerProviderAccounts>, 'withSignedInOpenAI'>, read?: (signal: AbortSignal) => Promise<string[]>) {
  app.post('/editor/accounts/openai/models', {
    bodyLimit: 64,
    onRequest: async (req, reply) => {
      reply.header('cache-control', 'no-store');
      if (req.headers[STUDIO_CLIENT_HEADER] !== STUDIO_CLIENT_VALUE) return reply.code(403).send({ error: { code: 'owner_only', message: 'Open the local account settings.' } });
      if (req.url.includes('?')) return reply.code(400).send({ error: { code: 'invalid_request', message: 'No parameters accepted.' } });
    },
    errorHandler: (err, _req, reply) => {
      const status = err.statusCode === 413 || err.statusCode === 415 ? err.statusCode : 400;
      return reply.code(status).send({ error: { code: 'invalid_request', message: 'Invalid plan catalog request.' } });
    },
  }, async (req, reply) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length) {
      return reply.code(400).send({ error: { code: 'invalid_request', message: 'An empty JSON object is required.' } });
    }
    if (!read) return reply.code(503).send({ error: { code: 'unavailable', message: 'Plan catalog unavailable.' } });
    const result = await accounts.withSignedInOpenAI(read);
    if (!result.ok) {
      const status = result.reason === 'login_not_ready' || result.reason === 'busy' ? 409 : result.reason === 'timed_out' ? 504 : 502;
      return reply.code(status).send({ error: { code: result.reason, message: 'Could not load this plan’s model list.' } });
    }
    if (!Array.isArray(result.value)) return reply.code(502).send({ error: { code: 'failed', message: 'No valid plan catalog.' } });
    return { models: result.value.filter(isPlanModelName).slice(0, PLAN_MODEL_LIMIT) };
  });
}
