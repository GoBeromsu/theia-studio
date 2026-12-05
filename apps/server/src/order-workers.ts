// The production C3 composition. The CLI worker package is not a dependency of this call path:
// only its transport-independent request/JSON validation subpath is used. Legacy IDs never alias local inference.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerAdapter, WorkerRunResult } from '@studio/contracts';
import { dataRoot, readSettings, type Db, type WorkerRegistry } from '@studio/engine';
import { checkOutput, checkRequest } from '@studio/workers/request';
import { createWorkerAdapters as fixtures } from '@studio/workers-fake';
import { orderEvidence, orderScope, type Phase } from './order-worker-evidence.ts';

export const THEIA_ORDER_ADAPTERS = { work_adapter: 'api-theia-work', verify_adapter: 'api-theia-verify' } as const;
const noArgs = { type: 'object', additionalProperties: false, properties: {}, required: [] };
const READ = 'read_order_evidence', SUBMIT = 'submit_order_proposal';
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
type Provider = 'lmstudio-local' | 'ollama-local';
function connection(env: NodeJS.ProcessEnv) {
  const ids = [env.THEIA_LMSTUDIO_MODEL !== undefined ? 'lmstudio-local' : null, env.THEIA_OLLAMA_MODEL !== undefined ? 'ollama-local' : null].filter(Boolean);
  if (!ids.length) throw new Error('Theia order worker needs a configured native local model (THEIA_LMSTUDIO_MODEL or THEIA_OLLAMA_MODEL). No CLI, subscription or API-key fallback.');
  const provider = env.THEIA_NATIVE_DEFAULT ?? (ids.length === 1 ? ids[0] : undefined);
  if (provider !== 'lmstudio-local' && provider !== 'ollama-local') throw new Error('Theia order migration: THEIA_NATIVE_DEFAULT must select lmstudio-local or ollama-local. No CLI or cloud fallback.');
  const key = provider === 'lmstudio-local' ? 'THEIA_LMSTUDIO_MODEL' : 'THEIA_OLLAMA_MODEL';
  const model = env[key];
  if (!model) throw new Error(`Theia order worker needs a configured native local model (${key}). No CLI, subscription or API-key fallback.`);
  return { provider: provider as Provider, model };
}
/** Native schema transport does not resolve refs; C3 uses self-contained local definitions (notably VerifyVerdict).
 * Expand them in memory; the original full C3 schema remains the last word on admission. */
function transportSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const defs = plain(schema.$defs) ? schema.$defs : {}; let count=0;
  function visit(v: unknown, depth: number): unknown {
    if (depth > 42 || ++count > 12_000) throw new Error('Theia order schema exceeds bounded expansion');
    if (Array.isArray(v)) return v.map(x => visit(x,depth+1));
    if (!plain(v)) return v;
    if (typeof v.$ref === 'string') {
      const prefix = '#/$defs/'; const name = v.$ref.slice(prefix.length);
      if (!v.$ref.startsWith(prefix) || !/^[A-Za-z0-9_-]+$/.test(name) || !Object.hasOwn(defs,name) || Object.keys(v).length !== 1) throw new Error('Unsupported C3 schema reference');
      return visit(defs[name],depth+1);
    }
    return Object.fromEntries(Object.entries(v).filter(([k]) => !['$defs','$id','$schema'].includes(k)).map(([k,x])=>[k,visit(x,depth+1)]));
  }
  return visit(schema,0) as Record<string,unknown>;
}
interface Provenance {
  video: string; card: string; phase: Phase; adapter: string; runtime: string; version: string; provider: string; model: string; engine: string; modelCalls: number; tokenAccounting: 'unreported';
}
export function createOrderWorkers(db: Db, env: NodeJS.ProcessEnv, onReceipt?: (receipt: Provenance) => void): WorkerRegistry {
  // Keep availability proof and inference on the same runtime-scoped config/cache, including injected envs.
  let native: Promise<ReturnType<(typeof import('./theia-agent/native-provider.ts'))['createNativeProviderLayer']>> | undefined;
  const adapters = new Map<string, WorkerAdapter>(fixtures({ dataRoot: dataRoot(readSettings(db)) }).map(a => [a.id, a]));
  for (const phase of ['work','verify'] as const) {
    const id = THEIA_ORDER_ADAPTERS[`${phase}_adapter`];
    adapters.set(id, { id, capabilities: { structuredOutput: true, images: true, sandbox: true, webSearch: false },
      async run(req) {
        req.signal.throwIfAborted();
        const settings = readSettings(db), root = dataRoot(settings);
        checkRequest(req, settings.data_root);
        const scope = orderScope(root, req, phase);
        const configured = connection(env);
        const visual = phase==='work' && scope.card==='review' ? 'sampled review frames and thumbnails' :
          phase==='verify' && scope.card==='thumbnail' ? 'all three rendered thumbnail candidates' :
          phase==='verify' && scope.card==='captions' ? 'the rendered caption style previews' :
          phase==='verify' && scope.card==='motion' ? 'the rendered motion candidate previews' : undefined;
        const requireVision = () => {
          if (visual && env[configured.provider==='ollama-local'?'THEIA_OLLAMA_VISION':'THEIA_LMSTUDIO_VISION']!=='1')
            throw new Error(`Theia needs an explicitly enabled vision-capable native model to inspect ${visual}. No text-only clearance; human inspection required.`);
        };
        requireVision();
        const schema = transportSchema(req.outputSchema);
        if (Buffer.byteLength(req.prompt) > 256*1024) throw new Error('Theia order worker: prompt exceeds bounded local context');
        const active = AbortSignal.any([req.signal, AbortSignal.timeout(Math.min(req.timeoutMs, 300_000))]);
        const { getTheiaRuntime, runTheiaSession } = await import('./theia-agent/runtime.mjs');
        const { nativeProviders, runNativeProvider } = await (native ??= import('./theia-agent/native-provider.ts').then(m => m.createNativeProviderLayer({ env })));
        const runtime = getTheiaRuntime();
        const scratch = await mkdtemp(join(tmpdir(),'theia-order-'));
        let candidate: { plan: unknown; engine: string } | undefined;
        let submitted = false, called = false, evidence: Awaited<ReturnType<typeof orderEvidence>> | undefined;
        let evidenceFailure: unknown;
        try {
          const result = await runTheiaSession({ runtime, signal: active, maxModelTurns: 2,
            instruction: 'Load only this order card’s authorized evidence, then submit one structured proposal. No edit, account, file, shell, approval, or publication tools.',
            tools: [
              { name: READ, parameters: noArgs, description: 'Load only the bounded evidence this engine card supplied.', async execute() {
                try { evidence = await orderEvidence(scope, db, req, scratch, active); }
                catch (err) { evidenceFailure = err; throw err; }
                return { ready: true, imageSheets: evidence.images.length };
              } },
              { name: SUBMIT, parameters: noArgs, terminal: true, description: 'Return the validated card proposal to the engine. Takes no action.', execute() {
                active.throwIfAborted(); if (!called || !candidate || submitted) throw new Error('Invalid order handoff');
                submitted = true; return { received: true };
              } },
            ],
            async decide({ history, signal }) {
              if (!history.length) return { type: 'tool', name: READ, args: {} };
              if (history.length !== 1 || history[0]?.name !== READ || !evidence || called) throw new Error('Invalid order evidence ledger');
              signal.throwIfAborted(); requireVision();
              if (visual && (!evidence.images.length || scope.card==='thumbnail' && evidence.images.length!==3)) throw new Error('Required visual evidence is incomplete. No model call; human inspection required.');
              const status = (await nativeProviders(configured.provider)).providers.find(p => p.id === configured.provider);
              const listed = status?.listedModels?.find(m => m.id === configured.model);
              if (!status?.available || !listed || evidence.images.length && !listed.images) throw new Error('Theia order worker: selected local model or its required vision capability is unavailable. No fallback.');
              signal.throwIfAborted(); requireVision(); called = true;
              candidate = await runNativeProvider({ ...configured, ...evidence, schema, cwd: scratch, signal });
              signal.throwIfAborted();
              if (!plain(candidate.plan) || typeof candidate.engine !== 'string' || !candidate.engine) throw new Error('Theia order worker: invalid native model reply');
              checkOutput(candidate.plan, req.outputSchema);
              if (phase === 'verify') {
                if (candidate.plan.schema !== 'verify-verdict/1') throw new Error('Theia order verifier: a verify-verdict/1 proposal is required');
                // Identity is factual host data, never a model-authored account/adapter claim.
                candidate = { engine: candidate.engine, plan: { ...candidate.plan, verifier: { adapter: id, model: candidate.engine } } };
                checkOutput(candidate.plan, req.outputSchema);
              }
              return { type: 'tool', name: SUBMIT, args: {} };
            },
          });
          active.throwIfAborted();
          if (!submitted || !candidate || result.runtime !== runtime || result.modelTurns !== 2 || result.toolCalls.join(',') !== `${READ},${SUBMIT}`) throw new Error('Incomplete Theia order proposal');
          onReceipt?.({ video: scope.video, card: scope.card, phase, adapter: id, runtime, version: result.version, ...configured,
            engine: candidate.engine, modelCalls: 1, tokenAccounting: 'unreported' });
          // C3 requires numeric counters; the native inference ABI has no token meter. No cost/price is fabricated.
          return { output: candidate.plan as WorkerRunResult['output'], usage: { calls: 1, inputTokens: 0, outputTokens: 0, model: candidate.engine } };
        } catch (error) { throw evidenceFailure ?? error; }
        finally { await rm(scratch, { recursive: true, force: true }); }
      },
    });
  }
  return id => {
    if (id === 'claude-cli' || id === 'codex-cli' || /^(?:gjc|claude|codex)(?:-|$)/.test(id))
      throw new Error(`Theia order migration: saved worker ${id} is historical/read-only and cannot execute. In Settings select work=${THEIA_ORDER_ADAPTERS.work_adapter}, verify=${THEIA_ORDER_ADAPTERS.verify_adapter} and configure a native local model. No subscription was used.`);
    return adapters.get(id);
  };
}
