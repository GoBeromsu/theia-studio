import { mandatoryDenyRead } from "@studio/contracts";
import type { WorkerRunRequest } from "@studio/contracts";
import type { CliResult, CliRunner, CliSpec } from "../src/process.ts";

/** A denyRead list a test builds on purpose (often too short: the adapter must reject it at run time). */
export type DenyRead = WorkerRunRequest["sandbox"]["denyRead"];

export const DATA_ROOT = "/data/studio";
export const WORK = "/work/order-1/cut";

export const SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: { verdict: { type: "string", enum: ["pass", "fail"] }, items: { type: "array", items: { type: "string" } } },
  required: ["verdict", "items"],
};

export function request(over: Partial<WorkerRunRequest> = {}, signal: AbortSignal = new AbortController().signal): WorkerRunRequest & { signal: AbortSignal } {
  return {
    prompt: "Check the cut.",
    briefPath: `${WORK}/video-brief.md`,
    cwd: WORK,
    outputSchema: SCHEMA,
    sandbox: { network: "none", shell: false, writeRoot: WORK, readRoots: [], denyRead: mandatoryDenyRead(DATA_ROOT) },
    timeoutMs: 60_000,
    ...over,
    signal,
  };
}

export interface FakeReply {
  lines: string[];
  exitCode?: number;
  stderr?: string;
  /** Runs before the lines are fed (e.g. write the codex -o file or rollout). */
  before?: (spec: CliSpec) => void;
}

/** A runner that records every spec and replays canned stdout lines, like runCli does (a throwing line rejects). */
export function fakeRunner(replies: FakeReply[] | ((spec: CliSpec, i: number) => FakeReply)): CliRunner & { specs: CliSpec[] } {
  const specs: CliSpec[] = [];
  const runner = (async (spec: CliSpec): Promise<CliResult> => {
    const i = specs.length;
    specs.push(spec);
    const reply = typeof replies === "function" ? replies(spec, i) : replies[i];
    if (!reply) throw new Error(`fake runner: no reply for call ${i}`);
    reply.before?.(spec);
    for (const line of reply.lines) spec.onStdoutLine?.(line);
    return { exitCode: reply.exitCode ?? 0, exitSignal: null, stderrTail: reply.stderr ?? "" };
  }) as CliRunner & { specs: CliSpec[] };
  runner.specs = specs;
  return runner;
}

export const jsonl = (...events: unknown[]) => events.map((e) => JSON.stringify(e));
