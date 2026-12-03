// Test helpers shared by the WS4c card tests (metadata, thumbnail, review, wrapup). Test-only: run.ts files never
// import this. Worker responses are WorkerRunResult files in cards/<card>/fixtures, served by the W0b fake adapter
// (which enforces strict-mode output schemas and validates every response against the requested schema).
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import type { CardContext, CardName, CardOutput, CardRunner, Role, RoleInput } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { contractsAjv, createCardContext, FakeWorkerAdapter, validatorFor, WORKERS_FIXTURES, type CardContextOptions, type CardHarness } from "@studio/workers-fake";
import { importSpecifiers } from "@studio/workers-fake/testkit";
import type { JsonSchema } from "./ws4c-kit.ts";

export const CARDS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Absolute path of a WS4c worker response fixture, e.g. fixture("review", "work-review-findings.json"). */
export const fixture = (card: CardName, file: string): string => join(CARDS_DIR, card, "fixtures", file);

/** A fake adapter whose work calls for `card` return the given fixture files in order (the last one repeats). */
export function scriptedAdapter(card: CardName, files: string[]): FakeWorkerAdapter {
  const responses = join(WORKERS_FIXTURES, "responses");
  return new FakeWorkerAdapter({
    script: {
      schema: "fake-worker-script/1",
      description: `WS4c test script for ${card}`,
      defaults: { work: "work-{card}.json", verify: "verify-pass.json" },
      cards: { [card]: { work: files.map((f) => relative(responses, fixture(card, f))) } },
    },
  });
}

export interface Run extends CardHarness {
  out: CardOutput;
  prompts: string[];
}

/** Runs a card once; the default adapter serves cards/<card>/fixtures/work-<card>.json. Prompts are recorded. */
export async function runWith(runner: CardRunner, opts: CardContextOptions, files: string[] = [`work-${opts.card}.json`]): Promise<Run> {
  const h = await createCardContext({ adapter: scriptedAdapter(opts.card, files), ...opts });
  const prompts: string[] = [];
  const call = h.ctx.callWorker;
  h.ctx.callWorker = (req) => {
    prompts.push(req.prompt);
    return call(req);
  };
  const out = await runner.run(h.ctx);
  return { ...h, out, prompts };
}

/** Writes a JSON role file into dataDir and returns it as a CardContext input. */
export async function roleFile(dataDir: string, rel: string, value: unknown): Promise<RoleInput> {
  const text = canonicalJson(value);
  const path = join(dataDir, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return { path, sha256: sha256Hex(text) };
}

/** Every output as CardContext inputs (to feed a downstream card in the same data dir). */
export function asInputs(ctx: CardContext, out: CardOutput): Partial<Record<Role, RoleInput>> {
  return Object.fromEntries(out.outputs.map((o) => [o.role, { path: join(ctx.dataDir, o.path), sha256: o.sha256 }]));
}

export function readOutput<T>(dataDir: string, out: CardOutput, role: Role): T {
  const o = out.outputs.find((x) => x.role === role);
  if (!o) throw new Error(`${out.card} has no output ${role}`);
  return JSON.parse(readFileSync(join(dataDir, o.path), "utf8")) as T;
}

/** card-output/1 valid, every output file canonical and matching its sha256, each role valid against its schema. */
export function expectEnvelope(dataDir: string, out: CardOutput, roleSchemas: Partial<Record<Role, string | JsonSchema>>): void {
  const v = validatorFor("CardOutput");
  expect(v(out), JSON.stringify(v.errors)).toBe(true);
  for (const o of out.outputs) {
    const bytes = readFileSync(join(dataDir, o.path));
    expect(sha256Hex(bytes), o.path).toBe(o.sha256);
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    expect(bytes.toString("utf8"), `${o.path} is canonical`).toBe(canonicalJson(value));
    const schema = roleSchemas[o.role];
    expect(schema, `schema for ${o.role}`).toBeDefined();
    const validate = typeof schema === "string" ? validatorFor(schema) : contractsAjv().compile(schema!);
    expect(validate(value), `${o.role}: ${JSON.stringify(validate.errors)}`).toBe(true);
  }
}

/** Every machine checks file is machine-checks/1. */
export function expectMachineChecksFile(dataDir: string, out: CardOutput): void {
  const v = validatorFor("MachineChecks");
  const file = JSON.parse(readFileSync(join(dataDir, out.checks.machine), "utf8")) as unknown;
  expect(v(file), JSON.stringify(v.errors)).toBe(true);
}

/** AC17: run.ts and its local modules import only @studio/contracts, node builtins and WS4c's own modules. */
export function expectImportsOnlyContracts(files: string[]): void {
  const allowed = (spec: string) => spec === "@studio/contracts" || spec === "@studio/contracts/canonical" || spec.startsWith("node:") || /^(?:\.\/|\.\.\/(?:metadata|thumbnail|review|wrapup)\/)[a-z0-9-]+\.ts$/.test(spec);
  for (const file of files) {
    for (const spec of importSpecifiers(readFileSync(file, "utf8"))) expect(allowed(spec), `${file} imports ${spec}`).toBe(true);
    expect(readFileSync(file, "utf8")).not.toMatch(/ws4c-testkit|workers-fake/);
  }
}

/** Names of the source files to check for a card: its run.ts, schemas.ts and the shared kit. */
export const cardSources = (card: CardName): string[] => [join(CARDS_DIR, card, "run.ts"), join(CARDS_DIR, card, "schemas.ts"), join(CARDS_DIR, "metadata", "ws4c-kit.ts"), join(CARDS_DIR, "metadata", "schemas.ts")];
