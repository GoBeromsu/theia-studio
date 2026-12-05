import { describe, expect, it } from "vitest";
import type { EdlBase, OwnerEdit } from "@studio/contracts";
import { latestEdits, timelineItems } from "./model.ts";

// A synthetic 5-second timeline: alternating removed and kept ranges, independent of the pipeline.
const edl: EdlBase = {
  schema: "edl-base/1", source: { sha256: "a".repeat(64), duration_ms: 5000 },
  removed: [
    { id: "rm_1", src_in_ms: 0, src_out_ms: 1200, kind: "silence", reason: "pause of 1200 ms" },
    { id: "rm_2", src_in_ms: 2500, src_out_ms: 2800, kind: "filler", reason: 'filler word "um"' },
  ],
  segments: [{ id: "seg_1", src_in_ms: 1200, src_out_ms: 2500 }, { id: "seg_2", src_in_ms: 2800, src_out_ms: 5000 }],
  covers: [], cold_open: null, shorts: [],
};

describe("timelineItems", () => {
  it("puts kept and removed ranges on one axis in source order, removed ones with their reason", () => {
    const items = timelineItems(edl);
    expect(items).toHaveLength(edl.segments.length + edl.removed.length);
    expect(items.map((i) => i.startMs)).toEqual([...items.map((i) => i.startMs)].sort((a, b) => a - b));
    expect(items[0]).toMatchObject({ kind: "removed", id: "rm_1", reason: "pause of 1200 ms", leftPct: 0 });
    const filler = items.find((i) => i.id === "rm_2");
    expect(filler).toMatchObject({ kind: "removed", removedKind: "filler", reason: 'filler word "um"' });
  });

  it("scales positions to the source duration", () => {
    const last = timelineItems(edl).at(-1)!;
    expect(last.id).toBe("seg_2");
    expect(last.leftPct + last.widthPct).toBeCloseTo(100, 6);
  });

  it("keeps segment order even when the file lists ranges out of order", () => {
    const shuffled = { ...edl, segments: [...edl.segments].reverse(), removed: [...edl.removed].reverse() } as EdlBase;
    expect(timelineItems(shuffled).map((i) => i.id)).toEqual(timelineItems(edl).map((i) => i.id));
  });

  it("does not divide by zero for an empty source", () => {
    const tiny: EdlBase = { ...edl, source: { ...edl.source, duration_ms: 0 }, segments: [{ id: "seg_1", src_in_ms: 0, src_out_ms: 0 }], removed: [] };
    expect(timelineItems(tiny)[0]).toMatchObject({ leftPct: 0, widthPct: 0 });
  });
});

describe("latestEdits", () => {
  const edit = (target_id: string, kind: OwnerEdit["kind"], created_at: string): OwnerEdit => ({ id: `oe_${created_at}`, video_id: "vid_x", kind, target_id, note: null, order_id: "ord_x", created_at });

  it("keeps the newest edit per target", () => {
    const m = latestEdits([edit("rm_2", "rerequest", "2026-11-14T10:00:00Z"), edit("rm_2", "restore", "2026-11-14T09:00:00Z"), edit("seg_1", "rerequest", "2026-11-14T08:00:00Z")]);
    expect(m.get("rm_2")?.kind).toBe("rerequest");
    expect(m.get("seg_1")?.kind).toBe("rerequest");
    expect(m.has("rm_1")).toBe(false);
  });
});
