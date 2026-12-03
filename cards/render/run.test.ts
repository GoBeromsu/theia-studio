import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OrderSettings, Role, RoleInput } from "@studio/contracts";
import assemble from "../assemble/run.ts";
import { cardSuite, failing, inputsFor, loudnessTools, roleInput, runCard, tempDirs, type RunOptions } from "../preflight/ws4a-testkit.ts";
import { renderDurationToleranceMs, renderReportFps } from "../preflight/ws4a-kit.ts";
import runner from "./run.ts";

/** render inputs: edl.resolved from the real assemble card over the fixture fragments, in the same data dir. */
async function renderInputs(dataDir: string, extra: Partial<RunOptions> = {}): Promise<Partial<Record<Role, RoleInput>>> {
  const a = await runCard("assemble", assemble, { ...extra, dataDir, inputs: inputsFor("assemble", dataDir) });
  return inputsFor("render", dataDir, { "edl.resolved": roleInput(a.ctx, a.out, "edl.resolved"), "audio.master": a.ctx.inputs["audio.master"]! });
}

cardSuite("render", runner, import.meta.url, { inputs: (d) => renderInputs(d) });

const tmp = tempDirs();
const ORDER: OrderSettings = { loudness_target_lufs: -14, denoise_strength: "low", bgm: null };

async function render(opts: Partial<RunOptions> = {}) {
  const dataDir = tmp();
  const inputs = await renderInputs(dataDir, opts);
  const r = await runCard("render", runner, { orderSettings: ORDER, ...opts, dataDir, inputs });
  return { ...r, rows: await runner.machineChecks(r.ctx, r.out) };
}

const report = async (dataDir: string, card: string, file: string) => JSON.parse(await readFile(join(dataDir, "cards", card, file), "utf8")) as { duration_ms: number; width: number; height: number; integrated_lufs: number };

describe("render", () => {
  it("allows the render tool's int(1000 / fps) + 50 ms from the measured fps", () => {
    expect(renderDurationToleranceMs(30)).toBe(83);
    expect(renderDurationToleranceMs(29.97)).toBe(83);
    expect(renderDurationToleranceMs(60)).toBe(66);
    expect(renderDurationToleranceMs(24)).toBe(91);
    expect(renderDurationToleranceMs(10)).toBe(150);
    expect(() => renderDurationToleranceMs(0)).toThrow();
    expect(renderDurationToleranceMs(renderReportFps({ frame_count: 1669, duration_ms: 55_633 }))).toBe(83);
  });

  it("holds render.duration to one frame plus 50 ms at the fps of the final render", async () => {
    const r = await render();
    const file = join(r.ctx.dataDir, "cards", "render", "final-render.json");
    const base = JSON.parse(await readFile(file, "utf8")) as { duration_ms: number; frame_count: number };
    const target = base.duration_ms;
    const at = async (delta: number) => {
      const duration_ms = target + delta;
      await writeFile(file, JSON.stringify({ ...base, duration_ms, frame_count: Math.round((duration_ms * 30) / 1000) }));
      return (await runner.machineChecks(r.ctx, r.out)).find((x) => x.id === "render.duration")!;
    };
    expect(await at(83)).toMatchObject({ pass: true });
    const off = await at(90);
    expect(off).toMatchObject({ pass: false, severity: "blocker" });
    expect(off.detail).toContain("±83 ms");
  });

  it("matches the proxy: same duration, aspect (resolution scaled) and loudness", async () => {
    const r = await render();
    const proxy = await report(r.ctx.dataDir, "assemble", "proxy-render.json");
    const final = await report(r.ctx.dataDir, "render", "final-render.json");
    expect(final.duration_ms).toBe(proxy.duration_ms);
    expect(final.width / final.height).toBeCloseTo(proxy.width / proxy.height, 2);
    expect(final.width).toBeGreaterThan(proxy.width);
    expect(final.integrated_lufs).toBe(proxy.integrated_lufs);
    for (const id of ["render.duration", "render.aspect", "render.matches_master", "render.master_pinned"]) expect(r.rows.find((x) => x.id === id)!.pass, id).toBe(true);
    expect(failing(r.rows)).toEqual([]);
  });

  it("re-measures video.final inside the default -14 LUFS target with true peak at or below -1 dBTP (AC24)", async () => {
    const r = await render();
    expect(r.rows.find((x) => x.id === "render.loudness")).toMatchObject({ pass: true, severity: "blocker" });
    expect(r.rows.find((x) => x.id === "render.true_peak")).toMatchObject({ pass: true, severity: "blocker" });
    const calls = (r.ctx.tools as unknown as { calls: { name: string; input: { audio?: string } }[] }).calls.filter((c) => c.name === "loudness-measure");
    expect(calls.map((c) => basename(c.input.audio!))).toEqual(["final.mp4", "voice.wav"]);
  });

  it("holds video.final to a non-default target", async () => {
    const at16 = loudnessTools(() => ({ integrated_lufs: -16.2, true_peak_dbtp: -1.4 }));
    const ok = await render({ orderSettings: { ...ORDER, loudness_target_lufs: -16 }, tools: at16 });
    expect(failing(ok.rows)).toEqual([]);
    expect(ok.rows.find((x) => x.id === "render.loudness")!.detail).toContain("vs target -16 LUFS");
    const off = await render({ orderSettings: { ...ORDER, loudness_target_lufs: -16 }, tools: loudnessTools(() => ({ integrated_lufs: -14, true_peak_dbtp: -1.4 })) });
    expect(failing(off.rows)).toEqual(["render.loudness"]);
  });

  it("blocks when the measurement of video.final fails", async () => {
    const r = await render({ tools: loudnessTools((f) => (basename(f) === "final.mp4" ? "fail" : undefined)) });
    expect(failing(r.rows)).toEqual(["render.loudness_measured", "render.matches_master"]);
    expect(r.rows.find((x) => x.id === "render.loudness_measured")!.severity).toBe("blocker");
  });

  it("fails when video.final drifts from audio.master or peaks above -1 dBTP", async () => {
    const r = await render({ tools: loudnessTools((f) => (basename(f) === "final.mp4" ? { integrated_lufs: -14.8, true_peak_dbtp: -0.6 } : undefined)) });
    expect(failing(r.rows)).toEqual(["render.true_peak", "render.matches_master"]);
  });

  it("records a loudness target the order lacks in defaults_taken (AC6)", async () => {
    const { loudness_target_lufs: _l, ...partial } = ORDER;
    const r = await render({ orderSettings: partial as OrderSettings });
    expect(r.out.defaults_taken).toEqual([{ key: "audio.loudness_target_lufs", value: -14, reason: "order has no loudness_target_lufs: AC24 default -14 LUFS (YU/references/finish-standard.md:49)" }]);
    expect(failing(r.rows)).toEqual([]);
  });

  it("does not render without a passing media review", async () => {
    const dataDir = tmp();
    const inputs = await renderInputs(dataDir);
    const verdictFile = join(dataDir, "failed-media-verdict.json");
    await writeFile(verdictFile, JSON.stringify({ verdict: "fail" }));
    await expect(runCard("render", runner, { dataDir, inputs: { ...inputs, "review.media_verdict": { path: verdictFile, sha256: "0".repeat(64) } } })).rejects.toThrow(/review.media_verdict is fail/);
  });
});
