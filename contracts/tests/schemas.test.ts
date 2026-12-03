import { globSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contractsDir, exampleCases, makeAjv, readJson, validatorFor } from "./helpers.ts";

const ajv = makeAjv();
const bundle = readJson<{ $defs: Record<string, unknown> }>("gen/bundle.schema.json");

describe("schema sources", () => {
  const files = globSync("schemas/**/*.schema.json", { cwd: contractsDir }).sort();

  it("every schema file compiles under Ajv strict mode", () => {
    for (const rel of files) {
      const schema = readJson<{ $id: string }>(rel);
      expect(() => ajv.getSchema(schema.$id), rel).not.toThrow();
    }
  });

  it("covers C1-C13: SSE has 12 event schemas, C9 has in/out per tool", () => {
    const events = files.filter((f) => f.startsWith("schemas/events/"));
    expect(events).toHaveLength(12);
    for (const rel of events) {
      const name = rel.slice("schemas/events/".length, -".schema.json".length);
      const schema = readJson<{ properties: { type: { const: string } }; description: string }>(rel);
      expect(schema.properties.type.const).toBe(name);
      expect(schema.description).toContain(`sse-${name}/1`);
    }
    const toolNames = readJson<{ $defs: { ToolName: { enum: string[] } } }>("schemas/tool-done.schema.json").$defs.ToolName.enum;
    const toolFiles = files.filter((f) => f.startsWith("schemas/tools/")).map((f) => f.slice("schemas/tools/".length));
    expect(toolFiles.sort()).toEqual(toolNames.flatMap((n) => [`${n}.in.schema.json`, `${n}.out.schema.json`]).sort());
  });

  it("keeps C3 provisional only for the parts S1/S7 and change 008 left open", () => {
    const worker = readJson<{ description: string; $defs: Record<string, { description: string }> }>("schemas/worker.schema.json");
    expect(worker.description).toContain("PROVISIONAL");
    expect(worker.description).toContain("change 001");
    const provisional = Object.entries(worker.$defs).filter(([, d]) => d.description.includes("PROVISIONAL")).map(([k]) => k);
    expect(provisional.sort()).toEqual(["WorkerRateLimit"]);
    expect(worker.$defs.WorkerSandbox!.description).toMatch(/Sub-agents \(collaboration\.\*\) run under the same worker profile \(WS2, change 008\)/);
  });
});

describe("schema fixtures (contracts/examples)", () => {
  const cases = exampleCases();

  it("has valid and invalid fixtures", () => {
    expect(cases.filter((c) => c.valid).length).toBeGreaterThanOrEqual(40);
    expect(cases.filter((c) => !c.valid).length).toBeGreaterThanOrEqual(15);
  });

  for (const c of cases) {
    it(`${c.title}/${c.name} ${c.valid ? "validates" : "is rejected"}`, () => {
      expect(Object.keys(bundle.$defs)).toContain(c.title);
      const validate = validatorFor(ajv, c.title);
      const ok = validate(c.value);
      if (c.valid) expect(validate.errors ?? []).toEqual([]);
      expect(ok).toBe(c.valid);
    });
  }
});

describe("manifests validate against their schemas", () => {
  it("cards.json is card-manifest/1", () => {
    const v = validatorFor(ajv, "CardManifest");
    expect(v(readJson("cards.json")), JSON.stringify(v.errors)).toBe(true);
  });
  it("state-machine.json is state-machine/1", () => {
    const v = validatorFor(ajv, "StateMachine");
    expect(v(readJson("state-machine.json")), JSON.stringify(v.errors)).toBe(true);
  });
  it("routes.json is route-list/1 and every schema reference resolves", () => {
    const routes = readJson<{ routes: { request: string | null; response: string }[] }>("routes.json");
    const v = validatorFor(ajv, "RouteList");
    expect(v(routes), JSON.stringify(v.errors)).toBe(true);
    for (const r of routes.routes) {
      for (const ref of [r.request, r.response]) {
        // "file" = a streamed file body (change 010), not a schema.
        if (ref === null || ref === "file") continue;
        const id = `https://youtube-agent-studio.local/contracts/schemas/${ref}`;
        expect(ajv.getSchema(id), ref).toBeDefined();
      }
    }
  });
});
