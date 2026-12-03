import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { createUvMediaTools, withMachineLocks } from "../src/media-tools.ts";

it("dispatches motion-render with the supplied fixture env and reuses only intact outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-motion-"));
  try {
    const spec = join(dir, "spec.json");
    const text = canonicalJson({ schema: "motion-spec/1", template: "callout", headline: "Hello", subline: null, accent: "#E65028", text_color: "#FFFFFF", width: 64, height: 64, fps: 30, duration_ms: 2000 });
    await writeFile(spec, text);
    const tools = withMachineLocks(createUvMediaTools({ repoRoot: resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), env: { ...process.env, STUDIO_TOOLS: "fixture" } }));
    const input = { schema: "tool.motion-render.in/1" as const, out_dir: join(dir, "render"), spec, spec_sha256: sha256Hex(text), output: "overlay" };
    const first = await tools.run("motion-render", input);
    expect(first.exitCode).toBe(0);
    if (first.exitCode === 1) throw new Error(first.error);
    expect(first.output.mode).toBe("fixture");
    expect((await readFile(first.output.asset.path)).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(await tools.run("motion-render", input)).toEqual(first);
    await writeFile(first.output.asset.path, "corrupt");
    expect(await tools.run("motion-render", input)).toEqual(first);
    expect(sha256Hex(await readFile(first.output.asset.path))).toBe(first.output.asset.sha256);
    // The marker records every input file with its sha256.
    const markerPath = join(input.out_dir, ".done");
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as { inputs: { path: string; sha256: string }[] };
    expect(marker.inputs).toEqual([{ path: spec, sha256: sha256Hex(text) }]);
    // Touched, content unchanged: reused, the tool does not run (the marker is not rewritten).
    const markerBytes = await readFile(markerPath, "utf8");
    const markedAt = (await stat(markerPath)).mtimeMs;
    const later = new Date(Math.floor(markedAt / 1000) * 1000 + 5000);
    await utimes(spec, later, later);
    expect(await tools.run("motion-render", input)).toEqual(first);
    expect(await readFile(markerPath, "utf8")).toBe(markerBytes);
    expect((await stat(markerPath)).mtimeMs).toBe(markedAt);
    // Rewritten at the same path with the same mtime: not reused. The tool runs and finds the spec no longer has
    // the sha256 the input names, instead of the earlier output being returned.
    await writeFile(spec, text.replace("Hello", "Bye!!"));
    await utimes(spec, later, later);
    expect((await stat(spec)).mtimeMs).toBe(later.getTime());
    const changed = await tools.run("motion-render", input);
    expect(changed.exitCode).toBe(1);
    if (changed.exitCode !== 1) throw new Error("reused a run whose input file changed");
    expect(changed.error).toMatch(/expected/);
    // Content restored: the tool runs again and writes a complete marker.
    await writeFile(spec, text);
    expect(await tools.run("motion-render", input)).toEqual(first);
    expect(JSON.parse(await readFile(markerPath, "utf8")).inputs).toEqual([{ path: spec, sha256: sha256Hex(text) }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
