import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cardSpec, strictModeViolations } from "@studio/contracts";
import type { CandidatesFile, EdlOverlays, EdlResolved, Role, RoleInput, Selection } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { fixtureMediaTools, stageInputs, validatorFor } from "@studio/workers-fake";
import { readOutput, runCard, tempDirs } from "@studio/workers-fake/testkit";
import { schemaErrors as motionSchemaErrors } from "@studio/motion-tool";
import assemble from "../assemble/run.ts";
import { ScriptedWorker, readJson, stage } from "../captions/test-kit.ts";
import runner, { MOTION_WORK_SCHEMA, type MotionWork } from "./run.ts";
import type { MotionComposition } from "@studio/contracts";

const WORK: MotionWork = {
  segments: [
    {
      seg: 1,
      cue_id: "cue_4",
      placement: "top_right",
      reason: "names the feature being shown",
      candidates: [
        { template: "keyword_pop", headline: "Motion graphics", subline: null, accent: "#2878E6" },
        { template: "lower_third", headline: "Motion lands on visual changes", subline: "auto placed", accent: "#E65028" },
      ],
    },
    {
      seg: 2,
      cue_id: "cue_3",
      placement: "lower_third",
      reason: "the sync promise",
      candidates: [
        { template: "lower_third", headline: "Captions follow the edit", subline: "no drift", accent: "#1DB954" },
        { template: "callout", headline: "Always in sync", subline: null, accent: "#FFB000" },
      ],
    },
    {
      seg: 3,
      cue_id: "cue_6",
      placement: "top_left",
      reason: "the approval step",
      candidates: [
        { template: "callout", headline: "You approve first", subline: "nothing goes public alone", accent: "#8E44AD" },
        { template: "keyword_pop", headline: "Approve", subline: "the whole bundle", accent: "#FFFFFF" },
      ],
    },
  ],
};

const REDO: MotionWork = {
  segments: [
    {
      seg: 2,
      cue_id: "",
      placement: "top_right",
      reason: "",
      candidates: [
        { template: "keyword_pop", headline: "In sync", subline: "after every cut", accent: "#E65028" },
        { template: "callout", headline: "Captions track cuts", subline: null, accent: "#2878E6" },
      ],
    },
  ],
};

const tmp = tempDirs();

async function run(opts: { work?: MotionWork; dataDir?: string; segments?: number[]; attempt?: number } = {}) {
  const dataDir = opts.dataDir ?? tmp();
  const adapter = new ScriptedWorker({ motion: () => opts.work ?? WORK });
  const h = await runCard(runner, {
    card: "motion",
    dataDir,
    adapter,
    attempt: opts.attempt ?? 1,
    inputs: stage("motion", dataDir),
    ...(opts.segments ? { reorder: { note: null, segments: opts.segments } } : {}),
  });
  return { ...h, dataDir };
}

const fileSha = (dataDir: string, rel: string) => sha256Hex(readFileSync(join(dataDir, rel)));

describe("motion card (WS4b)", () => {
  it("returns card-output/1 with schema-valid canonical role files, motion-composition/1 files and passing machine checks", async () => {
    const { ctx, out } = await run();
    const vOut = validatorFor("CardOutput");
    expect(vOut(out), JSON.stringify(vOut.errors)).toBe(true);
    expect(out.outputs.map((o) => o.role)).toEqual(cardSpec("motion").outputs.map((o) => o.role));
    for (const o of out.outputs) {
      const text = readFileSync(join(ctx.dataDir, o.path), "utf8");
      expect(text).toBe(canonicalJson(JSON.parse(text)));
    }
    const overlays = readOutput<EdlOverlays>(ctx.dataDir, out, "edl.overlays");
    const vO = validatorFor("EdlOverlays");
    expect(vO(overlays), JSON.stringify(vO.errors)).toBe(true);
    const vC = validatorFor("CandidatesFile");
    expect(vC(readOutput(ctx.dataDir, out, "motion.candidates")), JSON.stringify(vC.errors)).toBe(true);
    for (const c of overlays.segments.flatMap((g) => g.candidates)) {
      const comp = readJson<MotionComposition>(join(ctx.dataDir, c.composition.path));
      expect(comp.schema).toBe("motion-composition/1");
      const validateComposition = validatorFor("MotionComposition");
      expect(validateComposition(comp), JSON.stringify(validateComposition.errors)).toBe(true);
      expect(motionSchemaErrors("motion-spec", readJson(join(ctx.dataDir, comp.spec.path)))).toBeNull();
      expect(fileSha(ctx.dataDir, comp.asset.path)).toBe(comp.asset.sha256);
      expect(readFileSync(join(ctx.dataDir, comp.html.path), "utf8")).toContain("gsap.timeline");
    }
    const rows = await runner.machineChecks(ctx, out);
    expect(rows.filter((r) => !r.pass), JSON.stringify(rows)).toEqual([]);
  });

  it("AC23: recommends segments on the edited timeline, each with at least 2 rendered candidates in slot motion.seg.<n>", async () => {
    const { ctx, out } = await run();
    const overlays = readOutput<EdlOverlays>(ctx.dataDir, out, "edl.overlays");
    const cands = readOutput<CandidatesFile>(ctx.dataDir, out, "motion.candidates");
    // Segments are renumbered by time: cue_3 (10607 ms) < cue_4 (18107 ms) < cue_6 (31307 ms) on the edited timeline
    // (each cue starts 150 ms into its kept segment: the cut's pause pad).
    expect(overlays.segments.map((g) => [g.seg, g.start_ms, g.end_ms])).toEqual([
      [1, 10607, 14607],
      [2, 18107, 22107],
      [3, 31307, 35307],
    ]);
    expect(cands.slots.map((sl) => sl.slot)).toEqual(["motion.seg.1", "motion.seg.2", "motion.seg.3"]);
    for (const [i, sl] of cands.slots.entries()) {
      expect(sl.candidates.length).toBeGreaterThanOrEqual(2);
      expect(sl.candidates.map((c) => c.candidate_id)).toEqual(overlays.segments[i]!.candidates.map((c) => c.candidate_id));
      for (const c of sl.candidates) expect(fileSha(ctx.dataDir, c.preview.path)).toBe(c.preview.sha256);
    }
    expect(overlays.segments[0]!.candidates.map((c) => c.candidate_id)).toEqual(["mc_1_g0a", "mc_1_g0b"]);
  });

  it("AC23: a pick and an exclude (null) reach edl.resolved through assemble: the picked asset, and no overlay for the excluded segment", async () => {
    const { ctx, out, dataDir } = await run();
    const overlays = readOutput<EdlOverlays>(dataDir, out, "edl.overlays");
    const others = cardSpec("assemble").inputs.roles.filter((r) => r !== "edl.overlays");
    const inputs: Partial<Record<Role, RoleInput>> = { ...stageInputs(others, dataDir), "edl.overlays": { path: join(dataDir, out.outputs[0]!.path), sha256: out.outputs[0]!.sha256 } };
    const selections: Selection[] = [
      { slot: "motion.seg.1", value: "mc_1_g0b" },
      { slot: "motion.seg.2", value: null },
    ];
    const a = await runCard(assemble, { card: "assemble", dataDir, inputs, selections, tools: fixtureMediaTools() });
    const resolved = readOutput<EdlResolved>(dataDir, a.out, "edl.resolved");
    expect(resolved.overlays.map((o) => [o.seg, o.candidate_id])).toEqual([
      [1, "mc_1_g0b"],
      [3, "mc_3_g0a"],
    ]);
    const picked = readJson<MotionComposition>(join(ctx.dataDir, overlays.segments[0]!.candidates[1]!.composition.path));
    expect(resolved.overlays[0]!.asset).toEqual({ path: join(dataDir, picked.asset.path), sha256: picked.asset.sha256 });
  });

  it("AC23: a segments re-request regenerates only the named segment; the others keep their candidates and files byte for byte", async () => {
    const first = await run();
    const dataDir = first.dataDir;
    const before = readOutput<EdlOverlays>(dataDir, first.out, "edl.overlays");
    const beforeSlots = readOutput<CandidatesFile>(dataDir, first.out, "motion.candidates").slots;
    const keptFiles = before.segments.filter((g) => g.seg !== 2).flatMap((g) => g.candidates.flatMap((c) => {
      const comp = readJson<MotionComposition>(join(dataDir, c.composition.path));
      return [c.composition, comp.asset, comp.preview, comp.spec, comp.html];
    }));
    const keptSha = keptFiles.map((f) => fileSha(dataDir, f.path));

    const redo = await run({ dataDir, segments: [2], work: REDO });
    const after = readOutput<EdlOverlays>(dataDir, redo.out, "edl.overlays");
    const afterSlots = readOutput<CandidatesFile>(dataDir, redo.out, "motion.candidates").slots;
    for (const n of [1, 3]) {
      expect(sha256Hex(canonicalJson(after.segments.find((g) => g.seg === n)))).toBe(sha256Hex(canonicalJson(before.segments.find((g) => g.seg === n))));
      expect(sha256Hex(canonicalJson(afterSlots.find((sl) => sl.slot === `motion.seg.${n}`)))).toBe(sha256Hex(canonicalJson(beforeSlots.find((sl) => sl.slot === `motion.seg.${n}`))));
    }
    expect(keptFiles.map((f) => fileSha(dataDir, f.path))).toEqual(keptSha);
    const seg2 = after.segments.find((g) => g.seg === 2)!;
    expect(seg2.candidates.map((c) => c.candidate_id)).toEqual(["mc_2_g1a", "mc_2_g1b"]);
    expect([seg2.start_ms, seg2.end_ms, seg2.box]).toEqual([before.segments[1]!.start_ms, before.segments[1]!.end_ms, before.segments[1]!.box]);
    const prompt = (redo.adapter as ScriptedWorker).prompts[0]!;
    expect(prompt).toContain("segment(s) 2 only");
    expect(prompt).toContain("Motion lands on visual changes");
    expect((await runner.machineChecks(redo.ctx, redo.out)).filter((r) => !r.pass)).toEqual([]);
    await expect(run({ dataDir, segments: [9], work: REDO })).rejects.toThrow(/segment 9 does not exist/);
  });

  it("makes one strict-mode work call (AC5: the engine verifies with another adapter) and records its defaults (AC6)", async () => {
    expect(strictModeViolations(MOTION_WORK_SCHEMA)).toEqual([]);
    const { out, adapter } = await run();
    expect(adapter.calls).toEqual([expect.objectContaining({ card: "motion", kind: "work" })]);
    expect(out.usage.calls).toBe(cardSpec("motion").work_calls);
    expect(out.checks.verdict).toBe("cards/motion/verdict.json");
    expect(out.defaults_taken.map((d) => d.key)).toEqual(["motion.fps", "motion.max_segment_ms", "motion.segments_per_minute"]);
    for (const d of out.defaults_taken) expect(d.reason).toMatch(/^no owner default; /);
  });

  it("fills a segment with a single candidate to 2 and drops unknown or overlapping cues", async () => {
    const work: MotionWork = {
      segments: [
        { ...WORK.segments[0]!, candidates: [WORK.segments[0]!.candidates[0]!] },
        { ...WORK.segments[1]!, cue_id: "cue_99" },
        { ...WORK.segments[2]!, cue_id: "cue_4" },
      ],
    };
    const { ctx, out } = await run({ work });
    const overlays = readOutput<EdlOverlays>(ctx.dataDir, out, "edl.overlays");
    expect(overlays.segments).toHaveLength(1);
    expect(overlays.segments[0]!.candidates).toHaveLength(2);
    expect(out.defaults_taken.find((d) => d.key === "motion.candidates")).toMatchObject({ value: 1 });
  });

  it("is deterministic across data directories", async () => {
    const a = await run({ attempt: 1 });
    const b = await run({ attempt: 2 });
    expect(b.out.outputs).toEqual(a.out.outputs);
  });

  it("turns a motion render check failure (text too long for the template) into a failing machine check row", async () => {
    const work: MotionWork = { segments: [{ ...WORK.segments[0]!, candidates: [{ template: "keyword_pop", headline: "A keyword far too long to pop", subline: null, accent: "#2878E6" }, WORK.segments[0]!.candidates[1]!] }] };
    const { ctx, out } = await run({ work });
    const failed = (await runner.machineChecks(ctx, out)).filter((r) => !r.pass);
    expect(failed.map((r) => r.id)).toEqual(["tool.motion_render"]);
  });
});
