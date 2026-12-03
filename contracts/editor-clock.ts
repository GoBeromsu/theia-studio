/** Cutroom shared 30fps integer edit clock (preview monitor, range cuts, captions, graphics, export).
 *
 * Output frame k has ONE canonical presentation stamp in integer milliseconds:
 *
 *     frameMs(k) = ceil(k * 100 / 3)        0, 34, 67, 100, 134, 167, 200, ...
 *
 * and is shown over the end-exclusive interval [frameMs(k), frameMs(k + 1)). Every consumer derives
 * frame numbers from this one discrete table rather than from the float instant k * 1000 / 30, so the
 * monitor, the cut boundaries, caption `enable` ranges and graphic start/end frames always agree.
 * Stamps are computed from k with integer arithmetic; nothing accumulates, so there is no drift
 * across cuts or over long sequences. The encoded MP4 still uses exact 1/30s packet timestamps:
 * frameMs is only the edit-time name of each frame and lies within [0, 1) ms of k * 1000 / 30.
 *
 * Inputs may be fractional (e.g. video.currentTime * 1000). Results are defined on the integer grid:
 *  - frameShownAt(ms) = largest k with frameMs(k) <= ms. For integer ms this equals the legacy
 *    floor(ms * 3 / 100); for fractional ms it can differ only inside the sub-millisecond gap
 *    (k * 1000 / 30, frameMs(k)), e.g. 33.5ms is still frame 0 because frame 1 is stamped 34.
 *  - frameAt(ms) = smallest k with frameMs(k) >= ms (first frame presented at or after ms). This
 *    differs from the legacy float rule ceil(ms * 30 / 1000) exactly when ms is a canonical stamp
 *    that is not a whole multiple of 100ms (34, 67, 134, ...): legacy said 2 for 34ms, while the
 *    frame presented at 34ms is frame 1. All other inputs agree. */
export const EDIT_FPS = 30;

/** Canonical integer-ms presentation stamp of output frame k (k >= 0 integer). */
export function frameMs(k: number): number {
  const n = 100 * k + 2;
  return (n - (n % 3)) / 3;
}

/** Index of the output frame shown at sequence time `ms` (negative / non-finite => 0). */
export function frameShownAt(ms: number): number {
  if (!(ms > 0) || !Number.isFinite(ms)) return 0;
  return Math.floor((3 * Math.floor(ms)) / 100);
}

/** First output frame whose canonical stamp is >= `ms` (negative / non-finite => 0). */
export function frameAt(ms: number): number {
  if (!(ms > 0) || !Number.isFinite(ms)) return 0;
  return Math.floor((3 * (Math.ceil(ms) - 1)) / 100) + 1;
}

/** Source time (integer ms when inputs are integers) presented on the first output frame of a clip
 * placed at sequence `offsetMs` with source in-point `inMs`: original inMs + (canonical stamp of the
 * clip's first displayed global frame - offset). Re-derived per clip, never accumulated. */
export function clipFirstSourceMs(inMs: number, offsetMs: number): number {
  return inMs + frameMs(frameAt(offsetMs)) - offsetMs;
}
