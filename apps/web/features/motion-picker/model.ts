// Motion segments for the picker: C7 candidates (slot motion.seg.<n>) joined with the motion card's edl.overlays
// (time range and reason per recommended segment) and the owner's selections (value null = excluded).
import type { Candidate, EdlOverlays, Selection } from "@studio/contracts";

export type SegmentChoice = { kind: "picked"; candidateId: string } | { kind: "excluded" } | { kind: "none" };

export interface MotionSegment {
  seg: number;
  slot: string;
  startMs: number | null;
  endMs: number | null;
  reason: string | null;
  candidates: Candidate[];
  choice: SegmentChoice;
}

const SLOT_RE = /^motion\.seg\.(\d+)$/;

export const segSlot = (seg: number): string => `motion.seg.${seg}`;

export function segOf(slot: string): number | null {
  const m = SLOT_RE.exec(slot);
  return m ? Number(m[1]) : null;
}

export function motionSegments(candidates: readonly Candidate[], overlays: EdlOverlays | null, selections: readonly Selection[]): MotionSegment[] {
  const bySeg = new Map<number, MotionSegment>();
  const entry = (seg: number): MotionSegment => {
    let s = bySeg.get(seg);
    if (!s) {
      s = { seg, slot: segSlot(seg), startMs: null, endMs: null, reason: null, candidates: [], choice: { kind: "none" } };
      bySeg.set(seg, s);
    }
    return s;
  };
  for (const o of overlays?.segments ?? []) Object.assign(entry(o.seg), { startMs: o.start_ms, endMs: o.end_ms, reason: o.reason });
  for (const c of candidates) {
    const seg = segOf(c.slot);
    if (seg !== null) entry(seg).candidates.push(c);
  }
  for (const sel of selections) {
    const seg = segOf(sel.slot);
    if (seg === null || !bySeg.has(seg)) continue;
    bySeg.get(seg)!.choice = sel.value === null ? { kind: "excluded" } : { kind: "picked", candidateId: sel.value };
  }
  return [...bySeg.values()].sort((a, b) => a.seg - b.seg);
}

export function formatMs(ms: number): string {
  const s = ms / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
}
