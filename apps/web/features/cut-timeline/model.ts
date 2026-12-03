// Cut timeline layout (AC25): kept segments and removed ranges of edl.base on one source-time axis, in source order.
// The timeline never reorders segments (spec line 94); owner edits only restore or re-request one range.
import type { EdlBase, OwnerEdit } from "@studio/contracts";

export type TimelineItem =
  | { kind: "kept"; id: string; startMs: number; endMs: number; leftPct: number; widthPct: number }
  | { kind: "removed"; id: string; startMs: number; endMs: number; leftPct: number; widthPct: number; removedKind: string; reason: string };

export function timelineItems(edl: EdlBase): TimelineItem[] {
  const total = Math.max(edl.source.duration_ms, ...edl.segments.map((s) => s.src_out_ms), ...edl.removed.map((r) => r.src_out_ms), 1);
  const pct = (ms: number) => (ms / total) * 100;
  const items: TimelineItem[] = [
    ...edl.segments.map((s): TimelineItem => ({ kind: "kept", id: s.id, startMs: s.src_in_ms, endMs: s.src_out_ms, leftPct: pct(s.src_in_ms), widthPct: pct(s.src_out_ms - s.src_in_ms) })),
    ...edl.removed.map((r): TimelineItem => ({ kind: "removed", id: r.id, startMs: r.src_in_ms, endMs: r.src_out_ms, leftPct: pct(r.src_in_ms), widthPct: pct(r.src_out_ms - r.src_in_ms), removedKind: r.kind, reason: r.reason })),
  ];
  return items.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/** The owner's latest edit per target id (rm_<n> or seg_<n>), oldest edits overwritten by newer ones. */
export function latestEdits(edits: readonly OwnerEdit[]): Map<string, OwnerEdit> {
  const latest = new Map<string, OwnerEdit>();
  for (const e of [...edits].sort((a, b) => a.created_at.localeCompare(b.created_at))) latest.set(e.target_id, e);
  return latest;
}
