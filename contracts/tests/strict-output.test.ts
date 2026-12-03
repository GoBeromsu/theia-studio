import { describe, expect, it } from "vitest";
import type { VerifyVerdict } from "../gen/ts/index.ts";
import { strictModeViolations, WORKER_OUTPUT_SCHEMAS } from "../src/strict-output.ts";
import { verdictForRows, verdictMatchesRows } from "../src/verdict.ts";
import { exampleCases, readJson } from "./helpers.ts";

const bundle = readJson<{ $defs: Record<string, Record<string, unknown>> }>("gen/bundle.schema.json");

/** Self-contained schema for one bundle type, as an adapter would hand it to the CLI. */
const workerSchema = (title: string) => ({ ...bundle.$defs[title], $defs: bundle.$defs });

describe("card output schemas are OpenAI strict-mode compatible (C3, S1)", () => {
  for (const title of WORKER_OUTPUT_SCHEMAS) {
    it(title, () => expect(strictModeViolations(workerSchema(title))).toEqual([]));
  }
});

describe("strictModeViolations", () => {
  const ok = { type: "object", additionalProperties: false, required: ["a", "b"], properties: { a: { type: "string" }, b: { type: ["integer", "null"] } } };
  it("accepts a strict schema with a nullable field", () => expect(strictModeViolations(ok)).toEqual([]));
  it("rejects an optional property", () =>
    expect(strictModeViolations({ ...ok, required: ["a"] })).toEqual(["#: property b must be in required (use nullable instead of optional)"]));
  it("rejects a missing additionalProperties: false", () => {
    const { additionalProperties: _a, ...loose } = ok;
    expect(strictModeViolations(loose)).toEqual(["#: additionalProperties must be false"]);
  });
  it("rejects a free-form object and a non-object root", () => {
    expect(strictModeViolations({ ...ok, properties: { ...ok.properties, b: { type: "object" } } })).toEqual([
      "#/properties/b: additionalProperties must be false",
      "#/properties/b: object must declare its properties",
    ]);
    expect(strictModeViolations({ type: "array", items: { type: "string" } })).toEqual(["#: root must be type object"]);
  });
  it("rejects if/then/else, allOf and not", () => {
    const v = strictModeViolations({ ...ok, if: { required: ["a"] }, then: {}, else: {}, properties: { ...ok.properties, b: { allOf: [{ type: "string" }], not: { const: "x" } } } });
    expect(v).toEqual([
      "#: keyword if is not supported in strict mode",
      "#: keyword then is not supported in strict mode",
      "#: keyword else is not supported in strict mode",
      "#/properties/b: keyword allOf is not supported in strict mode",
      "#/properties/b: keyword not is not supported in strict mode",
    ]);
  });
  it("follows $defs refs, including inside anyOf and items", () => {
    const s = {
      type: "object", additionalProperties: false, required: ["x"],
      properties: { x: { type: "array", items: { anyOf: [{ $ref: "#/$defs/Inner" }, { type: "null" }] } } },
      $defs: { Inner: { type: "object", additionalProperties: false, required: [], properties: { y: { type: "string" } } } },
    };
    expect(strictModeViolations(s)).toEqual(["#/$defs/Inner: property y must be in required (use nullable instead of optional)"]);
  });
});

describe("C10 verdict rule (moved out of the schema by change 001)", () => {
  const row = (pass: boolean, severity: "blocker" | "major" | "minor") => ({ id: "cap.timing", pass, severity, detail: "d", evidence: null });
  it("fails on a failed blocker or major row, passes otherwise", () => {
    expect(verdictForRows([])).toBe("pass");
    expect(verdictForRows([row(false, "minor"), row(true, "blocker")])).toBe("pass");
    expect(verdictForRows([row(false, "major")])).toBe("fail");
    expect(verdictForRows([row(true, "minor"), row(false, "blocker")])).toBe("fail");
  });
  it("agrees with every VerifyVerdict example; the two mismatch examples are schema-valid but rejected by the rule", () => {
    const cases = exampleCases().filter((c) => c.title === "VerifyVerdict");
    expect(cases.map((c) => c.name).filter((n) => n.includes("mismatch")).sort()).toEqual(["valid-mismatch-fail-without-blocking-row", "valid-mismatch-pass-with-major"]);
    for (const c of cases) expect(verdictMatchesRows(c.value as VerifyVerdict), c.name).toBe(!c.name.includes("mismatch"));
  });
});
