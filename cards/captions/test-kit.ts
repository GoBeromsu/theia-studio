// Test helpers shared by the WS4b card tests (captions, motion, shorts). Not imported by any run.ts.
// ScriptedWorker is a C3 fake adapter that answers each card's work call with a card-specific payload (the W0b
// fixture responses only carry the stub shape {summary, items}). It fails closed like the real adapters: the
// outputSchema must pass strictModeViolations, the sandbox has no network, and the answer must match the schema.
import { readFileSync } from "node:fs";
import { cardSpec, strictModeViolations } from "@studio/contracts";
import type { CardName, Role, RoleInput, WorkerRunRequest, WorkerRunResult } from "@studio/contracts";
import { FakeWorkerAdapter, isVerifyRequest, stageInputs } from "@studio/workers-fake";
import { schemaErrors } from "./kit.ts";

export type Answer = (prompt: string, index: number) => unknown;

export class ScriptedWorker extends FakeWorkerAdapter {
  readonly prompts: string[] = [];
  private readonly answers: Partial<Record<CardName, Answer>>;
  private readonly count = new Map<CardName, number>();

  constructor(answers: Partial<Record<CardName, Answer>>, id: "fake" | `api-${string}` = "fake") {
    super({ id });
    this.answers = answers;
  }

  override async run(req: WorkerRunRequest & { signal: AbortSignal }): Promise<WorkerRunResult> {
    const violations = strictModeViolations(req.outputSchema);
    if (violations.length > 0) throw new Error(`scripted worker: outputSchema is not strict-mode compatible: ${violations.join("; ")}`);
    if (req.sandbox.network !== "none") throw new Error("scripted worker: sandbox.network must be none");
    const card = /^card:\s*([a-z]+)\s*$/m.exec(req.prompt)?.[1] as CardName | undefined;
    if (!card) throw new Error("scripted worker: prompt has no `card: <name>` line");
    const kind = isVerifyRequest(req.outputSchema) ? "verify" : "work";
    const index = this.count.get(card) ?? 0;
    this.count.set(card, index + 1);
    const answer = this.answers[card];
    if (!answer) throw new Error(`scripted worker: no answer for ${card}`);
    const output = answer(req.prompt, index);
    const err = schemaErrors(req.outputSchema, output);
    if (err) throw new Error(`scripted worker answer for ${card} does not match the outputSchema: ${err}`);
    this.prompts.push(req.prompt);
    this.calls.push({ card, kind, index, response: "scripted", rateLimited: false });
    return { output: structuredClone(output) as WorkerRunResult["output"], usage: { calls: 1, inputTokens: 1000, outputTokens: 200, model: "scripted" } };
  }
}

/** The card's C11 input roles staged from the W0b role fixtures, plus `extra` roles (e.g. source.recording). */
export function stage(card: CardName, dataDir: string, extra: Role[] = []): Partial<Record<Role, RoleInput>> {
  return stageInputs([...cardSpec(card).inputs.roles, ...extra], dataDir);
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
