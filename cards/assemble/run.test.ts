import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EdlResolved, OwnerDefault, Selection } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { cardSuite, failing, inputsFor, readRole, runCard, tempDirs, tools, type RunOptions } from "../preflight/ws4a-testkit.ts";
import runner from "./run.ts";

cardSuite("assemble", runner, import.meta.url);

const tmp = tempDirs();

async function assemble(opts: Partial<RunOptions> & { selections?: Selection[] } = {}) {
  const dataDir = opts.dataDir ?? tmp();
  const r = await runCard("assemble", runner, { inputs: inputsFor("assemble", dataDir), ...opts, dataDir });
  const resolvedFile = r.out.outputs.find((o) => o.role === "edl.resolved")!;
  return { ...r, rows: await runner.machineChecks(r.ctx, r.out), resolved: readRole<EdlResolved>(r.ctx, r.out, "edl.resolved"), sha: resolvedFile.sha256, bytes: readFileSync(join(dataDir, resolvedFile.path)) };
}

describe("assemble", () => {
  it("is deterministic: the same inputs give a byte-identical edl.resolved (sha256)", async () => {
    const dataDir = tmp();
    const selections: Selection[] = [{ slot: "motion.seg.2", value: "mc_2_g0b" }, { slot: "captions.style", value: "cs_middle" }];
    const a = await assemble({ dataDir, selections });
    const b = await assemble({ dataDir, selections: [...selections].reverse() });
    expect(sha256Hex(b.bytes)).toBe(sha256Hex(a.bytes));
    expect(b.sha).toBe(a.sha);
    expect(b.out.outputs.find((o) => o.role === "proxy")!.sha256).toBe(a.out.outputs.find((o) => o.role === "proxy")!.sha256);
    expect(a.rows.find((r) => r.id === "assemble.deterministic")!.pass).toBe(true);
  });

  it("merges the fragments in source order with the duration of the cut", async () => {
    const { resolved, rows, ctx } = await assemble();
    const base = JSON.parse(await readFile(ctx.inputs["edl.base"]!.path, "utf8")) as { segments: unknown[] };
    expect(resolved.segments).toEqual(base.segments);
    expect(resolved.duration_ms).toBe(resolved.segments.reduce((n, s) => n + s.src_out_ms - s.src_in_ms, 0));
    expect(resolved.audio.master).toEqual({ path: ctx.inputs["audio.master"]!.path, sha256: ctx.inputs["audio.master"]!.sha256 });
    expect(resolved.overlays.map((o) => o.seg)).toEqual([1, 2, 3]);
    for (const o of resolved.overlays) expect(sha256Hex(readFileSync(o.asset.path))).toBe(o.asset.sha256);
    expect(failing(rows)).toEqual([]);
  });

  it("applies captions.style and motion.seg.<n> selections (null excludes)", async () => {
    const base = await assemble();
    const sel = await assemble({ selections: [{ slot: "captions.style", value: "cs_bold" }, { slot: "motion.seg.1", value: null }, { slot: "motion.seg.2", value: "mc_2_g0b" }] });
    expect(sel.resolved.captions.style.id).toBe("cs_bold");
    expect(sel.resolved.overlays.map((o) => o.candidate_id)).toEqual(["mc_2_g0b", "mc_3_g0a"]);
    expect(sel.sha).not.toBe(base.sha);
    const off = await assemble({ selections: [{ slot: "captions.style", value: null }] });
    expect(off.resolved.captions.cues).toEqual([]);
    expect(failing(sel.rows)).toEqual([]);
  });

  it("rejects a selection that is not a candidate", async () => {
    const dataDir = tmp();
    await expect(runCard("assemble", runner, { dataDir, inputs: inputsFor("assemble", dataDir), selections: [{ slot: "captions.style", value: "cs_nope" }] })).rejects.toThrow(/cs_nope/);
  });

  it("records the defaults it took for unselected slots, owner defaults first (AC6, AC26)", async () => {
    const { out } = await assemble();
    expect(out.defaults_taken.map((d) => d.key)).toEqual(["captions.style", "motion.seg.1", "motion.seg.2", "motion.seg.3"]);
    expect(out.defaults_taken[0]).toEqual({ key: "captions.style", value: "cs_clean", reason: "no captions.style selection; edl.captions default_style" });
    const owner: OwnerDefault = { slot: "captions.style", value: "cs_middle", source: "selection", source_video_id: "vid_01JW0B00000000000000000001", rationale: "picked at the last approval", at: "2026-11-01T00:00:00.000Z" };
    const o = await assemble({ ownerDefaults: { "captions.style": owner } });
    expect(o.resolved.captions.style.id).toBe("cs_middle");
    expect(o.out.defaults_taken[0]!.reason).toBe("owner default (selection, from vid_01JW0B00000000000000000001): picked at the last approval");
  });

  it("takes an owner default for motion.seg.<n> that names a candidate of that segment; null drops it (AC26)", async () => {
    const od = (slot: string, value: string | null): OwnerDefault => ({ slot, value, source: "selection", source_video_id: "vid_01JW0B00000000000000000001", rationale: "picked at the last approval", at: "2026-11-01T00:00:00.000Z" });
    const r = await assemble({ ownerDefaults: { "motion.seg.1": od("motion.seg.1", "mc_1_g0b"), "motion.seg.2": od("motion.seg.2", null), "motion.seg.3": od("motion.seg.3", "mc_9_gone") } });
    expect(r.resolved.overlays.map((x) => [x.seg, x.candidate_id])).toEqual([[1, "mc_1_g0b"], [3, "mc_3_g0a"]]);
    const taken = Object.fromEntries(r.out.defaults_taken.map((d) => [d.key, d]));
    expect(taken["motion.seg.1"]).toEqual({ key: "motion.seg.1", value: "mc_1_g0b", reason: "owner default (selection, from vid_01JW0B00000000000000000001): picked at the last approval" });
    expect(taken["motion.seg.2"]).toMatchObject({ value: null, reason: expect.stringMatching(/^owner default \(selection/) });
    expect(taken["motion.seg.3"]).toMatchObject({ value: "mc_3_g0a", reason: "no motion.seg.3 selection; the motion card's first candidate" });
  });

  it("checks the proxy against edl.resolved: duration, 960px width, source aspect and audio.master loudness", async () => {
    const { rows, ctx, out } = await assemble();
    const report = JSON.parse(await readFile(join(ctx.dataDir, "cards", "assemble", "proxy-render.json"), "utf8")) as { width: number; height: number };
    expect(report).toMatchObject({ width: 960, height: 540 });
    for (const id of ["assemble.proxy_duration", "assemble.proxy_width", "assemble.proxy_aspect", "assemble.proxy_loudness"]) expect(rows.find((r) => r.id === id)!.pass, id).toBe(true);
    expect(out.outputs.find((o) => o.role === "proxy")!.path).toBe("cards/assemble/render/proxy.mp4");
  });

  it("fails the proxy when its loudness drifts from audio.master", async () => {
    const t = tools({ render: async (_i, fixture) => { const r = await fixture(); return r.exitCode === 1 ? r : { exitCode: 0, output: { ...r.output, integrated_lufs: -16 } }; } });
    const { rows } = await assemble({ tools: t });
    expect(failing(rows)).toEqual(["assemble.proxy_loudness"]);
  });

  it("fails a hand-edited edl.resolved", async () => {
    const { ctx, out } = await assemble();
    const file = join(ctx.dataDir, out.outputs[0]!.path);
    const resolved = JSON.parse(await readFile(file, "utf8")) as EdlResolved;
    await writeFile(file, JSON.stringify({ ...resolved, segments: [...resolved.segments].reverse() }));
    const ids = failing(await runner.machineChecks(ctx, out));
    expect(ids).toEqual(expect.arrayContaining(["card.sha256", "assemble.segments_match"]));
  });

  it("fails when the inputs no longer give the emitted edl.resolved (re-merge compares sha256)", async () => {
    const { ctx, out } = await assemble();
    const rows = await runner.machineChecks({ ...ctx, selections: [{ slot: "captions.style", value: "cs_bold" }] }, out);
    expect(failing(rows)).toEqual(["assemble.deterministic"]);
  });
});
