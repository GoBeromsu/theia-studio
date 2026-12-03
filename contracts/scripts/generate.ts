// Single generate command for the contracts (plan 4.3): JSON Schema sources -> TS types + Pydantic models.
//   pnpm gen          regenerate contracts/gen/{bundle.schema.json,ts/index.ts,py/studio_contracts/models.py}
//   pnpm gen:check    regenerate into a temp dir and fail (exit 1) if the checked-in output differs
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";

const contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(contractsDir, "..");
const schemasDir = join(contractsDir, "schemas");
export const ID_BASE = "https://youtube-agent-studio.local/contracts/schemas/";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };

interface SchemaFile {
  rel: string;
  id: string;
  title: string;
  container: boolean;
  schema: JsonObject;
}

const ROOT_KEYWORDS = ["type", "properties", "oneOf", "anyOf", "allOf", "$ref", "enum", "const", "items"];

export function loadSchemaFiles(): SchemaFile[] {
  const rels = globSync("**/*.schema.json", { cwd: schemasDir }).sort();
  return rels.map((rel) => {
    const schema = JSON.parse(readFileSync(join(schemasDir, rel), "utf8")) as JsonObject;
    const id = ID_BASE + rel;
    if (schema.$id !== id) throw new Error(`${rel}: $id must be ${id}, got ${String(schema.$id)}`);
    if (typeof schema.title !== "string" || !/^[A-Z][A-Za-z0-9]*$/.test(schema.title)) {
      throw new Error(`${rel}: title must be a PascalCase type name`);
    }
    const container = !ROOT_KEYWORDS.some((k) => k in schema);
    return { rel, id, title: schema.title, container, schema };
  });
}

function rewriteRefs(node: Json, baseId: string, files: Map<string, SchemaFile>): Json {
  if (Array.isArray(node)) return node.map((n) => rewriteRefs(n, baseId, files));
  if (node === null || typeof node !== "object") return node;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" && typeof value === "string") {
      const url = new URL(value, baseId);
      const fragment = url.hash;
      url.hash = "";
      const target = files.get(url.href);
      if (!target) throw new Error(`unresolved $ref ${value} in ${baseId}`);
      if (fragment === "" || fragment === "#") {
        if (target.container) throw new Error(`$ref ${value} in ${baseId} points at a container file`);
        out.$ref = `#/$defs/${target.title}`;
      } else {
        const m = /^#\/\$defs\/([A-Za-z0-9]+)$/.exec(fragment);
        if (!m) throw new Error(`unsupported $ref fragment ${value} in ${baseId}`);
        out.$ref = `#/$defs/${m[1]}`;
      }
    } else {
      out[key] = rewriteRefs(value, baseId, files);
    }
  }
  return out;
}

const pascal = (s: string) => s.split(/[^A-Za-z0-9]+/).filter(Boolean).map((p) => p[0]!.toUpperCase() + p.slice(1)).join("");

/**
 * Give every inline object schema a deterministic title (<Parent><Property>, <Parent>Item for array items) so
 * the generators never invent colliding names such as Video vs Video1.
 */
function titleInlineObjects(node: Json, name: string): Json {
  if (Array.isArray(node)) return node.map((n) => titleInlineObjects(n, name));
  if (node === null || typeof node !== "object") return node;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const props: JsonObject = {};
      for (const [prop, sub] of Object.entries(value)) props[prop] = titleInlineObjects(sub, name + pascal(prop));
      out[key] = props;
    } else if (key === "items") {
      out[key] = titleInlineObjects(value, `${name}Item`);
    } else if (key === "anyOf" || key === "oneOf") {
      out[key] = titleInlineObjects(value, name);
    } else {
      out[key] = value;
    }
  }
  if (out.properties && !out.title && !out.$ref) return { title: name, ...out };
  return out;
}

/** Merge every schema file into one self-contained schema whose $defs hold one entry per type. */
export function buildBundle(): JsonObject {
  const list = loadSchemaFiles();
  const files = new Map(list.map((f) => [f.id, f]));
  const defs: JsonObject = {};
  const owner = new Map<string, string>();
  const put = (name: string, value: Json, rel: string) => {
    if (owner.has(name)) throw new Error(`duplicate type name ${name} in ${rel} and ${owner.get(name)}`);
    owner.set(name, rel);
    defs[name] = value;
  };
  for (const f of list) {
    const rewritten = rewriteRefs(f.schema, f.id, files) as JsonObject;
    const { $schema: _s, $id: _i, $defs: localDefs, ...root } = rewritten;
    for (const [name, def] of Object.entries((localDefs ?? {}) as JsonObject)) {
      const d = def as JsonObject;
      put(name, titleInlineObjects({ title: name, ...d }, name), f.rel);
    }
    if (!f.container) put(f.title, titleInlineObjects(root, f.title), f.rel);
  }
  const sorted: JsonObject = {};
  for (const [name, def] of Object.entries(defs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) sorted[name] = def;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `${ID_BASE}bundle.schema.json`,
    title: "StudioContracts",
    description: "GENERATED by `pnpm gen` from contracts/schemas. Do not edit.",
    type: "object",
    additionalProperties: false,
    properties: {},
    $defs: sorted,
  };
}

const BANNER = "/* GENERATED by `pnpm gen` from contracts/schemas/**. Do not edit by hand. */";

/**
 * json-schema-to-typescript turns `{$ref, description}` into a fresh alias (RelPath1, ...). Keep only the
 * $ref for the TS pass; the Python pass and the bundle keep the descriptions.
 */
function stripRefSiblings(node: Json): Json {
  if (Array.isArray(node)) return node.map(stripRefSiblings);
  if (node === null || typeof node !== "object") return node;
  if (typeof node.$ref === "string") return { $ref: node.$ref };
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(node)) out[k] = stripRefSiblings(v);
  return out;
}

async function generateTs(bundle: JsonObject): Promise<string> {
  const ts = await compile(stripRefSiblings(bundle) as never, "StudioContracts", {
    bannerComment: BANNER,
    unreachableDefinitions: true,
    additionalProperties: false,
    strictIndexSignatures: true,
    declareExternallyReferenced: true,
    format: true,
    enableConstEnums: false,
  });
  return ts;
}

function generatePy(bundlePath: string, outFile: string): void {
  execFileSync(
    "uv",
    [
      "run",
      "--frozen",
      "--quiet",
      "datamodel-codegen",
      "--input", bundlePath,
      "--input-file-type", "jsonschema",
      "--output", outFile,
      "--output-model-type", "pydantic_v2.BaseModel",
      "--target-python-version", "3.12",
      "--use-standard-collections",
      "--use-union-operator",
      "--use-schema-description",
      "--use-field-description",
      "--use-title-as-name",
      "--field-constraints",
      "--collapse-root-models",
      "--enum-field-as-literal", "all",
      "--disable-timestamp",
      "--custom-file-header", "# GENERATED by `pnpm gen` from contracts/schemas/**. Do not edit by hand.",
      "--formatters", "ruff-format",
    ],
    { cwd: repoRoot, stdio: ["ignore", "inherit", "inherit"] },
  );
}

async function generate(outDir: string): Promise<Map<string, string>> {
  const bundle = buildBundle();
  const bundleText = JSON.stringify(bundle, null, 2) + "\n";
  const bundlePath = join(outDir, "bundle.schema.json");
  mkdirSync(join(outDir, "ts"), { recursive: true });
  mkdirSync(join(outDir, "py/studio_contracts"), { recursive: true });
  writeFileSync(bundlePath, bundleText);
  writeFileSync(join(outDir, "ts/index.ts"), await generateTs(bundle));
  generatePy(bundlePath, join(outDir, "py/studio_contracts/models.py"));
  writeFileSync(
    join(outDir, "py/studio_contracts/__init__.py"),
    "# GENERATED by `pnpm gen`. Do not edit by hand.\nfrom .models import *  # noqa: F401,F403\n",
  );
  const outputs = new Map<string, string>();
  for (const rel of ["bundle.schema.json", "ts/index.ts", "py/studio_contracts/models.py", "py/studio_contracts/__init__.py"]) {
    outputs.set(rel, readFileSync(join(outDir, rel), "utf8"));
  }
  return outputs;
}

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const genDir = join(contractsDir, "gen");
  if (!check) {
    await generate(genDir);
    console.log(`generated ${relative(repoRoot, genDir)}/{bundle.schema.json,ts/index.ts,py/studio_contracts/models.py}`);
    return;
  }
  const tmp = mkdtempSync(join(tmpdir(), "studio-gen-"));
  try {
    const fresh = await generate(tmp);
    const stale: string[] = [];
    for (const [rel, text] of fresh) {
      const path = join(genDir, rel);
      if (!existsSync(path) || readFileSync(path, "utf8") !== text) stale.push(`contracts/gen/${rel}`);
    }
    if (stale.length > 0) {
      console.error(`gen:check FAILED, run \`pnpm gen\`; stale: ${stale.join(", ")}`);
      process.exit(1);
    }
    console.log(`gen:check OK (${fresh.size} generated files match contracts/schemas)`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
