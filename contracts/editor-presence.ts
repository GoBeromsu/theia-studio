/** Runtime observations only. Ephemeral job metadata, never part of a saved project. */
import { clipAt, type EditorProject } from './editor.ts';
export type ReceiptLane = 'video' | 'audio' | 'caption' | 'graphic' | 'music' | 'marker' | 'overlay';
export type ReceiptTarget = { lane: ReceiptLane; control?: string; clipId?: string; seqStartMs?: number; seqEndMs?: number;
  source?: { assetId: string; clipId: string; atMs: number; endMs: number }; musicId?: string };
export type ReceiptKind = 'job.start' | 'role.start' | 'evidence.read' | 'command.validated' | 'window.empty' | 'window.failed' | 'role.done' | 'role.partial' | 'role.failed' | 'job.ready' | 'job.partial' | 'job.failed' | 'job.cancelled';
export type ReceiptInput = { kind: ReceiptKind; role?: string; label: string; window?: { index: number; of: number; startMs: number; endMs: number }; target?: ReceiptTarget; op?: string };
export type JobReceipt = ReceiptInput & { seq: number; at: number };
export const RECEIPT_LIMIT = 160;
export function appendReceipt(list: JobReceipt[], input: ReceiptInput, now = Date.now()): JobReceipt {
  const e = { ...input, label: input.label.slice(0, 180), seq: (list.at(-1)?.seq ?? 0) + 1, at: now };
  list.push(e); if (list.length > RECEIPT_LIMIT) list.splice(0, list.length - RECEIPT_LIMIT); return e;
}
/** Pin the beginning of a real edit/window to ORIGINAL source media. Never guess a point for a global command. */
export function anchorTarget(p: EditorProject, t: ReceiptTarget): ReceiptTarget {
  if (t.seqStartMs === undefined || t.lane === 'music') return t;
  const a = clipAt(p, t.seqStartMs); if (!a || (t.clipId && t.clipId !== a.clip.id)) return t;
  return { ...t, clipId: a.clip.id, source: { assetId: a.clip.assetId, clipId: a.clip.id, atMs: a.sourceMs, endMs: Math.min(a.clip.outMs, a.sourceMs + Math.max(0, (t.seqEndMs ?? t.seqStartMs) - t.seqStartMs)) } };
}
/** A draft may have been cut, reordered or duplicated. Remap by clip identity + source time; if that clip is gone,
 * require ONE matching use of the source. No seek, no nearest-point fallback. */
export function locateReceipt(p: Pick<EditorProject, 'clips' | 'music'>, t?: ReceiptTarget): number | null {
  if (t?.musicId) { const m = p.music?.find(x => x.id === t.musicId); return m?.startMs ?? null; }
  const s = t?.source; if (!s) return null;
  let at = 0; const matches: number[] = [];
  for (const c of p.clips) {
    if (c.assetId === s.assetId && s.atMs >= c.inMs && (s.atMs < c.outMs || (s.atMs === c.outMs && s.atMs === s.endMs))) {
      const pos = at + s.atMs - c.inMs;
      if (c.id === s.clipId) return pos; matches.push(pos);
    }
    at += c.outMs - c.inMs;
  }
  return matches.length === 1 ? matches[0]! : null;
}
