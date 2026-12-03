#!/usr/bin/env node
// `node tools/motion/src/cli.ts render --in in.json --out out.json` (WS4b; C9 conventions).
//
// Exit 0 success, 2 check failed, 1 error. Input and output are validated against tools/motion/schemas. Every run
// that ends with exit 0 or 2 writes out.json (C1 canonical) and then a tool-done/1 `.done` marker (tool
// `motion-render`) into the input's out_dir; a stale marker is removed before work starts, so a crashed run never
// looks finished (C5 restart recovery). STUDIO_TOOLS=fixture writes a still PNG without a browser,
// STUDIO_TOOLS=real (default) renders with HyperFrames.
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { ToolError, renderFixture, renderReal } from "./render.ts";
import { schemaErrors } from "./schemas.ts";
import type { MotionDone, MotionRenderIn, MotionSpec } from "./types.ts";

export const TOOL_NAMES = ["render"] as const;

function mode(): "fixture" | "real" {
  const m = process.env.STUDIO_TOOLS ?? "real";
  if (m !== "fixture" && m !== "real") throw new ToolError(`STUDIO_TOOLS must be fixture or real, got ${JSON.stringify(m)}`);
  return m;
}

async function readJson(path: string, what: string): Promise<unknown> {
  if (!existsSync(path)) throw new ToolError(`${what} ${path} does not exist`);
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (e) {
    throw new ToolError(`${what} ${path} is not JSON: ${(e as Error).message}`);
  }
}

export async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { in: { type: "string" }, out: { type: "string" } } });
  const name = positionals[0];
  if (!name || !(TOOL_NAMES as readonly string[]).includes(name) || !values.in || !values.out) {
    process.stderr.write("usage: studio-motion render --in in.json --out out.json\n");
    return 1;
  }
  try {
    const raw = await readJson(values.in, "--in");
    const inErr = schemaErrors("motion-render.in", raw);
    if (inErr) throw new ToolError(`invalid render input: ${inErr}`);
    const inp = raw as MotionRenderIn;
    const doneFile = join(inp.out_dir, ".done");
    await rm(doneFile, { force: true });
    await mkdir(inp.out_dir, { recursive: true });
    const specSha = existsSync(inp.spec) ? sha256Hex(await readFile(inp.spec)) : null;
    if (specSha !== null && specSha !== inp.spec_sha256) throw new ToolError(`spec ${inp.spec} has sha256 ${specSha}, expected ${inp.spec_sha256}`);
    const specRaw = await readJson(inp.spec, "spec");
    const specErr = schemaErrors("motion-spec", specRaw);
    if (specErr) throw new ToolError(`invalid motion-spec/1 ${inp.spec}: ${specErr}`);
    const spec = specRaw as MotionSpec;
    const result = mode() === "fixture" ? await renderFixture(inp, spec) : await renderReal(inp, spec);
    const outErr = schemaErrors("motion-render.out", result.output);
    if (outErr) throw new ToolError(`render produced an invalid output: ${outErr}`);
    const exit: 0 | 2 = result.failures.length > 0 ? 2 : 0;
    await writeFile(values.out, canonicalJson(result.output));
    const done: MotionDone = { schema: "tool-done/1", tool: "motion-render", input_sha256: sha256Hex(await readFile(values.in)), exit_code: exit, outputs: result.files, failures: result.failures };
    await writeFile(doneFile, canonicalJson(done));
    for (const f of result.failures) process.stderr.write(`studio-motion render: check failed: ${f}\n`);
    return exit;
  } catch (e) {
    process.stderr.write(e instanceof ToolError ? `studio-motion ${name}: ${e.message}\n` : `${(e as Error).stack ?? String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) process.exitCode = await main(process.argv.slice(2));
