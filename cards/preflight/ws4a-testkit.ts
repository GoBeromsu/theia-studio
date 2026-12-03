// Test helpers of the six WS4a cards: a scripted work adapter behind ctx.callWorker, STUDIO_TOOLS=fixture media
// tools with per-test overrides, a runner that wires one card over explicit or fixture inputs, the shared card
// suite (envelope, canonical files, role schemas, determinism, worker calls, imports) and a chain that produces
// preflight -> cut -> transcript -> audio outputs in one data dir. Test-only; run.ts files never import it.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cardSpec, strictModeViolations } from "@studio/contracts";
import type { CardContext, CardName, CardOutput, CardRunner, CheckRow, Role, RoleInput, ToolCallResult, ToolIO, ToolName } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { contractsAjv, contentIdentity, createCardContext, fixtureMediaTools, isVerifyRequest, sourceRecordingInput, stageInputs, validatorFor, type CardContextOptions, type FixtureMediaTools } from "@studio/workers-fake";
import { ROLE_SCHEMAS, importSpecifiers, tempDirs } from "@studio/workers-fake/testkit";

export { tempDirs };

const here = dirname(fileURLToPath(import.meta.url));
const cardsDir = resolve(here, "..");

export function roleValidator(role: Role): ((v: unknown) => string | null) | null {
  const contract = ROLE_SCHEMAS[role];
  if (!contract) return null;
  const v = validatorFor(contract);
  return (x) => (v(x) ? null : JSON.stringify(v.errors));
}

// ------------------------------------------------------------------------------------------ worker

export interface WorkerCall {
  card: CardName;
  prompt: string;
  schema: Record<string, unknown>;
  output: unknown;
}

export type Answer = (call: { card: CardName; prompt: string; schema: Record<string, unknown> }) => unknown;

/** Default answers: what a worker that finds nothing to change returns. */
export const QUIET_ANSWERS: Partial<Record<CardName, unknown>> = {
  preflight: { summary: "60 s landscape recording with one clean voice track; nothing blocks editing.", issues: [] },
  cut: { summary: "Remove the detected pauses and fillers; keep every sentence.", decisions: [], extra_removals: [] },
  transcript: { summary: "Cues checked; nothing to correct.", corrections: [] },
};

/**
 * The work adapter behind ctx.callWorker in these tests. Like the real adapters it rejects schemas that are not
 * OpenAI strict-mode compatible and answers that do not match the schema (checked with Ajv, independently of the
 * card's own check). It never answers a verification request: cards only make work calls (AC5).
 */
export class ScriptedWorker {
  readonly calls: WorkerCall[] = [];
  private readonly answer: Answer;

  constructor(answer?: Answer) {
    this.answer = answer ?? (({ card }) => QUIET_ANSWERS[card]);
  }

  bind(ctx: CardContext): void {
    ctx.callWorker = async (req) => {
      const violations = strictModeViolations(req.outputSchema);
      if (violations.length > 0) throw new Error(`scripted worker: schema is not strict-mode compatible: ${violations.join("; ")}`);
      if (isVerifyRequest(req.outputSchema)) throw new Error("scripted worker: a card asked for a verification; verification belongs to the engine's verify adapter");
      const output = structuredClone(this.answer({ card: ctx.card, prompt: req.prompt, schema: req.outputSchema }));
      const validate = contractsAjv().compile(req.outputSchema);
      if (!validate(output)) throw new Error(`scripted worker: answer does not match ${String(req.outputSchema.title)}: ${JSON.stringify(validate.errors)}`);
      this.calls.push({ card: ctx.card, prompt: req.prompt, schema: req.outputSchema, output });
      return { output: output as never, usage: { calls: 1, inputTokens: req.prompt.length, outputTokens: JSON.stringify(output).length, cachedInputTokens: 0, model: "scripted" } };
    };
  }
}

// ------------------------------------------------------------------------------------------ tools

export type ToolOverride<N extends ToolName> = (input: ToolIO[N]["in"], fixture: () => Promise<ToolCallResult<ToolIO[N]["out"]>>) => Promise<ToolCallResult<ToolIO[N]["out"]>>;
export type ToolOverrides = { [N in ToolName]?: ToolOverride<N> };

/** STUDIO_TOOLS=fixture tools (C9) with some tools answered by the test. */
export function tools(overrides: ToolOverrides = {}): FixtureMediaTools {
  const fixture = fixtureMediaTools();
  return {
    calls: fixture.calls,
    async run<N extends ToolName>(name: N, input: ToolIO[N]["in"], opts?: { signal?: AbortSignal }): Promise<ToolCallResult<ToolIO[N]["out"]>> {
      const override = overrides[name] as ToolOverride<N> | undefined;
      const base = () => fixture.run(name, input, opts);
      return override ? override(input, base) : base();
    },
  };
}

/** loudness-measure answered by `pick(file)`: a measurement, "fail" (exit 1), or undefined for the fixture value. */
export function loudnessTools(pick: (file: string) => { integrated_lufs: number; true_peak_dbtp: number } | "fail" | undefined, more: ToolOverrides = {}): FixtureMediaTools {
  return tools({
    ...more,
    "loudness-measure": async (input, fixture) => {
      const m = pick(input.audio);
      if (m === "fail") return { exitCode: 1, error: `cannot measure ${input.audio}` };
      const res = await fixture();
      return m && res.exitCode !== 1 ? { exitCode: 0, output: { ...res.output, ...m } } : res;
    },
  });
}

// ------------------------------------------------------------------------------------------ running cards

export interface RunOptions extends Partial<Omit<CardContextOptions, "card" | "adapter">> {
  dataDir: string;
  answer?: Answer;
}

export interface CardRunResult {
  ctx: CardContext;
  out: CardOutput;
  worker: ScriptedWorker;
}

export async function runCard(card: CardName, runner: CardRunner, opts: RunOptions): Promise<CardRunResult> {
  const { answer, ...rest } = opts;
  const h = await createCardContext({ tools: tools(), ...rest, card });
  const worker = new ScriptedWorker(answer);
  worker.bind(h.ctx);
  const out = await runner.run(h.ctx);
  return { ctx: h.ctx, out, worker };
}

/** Failed rows that block a pass (blocker or major), as ids. */
export const failing = (rows: CheckRow[]) => rows.filter((r) => !r.pass && r.severity !== "minor").map((r) => r.id);

export function roleInput(ctx: CardContext, out: CardOutput, role: Role): RoleInput {
  const o = out.outputs.find((x) => x.role === role);
  if (!o) throw new Error(`${out.card} has no output ${role}`);
  return { path: join(ctx.dataDir, o.path), sha256: o.sha256 };
}

export function readRole<T>(ctx: CardContext, out: CardOutput, role: Role): T {
  return JSON.parse(readFileSync(roleInput(ctx, out, role).path, "utf8")) as T;
}

/** The inputs a card gets: produced roles from `have`, fixture roles staged for the rest (C11 inputs.roles). */
export function inputsFor(card: CardName, dataDir: string, have: Partial<Record<Role, RoleInput>> = {}): Partial<Record<Role, RoleInput>> {
  const roles = cardSpec(card).inputs.roles;
  const missing = roles.filter((r) => !have[r] && r !== "source.recording");
  const staged = missing.length > 0 ? stageInputs(missing, dataDir) : {};
  const out: Partial<Record<Role, RoleInput>> = {};
  for (const r of roles) out[r] = have[r] ?? (r === "source.recording" ? sourceRecordingInput(dataDir) : staged[r]);
  return out;
}

/** preflight -> cut -> transcript -> audio in one data dir; returns every role they produced. */
export async function produceUpToAudio(dataDir: string, runners: Record<"preflight" | "cut" | "transcript" | "audio", CardRunner>, extra: Partial<RunOptions> = {}): Promise<Partial<Record<Role, RoleInput>>> {
  const have: Partial<Record<Role, RoleInput>> = {};
  for (const card of ["preflight", "cut", "transcript", "audio"] as const) {
    const r = await runCard(card, runners[card], { ...extra, dataDir, inputs: inputsFor(card, dataDir, have) });
    for (const o of r.out.outputs) have[o.role] = roleInput(r.ctx, r.out, o.role);
  }
  return have;
}

// ------------------------------------------------------------------------------------------ shared suite

/** AC17: a card imports only @studio/contracts, node builtins and WS4a files that follow the same rule. */
export function assertImportsOnlyContracts(runFile: string): void {
  const allowed = new Set(["@studio/contracts", "@studio/contracts/canonical", "@studio/contracts/transcribe-defaults"]);
  const ws4a = ["preflight", "cut", "transcript", "audio", "assemble", "render"].map((c) => join(cardsDir, c));
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
      if (allowed.has(spec) || spec.startsWith("node:")) continue;
      const target = resolve(dirname(file), spec);
      expect(spec.startsWith(".") && ws4a.some((d) => target.startsWith(`${d}/`)) && !target.endsWith("ws4a-testkit.ts"), `${file} imports ${spec}`).toBe(true);
      visit(target);
    }
  };
  visit(runFile);
}

export interface SuiteOptions {
  /** Inputs for every run of the suite (default: inputsFor with fixture roles). */
  inputs?: (dataDir: string) => Promise<Partial<Record<Role, RoleInput>>> | Partial<Record<Role, RoleInput>>;
}

/** Envelope, files, role schemas, passing machine checks, determinism, worker calls and imports of one card. */
export function cardSuite(card: CardName, runner: CardRunner, testFileUrl: string, suite: SuiteOptions = {}): void {
  const spec = cardSpec(card);
  const tmp = tempDirs();
  const run = async (attempt = 1) => {
    const dataDir = tmp();
    const inputs = suite.inputs ? await suite.inputs(dataDir) : inputsFor(card, dataDir);
    return runCard(card, runner, { dataDir, inputs, attempt });
  };

  describe(`${card} (WS4a)`, () => {
    it("returns card-output/1 with the C11 roles, canonical files valid against their role schemas, and passing machine checks", async () => {
      const { ctx, out } = await run();
      const v = validatorFor("CardOutput");
      expect(v(out), JSON.stringify(v.errors)).toBe(true);
      expect(out.outputs.map((o) => o.role)).toEqual(spec.outputs.map((o) => o.role));
      expect(out.checks.verdict === null).toBe(!spec.verification.llm);
      for (const o of out.outputs) {
        const bytes = readFileSync(join(ctx.dataDir, o.path));
        expect(sha256Hex(bytes), o.path).toBe(o.sha256);
        if (!o.path.endsWith(".json")) continue;
        const value = JSON.parse(bytes.toString("utf8")) as unknown;
        expect(bytes.toString("utf8"), `${o.path} is canonical`).toBe(canonicalJson(value));
        expect(JSON.stringify(value)).not.toMatch(/stub-1|W0b stub/);
        const validate = roleValidator(o.role);
        expect(validate, `${o.role} has a schema`).not.toBeNull();
        expect(validate!(value), o.role).toBeNull();
      }
      const rows = await runner.machineChecks(ctx, out);
      expect(failing(rows), JSON.stringify(rows.filter((r) => !r.pass))).toEqual([]);
      const vm = validatorFor("MachineChecks");
      expect(vm(JSON.parse(readFileSync(join(ctx.dataDir, out.checks.machine), "utf8"))), JSON.stringify(vm.errors)).toBe(true);
    });

    it("is deterministic across data directories, modulo absolute FileRef locations", async () => {
      const fingerprint = (r: CardRunResult) => r.out.outputs.map((o) => (o.role === "edl.resolved" ? canonicalJson(contentIdentity(JSON.parse(readFileSync(join(r.ctx.dataDir, o.path), "utf8")))) : `${o.role} ${o.path} ${o.sha256}`));
      const a = await run(1);
      const b = await run(2);
      expect(fingerprint(b)).toEqual(fingerprint(a));
      expect(b.out.attempt).toBe(2);
    });

    it(`makes C11 work_calls (${spec.work_calls}) work calls through ctx.callWorker only, never a verification (AC5)`, async () => {
      const { out, worker } = await run();
      expect(worker.calls).toHaveLength(spec.work_calls);
      expect(out.usage.calls).toBe(spec.work_calls);
      for (const c of worker.calls) {
        expect(c.prompt.startsWith(`card: ${card}\n`)).toBe(true);
        expect(isVerifyRequest(c.schema)).toBe(false);
      }
    });

    it("imports only @studio/contracts, node builtins and WS4a card files (AC17)", () => {
      assertImportsOnlyContracts(fileURLToPath(new URL("./run.ts", testFileUrl)));
    });
  });
}
