import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { durationOf, renderedProject, sequenceMusic, trackState, validateEditorProjectShape, type EditorClip, type EditorProject, type EditorRender, type SequencedMusic } from '../../../../contracts/editor.ts';
import { resolveEditorAsset, resolveEditorMedia } from './media.ts';
import { registerMediaErrors, storageError, interruptedRender, savedFailureMessage } from './media-errors.ts';
import { editorJson, invalidRecord, ffBase, localFile, localInput, mediaError, mediaTool, safeId, sendEditorFile } from './media-tools.ts';
import { captionFile, captionFilters, firstFrame, writeCaptionFiles } from './render-captions.ts';
import { motionFilters } from './render-motion.ts';
import { sequenceGraphics } from '../../../../contracts/editor-motion.ts';
import { framingFilters } from '../../../../contracts/editor-framing.ts';
import { clipFirstSourceMs, frameShownAt } from '../../../../contracts/editor-clock.ts';
import { DUCK_DB, activeAudio, audioFilters, musicFilters } from '../../../../contracts/editor-audio.ts';
import { ffmpegLog, parseLoudnorm } from './analysis.ts';
import { forcedX264, videotoolboxAvailable } from './render-encoder.ts';
import { DEFAULT_CACHE_BYTES, renderCache, segmentKey, type RenderCache, type SegmentSource } from './render-cache.ts';
import { clipFxChain, finalAudioFilter, loudnessCeilingDb, masterChain, requestedCeilingDb } from './render-fx.ts';
import { gradeAndFadeFilters } from './render-grade.ts';
import { overlayAudioPart, overlayVideoGraph, validateOverlays } from './render-overlay.ts';

const dimensions = { '16:9': [1920,1080], '9:16': [1080,1920], '1:1': [1080,1080] } as const;
const invalid = (message: string) => mediaError(400, 'editor_invalid_project', message);
function validate(root: string, body: unknown): asserts body is EditorProject {
  if (!validateEditorProjectShape(body) || !body.clips.length) throw invalid('클립을 하나 이상 추가하세요. 각 클립의 시작·끝 지점과 자막이 해당 클립 안에 있는지도 확인하세요.');
  if (durationOf(body)> 3_600_000 || body.clips.length>500 || body.captions.length>3000) throw invalid('한 번에 내보낼 수 있는 편집본은 최대 1시간, 클립 500개, 자막 3,000개입니다. 나누어 내보내세요.');
  const lengths = new Map<string, number>();
  for (const clip of body.clips) {
    const ms = lengths.get(clip.assetId) ?? resolveEditorAsset(root,clip.assetId).asset.durationMs;
    lengths.set(clip.assetId, ms);
    if (clip.outMs > ms) throw invalid('클립의 끝 지점이 소스 영상보다 깁니다. 클립을 영상 길이 안으로 줄이세요.');
  }
  // Music may be an audio item or a video with sound; a missing item fails here, before the job is queued.
  for (const m of body.music ?? [])
    if (m.outMs > resolveEditorMedia(root,m.assetId).asset.durationMs) throw invalid('음악의 끝 지점이 소스보다 깁니다. 음악을 소스 길이 안으로 줄이세요.');
  validateOverlays(root,body);
}
const readJob = (root: string, id: string): EditorRender => {
  if (!safeId(id)) throw mediaError(404, 'editor_render_missing', '내보내기 작업을 찾을 수 없습니다. 편집본을 열어 새로 내보내세요.');
  const job = editorJson<EditorRender & {failureCode?:string}>(localFile(root,'renders',id,'job.json'));
  if (!job || (job.id !== undefined && job.id !== id) || !['queued','rendering','ready','failed'].includes(job.status)) throw invalidRecord();
  const progress = Number.isFinite(job.progress) ? Math.max(0, Math.min(100, job.progress)) : 0;
  if (job.status === 'ready') return {id,status:'ready',progress:100,videoUrl:`/api/editor/renders/${id}/video`,srtUrl:`/api/editor/renders/${id}/captions`};
  if (job.status === 'failed') return {id,status:'failed',progress,error:savedFailureMessage(job.failureCode)};
  return {id,status:job.status,progress};
};
export function resolveEditorRender(root: string, id: string): { path: string; project: EditorProject; srtPath: string } {
  if (readJob(root,id).status !== 'ready') throw mediaError(409, 'editor_render_not_ready', '아직 사용할 수 있는 결과가 없습니다. 내보내기 상태를 확인하고, 실패했다면 다시 내보내세요.');
  return { path:localFile(root,'renders',id,'video.mp4'), project:editorJson<EditorProject>(localFile(root,'renders',id,'project.json')), srtPath:localFile(root,'renders',id,'captions.srt') };
}
async function saveJob(dir: string, state: EditorRender) {
  await writeFile(join(dir,'job.tmp'), JSON.stringify(state)); await rename(join(dir,'job.tmp'),join(dir,'job.json'));
}

// Clips render in a bounded worker pool (see renderWorkers): memory use is independent of timeline length. Count VIDEO frames on
// the global 30fps clock (no per-cut drift), while each audio cut contains exactly 48 samples/ms.
// Joining PCM before the single AAC encode avoids encoder-delay gaps between clips.
/** One clip's audio chain: exactly duration*48 samples of s16 stereo at 48 kHz. Per-clip gain and
 * fades (contracts/editor-audio.ts audioFilters, the preview's maths) run on the trimmed clip, so
 * fade positions are clip-relative sample counts. A muted clip, a muted project and a source with
 * no audio track are generated silence. A clip without active audio settings gets the same graph
 * as before those settings existed. Voice clean-up (audio.clean) runs on the trimmed clip BEFORE gain
 * and fades and is held to the same sample count again, whatever the denoiser and limiter buffer. */
export function clipAudioGraph(p: Pick<EditorProject,'muted'>, c: EditorClip, hasAudio: boolean, seek: number): string {
  const duration = c.outMs - c.inMs, audio = activeAudio(c);
  if (p.muted || !hasAudio || audio?.muted) return `anullsrc=r=48000:cl=stereo,atrim=end_sample=${duration*48}[a]`;
  return ['[0:a:0]aresample=48000:async=1:first_pts=0','aformat=sample_fmts=s16:channel_layouts=stereo',`atrim=start_sample=${(c.inMs-seek*1000)*48}`,
    'asetpts=PTS-STARTPTS','apad',`atrim=end_sample=${duration*48}`,
    ...clipFxChain(c,duration), // RENDER-AV: legacy clean, then audio.fx, held to the sample count (render-fx.ts)
    ...audioFilters(c,duration)].join(',') + '[a]';
}
/** Safety limiter for a dialogue + music sum that gets no loudness pass: ceiling -1 dBFS (0.891251), 5 ms
 * look-ahead with the delay compensated (sample positions do not move), 50 ms release, no make-up gain
 * (level=0), so a mix that stays under the ceiling passes through unchanged. Only ever in the music mix
 * graph: an export without music never runs it. */
export const MIX_LIMIT_DB = -1;
export const MIX_LIMITER = `alimiter=level_in=1:level_out=1:limit=${(10 ** (MIX_LIMIT_DB/20)).toFixed(6)}:attack=5:release=50:asc=0:level=0:latency=1`;
/** Whole-second input seek used for clips and music: at least one second before the in-point. */
export const seekSeconds = (inMs: number) => Math.max(0, Math.floor((inMs-1000)/1000));
/** The music mix as ONE filter graph. Input 0 is the joined dialogue PCM, input i+1 is music[i]
 * (opened with -ss seekSeconds(inMs), so each music clip is decoded once). Per music clip: trim to
 * [inMs,outMs) at exact samples, gain and fades (musicFilters, the preview's maths), then a
 * sample-exact delay to its sequence start. Clips with duck:true are summed into one bus and lowered
 * by exactly DUCK_DB while the dialogue is above -26 dBFS (20 ms attack, 400 ms release): the bus
 * minus (1-10^(-DUCK_DB/20)) x a copy of itself gated by the dialogue. Clips without duck bypass
 * that bus. Final = dialogue + beds with no automatic level change (normalize=0), held to exactly
 * totalMs*48 samples. The apad before the gate works around FFmpeg ending a sidechain filter early.
 * `limit` adds the safety limiter (MIX_LIMITER) on the sum: used when no loudness pass follows, because
 * dialogue + music can exceed full scale and would clip in the AAC encode. */
export function musicMixGraph(music: readonly SequencedMusic[], totalMs: number, limit = false): string {
  const graph: string[] = []; const ducked: string[] = [], plain: string[] = [];
  for (const [i,m] of music.entries()) {
    const length = m.seqEndMs - m.seqStartMs;
    graph.push(`[${i+1}:a:0]` + ['aresample=48000:async=1:first_pts=0','aformat=sample_fmts=fltp:channel_layouts=stereo',`atrim=start_sample=${(m.inMs-seekSeconds(m.inMs)*1000)*48}`,
      'asetpts=PTS-STARTPTS','apad',`atrim=end_sample=${length*48}`,...musicFilters(m,length),...(m.seqStartMs ? [`adelay=delays=${m.seqStartMs*48}S:all=1`] : [])].join(',') + `[m${i}]`);
    (m.duck ? ducked : plain).push(`[m${i}]`);
  }
  const voice = '[0:a:0]aformat=sample_fmts=fltp:channel_layouts=stereo';
  if (ducked.length) {
    const cut = (1 - 10 ** (-DUCK_DB/20)).toFixed(6);
    graph.push(`${voice},asplit=2[voice][sc]`,
      `${ducked.join('')}${ducked.length > 1 ? `amix=inputs=${ducked.length}:duration=longest:normalize=0,` : ''}asplit=2[mdry][mraw]`,
      '[mraw]apad[mwet]', '[sc]dcshift=shift=0.000001[key]',
      '[mwet][key]sidechaingate=threshold=0.05:ratio=9000:range=0:knee=1:attack=20:release=400[mspeech]',
      `[mspeech]volume=-${cut}[mcut]`, '[mdry][mcut]amix=inputs=2:duration=first:normalize=0[ducked]');
  } else graph.push(`${voice}[voice]`);
  const beds = [...(ducked.length ? ['[ducked]'] : []),...plain];
  graph.push(`[voice]${beds.join('')}amix=inputs=${beds.length+1}:duration=first:normalize=0,${limit ? `${MIX_LIMITER},` : ''}apad,atrim=end_sample=${totalMs*48}[a]`);
  return graph.join(';');
}
const concatInput = (list: string) => ['-protocol_whitelist','file','-f','concat','-safe','1','-i',list];
/** Dialogue + music => work/mix.wav (32-bit float, so a hot sum reaches the loudness pass unclipped)
 * and work/mix.list. Returns the list the loudness pass and the AAC encode read; without audible
 * music that is the untouched dialogue list (no limiter, no extra pass: such exports are unchanged). A music item with no sound track is skipped. */
async function mixMusic(root: string, work: string, p: EditorProject, total: number, signal: AbortSignal): Promise<string> {
  const music: SequencedMusic[] = []; const inputs: string[] = [];
  for (const m of p.muted ? [] : sequenceMusic(p)) {
    const {asset,path} = resolveEditorMedia(root,m.assetId);
    if (!asset.hasAudio) continue;
    const seek = seekSeconds(m.inMs);
    music.push(m); inputs.push(...localInput,'-ss',String(seek),'-t',String((m.outMs+250)/1000 - seek),'-i',path);
  }
  if (!music.length) return 'audio.list';
  // With a loudness target the two-pass loudnorm (true-peak ceiling -1 dBTP) follows; without one the limiter holds the sum.
  await writeFile(join(work,'filter-mix.txt'),musicMixGraph(music,total,!p.loudness));
  await mediaTool('ffmpeg',[...ffBase,...concatInput('audio.list'),...inputs,'-/filter_complex','filter-mix.txt','-map','[a]','-vn','-c:a','pcm_f32le','mix.wav'],
    {cwd:work, signal, render:true, timeoutMs:30*60_000});
  await writeFile(join(work,'mix.list'),'file mix.wav\n');
  return 'mix.list';
}
/** The last FFmpeg run: copy the joined video, encode the joined (or mixed) audio to AAC once. */
export const joinArgs = (audioList: string, loudnessFilter: string | null): string[] =>
  [...ffBase,'-protocol_whitelist','file','-f','concat','-safe','1','-i','video.list',...concatInput(audioList),'-map','0:v:0','-map','1:a:0',
    ...(loudnessFilter ? ['-af',loudnessFilter] : []),'-c:v','copy','-video_track_timescale','90000','-c:a','aac','-b:a','192k','-ar','48000','-movflags','+faststart','finished.mp4'];
/** What the export-time loudness pass did; saved in job.json next to the terminal state. */
export type LoudnessReport = { targetLufs: number; applied: boolean; measuredLufs?: number; measuredTruePeakDb?: number;
  /** True-peak ceiling the pass normalised to (dBTP): -1, or the master limiter's ceiling when lower. */
  ceilingDb?: number;
  /** Integrated loudness of the exported file, measured after the final encode. */
  outputLufs?: number;
  /** True peak of the exported file (after the AAC encode), dBTP. */
  outputTruePeakDb?: number; note?: string };
/** Pass 1 of two-pass loudnorm on the joined PCM. Returns the filter for pass 2 (linear gain with a
 * true-peak ceiling of -1 dBTP, or the master limiter's ceiling when that is lower, resampled back to
 * 48 kHz and held to the exact sample count), or no filter with a note when there is nothing to
 * normalise. When the linear gain would break the ceiling, loudnorm switches to its dynamic mode on its
 * own, so the target is still met; `checkLoudness` notes the rare case where the ceiling makes it
 * impossible. Never fails the export. */
async function loudnessPass(work: string, p: EditorProject, totalMs: number, audioList: string, signal: AbortSignal, pre: string[] = []): Promise<{ filter: string | null; report: LoudnessReport }> {
  const targetLufs = p.loudness!.targetLufs, ceilingDb = loudnessCeilingDb(p), tp = ceilingDb.toFixed(1);
  const skip = (note: string) => ({ filter: null, report: { targetLufs, applied: false, note } });
  if (p.muted) return skip('muted project: nothing to normalise');
  let log: string;
  try {
    log = await ffmpegLog([...concatInput(audioList),'-map','0:a:0','-af',[...pre,`loudnorm=I=${targetLufs}:TP=${tp}:LRA=11:print_format=json`].join(','),'-f','null','-'],
      { cwd:work, signal, timeoutMs:600000 });
  } catch (e) { if (signal.aborted) throw e; return skip('loudness measurement failed: exported without normalisation'); }
  const m = parseLoudnorm(log);
  if (!m) return skip('audio is silent or could not be measured: exported without normalisation');
  // A dialogue + music sum (32-bit float) can measure above 0 LUFS, which loudnorm refuses as input (measured_I and
  // measured_thresh must be <= 0). A plain gain moves I, true peak and threshold by the same dB, so turn the mix down
  // by a whole number of dB first and hand loudnorm the shifted measurements: the result is the same normalisation.
  const over = Math.max(m.input_i, m.input_thresh), shift = over > -1 ? Math.ceil(over) + 1 : 0;
  const n = (v: number) => Number((v - shift).toFixed(2));
  const filter = `${shift ? `volume=-${shift}dB,` : ''}loudnorm=I=${targetLufs}:TP=${tp}:LRA=11:measured_I=${n(m.input_i)}:measured_TP=${n(m.input_tp)}:measured_LRA=${m.input_lra}:measured_thresh=${n(m.input_thresh)}:offset=${m.target_offset}:linear=true,` +
    `aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=end_sample=${totalMs*48}`;
  return { filter, report: { targetLufs, applied: true, measuredLufs: m.input_i, measuredTruePeakDb: m.input_tp, ceilingDb } };
}
/** With a master limiter, the programme after width -> loudnorm -> limiter is measured (audio only) and a
 * make-up gain is added between loudnorm and the limiter until the integrated loudness lands within
 * 0.5 LU of the target (at most three measurements). The limiter therefore only shapes the peaks it must
 * hold under the ceiling; it does not pull the programme below the target. Stops early when more gain no
 * longer raises the loudness (the ceiling makes the target impossible; checkLoudness then notes it). */
async function settleLoudness(work: string, p: EditorProject, totalMs: number, audioList: string, filter: string, targetLufs: number, signal: AbortSignal): Promise<string> {
  if (p.muted || p.master?.limiterDb === undefined || !filter.includes(':linear=true,')) return filter;
  const withGain = (db: number) => db ? filter.replace(':linear=true,', `:linear=true,volume=${db.toFixed(2)}dB,`) : filter;
  let gain = 0, best = { gain: 0, miss: Infinity }, last: { gain: number; lufs: number } | null = null;
  for (let i = 0; i < 4; i++) {
    let m: ReturnType<typeof parseLoudnorm>;
    try { m = parseLoudnorm(await ffmpegLog([...concatInput(audioList),'-map','0:a:0','-af',`${finalAudioFilter(p,totalMs,withGain(gain))},loudnorm=print_format=json`,'-f','null','-'],{ cwd:work, signal, timeoutMs:600000 })); }
    catch (e) { if (signal.aborted) throw e; break; }
    if (!m) break;
    const miss = targetLufs - m.input_i;
    if (Math.abs(miss) < Math.abs(best.miss)) best = { gain, miss };
    if (Math.abs(miss) <= 0.5) break;
    // How much loudness one dB of make-up still buys (1 before the limiter bites, towards 0 as it saturates).
    const eff = last && gain !== last.gain ? (m.input_i - last.lufs) / (gain - last.gain) : 1;
    if (eff < 0.1) break;
    last = { gain, lufs: m.input_i };
    const next = Math.min(24, Math.max(-24, gain + miss / Math.min(1, eff)));
    if (Math.abs(next - gain) < 0.05) break;
    gain = next;
  }
  return withGain(best.gain);
}
/** Allowed distance between the export's integrated loudness and the target (LU). */
export const LOUDNESS_TOLERANCE_LU = 1;
/** Measures the finished file's integrated loudness and adds it to the report; when it misses the target by
 * more than LOUDNESS_TOLERANCE_LU the true-peak ceiling made the target impossible, and the report says so.
 * A failed measurement leaves the report as it was (the export itself is fine). */
async function checkLoudness(work: string, file: string, report: LoudnessReport, signal: AbortSignal): Promise<LoudnessReport> {
  if (!report.applied) return report;
  let m: ReturnType<typeof parseLoudnorm>;
  try { m = parseLoudnorm(await ffmpegLog(['-i',file,'-map','0:a:0','-af','loudnorm=print_format=json','-f','null','-'],{ cwd:work, signal, timeoutMs:600000 })); }
  catch (e) { if (signal.aborted) throw e; return report; }
  if (!m) return report;
  const outputLufs = Number(m.input_i.toFixed(1));
  const miss = Math.abs(outputLufs - report.targetLufs) > LOUDNESS_TOLERANCE_LU;
  return { ...report, outputLufs, outputTruePeakDb: Number(m.input_tp.toFixed(1)), ...(miss ? { note: `the ${(report.ceilingDb ?? -1).toFixed(1)} dBTP ceiling made the ${report.targetLufs} LUFS target impossible: exported at ${outputLufs} LUFS` } : {}) };
}

/** Extra dB taken off when the encoded file's true peak is above the requested ceiling. */
const TRUE_PEAK_TRIM_MARGIN_DB = 0.2;
/** A lossy encode can overshoot the limiter by more than the fixed headroom on long, dense speech. When the finished
 * file's measured true peak is above the ceiling the project asked for, the audio alone is turned down by the excess
 * (plus a small margin) and encoded once more; the picture is copied. Loudness moves by the same fraction of a dB and
 * the report is measured again, so it always describes the file that is delivered. */
async function holdTruePeak(work: string, p: EditorProject, report: LoudnessReport, signal: AbortSignal): Promise<LoudnessReport> {
  const want = requestedCeilingDb(p), got = report.outputTruePeakDb;
  if (!report.applied || got === undefined || got <= want) return report;
  const trim = Number((got - want + TRUE_PEAK_TRIM_MARGIN_DB).toFixed(2));
  await mediaTool('ffmpeg',[...ffBase,'-i','finished.mp4','-map','0:v:0','-map','0:a:0','-c:v','copy','-af',`volume=-${trim}dB`,'-c:a','aac','-b:a','192k','-ar','48000','-movflags','+faststart','peak-held.mp4'],
    {cwd:work, signal, render:true, timeoutMs:600000});
  await rename(join(work,'peak-held.mp4'),join(work,'finished.mp4'));
  const after = await checkLoudness(work,'finished.mp4',report,signal);
  return { ...after, note: [after.note, `true peak was ${got} dBTP after encoding; audio lowered by ${trim} dB to hold ${want} dBTP`].filter(Boolean).join('; ') };
}

// ---- Per-clip segments: pure graph construction, encoder choice, worker pool, segment cache ----
export type RenderEncoder = 'auto' | 'x264' | 'videotoolbox';
export type RenderQuality = 'draft' | 'standard' | 'high';
export interface RenderOptions { encoder: RenderEncoder; quality: RenderQuality }
export const DEFAULT_RENDER_OPTIONS: RenderOptions = { encoder: 'auto', quality: 'standard' };
/** What the export did, saved in job.json (no paths). `fallback` lists clip indexes whose hardware encode failed and were encoded with x264. */
export interface RenderStats { encoder: 'x264' | 'videotoolbox'; quality: RenderQuality; workers: number; clips: number;
  video: { encoded: number; cached: number }; audio: { encoded: number; cached: number }; fallback: number[]; ms: number }

let toolVersion: Promise<string> | null = null;
/** First line of `ffmpeg -version`, part of every segment key. A failed probe is not remembered. */
const ffmpegVersion = () => toolVersion ??= mediaTool('ffmpeg',['-hide_banner','-version'],{timeoutMs:15_000})
  .then(out => out.toString().split('\n',1)[0]!.trim(), e => { toolVersion = null; throw e; });
export { videotoolboxAvailable };
/** 'auto' picks the hardware encoder for draft and standard when it works; high quality stays on x264. */
export async function chooseEncoder(o: RenderOptions): Promise<'x264' | 'videotoolbox'> {
  if (forcedX264() || o.encoder === 'x264') return 'x264';
  if (o.encoder === 'auto' && (o.quality === 'high' || process.env.VITEST || process.env.NODE_ENV === 'test')) return 'x264';
  return await videotoolboxAvailable() ? 'videotoolbox' : 'x264';
}
/** Hardware bitrate targets for 1920x1080 at 30 fps, scaled by pixel count. */
export const VT_MBPS = { draft: 6, standard: 12, high: 20 } as const;
const X264 = { draft: ['veryfast','24'], standard: ['veryfast','18'], high: ['fast','16'] } as const;
const X264_THREADS = 3;
/** Output arguments of a segment's video stream. x264 at 'standard' is the reference path: deterministic
 * and unchanged from before encoder selection existed. videotoolbox: bitrate target, 2 s GOP (every segment
 * file starts with an IDR and is a closed unit for the concat copy), 4:2:0 8-bit, BT.709 tags. */
export function videoOutputArgs(encoder: 'x264' | 'videotoolbox', quality: RenderQuality, w: number, h: number): string[] {
  if (encoder === 'x264') return ['-c:v','libx264','-preset',X264[quality][0],'-crf',X264[quality][1],'-threads',String(X264_THREADS),'-pix_fmt','yuv420p','-video_track_timescale','90000'];
  const kbps = Math.round(VT_MBPS[quality] * 1000 * (w*h) / (1920*1080));
  return ['-c:v','h264_videotoolbox','-profile:v','high','-allow_sw','1','-b:v',`${kbps}k`,'-maxrate',`${Math.round(kbps*1.5)}k`,'-bufsize',`${kbps*2}k`,'-g','60',
    '-pix_fmt','yuv420p','-color_range','tv','-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709',
    // The encoder only signals the matrix: write all three colour tags into the stream itself.
    '-bsf:v','h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1','-video_track_timescale','90000'];
}
let perf: number | null = null;
const performanceCores = () => {
  if (perf === null) {
    perf = availableParallelism();
    if (process.platform === 'darwin') try { perf = Number(execFileSync('/usr/sbin/sysctl',['-n','hw.perflevel0.physicalcpu'],{encoding:'utf8',timeout:3000}).trim()) || perf; } catch { /* keep the logical count */ }
  }
  return perf;
};
/** Parallel clip encodes. x264: min(4, performance cores / 2), and never more encoder threads in total than
 * logical cores. videotoolbox: up to 6 (the encode is off the CPU; decode and filters use 2 threads each).
 * Every worker also needs memory for 1080p frames and encoder look-ahead: at most one per 2 GiB of RAM.
 * CUTROOM_RENDER_WORKERS overrides (1..8). */
export function renderWorkers(encoder: 'x264' | 'videotoolbox', cores = performanceCores(), logical = availableParallelism(), memBytes = totalmem()): number {
  const asked = Number(process.env.CUTROOM_RENDER_WORKERS);
  if (Number.isInteger(asked) && asked >= 1) return Math.min(8, asked);
  const byMemory = Math.floor(memBytes / (2 * 1024 ** 3));
  const n = encoder === 'x264' ? Math.min(4, Math.floor(cores/2), Math.floor(logical/X264_THREADS)) : Math.min(6, cores, Math.floor(logical/2));
  return Math.max(1, Math.min(n, byMemory));
}
const cacheLimit = () => { const n = Number(process.env.CUTROOM_RENDER_CACHE_BYTES); return Number.isFinite(n) && n >= 0 && process.env.CUTROOM_RENDER_CACHE_BYTES !== undefined && process.env.CUTROOM_RENDER_CACHE_BYTES !== '' ? n : DEFAULT_CACHE_BYTES; };

/** Everything the per-clip graph builders may read. `dir` is the segment's own folder: FFmpeg runs there and
 * data files (caption / graphic text) are written there under relative names. */
export interface ClipContext { root: string; project: EditorProject; clip: EditorClip; index: number; offset: number; width: number; height: number;
  dir: string; seek: number; startFrame: number; frames: number; hasAudio: boolean; graphics: ReturnType<typeof sequenceGraphics> }
/** An additional FFmpeg input of one segment (overlay footage…): input arguments ending in the path, plus what identifies its content for the cache key. */
export interface ExtraInput { args: string[]; source: SegmentSource }
/** The filter list of a clip's picture, applied in order to input 0's video. Frame clock and trim first, then fit to
 * the output frame, static framing, pixel format, and the burn-ins (graphics, then captions).
 * EXTENSION POINT (RENDER-AV): colour (grade / look / video fade) goes at the marked line, i.e. after framing and
 * format=yuv420p and before any text is drawn. Filters must keep the frame count and 30 fps timing. */
export async function clipVideoFilters(x: ClipContext): Promise<string[]> { return [...clipPictureFilters(x), ...(await clipTextFilters(x))]; }
/** Frame clock, fit, framing and colour: everything below the overlays. */
export function clipPictureFilters(x: ClipContext): string[] {
  const { project: p, clip: c, width: w, height: h } = x;
  return [
    'fps=30:start_time=0', 'tpad=stop_mode=clone:stop_duration=2', `trim=start_frame=${x.startFrame}:end_frame=${x.startFrame+x.frames}`,
    'setpts=PTS-STARTPTS', `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`, 'setsar=1',
    // Static per-clip punch-in: crop the padded OUTPUT frame, then scale back, before any overlay is drawn.
    ...framingFilters(c,p.aspect), 'format=yuv420p',
    ...gradeAndFadeFilters(x), // RENDER-AV: grade, look, video fade (render-grade.ts); [] when the clip has none
    // V1 eye off: the main track is black under the upper tracks (graphics and captions still draw).
    ...(trackState(p,'V1').hidden ? ['drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill'] : []),
  ];
}
/** The burn-ins above the overlays: graphics, then captions. */
export async function clipTextFilters(x: ClipContext): Promise<string[]> {
  const { project: p, clip: c } = x;
  return [...(await motionFilters(p,c,x.offset,x.dir,x.index,x.graphics,x.root)), ...(await captionFilters(p,c,x.offset,x.width,x.dir,x.index,x.root))];
}
/** The complete video part of a segment's filter graph, ending in [v], and the extra inputs it reads (inputs 1..n).
 * EXTENSION POINT (RENDER-AV): overlays composite here: return more chains and their inputs. */
export async function clipVideoGraph(x: ClipContext): Promise<{ graph: string; inputs: ExtraInput[]; extra?: Record<string, unknown> }> {
  return overlayVideoGraph(x, clipPictureFilters(x), await clipTextFilters(x)); // RENDER-AV: V2/V3 between colour and text (render-overlay.ts)
}
/** The audio part of a segment's graph, ending in [a], exactly duration*48 samples, and its extra inputs.
 * EXTENSION POINT (RENDER-AV): fx chains go inside clipAudioGraph (after the trim, before gain/fades);
 * overlay audio mixes here with more inputs. */
export async function clipAudioPart(x: ClipContext): Promise<{ graph: string; inputs: ExtraInput[]; extra?: Record<string, unknown> }> {
  return overlayAudioPart(x, clipAudioGraph(x.project,x.clip,x.hasAudio,x.seek)); // RENDER-AV: overlay sound (render-overlay.ts)
}
const textFiles = async (dir: string) => Object.fromEntries(await Promise.all((await readdir(dir)).filter(n => n.endsWith('.txt') && !n.startsWith('filter')).sort()
  .map(async n => [n, await readFile(join(dir,n),'utf8')] as const)));
const sourceOf = async (id: string, path: string): Promise<SegmentSource> => { const s = await stat(path); return { id, bytes: s.size, mtimeMs: Math.round(s.mtimeMs) }; };

/** Test seam: make the hardware encode of chosen clips fail, to exercise the per-segment x264 fallback. */
export const renderTestHooks: { failVideotoolbox?: (clipIndex: number) => boolean } = {};
type SegmentResult = { video: string | null; audio: string; cachedVideo: boolean; cachedAudio: boolean; fallback: boolean };
/** Encode (or fetch from the cache) one clip: work/v<i>.mp4 (when it has frames) and work/a<i>.wav. */
async function renderSegment(root: string, work: string, p: EditorProject, i: number, offset: number, graphics: ClipContext['graphics'],
  encoder: 'x264' | 'videotoolbox', quality: RenderQuality, cache: RenderCache | null, tool: string, signal: AbortSignal, tick: (ms: number) => void): Promise<SegmentResult> {
  const c = p.clips[i]!; const [w,h] = dimensions[p.aspect];
  const {asset,path} = resolveEditorAsset(root,c.assetId);
  const duration = c.outMs - c.inMs;
  const first = firstFrame(offset), frames = firstFrame(offset+duration) - first;
  // Start from a full-second boundary before the cut; allow a tail frame to be selected even
  // when the in-point is between the source's final sample timestamp and its track end.
  const seek = seekSeconds(c.inMs);
  // Source frame for the clip's first output frame: inMs + (its canonical integer stamp - offset), per clip.
  const startFrame = Math.max(0, frameShownAt(clipFirstSourceMs(c.inMs, offset) - seek*1000));
  const dir = join(work,`seg-${i}`); await mkdir(dir);
  const x: ClipContext = { root, project:p, clip:c, index:i, offset, width:w, height:h, dir, seek, startFrame, frames, hasAudio:asset.hasAudio, graphics };
  const video = frames ? await clipVideoGraph(x) : null, audio = await clipAudioPart(x);
  const inputArgs = ['-ss',String(seek),'-t',String((c.outMs+250)/1000 - seek)];
  const main = await sourceOf(c.assetId,path), files = video ? await textFiles(dir) : {};
  const v = `v${i}.mp4`, a = `a${i}.wav`, audioOut = ['-c:a','pcm_s16le'];
  const videoKey = (enc: 'x264' | 'videotoolbox') => segmentKey({ kind:'video', tool, sources:[main,...video!.inputs.map(e => e.source)], inputArgs, graph:video!.graph, files, outputArgs:videoOutputArgs(enc,quality,w,h), ...(video!.extra ? { extra:video!.extra } : {}) });
  const audioKey = segmentKey({ kind:'audio', tool, sources:[main,...audio.inputs.map(e => e.source)], inputArgs, graph:audio.graph, outputArgs:audioOut, ...(audio.extra ? { extra:audio.extra } : {}) });
  const cachedAudio = cache ? await cache.get(audioKey,'wav',join(work,a)) : false;
  let cachedVideo = false, fallback = false;
  const run = async (enc: 'x264' | 'videotoolbox', needVideo: boolean, needAudio: boolean) => {
    // Input numbering never depends on what is cached: 0 = the clip master, then the video part's inputs, then the audio part's.
    const extra = [...(video?.inputs ?? []), ...audio.inputs.filter(e => !video?.inputs.includes(e))];
    if (enc === 'videotoolbox' && needVideo && renderTestHooks.failVideotoolbox?.(i)) throw Error('videotoolbox refused the session (test)');
    const g = `filter-${enc}.txt`; await writeFile(join(dir,g),[...(needVideo ? [video!.graph] : []),...(needAudio ? [audio.graph] : [])].join(';'));
    await mediaTool('ffmpeg', [...ffBase,...localInput,'-threads','2',...inputArgs,'-i',path,...extra.flatMap(e => e.args),'-/filter_complex',g,
      ...(needVideo ? ['-map','[v]','-an',...videoOutputArgs(enc,quality,w,h),`../${v}`] : []),
      ...(needAudio ? ['-map','[a]','-vn',...audioOut,`../${a}`] : []),'-progress','pipe:1','-nostats'],
    { cwd:dir, signal, render:true, timeoutMs:30*60_000, stdout:chunk => {
      const micro = /(?:^|\n)out_time_us=(\d+)/.exec(chunk.toString());
      if (micro) tick(Math.min(duration,Number(micro[1])/1000));
    }});
    if (needVideo) await cache?.put(videoKey(enc),'mp4',join(work,v));
    if (needAudio) await cache?.put(audioKey,'wav',join(work,a));
  };
  if (video) {
    cachedVideo = cache ? await cache.get(videoKey(encoder),'mp4',join(work,v)) : false;
    if (!cachedVideo) try { await run(encoder,true,!cachedAudio); }
    catch (e) {
      // The hardware encoder can refuse a session (too many at once, odd sizes): that clip alone uses the reference encoder.
      if (encoder !== 'videotoolbox' || signal.aborted || (e as { code?: string }).code === 'editor_tool_missing') throw e;
      fallback = true; await rm(join(work,v),{force:true});
      cachedVideo = cache ? await cache.get(videoKey('x264'),'mp4',join(work,v)) : false;
      if (!cachedVideo || !cachedAudio) await run('x264',!cachedVideo,!cachedAudio);
    }
    else if (!cachedAudio) await run(encoder,false,true);
  } else if (!cachedAudio) await run(encoder,false,true);
  tick(duration);
  return { video: video ? v : null, audio: a, cachedVideo, cachedAudio, fallback };
}

async function encode(root: string, dir: string, saved: EditorProject, options: RenderOptions, progress: (n:number)=>void, outer: AbortSignal): Promise<{ loudness?: LoudnessReport; render: RenderStats }> {
  // Track switches: hidden video tracks and muted audio tracks are left out (the same object when there are none).
  const p = renderedProject(saved);
  const began = Date.now(); const work = join(dir,'work'); await mkdir(work);
  const total = durationOf(p); const graphics = sequenceGraphics(p);
  const encoder = await chooseEncoder(options), tool = await ffmpegVersion();
  const cache = process.env.CUTROOM_RENDER_CACHE === 'off' || cacheLimit() === 0 ? null : renderCache(root,cacheLimit());
  const workers = Math.min(renderWorkers(encoder), p.clips.length);
  const offsets: number[] = []; let offset = 0;
  for (const c of p.clips) { offsets.push(offset); offset += c.outMs - c.inMs; }
  // One failure (or the server closing) stops every running FFmpeg; the first error is the job's error.
  const stop = new AbortController(); const abort = () => stop.abort(); outer.addEventListener('abort',abort,{once:true}); if (outer.aborted) stop.abort();
  const done = new Array<number>(p.clips.length).fill(0); let reported = 0;
  const tick = (i: number, ms: number) => { reported += Math.max(0, ms - done[i]!); done[i] = Math.max(done[i]!, ms); progress(Math.min(95, 1+Math.floor(94*reported/total))); };
  const results = new Array<SegmentResult>(p.clips.length); let next = 0, failure: unknown = null;
  try {
    await Promise.all(Array.from({length:workers}, async () => {
      for (;;) {
        const i = next++; if (i >= p.clips.length || stop.signal.aborted) return;
        try { results[i] = await renderSegment(root,work,p,i,offsets[i]!,graphics,encoder,options.quality,cache,tool,stop.signal,ms => tick(i,ms)); }
        catch (e) { failure ??= e; stop.abort(); return; }
      }
    }));
  } finally { outer.removeEventListener('abort',abort); await cache?.flush(); }
  outer.throwIfAborted(); if (failure) throw failure;
  // Lists are written in clip order whatever order the workers finished in.
  const video: string[] = []; const audio: string[] = [];
  for (const [i,r] of results.entries()) {
    const first = firstFrame(offsets[i]!), after = firstFrame(offsets[i]! + p.clips[i]!.outMs - p.clips[i]!.inMs);
    if (r.video) video.push(`file ${r.video}\nduration ${((Math.round(after*1e6/30)-Math.round(first*1e6/30))/1e6).toFixed(6)}`);
    audio.push(`file ${r.audio}`);
  }
  await writeFile(join(work,'video.list'),video.join('\n')+'\n');
  await writeFile(join(work,'audio.list'),audio.join('\n')+'\n');
  // Music bed and ducking on the joined dialogue. A muted project stays silent, music included.
  const audioList = await mixMusic(root,work,p,total,outer);
  // Optional loudness normalisation on the final mix, inside the same single AAC encode.
  // Master bus (render-fx.ts): width -> loudness normalisation (to the limiter's ceiling) -> limiter as true-peak safety.
  const loud = p.loudness ? await loudnessPass(work,p,total,audioList,outer,masterChain(p,total).pre) : null;
  if (loud?.filter) loud.filter = await settleLoudness(work,p,total,audioList,loud.filter,loud.report.targetLufs,outer);
  await mediaTool('ffmpeg',joinArgs(audioList,finalAudioFilter(p,total,loud?.filter ?? null)),{cwd:work, signal:outer, render:true, timeoutMs:600000});
  if (loud) loud.report = await checkLoudness(work,'finished.mp4',loud.report,outer);
  if (loud) loud.report = await holdTruePeak(work,p,loud.report,outer);
  await writeCaptionFiles(dir,p); await rename(join(work,'finished.mp4'),join(dir,'video.mp4'));
  const withVideo = results.filter(r => r.video);
  const render: RenderStats = { encoder, quality:options.quality, workers, clips:results.length,
    video:{ encoded:withVideo.filter(r => !r.cachedVideo).length, cached:withVideo.filter(r => r.cachedVideo).length },
    audio:{ encoded:results.filter(r => !r.cachedAudio).length, cached:results.filter(r => r.cachedAudio).length },
    fallback:results.flatMap((r,i) => r.fallback ? [i] : []), ms:Date.now()-began };
  return { ...(loud ? { loudness: loud.report } : {}), render };
}
const ENCODERS: readonly RenderEncoder[] = ['auto','x264','videotoolbox'], QUALITIES: readonly RenderQuality[] = ['draft','standard','high'];
/** `?encoder=auto|x264|videotoolbox&quality=draft|standard|high` on POST /editor/renders (the body stays the project). */
function renderOptions(q: { encoder?: unknown; quality?: unknown }): RenderOptions {
  if (q.encoder !== undefined && !ENCODERS.includes(q.encoder as RenderEncoder)) throw invalid('인코더는 auto, x264, videotoolbox 중 하나여야 합니다.');
  if (q.quality !== undefined && !QUALITIES.includes(q.quality as RenderQuality)) throw invalid('화질은 draft, standard, high 중 하나여야 합니다.');
  return { encoder: (q.encoder as RenderEncoder | undefined) ?? 'auto', quality: (q.quality as RenderQuality | undefined) ?? 'standard' };
}
export function registerEditorRender(app: FastifyInstance, root: string) {
  const queue = { tail: Promise.resolve() };
  app.register(async api => { registerMediaErrors(api,'renders'); setupRenderRoutes(api,root,queue); });
  // Unlike terminal job status, this includes deletion of the worker's temporary files.
  return () => queue.tail;
}
function setupRenderRoutes(app: FastifyInstance, root: string, queue: { tail: Promise<void> }) {
  const active = new Map<string,EditorRender>(); const unwritten = new Map<string,EditorRender>(); const stop = new AbortController();
  app.addHook('onClose', async ()=> { stop.abort(); await queue.tail; });
  app.get('/editor/renders/capabilities', async(_req,res)=> {
    res.header('Cache-Control','no-store');
    const videotoolbox = !forcedX264() && await videotoolboxAvailable();
    return { videotoolbox, workers: renderWorkers(videotoolbox ? 'videotoolbox' : 'x264'), cacheBytes: cacheLimit() ? await renderCache(root,cacheLimit()).bytes() : 0, cacheLimitBytes: cacheLimit() };
  });
  app.post<{Querystring:{encoder?:string;quality?:string}}>('/editor/renders', {bodyLimit: 1024*1024}, async(req,reply)=> {
    const p = req.body; validate(root,p); const options = renderOptions(req.query);
    if(active.size>=8) throw mediaError(429,'editor_queue_full','내보내기 대기열이 가득 찼습니다. 다른 내보내기가 끝난 뒤 다시 시도하세요.');
    const project = structuredClone(p); const id = randomUUID(), dir = resolve(root,'renders',id);
    const state: EditorRender = {id,status:'queued',progress:0}; active.set(id,state);
    try {
      await mkdir(dir,{recursive:true, mode:0o700}); await writeFile(join(dir,'project.json'),JSON.stringify(project)); await saveJob(dir,state);
    } catch(e) { active.delete(id); throw e; }
    queue.tail = queue.tail.then(async()=> {
      let terminal: EditorRender & {failureCode?:string; loudness?: LoudnessReport; render?: RenderStats};
      try {
        state.status='rendering'; state.progress=1;
        const done = await encode(root,dir,project,options,n=>{state.progress=Math.max(state.progress,n);},stop.signal);
        terminal={id,status:'ready',progress:100,videoUrl:`/api/editor/renders/${id}/video`,srtUrl:`/api/editor/renders/${id}/captions`,...done};
      } catch(e) {
        const problem = storageError(e);
        app.log.error({ id, code:problem.code }, '편집 영상 내보내기 실패');
        terminal={id,status:'failed',progress:state.progress,failureCode:stop.signal.aborted ? 'editor_render_interrupted' : problem.code};
      }
      // Never publish a ready URL until both downloads and the durable readiness record exist.
      try { await saveJob(dir,terminal); }
      catch (e) {
        const issue=storageError(e); app.log.error({id,code:issue.code},'내보내기 기록 저장 실패');
        if (unwritten.size >= 32) unwritten.delete(unwritten.keys().next().value!);
        unwritten.set(id,{id,status:'failed',progress:state.progress,error:issue.message});
      } finally { active.delete(id); }
      await rm(join(dir,'work'),{recursive:true,force:true});
    }).catch(e=>{app.log.error({id,code:storageError(e).code},'내보내기 임시 파일 정리 실패');});
    return reply.code(202).send({id,status:'queued',progress:0});
  });
  app.get<{Params:{id:string}}>('/editor/renders/:id', async(req,res)=> {
    res.header('Cache-Control','no-store'); const id=req.params.id; const live=active.get(id) ?? unwritten.get(id); if(live) return {...live};
    const state=readJob(root,id); return state.status==='queued'||state.status==='rendering' ? {...state,status:'failed',error:interruptedRender} : state;
  });
  app.get<{Params:{id:string}}>('/editor/renders/:id/video', async(req,reply)=>sendEditorFile(req,reply,resolveEditorRender(root,req.params.id).path,'video/mp4'));
  app.get<{Params:{id:string};Querystring:{lang?:string;format?:string}}>('/editor/renders/:id/captions', async(req,reply)=> {
    // ?lang=<translation>&format=srt|vtt (owner TYPE); no query = the original SubRip file, as before.
    const file = captionFile(resolveEditorRender(root,req.params.id).srtPath,req.query);
    if (!file) throw mediaError(404,'editor_captions_missing','이 내보내기에는 요청한 언어나 형식의 자막 파일이 없습니다. 번역을 추가한 뒤 다시 내보내세요.');
    reply.header('Content-Disposition',`attachment; filename="${file.name}"`);
    return sendEditorFile(req,reply,file.path,file.type);
  });
}
