// @studio/workers-fake (W0b): the C3 "fake" WorkerAdapter, STUDIO_TOOLS=fixture media tools, a fake
// PublishingPort and the stub card harness. The vitest suite for stub cards is `@studio/workers-fake/testkit`.
import type { WorkerAdapter } from "@studio/contracts";
import { FakeWorkerAdapter } from "./adapter.ts";
/** The fake adapter for work ("fake") and a second instance for verify ("api-fake-verifier"): AC17 swaps the CLI
 * adapters for these through settings.work_adapter / settings.verify_adapter only. */
export const FAKE_VERIFY_ADAPTER_ID = "api-fake-verifier";

export function createWorkerAdapters(opts: { dataRoot: string }): WorkerAdapter[] {
  return [new FakeWorkerAdapter({ dataRoot: opts.dataRoot }), new FakeWorkerAdapter({ id: FAKE_VERIFY_ADAPTER_ID, dataRoot: opts.dataRoot })];
}
export * from "./adapter.ts";
export * from "./fixtures.ts";
export * from "./harness.ts";
export * from "./publishing.ts";
export * from "./schemas.ts";
export * from "./tools.ts";
