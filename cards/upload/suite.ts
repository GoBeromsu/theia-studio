// Test helpers shared by the WS5b card tests (upload, listing, publish): a CardContext over the W0b fake YouTube
// replayer and fake PublishingPort with the fixture media tools, the common card-output/1 checks and the import rule.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import { cardSpec } from "@studio/contracts";
import type { CardOutput, CardRunner } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { createCardContext, fixtureMediaTools, validatorFor, type CardContextOptions, type CardHarness } from "@studio/workers-fake";
import { importSpecifiers, ROLE_SCHEMAS } from "@studio/workers-fake/testkit";

export function tempDirs(): () => string {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  return () => {
    const d = mkdtempSync(join(tmpdir(), "ws5b-card-"));
    dirs.push(d);
    return d;
  };
}

export async function context(opts: CardContextOptions): Promise<CardHarness> {
  return createCardContext({ tools: fixtureMediaTools(), ...opts });
}

/** card-output/1 valid, exactly the C11 roles, canonical role files matching their sha256 and schema. */
export function expectEnvelope(dataDir: string, out: CardOutput): void {
  const spec = cardSpec(out.card);
  const validate = validatorFor("CardOutput");
  expect(validate(out), JSON.stringify(validate.errors)).toBe(true);
  expect(out.status).toBe("passed");
  expect(out.outputs.map((o) => o.role)).toEqual(spec.outputs.map((o) => o.role));
  expect(out.usage.calls).toBe(0);
  for (const o of out.outputs) {
    const bytes = readFileSync(join(dataDir, o.path));
    expect(sha256Hex(bytes), o.path).toBe(o.sha256);
    const text = bytes.toString("utf8");
    expect(text, `${o.path} is canonical`).toBe(canonicalJson(JSON.parse(text)));
    const schema = ROLE_SCHEMAS[o.role];
    if (schema) {
      const v = validatorFor(schema);
      expect(v(JSON.parse(text)), `${o.role}: ${JSON.stringify(v.errors)}`).toBe(true);
    }
  }
}

/** Runs machineChecks and asserts the machine-checks/1 file is valid; returns the rows. */
export async function checks(runner: CardRunner, h: CardHarness, out: CardOutput) {
  const rows = await runner.machineChecks(h.ctx, out);
  const v = validatorFor("MachineChecks");
  expect(v(JSON.parse(readFileSync(join(h.ctx.dataDir, out.checks.machine), "utf8"))), JSON.stringify(v.errors)).toBe(true);
  return rows;
}

export const failing = (rows: { id: string; pass: boolean; severity: string }[], includeMinor = false) =>
  rows.filter((r) => !r.pass && (includeMinor || r.severity !== "minor")).map((r) => r.id);

/**
 * AC17 / C8: a card imports only @studio/contracts, type-only @studio/youtube shapes, node builtins and the WS5b
 * card files (../upload/kit.ts, its own studio-port.ts); never packages/publishing, a YouTube client or playwright.
 */
export function expectCardImports(testFileUrl: string): void {
  const runFile = resolve(dirname(fileURLToPath(testFileUrl)), "run.ts");
  const local = new Set(["./kit.ts", "../upload/kit.ts", "./studio-port.ts"]);
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const spec of importSpecifiers(source)) {
      if (spec.startsWith("node:") || spec === "@studio/contracts" || spec === "@studio/contracts/canonical") continue;
      if (spec === "@studio/youtube") {
        expect(new RegExp(`import type [^;]*from "@studio/youtube"`).test(source), `${file} imports @studio/youtube for types only`).toBe(true);
        continue;
      }
      expect(local.has(spec), `${file} imports ${spec}`).toBe(true);
      visit(resolve(dirname(file), spec));
    }
  };
  visit(runFile);
}
