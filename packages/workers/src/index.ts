// @studio/workers: the real C3 worker adapters (claude-cli, codex-cli) and the adapter registry (WS2).
import type { WorkerAdapter } from "@studio/contracts";
import { ClaudeCliAdapter } from "./claude-cli.ts";
import { CodexCliAdapter } from "./codex-cli.ts";
/** Both CLI adapters; `models` picks the model each CLI runs (default: the CLI's own default). */
export function createWorkerAdapters(opts: { dataRoot: string; models?: { claude?: string; codex?: string } }): WorkerAdapter[] {
  const { dataRoot, models } = opts;
  return [
    new ClaudeCliAdapter({ dataRoot, ...(models?.claude ? { model: models.claude } : {}) }),
    new CodexCliAdapter({ dataRoot, ...(models?.codex ? { model: models.codex } : {}) }),
  ];
}
export { ClaudeCliAdapter, type ClaudeCliOptions } from "./claude-cli.ts";
export { CodexCliAdapter, type CodexCliOptions, type CodexProbeRun } from "./codex-cli.ts";
export { createWorkerAdapter, isWorkerAdapterId, registerWorkerAdapter, workerAdapterIds } from "./registry.ts";
export type { WorkerAdapterFactory, WorkerAdapterOptions } from "./registry.ts";
export { WorkerError, type WorkerErrorCode } from "./errors.ts";
export { externalData, frameWorkerPrompt } from "./request.ts";
export { readRollout, type CodexRollout } from "./codex-rollout.ts";
export { WORKER_IDLE_TIMEOUT_MS, runCli, type CliResult, type CliRunner, type CliSpec } from "./process.ts";
