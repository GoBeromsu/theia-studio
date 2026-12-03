import { describe, expect, it } from "vitest";
import type { Candidate, EdlOverlays } from "@studio/contracts";
import { formatMs, motionSegments, segOf } from "./model.ts";

const cand = (seg: number, id: string): Candidate => ({ id: `cand_${id}`, card: "motion", slot: `motion.seg.${seg}`, candidate_id: id, label: id, preview_path: `cards/motion/${id}.png`, sha256: "0".repeat(64), selected: false });
const overlay = (seg: number, start: number): EdlOverlays["segments"][number] => ({
  seg,
  start_ms: start,
  end_ms: start + 3000,
  box: { x: 0, y: 0, w: 0.5, h: 0.5 },
  reason: `reason ${seg}`,
  candidates: [
    { candidate_id: `mc_${seg}_a`, label: "A", composition: { path: `cards/motion/${seg}a.json`, sha256: "0".repeat(64) } },
    { candidate_id: `mc_${seg}_b`, label: "B", composition: { path: `cards/motion/${seg}b.json`, sha256: "0".repeat(64) } },
  ],
});

describe("motionSegments", () => {
  const candidates = [cand(2, "mc_2_a"), cand(1, "mc_1_a"), cand(1, "mc_1_b"), cand(2, "mc_2_b")];
  const overlays: EdlOverlays = { schema: "edl-overlays/1", segments: [overlay(1, 1000), overlay(2, 9000)] };

  it("groups candidates per segment in segment order with the overlay time and reason", () => {
    const segs = motionSegments(candidates, overlays, []);
    expect(segs.map((s) => [s.seg, s.slot, s.startMs, s.reason, s.candidates.map((c) => c.candidate_id)])).toEqual([
      [1, "motion.seg.1", 1000, "reason 1", ["mc_1_a", "mc_1_b"]],
      [2, "motion.seg.2", 9000, "reason 2", ["mc_2_a", "mc_2_b"]],
    ]);
  });

  it("reads picked, excluded (null) and missing choices from the selections", () => {
    const segs = motionSegments(candidates, overlays, [
      { slot: "motion.seg.1", value: null },
      { slot: "motion.seg.2", value: "mc_2_b" },
      { slot: "captions.style", value: "cs_bold" },
      { slot: "motion.seg.9", value: "mc_9_a" },
    ]);
    expect(segs.map((s) => s.choice)).toEqual([{ kind: "excluded" }, { kind: "picked", candidateId: "mc_2_b" }]);
    expect(motionSegments(candidates, overlays, [])[0]!.choice).toEqual({ kind: "none" });
  });

  it("still lists segments when edl.overlays could not be read", () => {
    const segs = motionSegments(candidates, null, []);
    expect(segs.map((s) => [s.seg, s.startMs, s.reason])).toEqual([
      [1, null, null],
      [2, null, null],
    ]);
  });
});

describe("helpers", () => {
  it("parses only motion.seg.<n> slots", () => {
    expect(segOf("motion.seg.12")).toBe(12);
    expect(segOf("motion.seg.x")).toBeNull();
    expect(segOf("captions.style")).toBeNull();
  });

  it("formats source times as m:ss.s", () => {
    expect(formatMs(0)).toBe("0:00.0");
    expect(formatMs(11884)).toBe("0:11.9");
    expect(formatMs(60030)).toBe("1:00.0");
  });
});
