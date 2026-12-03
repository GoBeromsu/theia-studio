import { describe, expect, it } from "vitest";
import { strictModeViolations } from "@studio/contracts";
import runner, { MIN_SAMPLE_RATE, type PreflightReport } from "./run.ts";
import { PREFLIGHT_WORK_SCHEMA } from "./prompt.ts";
import { cardSuite, failing, inputsFor, readRole, runCard, tempDirs, tools, type ToolOverrides } from "./ws4a-testkit.ts";

cardSuite("preflight", runner, import.meta.url);

describe("preflight machine checks block unusable input", () => {
  const tmp = tempDirs();
  const probeWith = (patch: Record<string, unknown>): ToolOverrides => ({
    probe: async (_input, fixture) => {
      const res = await fixture();
      return res.exitCode === 1 ? res : { exitCode: 0, output: { ...res.output, ...patch } };
    },
  });
  const run = async (overrides: ToolOverrides, answer?: unknown) => {
    const dataDir = tmp();
    const r = await runCard("preflight", runner, { dataDir, inputs: inputsFor("preflight", dataDir), tools: tools(overrides), ...(answer ? { answer: () => answer } : {}) });
    return { ...r, rows: await runner.machineChecks(r.ctx, r.out), report: readRole<PreflightReport>(r.ctx, r.out, "preflight.report") };
  };

  it("passes the 60 s fixture and records the worker's notes", async () => {
    const { rows, report, out } = await run({});
    expect(failing(rows)).toEqual([]);
    expect(report.usable).toBe(true);
    expect(report.notes).toMatch(/nothing blocks editing/);
    expect(out.defaults_taken).toEqual([]);
  });

  it.each([
    ["no audio stream", { audio: null }, "no_audio"],
    ["no video stream", { video: null }, "no_video"],
    ["a 2 s recording", { duration_ms: 2000 }, "duration_short"],
    ["8 kHz audio", { audio: { channels: 1, codec: "aac", sample_rate: 8000 } }, "low_sample_rate"],
  ])("blocks %s", async (_what, patch, code) => {
    const { rows, report } = await run(probeWith(patch));
    expect(report.usable).toBe(false);
    expect(report.issues.map((i) => i.code)).toContain(code);
    expect(rows.find((r) => r.id === "preflight.usable")).toMatchObject({ pass: false, severity: "blocker" });
  });

  it("blocks a file that is not the ordered recording (sha256 mismatch)", async () => {
    const { rows } = await run(probeWith({ sha256: "f".repeat(64) }));
    expect(failing(rows)).toEqual(["preflight.source_sha256"]);
  });

  it("fails a low resolution as a major problem, not a blocker", async () => {
    const { rows } = await run(probeWith({ video: { codec: "h264", fps: 30, height: 240, width: 426 } }));
    expect(rows.find((r) => r.id === "preflight.probe.low_resolution")).toMatchObject({ pass: false, severity: "major" });
    expect(rows.find((r) => r.id === "preflight.usable")!.pass).toBe(true);
  });

  it("turns a worker blocker into a blocking row with a check-row-safe code", async () => {
    const { rows, report } = await run({}, { summary: "Vertical brief, landscape file.", issues: [{ code: "Wrong Format!", severity: "blocker", detail: "the brief asks for vertical video" }] });
    expect(report.issues).toContainEqual({ source: "worker", code: "wrong_format", severity: "blocker", detail: "the brief asks for vertical video" });
    expect(failing(rows)).toEqual(["preflight.usable"]);
  });

  it("re-derives probe issues, so a report that drops one fails", async () => {
    const { ctx, out } = await run(probeWith({ audio: { channels: 1, codec: "aac", sample_rate: MIN_SAMPLE_RATE / 2 } }));
    const { writeFile } = await import("node:fs/promises");
    const path = `${ctx.dataDir}/${out.outputs[0]!.path}`;
    const report = readRole<PreflightReport>(ctx, out, "preflight.report");
    await writeFile(path, JSON.stringify({ ...report, usable: true, issues: [] }));
    const rows = await runner.machineChecks(ctx, out);
    expect(failing(rows)).toEqual(expect.arrayContaining(["card.sha256", "preflight.issues_complete"]));
  });

  it("hands the worker a strict-mode schema and fences the probe data (4.5 rule 8)", async () => {
    expect(strictModeViolations(PREFLIGHT_WORK_SCHEMA)).toEqual([]);
    const { worker } = await run({});
    expect(worker.calls[0]!.prompt).toMatch(/<<<DATA probe>>>[\s\S]*<<<END probe>>>/);
  });
});
