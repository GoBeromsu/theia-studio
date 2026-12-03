import { snapFrame } from './rangeCut.ts';
import { timecode, type Span } from './timelineTransport.ts';

/** Fixed on-screen magnet radius. Coarse pointers (touch) get a slightly larger radius. */
export const SNAP_PX = 8;
export const SNAP_PX_TOUCH = 12;
/** Same margin the legacy split uses: a cut must leave at least one frame on each side. */
export const MIN_CUT_MARGIN_MS = 34;

export type SnapKind = 'cut' | 'playhead' | 'in' | 'out' | 'marker' | 'caption' | 'graphic';
export type SnapTarget = { ms: number; kind: SnapKind };
export type SnapResult = { ms: number; kind: SnapKind | 'frame' | 'none' };

export const snapKindLabel: Record<SnapResult['kind'], string> = {
  cut: '컷', playhead: '재생 헤드', in: 'In', out: 'Out', marker: '마커', caption: '자막', graphic: '그래픽', frame: '프레임', none: '',
};

type TargetSource = {
  spans: Span[]; playhead?: number; marks?: { inMs: number | null; outMs: number | null };
  captions?: { seqStartMs: number; seqEndMs: number }[]; graphics?: { seqStartMs: number; seqEndMs: number }[];
  markers?: { seqMs: number }[];
};
type TargetOptions = { skip?: SnapKind[]; skipMs?: number[] };

/** Every edit point a pointer may magnetise to. `skipMs` removes the dragged edge itself (self). */
export function snapTargets(src: TargetSource, opt: TargetOptions = {}): SnapTarget[] {
  const out: SnapTarget[] = [];
  const skip = new Set(opt.skip ?? []);
  const add = (ms: number | null | undefined, kind: SnapKind) => {
    if (ms === null || ms === undefined || !Number.isFinite(ms) || skip.has(kind)) return;
    if (opt.skipMs?.some(s => Math.abs(s - ms) < 0.5)) return;
    out.push({ ms, kind });
  };
  if (src.spans.length) { add(src.spans[0]!.start, 'cut'); for (const s of src.spans) add(s.end, 'cut'); }
  add(src.playhead, 'playhead');
  add(src.marks?.inMs, 'in'); add(src.marks?.outMs, 'out');
  for (const m of src.markers ?? []) add(m.seqMs, 'marker');
  for (const c of src.captions ?? []) { add(c.seqStartMs, 'caption'); add(c.seqEndMs, 'caption'); }
  for (const g of src.graphics ?? []) { add(g.seqStartMs, 'graphic'); add(g.seqEndMs, 'graphic'); }
  return out;
}

/** Priority among equidistant targets: explicit edit points beat incidental ones.
 * Markers rank below the In/Out marks and cuts, above captions and graphics. */
const rank: Record<SnapKind, number> = { playhead: 0, in: 1, out: 1, cut: 2, marker: 3, caption: 4, graphic: 5 };

/**
 * Snap a sequence time. With `enabled`, the nearest target within `thresholdPx` (converted with
 * `scale` px/ms) wins; otherwise the time falls onto the frame grid (start of the displayed frame).
 * Disabled snapping still quantises to frames so edits never land between frames.
 */
export function nearestTarget(ms: number, targets: SnapTarget[], scale: number, thresholdPx = SNAP_PX): SnapTarget | null {
  if (!(scale > 0) || !Number.isFinite(ms)) return null;
  const radius = thresholdPx / scale;
  let best: SnapTarget | null = null, bestD = Infinity;
  for (const t of targets) {
    const d = Math.abs(t.ms - ms);
    if (d > radius) continue;
    if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && best && rank[t.kind] < rank[best.kind])) { best = t; bestD = d; }
  }
  return best;
}
/** Round a signed duration to a whole number of frames (integer ms). */
export function frameDelta(ms: number, fps = 30) {
  const k = Math.round(ms * fps / 1000);
  // Same integer grid as rangeCut.frameMs: frame k starts at ceil(k·1000/fps) ms.
  return k === 0 ? 0 : Math.sign(k) * Math.ceil(Math.abs(k) * 1000 / fps - 1e-9);
}

export function snapTime(ms: number, targets: SnapTarget[], scale: number, o: { enabled: boolean; total: number; thresholdPx?: number }): SnapResult {
  const at = Math.max(0, Math.min(o.total, ms));
  if (o.enabled) {
    const best = nearestTarget(at, targets, scale, o.thresholdPx);
    if (best) return { ms: Math.max(0, Math.min(o.total, best.ms)), kind: best.kind };
  }
  const f = snapFrame(at, o.total);
  return { ms: f, kind: f === at ? 'none' : 'frame' };
}

/** Where a blade click at `ms` would cut, or null when it would leave a sub-frame fragment / hit a cut. */
export function bladeCut(spans: Span[], ms: number): { span: Span; ms: number } | null {
  if (!Number.isFinite(ms)) return null;
  const span = spans.find(s => ms >= s.start && ms < s.end);
  if (!span || ms - span.start < MIN_CUT_MARGIN_MS || span.end - ms < MIN_CUT_MARGIN_MS) return null;
  return { span, ms: Math.round(ms) };
}

/** Signed delta readout used by trim tooltips, e.g. "+0.40s (+12f)". */
export function formatDelta(ms: number, fps = 30) {
  const sign = ms > 0 ? '+' : ms < 0 ? '−' : '±';
  const a = Math.abs(ms), frames = Math.round(a * fps / 1000);
  return `${sign}${(a / 1000).toFixed(2)}s (${sign}${frames}f)`;
}

/** Tooltip text for a ghost guide. */
export function guideLabel(mode: 'blade' | 'trim' | 'seek', at: SnapResult, extra?: string) {
  const head = mode === 'blade' ? '자르기' : mode === 'seek' ? '이동' : extra ?? '';
  const snapped = at.kind !== 'none' && at.kind !== 'frame' ? ` · ⟂ ${snapKindLabel[at.kind]}` : '';
  return mode === 'trim' ? `${head}${snapped}` : `${head} ${timecode(at.ms)}${snapped}`;
}
