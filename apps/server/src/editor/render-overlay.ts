import { stat } from 'node:fs/promises';
import { overlayRect, sequenceOverlays, type EditorProject, type SequencedOverlay } from '../../../../contracts/editor.ts';
import { frameAt, frameMs, frameShownAt } from '../../../../contracts/editor-clock.ts';
import { isAudioAsset, resolveEditorAsset, resolveEditorMedia } from './media.ts';
import { localInput, mediaError } from './media-tools.ts';
import type { ClipContext, ExtraInput } from './render.ts';

/** Upper video tracks (V2 / V3 / V4, model name "overlays") in the export. An overlay lives in SEQUENCE time and does not know about cuts, so each
 * clip segment renders the part of every overlay that falls inside it:
 *  - picture: global output frame g shows the overlay iff frameMs(g) is in [seqStartMs, seqEndMs), i.e.
 *    g in [frameAt(seqStartMs), frameAt(seqEndMs)); a segment takes the frames of that range it owns, so an
 *    overlay across several clips is continuous to the frame, with no frame shown twice or dropped. Frame g
 *    shows overlay source time inMs + frameMs(g) - seqStartMs (the 30 fps edit clock, as for clips).
 *  - geometry: overlayRect (contract) in output pixels; V2 is drawn first, then V3, then V4 on top (the upper track wins; a `fit` clip is full frame); after grade and
 *    video fade of the clip, before graphics and captions.
 *  - opacity: `opacity` x the linear fades of overlayOpacityAt, evaluated at each frame's canonical stamp:
 *    the part's timestamps are made overlay-relative so a fade that crosses a cut continues, not restarts.
 *  - sound: the same source range at exact samples (48 per ms), the same linear fades (not `opacity`),
 *    delayed to its position in the segment and summed with the clip's dialogue at unity (normalize=0),
 *    then the -1 dBFS safety limiter (transparent below the ceiling) and the hold to the segment's
 *    exact sample count. A muted overlay, a muted project and an overlay asset without sound add nothing;
 *    a muted CLIP silences only its own dialogue.
 * Only video assets can be overlays: the library has no image items (media.ts imports video or audio). */
export interface OverlayPart {
  overlay: SequencedOverlay; input: ExtraInput; keyArgs: string[];
  /** Local output frames [n0, n1) of the segment that show the overlay; n1 <= n0 when it shows on none. */
  n0: number; n1: number;
  /** Frame index in the 30 fps stream decoded from `-ss seek` that is shown on local frame n0. */
  startFrame: number;
  /** Global frame of local frame n0. */
  global0: number;
  rect: { width: number; height: number; left: number; top: number };
  /** Sound: source sample to start from (after the seek), length in ms, delay inside the segment in ms, position inside the overlay in ms. */
  audible: boolean; startSample: number; lengthMs: number; delayMs: number; intoMs: number;
}
const seekSeconds = (inMs: number) => Math.max(0, Math.floor((inMs-1000)/1000));
const zOrder = (a: SequencedOverlay, b: SequencedOverlay) => a.lane - b.lane || a.seqStartMs - b.seqStartMs || a.id.localeCompare(b.id);
const parts = new WeakMap<ClipContext, Promise<OverlayPart[]>>();
/** The overlay parts of one clip segment in drawing order (V2, V3, V4). The same objects are returned for the
 * video and the audio graph of a context, so both can share one FFmpeg input. */
export function overlayParts(x: ClipContext): Promise<OverlayPart[]> {
  let made = parts.get(x);
  if (!made) parts.set(x, made = build(x));
  return made;
}
async function build(x: ClipContext): Promise<OverlayPart[]> {
  if (!x.project.overlays?.length) return [];
  const { offset, width: w, height: h } = x, end = offset + x.clip.outMs - x.clip.inMs, first = frameAt(offset);
  const out: OverlayPart[] = [];
  for (const o of sequenceOverlays(x.project).sort(zOrder)) {
    const lo = Math.max(o.seqStartMs, offset), hi = Math.min(o.seqEndMs, end);
    if (hi <= lo) continue;
    const { asset, path } = resolveEditorAsset(x.root, o.assetId);
    const global0 = frameAt(lo), n0 = global0 - first, n1 = Math.min(frameAt(hi), first + x.frames) - first;
    const srcLo = o.inMs + lo - o.seqStartMs, seek = seekSeconds(srcLo);
    const keyArgs = ['-ss', String(seek), '-t', String((o.inMs + hi - o.seqStartMs + 250)/1000 - seek)];
    const s = await stat(path);
    out.push({ overlay: o, keyArgs, input: { args: [...localInput, ...keyArgs, '-i', path], source: { id: o.assetId, bytes: s.size, mtimeMs: Math.round(s.mtimeMs) } },
      n0, n1, global0, startFrame: Math.max(0, frameShownAt(o.inMs + frameMs(global0) - o.seqStartMs - seek*1000)),
      rect: overlayRect(o, { w: asset.width, h: asset.height }, { w, h }),
      audible: !x.project.muted && !o.muted && asset.hasAudio, startSample: (srcLo - seek*1000)*48, lengthMs: hi - lo, delayMs: lo - offset, intoMs: lo - o.seqStartMs });
  }
  return out;
}
const sec = (ms: number) => (ms/1000).toFixed(3);
/** The video part with overlays: `base` filters (frame clock … colour) then one overlay per part, then `text`
 * (graphics, captions). Without a visible part this is the plain single chain, byte for byte. */
export async function overlayVideoGraph(x: ClipContext, base: string[], text: string[]): Promise<{ graph: string; inputs: ExtraInput[]; extra?: Record<string, unknown> }> {
  const shown = (await overlayParts(x)).filter(p => p.n1 > p.n0);
  if (!shown.length) return { graph: '[0:v:0]' + [...base, ...text].join(',') + '[v]', inputs: [] };
  const graph = [`[0:v:0]${base.join(',')}[b0]`];
  for (const [k, p] of shown.entries()) {
    const o = p.overlay, count = p.n1 - p.n0, length = o.seqEndMs - o.seqStartMs;
    const fades = o.fadeInMs || o.fadeOutMs ? [
      // Timestamps = canonical stamp of each frame, relative to the overlay's start, in microseconds.
      'settb=1/1000000', `setpts=(ceil((N+${p.global0})*100/3)-${o.seqStartMs})*1000`,
      ...(o.fadeInMs ? [`fade=t=in:st=0:d=${sec(o.fadeInMs)}:alpha=1`] : []),
      ...(o.fadeOutMs ? [`fade=t=out:st=${sec(length - o.fadeOutMs)}:d=${sec(o.fadeOutMs)}:alpha=1`] : [])] : [];
    const opacity = o.opacity !== undefined && o.opacity < 1 ? [`colorchannelmixer=aa=${Number(o.opacity.toFixed(6))}`] : [];
    graph.push(`[${k+1}:v:0]` + ['fps=30:start_time=0', 'tpad=stop_mode=clone:stop_duration=2', `trim=start_frame=${p.startFrame}:end_frame=${p.startFrame+count}`, 'setpts=PTS-STARTPTS',
      `scale=${p.rect.width}:${p.rect.height}:flags=bicubic`, 'setsar=1', 'format=yuva420p', ...fades, ...opacity, 'settb=1/30', `setpts=N+${p.n0}`].join(',') + `[ov${k}]`,
      `[b${k}][ov${k}]overlay=x=${p.rect.left}:y=${p.rect.top}:format=yuv420:eof_action=pass:enable='between(n,${p.n0},${p.n1-1})'` + (k === shown.length-1 && !text.length ? '[v]' : `[b${k+1}]`));
  }
  if (text.length) graph.push(`[b${shown.length}]${text.join(',')}[v]`);
  return { graph: graph.join(';'), inputs: shown.map(p => p.input), extra: { overlayInputs: shown.map(p => p.keyArgs) } };
}
/** Same limiter as the music mix (render.ts MIX_LIMITER): -1 dBFS, 5 ms look-ahead, delay compensated, no make-up gain. */
const LIMITER = `alimiter=level_in=1:level_out=1:limit=${(10 ** (-1/20)).toFixed(6)}:attack=5:release=50:asc=0:level=0:latency=1`;
/** The audio part with overlay sound. `dialogue` is clipAudioGraph's text (ends in [a]); returned unchanged when no
 * overlay is audible in this segment. */
export async function overlayAudioPart(x: ClipContext, dialogue: string): Promise<{ graph: string; inputs: ExtraInput[]; extra?: Record<string, unknown> }> {
  const all = await overlayParts(x), heard = all.filter(p => p.audible);
  if (!heard.length) return { graph: dialogue, inputs: [] };
  // Input numbers are fixed by render.ts: the video part's inputs first, then ours that it does not already read.
  const video = x.frames ? all.filter(p => p.n1 > p.n0) : [], order = [...video, ...heard.filter(p => !video.includes(p))];
  const duration = x.clip.outMs - x.clip.inMs;
  const graph = [dialogue.replace(/\[a\]$/, '[dlg]')];
  for (const [k, p] of heard.entries()) {
    const o = p.overlay, length = o.seqEndMs - o.seqStartMs;
    graph.push(`[${order.indexOf(p)+1}:a:0]` + ['aresample=48000:async=1:first_pts=0', 'aformat=sample_fmts=flt:channel_layouts=stereo', `atrim=start_sample=${p.startSample}`, 'asetpts=PTS-STARTPTS', 'apad', `atrim=end_sample=${p.lengthMs*48}`,
      // afade reads its position from the timestamps: make them overlay-relative so a fade continues across a cut.
      ...(o.fadeInMs || o.fadeOutMs ? [`asetpts=(N+${p.intoMs*48})/SR/TB`,
        ...(o.fadeInMs ? [`afade=t=in:ss=0:ns=${o.fadeInMs*48}:curve=tri`] : []),
        ...(o.fadeOutMs ? [`afade=t=out:ss=${(length - o.fadeOutMs)*48}:ns=${o.fadeOutMs*48}:curve=tri`] : []), 'asetpts=N/SR/TB'] : []),
      ...(p.delayMs ? [`adelay=delays=${p.delayMs*48}S:all=1`] : [])].join(',') + `[oa${k}]`);
  }
  graph.push(`[dlg]${heard.map((_, k) => `[oa${k}]`).join('')}amix=inputs=${heard.length+1}:duration=first:normalize=0,${LIMITER},aformat=sample_fmts=s16:channel_layouts=stereo,asetpts=N/SR/TB,apad,atrim=end_sample=${duration*48}[a]`);
  return { graph: graph.join(';'), inputs: heard.map(p => p.input), extra: { overlayInputs: heard.map(p => p.keyArgs) } };
}
/** Before a job is queued: every overlay asset exists, is a video and is long enough. */
export function validateOverlays(root: string, p: EditorProject): void {
  const bad = (message: string) => mediaError(400, 'editor_invalid_project', message);
  for (const o of p.overlays ?? []) {
    const { asset } = resolveEditorMedia(root, o.assetId);
    if (isAudioAsset(asset)) throw bad('오버레이에는 영상만 쓸 수 있습니다. 오디오 파일은 음악 트랙에 추가하세요.');
    if (o.outMs > asset.durationMs) throw bad('오버레이의 끝 지점이 소스 영상보다 깁니다. 오버레이를 영상 길이 안으로 줄이세요.');
  }
}
