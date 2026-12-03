// Ajv over the contract schemas (contracts/schemas/**, contracts/gen/bundle.schema.json), for validating fixture
// tool I/O, fake worker responses and card outputs against the C1-C13 types.
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import { repoRoot } from "./fixtures.ts";

export const SCHEMA_BASE = "https://youtube-agent-studio.local/contracts/schemas/";
const BUNDLE_ID = `${SCHEMA_BASE}bundle.schema.json`;
const contractsDir = join(repoRoot, "contracts");
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

let shared: Ajv2020 | undefined;

export function contractsAjv(): Ajv2020 {
  if (shared) return shared;
  const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
  for (const rel of globSync("schemas/**/*.schema.json", { cwd: contractsDir })) ajv.addSchema(JSON.parse(readFileSync(join(contractsDir, rel), "utf8")) as object);
  ajv.addSchema(JSON.parse(readFileSync(join(contractsDir, "gen", "bundle.schema.json"), "utf8")) as object);
  shared = ajv;
  return ajv;
}

/** Validator for one bundle type ($defs/<Title>), e.g. CardOutput, EdlBase, ToolProbeIn. */
export function validatorFor(title: string): ValidateFunction {
  const v = contractsAjv().getSchema(`${BUNDLE_ID}#/$defs/${title}`);
  if (!v) throw new Error(`no contract type ${title}`);
  return v;
}

/** Validator for a schema reference relative to contracts/schemas, as routes.json writes it (e.g. api/engine.schema.json#/$defs/Video). */
export function validatorForRef(ref: string): ValidateFunction {
  const v = contractsAjv().getSchema(`${SCHEMA_BASE}${ref}`);
  if (!v) throw new Error(`no contract schema ${ref}`);
  return v;
}

/** Throws with Ajv's errors when `value` is not a valid `title`. */
export function assertValid(title: string, value: unknown, what: string = title): void {
  const v = validatorFor(title);
  if (!v(value)) throw new Error(`${what} is not a valid ${title}: ${JSON.stringify(v.errors)}`);
}
