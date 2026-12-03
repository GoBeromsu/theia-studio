// Adapter registry keyed by C3 id, so the engine picks the work and verify adapters from settings
// (work_adapter, verify_adapter) without code changes (AC17).
import type { WorkerAdapter, WorkerAdapterIdLiteral } from "@studio/contracts";
import { ClaudeCliAdapter } from "./claude-cli.ts";
import { CodexCliAdapter } from "./codex-cli.ts";
import type { CliRunner } from "./process.ts";

export interface WorkerAdapterOptions {
  /** `<data_root>` from settings (mandatoryDenyRead). */
  dataRoot: string;
  /** Model override passed to the CLI. */
  model?: string;
  /** Absolute CLI binary path; default: found on PATH. */
  bin?: string;
  /** Test seam for the real adapters. */
  runner?: CliRunner;
}

export type WorkerAdapterFactory = (opts: WorkerAdapterOptions) => WorkerAdapter;

const BUILT_IN = new Map<string, WorkerAdapterFactory>([
  ["claude-cli", (o) => new ClaudeCliAdapter(o)],
  ["codex-cli", (o) => new CodexCliAdapter(o)],
]);
const registered = new Map<string, WorkerAdapterFactory>();

const ID_RE = /^(claude-cli|codex-cli|fake|api-[a-z0-9-]+)$/; // WorkerAdapterId pattern (worker.schema.json)

export function isWorkerAdapterId(id: string): id is WorkerAdapterIdLiteral {
  return ID_RE.test(id);
}

/**
 * Registers another adapter: "fake" (W0b, packages/workers-fake) or a future `api-<name>`. The two CLI adapters
 * are built in and cannot be replaced.
 */
export function registerWorkerAdapter(id: WorkerAdapterIdLiteral, factory: WorkerAdapterFactory): void {
  if (!isWorkerAdapterId(id)) throw new Error(`not a C3 adapter id: ${id}`);
  if (BUILT_IN.has(id)) throw new Error(`${id} is built in and cannot be replaced`);
  registered.set(id, factory);
}

/** Ids that createWorkerAdapter can build right now. */
export function workerAdapterIds(): string[] {
  return [...BUILT_IN.keys(), ...registered.keys()];
}

/** Builds the adapter for `id`. `api-*` ids are reserved for API adapters and fail until one is registered. */
export function createWorkerAdapter(id: string, opts: WorkerAdapterOptions): WorkerAdapter {
  if (!isWorkerAdapterId(id)) throw new Error(`unknown worker adapter id: ${id}`);
  const factory = BUILT_IN.get(id) ?? registered.get(id);
  if (!factory) {
    if (id.startsWith("api-")) throw new Error(`worker adapter ${id} is reserved for an API adapter that is not implemented`);
    throw new Error(`worker adapter ${id} is not registered (the fake adapter registers from packages/workers-fake)`);
  }
  const adapter = factory(opts);
  if (adapter.id !== id) throw new Error(`factory for ${id} built an adapter with id ${adapter.id}`);
  return adapter;
}
