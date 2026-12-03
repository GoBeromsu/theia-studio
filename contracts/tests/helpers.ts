import { globSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

export const contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLE_ID = "https://youtube-agent-studio.local/contracts/schemas/bundle.schema.json";

export function readJson<T = unknown>(rel: string): T {
  return JSON.parse(readFileSync(join(contractsDir, rel), "utf8")) as T;
}

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

/** Ajv with every source schema file and the generated bundle loaded. */
export function makeAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
  for (const rel of globSync("schemas/**/*.schema.json", { cwd: contractsDir })) ajv.addSchema(readJson(rel) as object);
  ajv.addSchema(readJson("gen/bundle.schema.json") as object);
  return ajv;
}

/** Validator for one type name of the bundle ($defs/<Title>). */
export function validatorFor(ajv: Ajv2020, title: string) {
  const v = ajv.getSchema(`${BUNDLE_ID}#/$defs/${title}`);
  if (!v) throw new Error(`no type ${title} in bundle`);
  return v;
}

export interface ExampleCase {
  title: string;
  name: string;
  valid: boolean;
  value: unknown;
}

export function exampleCases(): ExampleCase[] {
  return globSync("examples/*/*.json", { cwd: contractsDir })
    .sort()
    .map((rel) => {
      const name = basename(rel, ".json");
      if (!/^(valid|invalid)(-|$)/.test(name)) throw new Error(`example ${rel} must start with valid or invalid`);
      return { title: basename(dirname(rel)), name, valid: name.startsWith("valid"), value: readJson(rel) };
    });
}
