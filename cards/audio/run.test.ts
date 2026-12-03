import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import type { EdlAudio, OrderSettings, OwnerDefault } from "@studio/contracts";
import cut from "../cut/run.ts";
import preflight from "../preflight/run.ts";
import { TRUE_PEAK_LIMIT_DBTP } from "../preflight/ws4a-kit.ts";
import { cardSuite, failing, inputsFor, loudnessTools, readRole, roleInput, runCard, tempDirs, type RunOptions } from "../preflight/ws4a-testkit.ts";
import runner, { PROCESS_TRUE_PEAK_DBTP } from "./run.ts";

/** audio inputs: edl.base produced by the real preflight and cut cards. */
async function audioInputs(dataDir: string) {
  const p = await runCard("preflight", preflight, { dataDir, inputs: inputsFor("preflight", dataDir) });
  const c = await runCard("cut", cut, { dataDir, inputs: inputsFor("cut", dataDir, { "preflight.report": roleInput(p.ctx, p.out, "preflight.report") }) });
  return inputsFor("audio", dataDir, { "edl.base": roleInput(c.ctx, c.out, "edl.base") });
}

cardSuite("audio", runner, import.meta.url, { inputs: audioInputs });

const tmp = tempDirs();
const ORDER: OrderSettings = { loudness_target_lufs: -14, denoise_strength: "low", bgm: null };

async function audio(opts: Partial<RunOptions> = {}) {
  const dataDir = tmp();
  const r = await runCard("audio", runner, { dataDir, inputs: await audioInputs(dataDir), orderSettings: ORDER, ...opts });
  return { ...r, rows: await runner.machineChecks(r.ctx, r.out), edl: readRole<EdlAudio>(r.ctx, r.out, "edl.audio") };
}

const processCalls = (r: Awaited<ReturnType<typeof audio>>) => (r.ctx.tools as unknown as { calls: { name: string; input: Record<string, unknown> }[] }).calls;

describe("audio (AC24)", () => {
  it("meets the default -14 LUFS target with true peak at or below -1 dBTP on audio.master", async () => {
    const r = await audio();
    expect(r.edl.loudness).toEqual({ target_lufs: -14, measured_lufs: -14, true_peak_dbtp: -1.6 });
    expect(r.edl.denoise.strength).toBe("low");
    expect(r.rows.find((x) => x.id === "audio.loudness")).toMatchObject({ pass: true, severity: "blocker" });
    expect(r.rows.find((x) => x.id === "audio.true_peak")).toMatchObject({ pass: true, severity: "blocker" });
    expect(failing(r.rows)).toEqual([]);
    const proc = processCalls(r).find((c) => c.name === "audio-process")!.input;
    expect(proc).toMatchObject({ target_lufs: -14, true_peak_dbtp: PROCESS_TRUE_PEAK_DBTP, denoise: "low" });
    expect(PROCESS_TRUE_PEAK_DBTP).toBeLessThan(TRUE_PEAK_LIMIT_DBTP);
  });

  it("processes to a non-default target and measures audio.master against it", async () => {
    const r = await audio({ orderSettings: { loudness_target_lufs: -16, denoise_strength: "high", bgm: null } });
    expect(r.edl.loudness.target_lufs).toBe(-16);
    expect(r.edl.loudness.measured_lufs).toBe(-16);
    expect(r.edl.denoise.strength).toBe("high");
    expect(failing(r.rows)).toEqual([]);
    expect(r.rows.find((x) => x.id === "audio.loudness")!.detail).toContain("vs target -16 LUFS");
  });

  it("blocks when the measured loudness of audio.master is outside the target", async () => {
    const r = await audio({ tools: loudnessTools((f) => (f.endsWith("voice.wav") ? { integrated_lufs: -17.5, true_peak_dbtp: -2 } : undefined)) });
    expect(failing(r.rows)).toEqual(expect.arrayContaining(["audio.loudness"]));
    expect(r.rows.find((x) => x.id === "audio.loudness")!.severity).toBe("blocker");
  });

  it("blocks when the true peak of audio.master is above -1 dBTP", async () => {
    const r = await audio({ tools: loudnessTools(() => ({ integrated_lufs: -14, true_peak_dbtp: -0.4 })) });
    expect(failing(r.rows)).toEqual(["audio.true_peak"]);
  });

  it("blocks when the measurement fails", async () => {
    const r = await audio({ tools: loudnessTools(() => "fail") });
    expect(r.rows.find((x) => x.id === "audio.loudness_measured")).toMatchObject({ pass: false, severity: "blocker" });
    expect(failing(r.rows)).toEqual(["audio.loudness_measured"]);
  });

  it("mixes the order's BGM into audio.master and corrects the voice once when the mix is too loud", async () => {
    const bgm = { track: "/music/bed.wav", gain_db: -18 };
    const tools = loudnessTools((f) => (basename(f) === "audio-master.wav" ? { integrated_lufs: -12.8, true_peak_dbtp: -1.2 } : basename(f) === "audio-master-corrected.wav" ? { integrated_lufs: -14.1, true_peak_dbtp: -1.3 } : undefined));
    const r = await audio({ orderSettings: { ...ORDER, bgm }, tools });
    const calls = processCalls(r);
    expect(calls.filter((c) => c.name === "audio-process").map((c) => c.input.target_lufs)).toEqual([-14, -15.2]);
    expect(calls.filter((c) => c.name === "bgm-mix").map((c) => c.input)).toEqual([expect.objectContaining({ track: bgm.track, gain_db: -18 }), expect.objectContaining({ track: bgm.track, gain_db: -18 })]);
    expect(r.out.outputs.find((o) => o.role === "audio.master")!.path).toBe("cards/audio/bgm-mix-corrected/audio-master-corrected.wav");
    expect(r.edl.bgm).toEqual(bgm);
    expect(r.edl.loudness.measured_lufs).toBe(-14.1);
    expect(failing(r.rows)).toEqual([]);
  });

  it("makes no worker call on an order and one on a noted re-order, whose settings replace the order's (change 018)", async () => {
    const plain = await audio();
    expect(plain.worker.calls).toHaveLength(0);
    const answer = { loudness_target_lufs: -16, denoise_strength: "medium", bgm_gain_db: null, bgm_off: false, reason: "quieter overall and less hiss" };
    const r = await audio({ reorder: { note: "a bit quieter please, and less hiss", segments: null }, answer: () => answer });
    expect(r.worker.calls).toHaveLength(1);
    expect(r.worker.calls[0]!.prompt).toContain("a bit quieter please, and less hiss");
    expect(r.out.usage.calls).toBe(1);
    const proc = processCalls(r).find((c) => c.name === "audio-process")!.input;
    expect(proc).toMatchObject({ target_lufs: -16, denoise: "medium" });
    expect(r.edl.loudness.target_lufs).toBe(-16);
    expect(r.edl.denoise.strength).toBe("medium");
    expect(r.rows.find((x) => x.id === "audio.note_settings")).toMatchObject({ pass: true });
    expect(r.rows.find((x) => x.id === "audio.loudness")!.detail).toContain("vs target -16 LUFS");
    expect(failing(r.rows)).toEqual([]);
  });

  it("keeps the order's settings and fails audio.note_settings when the note answer is outside the allowed ranges", async () => {
    const r = await audio({ reorder: { note: "make it as loud as possible", segments: null }, answer: () => ({ loudness_target_lufs: 3, denoise_strength: "low", bgm_gain_db: -6, bgm_off: false, reason: "louder" }) });
    expect(processCalls(r).find((c) => c.name === "audio-process")!.input).toMatchObject({ target_lufs: -14 });
    expect(r.edl.loudness.target_lufs).toBe(-14);
    const noteRow = r.rows.find((x) => x.id === "audio.note_settings")!;
    expect(noteRow).toMatchObject({ pass: false, severity: "major" });
    expect(noteRow.detail).toMatch(/loudness_target_lufs 3 outside -40..0 LUFS/);
    expect(noteRow.detail).toMatch(/order has no background music track/);
    expect(failing(r.rows)).toEqual(["audio.note_settings"]);
  });

  it("applies a note's BGM gain to the order's track, or drops the track", async () => {
    const bgm = { track: "/music/bed.wav", gain_db: -18 };
    const quieter = await audio({ orderSettings: { ...ORDER, bgm }, reorder: { note: "music quieter", segments: null }, answer: () => ({ loudness_target_lufs: -14, denoise_strength: "low", bgm_gain_db: -24, bgm_off: false, reason: "music quieter" }) });
    expect(quieter.edl.bgm).toEqual({ track: bgm.track, gain_db: -24 });
    expect(processCalls(quieter).filter((c) => c.name === "bgm-mix")[0]!.input).toMatchObject({ gain_db: -24 });
    expect(failing(quieter.rows)).toEqual([]);
    const off = await audio({ orderSettings: { ...ORDER, bgm }, reorder: { note: "no music", segments: null }, answer: () => ({ loudness_target_lufs: -14, denoise_strength: "low", bgm_gain_db: null, bgm_off: true, reason: "no music" }) });
    expect(off.edl.bgm).toBeNull();
    expect(processCalls(off).some((c) => c.name === "bgm-mix")).toBe(false);
    expect(failing(off.rows)).toEqual([]);
  });

  it("records missing order values and the processing choices in defaults_taken (AC6)", async () => {
    const full = await audio();
    expect(full.out.defaults_taken.map((d) => d.key)).toEqual(["audio.true_peak_dbtp", "audio.ducking"]);
    const { loudness_target_lufs: _l, ...partial } = ORDER;
    const r = await audio({ orderSettings: partial as OrderSettings });
    const taken = r.out.defaults_taken.find((d) => d.key === "audio.loudness_target_lufs")!;
    expect(taken.value).toBe(-14);
    expect(taken.reason).toMatch(/order has no loudness_target_lufs/);
    expect(failing(r.rows)).toEqual([]);
    const owner: OwnerDefault = { slot: "audio.loudness_target_lufs", value: -15, source: "selection", source_video_id: null, rationale: "approved mix of the last video", at: "2026-11-01T00:00:00.000Z" };
    const o = await audio({ orderSettings: partial as OrderSettings, ownerDefaults: { "audio.loudness_target_lufs": owner } });
    expect(o.edl.loudness.target_lufs).toBe(-15);
    expect(o.out.defaults_taken.find((d) => d.key === "audio.loudness_target_lufs")!.reason).toBe("owner default (selection): approved mix of the last video");
    expect(failing(o.rows)).toEqual([]);
  });
});
