// C9 transcribe defaults (change 002, IC1 fixes): the one place that pins the transcribe model, its Hugging Face
// revision, the runtime versions and the decode/chunking/snap/flag settings. The values are the `default`s of
// schemas/tools/transcribe.in.schema.json; cards build their transcribe input from this, never from literals.
// Node-only (reads the schema file), so it is a separate entry point: `@studio/contracts/transcribe-defaults`.
import { readFileSync } from "node:fs";
import type { ToolTranscribeIn } from "../gen/ts/index.ts";

type Settings = Pick<ToolTranscribeIn, "versions" | "decode" | "chunking" | "snap" | "flag_thresholds">;

interface ObjectSchema {
  properties: Record<string, { default?: unknown; $ref?: string }>;
  $defs?: Record<string, ObjectSchema>;
}

const schema = JSON.parse(readFileSync(new URL("../schemas/tools/transcribe.in.schema.json", import.meta.url), "utf8")) as ObjectSchema;

function defaultsOf(node: ObjectSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(node.properties)) {
    if (prop.default === undefined) throw new Error(`transcribe.in.schema.json: ${key} has no default`);
    out[key] = prop.default;
  }
  return out;
}

function group(key: keyof Settings): Record<string, unknown> {
  const prop = schema.properties[key]!;
  const node = prop.$ref ? schema.$defs![prop.$ref.slice("#/$defs/".length)]! : (prop as unknown as ObjectSchema);
  return defaultsOf(node);
}

/** Everything of tool.transcribe.in/1 except schema, out_dir, audio and language. */
export const TRANSCRIBE_DEFAULTS: Readonly<Settings> = Object.freeze({
  versions: group("versions"),
  decode: group("decode"),
  chunking: group("chunking"),
  snap: group("snap"),
  flag_thresholds: group("flag_thresholds"),
} as unknown as Settings);
