// Fake WorkerAdapters (C3) for the engine test kit: a work adapter ("fake") and a separate verify adapter, so the
// engine's "verify adapter differs from the work adapter" rule holds. Swapping these for claude-cli / codex-cli is a
// settings change only (AC17).
import { missingDenyRead, strictModeViolations, type VerifyVerdict, type WorkerAdapter, type WorkerRunRequest, type WorkerRunResult } from "@studio/contracts";
import { isAbsolute, relative } from "node:path";
import { cardFromCwd, consume, type FakeScript } from "./script.ts";

export const FAKE_WORK_ADAPTER = "fake";
export const FAKE_VERIFY_ADAPTER = "api-fake-verifier";

export interface WorkerCall {
  adapter: string;
  card: string;
  req: WorkerRunRequest;
}

const capabilities = { structuredOutput: true, images: false, sandbox: true, webSearch: false };

function guard(req: WorkerRunRequest, dataRoot: string): void {
  const violations = strictModeViolations(req.outputSchema);
  if (violations.length) throw new Error(`outputSchema is not strict-mode compatible: ${violations.join("; ")}`);
  const missing = missingDenyRead(req.sandbox, dataRoot);
  if (missing.length) throw new Error(`sandbox misses denyRead ${missing.join(", ")}`);
  if (req.sandbox.network !== "none") throw new Error("network must be none");
  // The real adapters (@studio/workers checkRequest) refuse a read root that overlaps the write root.
  const within = (p: string, root: string) => {
    const r = relative(root, p);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  for (const r of req.sandbox.readRoots) {
    if (within(r, req.sandbox.writeRoot) || within(req.sandbox.writeRoot, r)) throw new Error(`readRoot ${r} overlaps writeRoot ${req.sandbox.writeRoot}`);
  }
}

export function fakeWorkers(script: FakeScript, dataRoot: string, calls: WorkerCall[]): (id: string) => WorkerAdapter | undefined {
  const work: WorkerAdapter = {
    id: FAKE_WORK_ADAPTER,
    capabilities,
    async run(req): Promise<WorkerRunResult> {
      guard(req, dataRoot);
      const card = cardFromCwd(req.cwd);
      calls.push({ adapter: FAKE_WORK_ADAPTER, card, req });
      const usage = { calls: 1, inputTokens: 100, outputTokens: 20, model: "fake" };
      if (consume(script.workerTimeouts, card)) throw Object.assign(new Error("worker wrote nothing for 300000 ms (stalled); process group killed"), { code: "timeout" });
      const rl = script.rateLimits[card];
      if (rl && rl.count > 0) {
        rl.count -= 1;
        return { output: {}, usage, rateLimit: { status: "rejected", resetsAt: (Date.now() + rl.resetsInMs) / 1000, window: "five_hour", usedPercent: 100 } };
      }
      return { output: { ok: true }, usage };
    },
  };
  const verify: WorkerAdapter = {
    id: FAKE_VERIFY_ADAPTER,
    capabilities,
    async run(req): Promise<WorkerRunResult> {
      guard(req, dataRoot);
      const card = cardFromCwd(req.cwd);
      calls.push({ adapter: FAKE_VERIFY_ADAPTER, card, req });
      const usage = { calls: 1, inputTokens: 80, outputTokens: 30, model: "fake-verifier" };
      const fail = consume(script.verifyFailures, card);
      const mismatch = !fail && consume(script.verdictMismatches, card);
      const verdict: VerifyVerdict = {
        schema: "verify-verdict/1",
        verdict: fail ? "fail" : "pass",
        rows: [
          { id: "fake.quality", pass: !(fail || mismatch), severity: "major", detail: fail || mismatch ? `${card} misses the finish standard` : "ok", evidence: null },
        ],
        fix_list: fail ? [`fix ${card}`] : [],
        hard_blockers: [],
        verifier: { adapter: FAKE_VERIFY_ADAPTER, model: "fake-verifier" },
      };
      return { output: verdict, usage };
    },
  };
  return (id) => (id === FAKE_WORK_ADAPTER ? work : id === FAKE_VERIFY_ADAPTER ? verify : undefined);
}
