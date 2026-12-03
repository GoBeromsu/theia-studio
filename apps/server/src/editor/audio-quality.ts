/** Audio quality tools: measure, compare, and (only when the comparison passes) keep a locally enhanced copy.
 * Deterministic, FFmpeg only for the measurements, no model. `enhance_audio` runs the local mlx-audio script
 * (scripts/theia-audio.py) and never replaces the source: it makes a NEW library item, and refuses to register it
 * when the result has more energy above 6 kHz than the source (a noise reducer that adds high-band energy is distorting).
 * Registered by tools.ts: `...audioQualityTools({ root, open })`. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from '@studio/engine';
import type { EditorProject, ProjectFile } from '../../../../contracts/editor.ts';
import { isAudioAsset, resolveEditorMedia } from './media.ts';
import { localInput, mediaTool } from './media-tools.ts';
import { resolveEditorRender } from './render.ts';
import { ToolError, type EditorTool, type ToolContext } from './tools.ts';

export const AUDIO_LIMITS = {
  /** Band edge for "high band": hiss, distortion products and codec artefacts live above it; speech carries little there. */
  highHz: 6000,
  /** Values below this are treated as this (dBFS): differences between two near-silent windows are codec noise, not a finding. */
  floorDb: -80,
  /** |sample| at or above this counts as clipped: flattened peaks ripple a little after lossy encoding, so exactly 1.0 would miss them. */
  clipSample: 0.98, clippedRatio: 0.0001, truePeakDb: -1, wideSideMidDb: -3, hissShareDb: -12, noiseFloorDb: -45, snrDb: 15, quietLufs: -24,
  /** enhance_audio refuses a result whose energy above 6 kHz rose by more than this in any window. */
  enhanceHighRiseDb: 1, levelShiftDb: 1.5, maxProjectClips: 100,
} as const;
const SR = 48000;
const r1 = (v: number) => Math.round(v * 10) / 10;
const db10 = (power: number) => (power > 0 ? 10 * Math.log10(power) : -Infinity);
const floored = (v: number) => Math.max(AUDIO_LIMITS.floorDb, v);
const fin = (v: number, lo = -120) => (Number.isFinite(v) ? r1(Math.max(lo, v)) : lo);

export type AudioRef = { asset_id?: string; render_id?: string; project_id?: string } | { file: string; label: string };
interface Source { inputs: string[]; graph: string; label: Record<string, unknown> }
export interface AudioDeps { root: string; open: (id: unknown) => ProjectFile }

const secs = (ms: number) => (ms / 1000).toFixed(3);
function projectSource(root: string, file: ProjectFile): Source {
  const p: EditorProject = file.project;
  if (p.clips.length > AUDIO_LIMITS.maxProjectClips) return longProjectSource(root, file);
  const inputs: string[] = [], parts: string[] = []; let n = 0, heard = 0;
  p.clips.forEach((c, i) => {
    const { asset, path } = resolveEditorMedia(root, c.assetId), d = secs(c.outMs - c.inMs);
    if (asset.hasAudio) {
      inputs.push(...localInput, '-ss', secs(c.inMs), '-t', d, '-i', path);
      parts.push(`[${n++}:a:0]aresample=${SR}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=duration=${d},asetpts=N/SR/TB[c${i}]`); heard++;
    } else parts.push(`anullsrc=r=${SR}:cl=stereo,atrim=duration=${d},aformat=sample_fmts=fltp,asetpts=N/SR/TB[c${i}]`);
  });
  if (!heard) throw new ToolError(422, 'no_audio', 'project_id', 'no clip of this project has an audio track');
  return { inputs, graph: `${parts.join(';')};${p.clips.map((_c, i) => `[c${i}]`).join('')}concat=n=${p.clips.length}:v=0:a=1[src]`, label: { project_id: file.id, revision: file.revision, note: 'source audio of the clips in timeline order; clip gain, effects and music are not applied' } };
}
/** A long edit (hundreds of clips): one input per run of consecutive clips on the same media, the kept ranges picked
 * with aselect, so the graph stays small however many cuts there are. Same audio, same order as the per-clip graph. */
function longProjectSource(root: string, file: ProjectFile): Source {
  const p: EditorProject = file.project, RUN = 60;
  const runs: { assetId: string; clips: EditorProject['clips'] }[] = [];
  for (const c of p.clips) {
    const last = runs.at(-1), prev = last?.clips.at(-1);
    if (last && prev && last.assetId === c.assetId && c.inMs >= prev.outMs && last.clips.length < RUN) last.clips.push(c);
    else runs.push({ assetId: c.assetId, clips: [c] });
  }
  const inputs: string[] = [], parts: string[] = []; let n = 0, heard = 0;
  runs.forEach((run, i) => {
    const { asset, path } = resolveEditorMedia(root, run.assetId), from = run.clips[0]!.inMs, to = run.clips.at(-1)!.outMs;
    const kept = run.clips.reduce((t, c) => t + c.outMs - c.inMs, 0);
    if (asset.hasAudio) {
      inputs.push(...localInput, '-ss', secs(from), '-t', secs(to - from), '-i', path);
      const pick = run.clips.map((c) => `between(t\\,${secs(c.inMs - from)}\\,${secs(c.outMs - from)})`).join('+');
      parts.push(`[${n++}:a:0]aresample=${SR}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,aselect='${pick}',asetpts=N/SR/TB[c${i}]`); heard++;
    } else parts.push(`anullsrc=r=${SR}:cl=stereo,atrim=duration=${secs(kept)},aformat=sample_fmts=fltp,asetpts=N/SR/TB[c${i}]`);
  });
  if (!heard) throw new ToolError(422, 'no_audio', 'project_id', 'no clip of this project has an audio track');
  return { inputs, graph: `${parts.join(';')};${runs.map((_r, i) => `[c${i}]`).join('')}concat=n=${runs.length}:v=0:a=1[src]`, label: { project_id: file.id, revision: file.revision, note: `source audio of ${p.clips.length} clips in timeline order; clip gain, effects and music are not applied` } };
}
function sourceOf(deps: AudioDeps, ref: AudioRef, path: string): Source {
  if ('file' in ref) return { inputs: ['-i', ref.file], graph: '[0:a:0]anull[src]', label: { file: ref.label } };
  const given = (['asset_id', 'render_id', 'project_id'] as const).filter((k) => ref[k] !== undefined);
  if (given.length !== 1) throw new ToolError(400, 'invalid_arguments', path, `${path || 'arguments'} needs exactly one of asset_id, render_id, project_id`);
  if (ref.project_id !== undefined) return projectSource(deps.root, deps.open(ref.project_id));
  try {
    if (ref.asset_id !== undefined) {
      const { asset, path: file } = resolveEditorMedia(deps.root, ref.asset_id);
      if (!asset.hasAudio) throw new ToolError(422, 'no_audio', `${path ? `${path}.` : ''}asset_id`, 'this media item has no audio track');
      return { inputs: [...localInput, '-i', file], graph: '[0:a:0]anull[src]', label: { asset_id: asset.id, name: asset.name } };
    }
    return { inputs: [...localInput, '-i', resolveEditorRender(deps.root, ref.render_id!).path], graph: '[0:a:0]anull[src]', label: { render_id: ref.render_id } };
  } catch (e) {
    if (e instanceof ToolError) throw e;
    const key = ref.asset_id !== undefined ? 'asset_id' : 'render_id';
    throw new ToolError(404, key === 'asset_id' ? 'unknown_asset' : 'unknown_render', `${path ? `${path}.` : ''}${key}`, key === 'asset_id' ? 'asset_id must be an id from list_media' : 'render_id must be the id of a finished export (render, then render_status until ready)');
  }
}

export interface Window { levelDb: number; highDb: number }
export interface Measured {
  frames: number; windows: Window[]; windowMs: number; clipped: number; peak: number;
  power: number; mid: number; side: number; high: number; integratedLufs: number | null; truePeakDb: number | null;
}
/** One FFmpeg run: stereo + a mono copy above 6 kHz as raw floats on stdout (summed here per window), EBU R128 on stderr. */
export function measure(src: Source, o: { windowMs: number; fromMs?: number; toMs?: number; loudness?: boolean; signal?: AbortSignal }): Promise<Measured> {
  const trim = o.fromMs !== undefined || o.toMs !== undefined ? `,atrim=${[o.fromMs !== undefined ? `start=${secs(o.fromMs)}` : '', o.toMs !== undefined ? `end=${secs(o.toMs)}` : ''].filter(Boolean).join(':')},asetpts=N/SR/TB` : '';
  const hp = `highpass=f=${AUDIO_LIMITS.highHz}:p=2`;
  const graph = [
    src.graph,
    `[src]aresample=${SR},aformat=sample_fmts=fltp:channel_layouts=stereo${trim},asplit=${o.loudness ? 3 : 2}[m][h0]${o.loudness ? '[e]' : ''}`,
    ...(o.loudness ? ['[e]ebur128=peak=true:framelog=verbose,anullsink'] : []),
    `[h0]pan=mono|c0=0.5*c0+0.5*c1,${hp},${hp}[h]`,
    '[m][h]amerge=inputs=2[o]',
  ].join(';');
  const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-threads', '2', ...src.inputs, '-vn', '-sn', '-dn', '-filter_complex', graph, '-map', '[o]', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'];
  return new Promise((ok, fail) => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LC_ALL: 'C' };
    const proc = spawn('ffmpeg', args, { env, stdio: ['ignore', 'pipe', 'pipe'], signal: o.signal });
    const per = Math.max(1, Math.round(SR * o.windowMs / 1000));
    const m: Measured = { frames: 0, windows: [], windowMs: o.windowMs, clipped: 0, peak: 0, power: 0, mid: 0, side: 0, high: 0, integratedLufs: null, truePeakDb: null };
    let rest: Buffer = Buffer.alloc(0), log = '', inWin = 0, wp = 0, wh = 0, timedOut = false;
    const close = () => { m.windows.push({ levelDb: db10(wp / (2 * inWin)), highDb: db10(wh / inWin) }); inWin = 0; wp = 0; wh = 0; };
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, 20 * 60_000); timer.unref();
    proc.stdout.on('data', (chunk: Buffer) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk, n = Math.floor(buf.length / 12);
      rest = buf.subarray(n * 12);
      const f = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * 12)), lim = AUDIO_LIMITS.clipSample;
      for (let i = 0; i < n; i++) {
        const l = f[i * 3]!, r = f[i * 3 + 1]!, h = f[i * 3 + 2]!, al = Math.abs(l), ar = Math.abs(r);
        if (al >= lim) m.clipped++; if (ar >= lim) m.clipped++;
        if (al > m.peak) m.peak = al; if (ar > m.peak) m.peak = ar;
        const p = l * l + r * r, mi = (l + r) / 2, si = (l - r) / 2;
        m.power += p; m.mid += mi * mi; m.side += si * si; m.high += h * h; wp += p; wh += h * h;
        if (++inWin === per) close();
      }
      m.frames += n;
    });
    proc.stderr.on('data', (chunk: Buffer) => { log = (log + chunk.toString()).slice(-20_000); });
    proc.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      fail(o.signal?.aborted ? new ToolError(499, 'cancelled', '', 'the measurement was cancelled') : new ToolError(503, e.code === 'ENOENT' ? 'ffmpeg_missing' : 'ffmpeg_failed', '', e.code === 'ENOENT' ? 'FFmpeg is not on PATH; install it (brew install ffmpeg) and restart the server' : 'FFmpeg could not start'));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail(new ToolError(timedOut ? 504 : 422, timedOut ? 'analysis_timeout' : 'audio_unreadable', '', timedOut ? 'the measurement took more than 20 minutes; pass from_ms / to_ms to measure a part' : 'FFmpeg could not decode this audio; check that the item has an audio track'));
      if (inWin >= per / 2) close(); // a short tail is not a window: its level would not be comparable
      if (o.loudness) {
        const sum = log.slice(Math.max(0, log.lastIndexOf('Summary:')));
        const i = /I:\s+(-?\d+(?:\.\d+)?) LUFS/.exec(sum), tp = /Peak:\s+(-?\d+(?:\.\d+)?) dBFS/.exec(sum);
        if (i && Number(i[1]) > -70) m.integratedLufs = Number(i[1]);
        if (tp) m.truePeakDb = Number(tp[1]);
      }
      ok(m);
    });
  });
}
const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]!;

export interface Finding { code: string; severity: 'warning' | 'note'; message: string; value: number; unit: string; threshold: number }
export async function analyzeQuality(deps: AudioDeps, ref: AudioRef, range: { fromMs?: number; toMs?: number } = {}, signal?: AbortSignal) {
  const src = sourceOf(deps, ref, '');
  const m = await measure(src, { windowMs: 50, loudness: true, ...range, ...(signal ? { signal } : {}) });
  if (!m.frames) throw new ToolError(422, 'no_audio', '', 'no audio samples in the requested range');
  const L = AUDIO_LIMITS, levels = m.windows.map((w) => Math.max(-120, w.levelDb)).sort((a, b) => a - b);
  const silent = m.power === 0;
  const noise = levels.length ? r1(pct(levels, 0.1)) : null, speech = levels.length ? r1(pct(levels, 0.9)) : null;
  const clippedRatio = m.clipped / (m.frames * 2);
  const share = silent ? null : fin(db10(m.high / (m.power / 2)), -120); // high-band power of the mono sum over mean channel power
  const sideMid = silent || m.mid === 0 ? null : m.side === 0 ? null : fin(db10(m.side / m.mid));
  const findings: Finding[] = [];
  const add = (code: string, severity: Finding['severity'], value: number, unit: string, threshold: number, message: string) => findings.push({ code, severity, message, value, unit, threshold });
  if (silent) add('silent', 'warning', -120, 'dBFS', L.floorDb, 'the audio is digital silence');
  else {
    if (clippedRatio > L.clippedRatio) add('clipping', 'warning', Number((clippedRatio * 100).toFixed(4)), '% of samples', L.clippedRatio * 100, `clipping: ${(clippedRatio * 100).toFixed(3)}% of samples sit at or within 0.2 dB of full scale (limit ${L.clippedRatio * 100}%); the recording was too hot and the flattened peaks cannot be restored, only softened`);
    if (m.truePeakDb !== null && m.truePeakDb > L.truePeakDb) add('true_peak_high', 'note', m.truePeakDb, 'dBTP', L.truePeakDb, `true peak ${m.truePeakDb} dBTP is above ${L.truePeakDb} dBTP; set the limiter (set_master limiter_db -1) so the encoder does not overshoot`);
    if (sideMid !== null && sideMid > L.wideSideMidDb) add('wide_stereo', 'warning', sideMid, 'dB side/mid', L.wideSideMidDb, `very wide stereo: the side signal is ${sideMid} dB relative to mid (limit ${L.wideSideMidDb} dB). Left and right differ a lot (wind on the mics, or a phase problem); on a phone speaker (mono) part of the sound cancels. Consider set_master width_pct below 100`);
    if (share !== null && share > L.hissShareDb) add('hiss', 'warning', share, 'dB share above 6 kHz', L.hissShareDb, `hiss or harshness: ${share} dB of the energy is above 6 kHz (limit ${L.hissShareDb} dB; clean speech is around -25 dB)`);
    if (noise !== null && noise > L.noiseFloorDb) add('noise_floor_high', 'warning', noise, 'dBFS', L.noiseFloorDb, `high noise floor: the quietest 10% of the audio is at ${noise} dBFS (limit ${L.noiseFloorDb} dBFS)`);
    if (noise !== null && speech !== null && speech - noise < L.snrDb) add('low_dynamic_gap', 'note', r1(speech - noise), 'dB', L.snrDb, `speech is only ${r1(speech - noise)} dB above the noise floor (limit ${L.snrDb} dB): constant noise, music, or no pauses at all`);
    if (m.integratedLufs !== null && m.integratedLufs < L.quietLufs) add('quiet', 'note', m.integratedLufs, 'LUFS', L.quietLufs, `quiet recording: ${m.integratedLufs} LUFS (below ${L.quietLufs} LUFS); raising it to -14 LUFS at export also raises the noise by ${r1(-14 - m.integratedLufs)} dB`);
  }
  return {
    source: src.label, duration_ms: Math.round(m.frames / SR * 1000),
    integrated_lufs: m.integratedLufs, true_peak_db: m.truePeakDb, sample_peak_db: m.peak > 0 ? fin(20 * Math.log10(m.peak)) : null,
    clipped_ratio: Number(clippedRatio.toFixed(6)), clipped_samples: m.clipped,
    noise_floor_db: silent ? null : noise, speech_level_db: silent ? null : speech,
    high_band_share_db: share, high_band_share_pct: share === null ? null : Number((100 * 10 ** (share / 10)).toFixed(2)),
    side_mid_ratio_db: sideMid,
    findings, thresholds: { high_band_hz: L.highHz, clipped_ratio: L.clippedRatio, true_peak_db: L.truePeakDb, wide_side_mid_db: L.wideSideMidDb, hiss_share_db: L.hissShareDb, noise_floor_db: L.noiseFloorDb, min_speech_over_noise_db: L.snrDb, quiet_lufs: L.quietLufs },
    method: 'FFmpeg only: ebur128 (loudness, true peak); 50 ms RMS windows for the 10th (noise floor) and 90th (speech level) percentile; two cascaded 6 kHz high-pass filters for the high band',
  };
}

const stats = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const mid = s.length >> 1; return { median: r1(s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2), p95: r1(pct(s, 0.95)), max: r1(s.at(-1)!), min: r1(s[0]!) }; };
export async function compareAudio(deps: AudioDeps, a: AudioRef, b: AudioRef, o: { offsetMs?: number; windowMs?: number } = {}, signal?: AbortSignal) {
  const windowMs = o.windowMs ?? 1000, offset = o.offsetMs ?? 0, L = AUDIO_LIMITS;
  const sa = sourceOf(deps, a, 'a'), sb = sourceOf(deps, b, 'b');
  const base = { windowMs, ...(signal ? { signal } : {}) };
  // offset_ms > 0: b runs late by that much, so b is read from offset_ms; < 0: a is read from -offset_ms.
  const [ma, mb] = await Promise.all([measure(sa, { ...base, ...(offset < 0 ? { fromMs: -offset } : {}) }), measure(sb, { ...base, ...(offset > 0 ? { fromMs: offset } : {}) })]);
  const n = Math.min(ma.windows.length, mb.windows.length);
  const rows: { at_ms: number; level_diff_db: number; high_band_diff_db: number }[] = [];
  for (let i = 0; i < n; i++) {
    const x = ma.windows[i]!, y = mb.windows[i]!;
    if (x.levelDb < L.floorDb && y.levelDb < L.floorDb) continue; // both silent: nothing to compare
    rows.push({ at_ms: i * windowMs, level_diff_db: r1(floored(y.levelDb) - floored(x.levelDb)), high_band_diff_db: r1(floored(y.highDb) - floored(x.highDb)) });
  }
  const durA = Math.round(ma.frames / SR * 1000), durB = Math.round(mb.frames / SR * 1000);
  const flags: { code: string; message: string; value: number; threshold: number }[] = [];
  const level = rows.length ? stats(rows.map((r) => r.level_diff_db)) : null, high = rows.length ? stats(rows.map((r) => r.high_band_diff_db)) : null;
  const sign = (v: number) => `${v > 0 ? '+' : ''}${v}`;
  if (high && high.max > L.enhanceHighRiseDb) {
    const at = rows.find((r) => r.high_band_diff_db === high.max)!.at_ms;
    flags.push({ code: 'high_band_rise', value: high.max, threshold: L.enhanceHighRiseDb, message: `b has up to ${sign(high.max)} dB more energy above 6 kHz than a (at ${secs(at)} s; median ${sign(high.median)} dB): likely distortion or added noise` });
  }
  if (level && Math.abs(level.median) > L.levelShiftDb) flags.push({ code: 'level_shift', value: level.median, threshold: L.levelShiftDb, message: `b is ${Math.abs(level.median)} dB ${level.median > 0 ? 'louder' : 'quieter'} than a (median over ${rows.length} windows)` });
  if (Math.abs(durA - durB) > Math.max(windowMs / 2, 250)) flags.push({ code: 'length_differs', value: durB - durA, threshold: Math.max(windowMs / 2, 250), message: `the lengths differ by ${Math.abs(durB - durA)} ms (a ${durA} ms, b ${durB} ms); only the first ${n * windowMs} ms were compared, window by window, so a cut or a shift makes later windows compare different moments` });
  if (!rows.length) flags.push({ code: 'nothing_compared', value: 0, threshold: 1, message: 'no window had signal in either file' });
  return {
    a: { ...sa.label, duration_ms: durA }, b: { ...sb.label, duration_ms: durB }, window_ms: windowMs, offset_ms: offset, windows_compared: rows.length,
    level_diff_db: level, high_band_diff_db: high ? { ...high, max_at_ms: rows.find((r) => r.high_band_diff_db === high.max)!.at_ms } : null,
    worst_windows: [...rows].sort((x, y) => y.high_band_diff_db - x.high_band_diff_db).slice(0, 5),
    flags, thresholds: { high_band_hz: L.highHz, high_band_rise_db: L.enhanceHighRiseDb, level_shift_db: L.levelShiftDb, floor_db: L.floorDb },
    note: 'differences are b minus a per window; values under the floor count as the floor, so two near-silent windows do not produce a difference',
  };
}

// ---------------------------------------------------------------------------------------------
// Previous export of a project (for the audio-check skill): renders store the project they were made from, not its id.
export function previousRender(root: string, p: EditorProject): { render_id: string; finished_at: string } | null {
  const dir = resolve(root, 'renders'); if (!existsSync(dir)) return null;
  const want = p.clips.map((c) => c.assetId).join(',');
  let best: { render_id: string; finished_at: string; t: number } | null = null;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    try {
      const job = JSON.parse(readFileSync(join(dir, e.name, 'job.json'), 'utf8')) as { status?: string };
      if (job.status !== 'ready') continue;
      const q = JSON.parse(readFileSync(join(dir, e.name, 'project.json'), 'utf8')) as EditorProject;
      if (q.title !== p.title || q.clips.map((c) => c.assetId).join(',') !== want) continue;
      const t = statSync(join(dir, e.name, 'job.json')).mtimeMs;
      if (!best || t > best.t) best = { render_id: e.name, finished_at: new Date(t).toISOString(), t };
    } catch { /* an unfinished or damaged export is not a previous render */ }
  }
  return best && { render_id: best.render_id, finished_at: best.finished_at };
}

// ---------------------------------------------------------------------------------------------
// enhance_audio: local mlx-audio runtime, same probe as `pnpm theia audio capabilities`.
export const AUDIO_INSTALL_HINT = 'uv tool install mlx-audio   (Apple silicon; models download once from Hugging Face on first use: run `pnpm theia audio enhance IN.wav OUT.wav` once yourself, the editor never downloads a model)';
const SCRIPT = fileURLToPath(new URL('../../../../scripts/theia-audio.py', import.meta.url));
const audioPython = () => process.env.THEIA_AUDIO_PYTHON || join(homedir(), '.local/share/uv/tools/mlx-audio/bin/python');
function runLocal(bin: string, args: string[], o: { timeoutMs: number; signal?: AbortSignal; cwd?: string }): Promise<{ code: number | null; stdout: string }> {
  return new Promise((ok) => {
    // No provider credentials, no proxy, no model download: the runtime may only use what is already on this Mac.
    const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: o.cwd ?? process.env.TMPDIR, LC_ALL: 'C', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };
    let stdout = ''; let done = false;
    const end = (code: number | null) => { if (!done) { done = true; clearTimeout(timer); ok({ code, stdout }); } };
    const proc = spawn(bin, args, { env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'ignore'], signal: o.signal });
    const timer = setTimeout(() => proc.kill('SIGKILL'), o.timeoutMs); timer.unref();
    proc.stdout.on('data', (c: Buffer) => { stdout = (stdout + c.toString()).slice(-100_000); });
    proc.on('error', () => end(null)); proc.on('close', (code) => end(code));
  });
}
export async function audioRuntime(): Promise<{ python: string } | null> {
  const python = audioPython();
  if (!existsSync(python)) return null;
  const probe = await runLocal(python, ['-c', 'import mlx_audio.sts.models.deepfilternet, mlx_audio.vad.utils'], { timeoutMs: 60_000 });
  return probe.code === 0 ? { python } : null;
}
const ffQuiet = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
async function enhance(deps: AudioDeps, assetId: string, wet: number, signal?: AbortSignal) {
  let found: ReturnType<typeof resolveEditorMedia>;
  try { found = resolveEditorMedia(deps.root, assetId); } catch { throw new ToolError(404, 'unknown_asset', 'asset_id', 'asset_id must be an id from list_media'); }
  const { asset, path } = found, audioOnly = isAudioAsset(asset), home = dirname(path);
  if (!asset.hasAudio) throw new ToolError(422, 'no_audio', 'asset_id', 'this media item has no audio track');
  if (resolve(home) !== resolve(deps.root, 'assets', asset.id)) throw new ToolError(422, 'demo_asset', 'asset_id', 'the bundled demo clip cannot be enhanced; import your own media first');
  const runtime = await audioRuntime();
  if (!runtime) throw new ToolError(503, 'audio_runtime_missing', '', AUDIO_INSTALL_HINT, { install: AUDIO_INSTALL_HINT, check: 'pnpm theia audio capabilities' });
  const work = await mkdtemp(join(tmpdir(), 'theia-enhance-'));
  const id = randomUUID(), library = resolve(deps.root, 'assets'), staged = join(library, `.enhance-${id}`);
  try {
    const dry = join(work, 'in.wav'), clean = join(work, 'out.wav'), mediaName = audioOnly ? 'media.m4a' : 'media.mp4', made = join(work, mediaName);
    const tool = (args: string[]) => mediaTool('ffmpeg', args, { timeoutMs: 30 * 60_000, ...(signal ? { signal } : {}) }).catch((e) => { throw signal?.aborted ? new ToolError(499, 'cancelled', '', 'enhance_audio was cancelled; nothing was registered') : e; });
    await tool([...ffQuiet, ...localInput, '-i', path, '-map', '0:a:0', '-vn', '-sn', '-dn', '-ar', String(SR), '-c:a', 'pcm_s24le', dry]);
    const run = await runLocal(runtime.python, [SCRIPT, 'enhance', dry, clean, '--wet', String(wet)], { timeoutMs: 30 * 60_000, cwd: work, ...(signal ? { signal } : {}) });
    if (signal?.aborted) throw new ToolError(499, 'cancelled', '', 'enhance_audio was cancelled; nothing was registered');
    if (run.code !== 0 || !existsSync(clean)) throw new ToolError(502, 'enhance_failed', '', 'the local enhancer did not produce a file. If this is the first use, its model is not on this Mac yet: run `pnpm theia audio enhance IN.wav OUT.wav` once in a terminal, then try again');
    let report: unknown = null; try { report = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? ''); } catch { /* the report is optional */ }
    // The picture is copied bit for bit; only the sound is new.
    await tool(audioOnly
      ? [...ffQuiet, '-i', clean, '-map', '0:a:0', '-c:a', 'aac', '-b:a', '256k', '-ar', String(SR), '-movflags', '+faststart', made]
      : [...ffQuiet, ...localInput, '-i', path, '-i', clean, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-ar', String(SR), '-map_metadata', '-1', '-movflags', '+faststart', made]);
    const comparison = await compareAudio(deps, { asset_id: asset.id }, { file: made, label: 'enhanced candidate (not registered yet)' }, {}, signal);
    const rise = comparison.high_band_diff_db?.max ?? 0;
    if (rise > AUDIO_LIMITS.enhanceHighRiseDb)
      throw new ToolError(422, 'enhance_rejected', '', `the enhanced audio has up to +${rise} dB more energy above 6 kHz than the source (limit +${AUDIO_LIMITS.enhanceHighRiseDb} dB in any ${comparison.window_ms} ms window): that is distortion, not noise reduction, so nothing was registered. Try a lower wet (now ${wet}), or keep the source`, { registered: false, wet, max_high_band_rise_db: rise, threshold_db: AUDIO_LIMITS.enhanceHighRiseDb, comparison, engine: report });
    await mkdir(staged, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(home)) if (/^frame-\d{1,2}\.jpg$/.test(f)) await copyFile(join(home, f), join(staged, f));
    await rename(made, join(staged, mediaName)).catch(async () => { await copyFile(made, join(staged, mediaName)); });
    const swap = (u: string) => u.replace(`/assets/${asset.id}/`, `/assets/${id}/`);
    const suffix = ' · 소리 정리', record = { ...asset, id, name: `${asset.name.slice(0, 200 - suffix.length)}${suffix}`, mediaUrl: swap(asset.mediaUrl), posterUrl: asset.posterUrl ? swap(asset.posterUrl) : '', frames: (asset.frames ?? []).map(swap) };
    await writeFile(join(staged, 'asset.json'), JSON.stringify(record));
    await rename(staged, join(library, id));
    return { registered: true, asset_id: id, source_asset_id: asset.id, name: record.name, wet, video: audioOnly ? 'none (audio item)' : 'copied unchanged', engine: report, comparison,
      note: 'a NEW library item; the source is untouched. Its waveform preview is the source waveform. Use it with add_clip / replace the clip source yourself after listening.' };
  } catch (e) {
    if (e instanceof ToolError) throw e;
    if (e instanceof HttpError) throw new ToolError(e.status, e.code, '', e.message);
    throw e;
  } finally { await rm(work, { recursive: true, force: true }); await rm(staged, { recursive: true, force: true }); }
}

const refSchema = (what: string) => ({ type: 'object', additionalProperties: false, description: `${what}: exactly one of asset_id (list_media), render_id (a finished export) or project_id (source audio of its clips in timeline order).`, properties: {
  asset_id: { type: 'string', minLength: 1, maxLength: 96, description: 'Media id from list_media.' }, render_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Id of a finished export from render.' }, project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id; its clips\' source audio in timeline order.' } } });
const ms = (description: string, minimum = 0) => ({ type: 'integer', minimum, maximum: 86_400_000, description });
export function audioQualityTools(deps: AudioDeps): EditorTool[] {
  return [{
    name: 'analyze_audio_quality', title: '소리 품질 점검', readOnly: true, destructive: false,
    description: 'Measure the technical quality of a recording with local FFmpeg (no model): integrated loudness (LUFS), true peak, share of clipped samples, noise floor and speech level (10th / 90th percentile of 50 ms RMS), share of energy above 6 kHz, and stereo side/mid ratio. `findings` name each problem in plain language with the measured number and the threshold used (clipping, very wide stereo / wind, hiss, high noise floor, quiet). With project_id the SOURCE audio of the clips is measured (clip gain and effects are edit decisions, not measurements) and `previous_render` names the latest finished export of that project, if any, for compare_audio. Nothing is changed.',
    inputSchema: { type: 'object', additionalProperties: false, required: [], properties: {
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id. Give this or asset_id, not both.' },
      asset_id: { type: 'string', minLength: 1, maxLength: 96, description: 'Media id from list_media. Give this or project_id.' },
      from_ms: ms('Measure from this time (asset ms, or sequence ms for a project). Default 0.'), to_ms: ms('Measure up to this time (exclusive). Default: the end.', 1) } },
    handler: async (a, ctx?: ToolContext) => {
      if ((a.project_id === undefined) === (a.asset_id === undefined)) throw new ToolError(400, 'invalid_arguments', '', 'give exactly one of project_id or asset_id');
      if (a.from_ms !== undefined && a.to_ms !== undefined && (a.to_ms as number) <= (a.from_ms as number)) throw new ToolError(400, 'invalid_arguments', 'to_ms', `to_ms must be greater than from_ms (${String(a.from_ms)})`);
      const range = { ...(a.from_ms !== undefined ? { fromMs: a.from_ms as number } : {}), ...(a.to_ms !== undefined ? { toMs: a.to_ms as number } : {}) };
      const out = await analyzeQuality(deps, a.project_id !== undefined ? { project_id: String(a.project_id) } : { asset_id: String(a.asset_id) }, range, ctx?.signal);
      return a.project_id !== undefined ? { ...out, previous_render: previousRender(deps.root, deps.open(a.project_id).project) } : out;
    },
  }, {
    name: 'compare_audio', title: '소리 비교', readOnly: true, destructive: false,
    description: 'Compare two recordings window by window with local FFmpeg (no model): difference of level and of energy above 6 kHz (b minus a), with median / p95 / max, the five worst windows, and `flags` in plain language, e.g. "b has up to +10.5 dB more energy above 6 kHz than a: likely distortion". Use it after any audio processing (noise reduction, an export) to prove the result is not worse than the source. Nothing is changed.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['a', 'b'], properties: {
      a: refSchema('The reference (usually the source)'), b: refSchema('The candidate (usually the processed file)'),
      offset_ms: { type: 'integer', minimum: -600_000, maximum: 600_000, description: 'How much later b starts than a, in ms (negative: a starts later). Default 0.' },
      window_ms: { type: 'integer', minimum: 100, maximum: 10_000, description: 'Window length in ms. Default 1000.' } } },
    handler: (a, ctx?: ToolContext) => compareAudio(deps, a.a as AudioRef, a.b as AudioRef, { ...(a.offset_ms !== undefined ? { offsetMs: a.offset_ms as number } : {}), ...(a.window_ms !== undefined ? { windowMs: a.window_ms as number } : {}) }, ctx?.signal),
  }, {
    name: 'enhance_audio', title: '소리 정리 (로컬)', readOnly: false, destructive: false,
    description: 'Clean the sound of one media item with the local mlx-audio DeepFilterNet runtime (nothing leaves this Mac, no cloud model) and save the result as a NEW media item: the video stream is copied unchanged and the source is never replaced. The result is then compared with the source (compare_audio); if energy above 6 kHz rose by more than 1 dB in any window the result is NOT registered and the call fails with enhance_rejected and the numbers. Fails with audio_runtime_missing (and the install command) when the runtime is not installed.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['asset_id'], properties: {
      asset_id: { type: 'string', minLength: 1, maxLength: 96, description: 'Media id from list_media.' },
      wet: { type: 'number', minimum: 0, maximum: 1, description: 'Blend: 0 = original only, 1 = cleaned only. Default 0.7.' } } },
    handler: (a, ctx?: ToolContext) => enhance(deps, String(a.asset_id), typeof a.wet === 'number' ? a.wet : 0.7, ctx?.signal),
  }];
}
