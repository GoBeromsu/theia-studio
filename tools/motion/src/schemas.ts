// Validators for the tools/motion schemas (schemas/*.schema.json).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";

export const SCHEMA_DIR = fileURLToPath(new URL("../schemas/", import.meta.url));

export type MotionSchemaName = "motion-spec" | "motion-render.in" | "motion-render.out";

const ajv = new Ajv2020({ strict: true, allErrors: true });
const cache = new Map<MotionSchemaName, ValidateFunction>();

export function motionSchema(name: MotionSchemaName): Record<string, unknown> {
  if (name !== "motion-spec") {
    const bundle = JSON.parse(readFileSync(new URL("../../../contracts/gen/bundle.schema.json", import.meta.url), "utf8"));
    return { $schema: bundle.$schema, $ref: `#/$defs/ToolMotionRender${name.endsWith(".in") ? "In" : "Out"}`, $defs: bundle.$defs };
  }
  return JSON.parse(readFileSync(`${SCHEMA_DIR}${name}.schema.json`, "utf8")) as Record<string, unknown>;
}

export function validator(name: MotionSchemaName): ValidateFunction {
  let v = cache.get(name);
  if (!v) {
    v = ajv.compile(motionSchema(name));
    cache.set(name, v);
  }
  return v;
}

/** Error text for `value` against `name`, or null when valid. */
export function schemaErrors(name: MotionSchemaName, value: unknown): string | null {
  const v = validator(name);
  return v(value) ? null : ajv.errorsText(v.errors);
}
