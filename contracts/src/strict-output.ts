// C3 rule from spike S1: every outputSchema a card hands to a worker must be OpenAI strict-mode compatible,
// because codex sends it as a strict response_format and rejects anything else before doing any work.

/**
 * Contract-owned payload schemas (bundle $defs titles) that a card may pass to a worker as `outputSchema`.
 * Card-specific payloads written by wave 2 (candidates, verdict lists, listings) must pass the same rule;
 * adapters call `strictModeViolations` on every request and fail closed.
 */
export const WORKER_OUTPUT_SCHEMAS = ["EdlBase", "EdlAudio", "EdlCaptions", "EdlOverlays", "VerifyVerdict"] as const;

type Schema = Record<string, unknown>;

const isSchema = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

const SUBSCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SUBSCHEMA_SINGLE = ["items", "not", "if", "then", "else", "contains", "additionalProperties"] as const;
/**
 * Keywords OpenAI's structured-output documentation lists as unsupported in strict mode (only anyOf composes).
 * Taken from the documentation, not exercised by S1; their sub-schemas are still visited.
 */
const UNSUPPORTED_KEYWORDS = ["allOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas", "patternProperties"] as const;

/**
 * Lists every place where `schema` breaks the OpenAI strict-mode rules:
 * the root is an object; no unsupported composition keyword (only anyOf); every object schema sets `additionalProperties: false`, lists every property in
 * `required` (optional values are modelled as nullable instead) and declares its properties (no free-form objects).
 * Local `#/$defs/<name>` refs are followed through `schema.$defs`.
 */
export function strictModeViolations(schema: Schema): string[] {
  const defs = isSchema(schema.$defs) ? schema.$defs : {};
  const out: string[] = [];
  const seen = new Set<string>();
  if (schema.type !== "object") out.push("#: root must be type object");

  const visit = (node: unknown, at: string): void => {
    if (!isSchema(node)) return;
    if (typeof node.$ref === "string") {
      const m = /^#\/\$defs\/(.+)$/.exec(node.$ref);
      if (!m) {
        out.push(`${at}: $ref ${node.$ref} is not a local #/$defs ref`);
        return;
      }
      const name = m[1]!;
      if (seen.has(name)) return;
      seen.add(name);
      if (!(name in defs)) out.push(`${at}: $ref ${node.$ref} not found`);
      else visit(defs[name], `#/$defs/${name}`);
      return;
    }
    for (const k of UNSUPPORTED_KEYWORDS) if (k in node) out.push(`${at}: keyword ${k} is not supported in strict mode`);
    const props = isSchema(node.properties) ? node.properties : undefined;
    const isObject = node.type === "object" || (Array.isArray(node.type) && node.type.includes("object")) || props !== undefined;
    if (isObject) {
      if (node.additionalProperties !== false) out.push(`${at}: additionalProperties must be false`);
      if (!props) out.push(`${at}: object must declare its properties`);
      else {
        const required = new Set(Array.isArray(node.required) ? node.required : []);
        for (const key of Object.keys(props)) if (!required.has(key)) out.push(`${at}: property ${key} must be in required (use nullable instead of optional)`);
        for (const [key, sub] of Object.entries(props)) visit(sub, `${at}/properties/${key}`);
      }
    }
    for (const k of SUBSCHEMA_LISTS) if (Array.isArray(node[k])) (node[k] as unknown[]).forEach((s, i) => visit(s, `${at}/${k}/${i}`));
    for (const k of SUBSCHEMA_SINGLE) if (k !== "additionalProperties" || isSchema(node[k])) visit(node[k], `${at}/${k}`);
  };

  const { $defs: _defs, ...root } = schema;
  visit(root, "#");
  return out;
}
