import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { runMotionRender, schemaErrors, type MotionDone, type MotionRenderIn, type MotionSpec } from "../src/index.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "motion-tool-"));
  dirs.push(d);
  return d;
};

const SPEC: MotionSpec = {
  schema: "motion-spec/1",
  template: "lower_third",
  headline: "Captions follow the edit",
  subline: "nothing drifts out of sync",
  accent: "#E65028",
  text_color: "#FFFFFF",
  width: 480,
  height: 96,
  fps: 30,
  duration_ms: 1500,
};

function job(dir: string, spec: unknown = SPEC, output = "seg1"): MotionRenderIn {
  const specPath = join(dir, "spec.json");
  writeFileSync(specPath, canonicalJson(spec));
  return { schema: "tool.motion-render.in/1", out_dir: join(dir, "out"), spec: specPath, spec_sha256: sha256Hex(canonicalJson(spec)), output };
}

const FIXTURE = { ...process.env, STUDIO_TOOLS: "fixture" };
const readDone = (outDir: string): MotionDone => JSON.parse(readFileSync(join(outDir, ".done"), "utf8")) as MotionDone;

describe("tools/motion render, STUDIO_TOOLS=fixture", () => {
  it("writes a valid output, a still PNG asset and preview, the composition HTML and a tool-done/1 marker", async () => {
    const dir = tmp();
    const inp = job(dir);
    const res = await runMotionRender(inp, { env: FIXTURE });
    if (res.exitCode === 1) throw new Error(res.error);
    expect(res.exitCode).toBe(0);
    expect(schemaErrors("motion-render.out", res.output)).toBeNull();
    expect(res.output.mode).toBe("fixture");
    expect(res.output.frame_count).toBe(45);
    expect(readFileSync(res.output.asset.path).subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(readFileSync(res.output.html.path, "utf8")).toContain('window.__timelines["main"] = tl;');
    const done = readDone(inp.out_dir);
    expect(done).toMatchObject({ schema: "tool-done/1", tool: "motion-render", exit_code: 0 });
    expect(done.input_sha256).toBe(sha256Hex(readFileSync(join(inp.out_dir, "motion-render.in.json"))));
    expect(done.outputs.map((o) => o.sha256)).toEqual([res.output.asset.sha256, res.output.preview.sha256, res.output.html.sha256]);
  });

  it("gives the same bytes for the same spec in another folder", async () => {
    const a = await runMotionRender(job(tmp()), { env: FIXTURE });
    const b = await runMotionRender(job(tmp()), { env: FIXTURE });
    if (a.exitCode === 1 || b.exitCode === 1) throw new Error("render failed");
    expect([b.output.asset.sha256, b.output.preview.sha256, b.output.html.sha256]).toEqual([a.output.asset.sha256, a.output.preview.sha256, a.output.html.sha256]);
  });

  it("reuses a finished run with the same input and runs again when an output file changed", async () => {
    const inp = job(tmp());
    const first = await runMotionRender(inp, { env: FIXTURE });
    if (first.exitCode === 1) throw new Error(first.error);
    const again = await runMotionRender(inp, { env: FIXTURE });
    expect(again.exitCode === 1 ? null : again.reused).toBe(true);
    writeFileSync(first.output.asset.path, "tampered");
    const rerun = await runMotionRender(inp, { env: FIXTURE });
    if (rerun.exitCode === 1) throw new Error(rerun.error);
    expect(rerun.reused).toBe(false);
    expect(sha256Hex(readFileSync(rerun.output.asset.path))).toBe(first.output.asset.sha256);
  });

  it("exits 2 with outputs and a marker when the text is longer than the template shows", async () => {
    const inp = job(tmp(), { ...SPEC, template: "keyword_pop", headline: "far too long for a keyword pop overlay" });
    const res = await runMotionRender(inp, { env: FIXTURE });
    expect(res.exitCode).toBe(2);
    expect(readDone(inp.out_dir).exit_code).toBe(2);
  });

  it("exits 1 without a marker on an invalid spec, and removes a stale marker first", async () => {
    const dir = tmp();
    const ok = job(dir);
    expect((await runMotionRender(ok, { env: FIXTURE })).exitCode).toBe(0);
    const bad = job(dir, { ...SPEC, width: 481 });
    const res = await runMotionRender(bad, { env: FIXTURE });
    expect(res.exitCode).toBe(1);
    expect(res.exitCode === 1 ? res.error : "").toMatch(/invalid motion-spec\/1/);
    expect(() => readDone(bad.out_dir)).toThrow();
  });

  it("exits 1 when the spec file no longer matches spec_sha256", async () => {
    const inp = job(tmp());
    writeFileSync(inp.spec, canonicalJson({ ...SPEC, headline: "changed" }));
    const res = await runMotionRender(inp, { env: FIXTURE });
    expect(res.exitCode === 1 ? res.error : "").toMatch(/expected [0-9a-f]{64}/);
  });

  it("exits 1 on an unknown STUDIO_TOOLS mode", async () => {
    const res = await runMotionRender(job(tmp()), { env: { ...process.env, STUDIO_TOOLS: "bogus" } });
    expect(res.exitCode).toBe(1);
    expect(res.exitCode === 1 ? res.error : "").toMatch(/STUDIO_TOOLS/);
  });
});

// Real HyperFrames render (headless Chrome + ffmpeg, about 5-15 s). Opt in with MOTION_REAL=1.
describe.runIf(process.env.MOTION_REAL === "1")("tools/motion render, STUDIO_TOOLS=real (HyperFrames)", () => {
  it("renders a ProRes 4444 MOV with alpha of the spec size and frame count, deterministically", { timeout: 180_000 }, async () => {
    const env = { ...process.env, STUDIO_TOOLS: "real" };
    const a = await runMotionRender(job(tmp()), { env });
    if (a.exitCode === 1) throw new Error(a.error);
    expect(a.exitCode).toBe(0);
    expect(a.output).toMatchObject({ mode: "real", width: SPEC.width, height: SPEC.height, frame_count: 45, renderer: { name: "hyperframes" } });
    expect(a.output.asset.path.endsWith(".mov")).toBe(true);
    const b = await runMotionRender(job(tmp()), { env });
    if (b.exitCode === 1) throw new Error(b.error);
    expect(b.output.asset.sha256).toBe(a.output.asset.sha256);
  });
});
