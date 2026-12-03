// Validators for contract shapes, compiled from the generated bundle (contracts/gen/bundle.schema.json): REST
// bodies (C7), SSE events (C7), card-output/1 (C1) and verify-verdict/1 (C10).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

const require = createRequire(import.meta.url);
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

interface Bundle {
  $id: string;
  $defs: Record<string, Record<string, unknown>>;
}

export const BUNDLE = JSON.parse(readFileSync(require.resolve("@studio/contracts/bundle.schema.json"), "utf8")) as Bundle;

let ajv: Ajv2020 | null = null;
const cache = new Map<string, ValidateFunction>();

function instance(): Ajv2020 {
  if (ajv) return ajv;
  ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
  ajv.addSchema(BUNDLE);
  return ajv;
}

/** Validator for one bundle type ($defs/<Title>). */
export function validator(title: string): ValidateFunction {
  const hit = cache.get(title);
  if (hit) return hit;
  const v = instance().getSchema(`${BUNDLE.$id}#/$defs/${title}`);
  if (!v) throw new Error(`no type ${title} in the contract bundle`);
  cache.set(title, v);
  return v;
}

export function errorText(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? ""}`.trim()).join("; ");
}

/** Returns null when valid, else a readable error list. */
export function check(title: string, value: unknown): string | null {
  const v = validator(title);
  return v(value) ? null : errorText(v.errors);
}

/**
 * A self-contained JSON Schema for one bundle type: the type itself at the root plus every $defs entry it reaches
 * through local refs. Used as the worker outputSchema (C3 requires local #/$defs refs only).
 */
export function selfContainedSchema(title: string): Record<string, unknown> {
  const needed = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string" && v.startsWith("#/$defs/")) {
        const name = v.slice("#/$defs/".length);
        if (!needed.has(name)) {
          needed.add(name);
          visit(BUNDLE.$defs[name]);
        }
      } else visit(v);
    }
  };
  const root = BUNDLE.$defs[title];
  if (!root) throw new Error(`no type ${title} in the contract bundle`);
  visit(root);
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node === null || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "tsType" || k === "title" || k === "description" || k === "default") continue;
      out[k] = strip(v);
    }
    return out;
  };
  const defs: Record<string, unknown> = {};
  for (const name of [...needed].sort()) defs[name] = strip(BUNDLE.$defs[name]);
  const schema = strip(root) as Record<string, unknown>;
  return Object.keys(defs).length > 0 ? { ...schema, $defs: defs } : schema;
}
