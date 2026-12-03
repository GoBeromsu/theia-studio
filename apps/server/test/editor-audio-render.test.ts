import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorClip, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { clipAudioGraph, registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 256_000_000 });
/** Decoded export audio: left channel as floats at 48 kHz. */
function decode(path: string): Float32Array {
  const raw = ff('-i', path, '-vn', '-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1');
  const out = new Float32Array(raw.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = raw.readInt16LE(i * 4) / 32768;
  return out;
}
const rms = (x: Float32Array, fromMs: number, toMs: number) => {
  let sum = 0; const a = fromMs * 48, b = toMs * 48;
  for (let i = a; i < b; i++) sum += x[i]! * x[i]!;
  return Math.sqrt(sum / (b - a));
};
const db = (v: number) => 20 * Math.log10(v);
/** Integrated loudness / true peak of a file, measured independently of the server code. */
function loudness(path: string) {
  const log = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-i', path, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const summary = log.slice(log.lastIndexOf('Summary:'));
  return { i: Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)![1]), tp: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary)![1]) };
}

describe('per-clip audio and loudness in the export (real FFmpeg)', () => {
  const api = Fastify(); let root: string, src: EditorAsset;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-audio-'));
    registerEditorMedia(api, root); registerEditorRender(api, root);
    // 8 s of steady stereo 1 kHz at 0.1 (-20 dBFS peak): every window of the source has the same level.
    const file = join(root, 'tone.mkv');
    ff('-f', 'lavfi', '-i', 'color=0x405060:s=64x64:r=30:d=8', '-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*1000*t)|0.1*sin(2*PI*1000*t):c=stereo:s=48000:d=8',
      '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=tone.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>();
    expect(src).toMatchObject({ durationMs: 8000, hasAudio: true });
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function render(p: EditorProject) {
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 4800; i++) {
      const state = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (state.status === 'failed') throw Error(state.error);
      if (state.status === 'ready') {
        const job = JSON.parse(await readFile(join(root, 'renders', id, 'job.json'), 'utf8')) as { status: string; loudness?: { targetLufs: number; applied: boolean; measuredLufs?: number; measuredTruePeakDb?: number; note?: string } };
        return { path: resolveEditorRender(root, id).path, job, state };
      }
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  const project = (clips: EditorClip[], extra: Partial<EditorProject> = {}): EditorProject =>
    ({ version: 1, title: 'audio', aspect: '1:1', muted: false, clips, captions: [], ...extra });
  const clip = (id: string, inMs: number, outMs: number, audio?: EditorClip['audio']): EditorClip => ({ id, assetId: 'x', inMs, outMs, ...(audio ? { audio } : {}) });

  it('builds the byte-identical filter graph when no audio fields are set', () => {
    // The exact strings the export wrote before clip.audio existed.
    const legacy = (c: EditorClip, seek: number) =>
      `[0:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=s16:channel_layouts=stereo,atrim=start_sample=${(c.inMs-seek*1000)*48},asetpts=PTS-STARTPTS,apad,atrim=end_sample=${(c.outMs-c.inMs)*48}[a]`;
    const silence = (c: EditorClip) => `anullsrc=r=48000:cl=stereo,atrim=end_sample=${(c.outMs-c.inMs)*48}[a]`;
    for (const [c, seek] of [[clip('a', 0, 1000), 0], [clip('b', 2500, 4034), 1], [clip('c', 1234, 1267), 0]] as const) {
      expect(clipAudioGraph({ muted: false }, c, true, seek)).toBe(legacy(c, seek));
      // All-default audio is the same as no audio.
      expect(clipAudioGraph({ muted: false }, { ...c, audio: {} }, true, seek)).toBe(legacy(c, seek));
      expect(clipAudioGraph({ muted: false }, { ...c, audio: { gainDb: 0, muted: false, fadeInMs: 0, fadeOutMs: 0 } }, true, seek)).toBe(legacy(c, seek));
      expect(clipAudioGraph({ muted: true }, c, true, seek)).toBe(silence(c));
      expect(clipAudioGraph({ muted: false }, c, false, seek)).toBe(silence(c));
      expect(clipAudioGraph({ muted: false }, { ...c, audio: { muted: true, gainDb: 6 } }, true, seek)).toBe(silence(c));
    }
    const c = clip('g', 2500, 4500, { gainDb: -4.5, fadeInMs: 250, fadeOutMs: 500 });
    expect(clipAudioGraph({ muted: false }, c, true, 1)).toBe(
      legacy(c, 1).replace('[a]', ',volume=-4.5dB,afade=t=in:ss=0:ns=12000:curve=tri,afade=t=out:ss=72000:ns=24000:curve=tri[a]'));
  });

  it('applies gain per clip: RMS moves by the dB asked, the untouched clip does not move', async () => {
    const at = (id: string, inMs: number, outMs: number, audio?: EditorClip['audio']) => ({ ...clip(id, inMs, outMs, audio), assetId: src.id });
    const plain = decode((await render(project([at('a', 0, 1000), at('b', 1000, 2000), at('c', 2000, 3000)]))).path);
    const mixed = decode((await render(project([at('a', 0, 1000), at('b', 1000, 2000, { gainDb: -6 }), at('c', 2000, 3000, { gainDb: 9.5 })]))).path);
    expect(plain.length).toBe(3000 * 48); expect(mixed.length).toBe(3000 * 48);
    const change = (from: number, to: number) => db(rms(mixed, from, to) / rms(plain, from, to));
    const moved = [change(200, 800), change(1200, 1800), change(2200, 2800)];
    console.log('gain change dB (asked 0, -6, +9.5):', moved.map((v) => v.toFixed(2)).join(', '));
    expect(Math.abs(moved[0]!)).toBeLessThan(0.5);
    expect(Math.abs(moved[1]! + 6)).toBeLessThan(0.5);
    expect(Math.abs(moved[2]! - 9.5)).toBeLessThan(0.5);
  });

  it('ramps linear fades over the first and last windows and leaves the middle alone', async () => {
    const c = { ...clip('f', 1000, 3000, { fadeInMs: 500, fadeOutMs: 1000 }), assetId: src.id };
    const x = decode((await render(project([c]))).path);
    const full = rms(x, 800, 900);
    expect(Math.abs(db(full / (0.1 / Math.SQRT2)))).toBeLessThan(0.5); // the unfaded middle is the source level
    const level = (from: number, to: number) => rms(x, from, to) / full;
    // Fade-in over [0,500): gain = t/500 at the window centre.
    expect(level(0, 10)).toBeLessThan(0.03);
    expect(Math.abs(level(115, 135) - 0.25)).toBeLessThan(0.03);
    expect(Math.abs(level(240, 260) - 0.5)).toBeLessThan(0.03);
    expect(Math.abs(level(365, 385) - 0.75)).toBeLessThan(0.03);
    expect(Math.abs(level(510, 560) - 1)).toBeLessThan(0.03);
    // Fade-out over [1000,2000): gain = (2000-t)/1000.
    expect(Math.abs(level(940, 990) - 1)).toBeLessThan(0.03);
    expect(Math.abs(level(1240, 1260) - 0.75)).toBeLessThan(0.03);
    expect(Math.abs(level(1490, 1510) - 0.5)).toBeLessThan(0.03);
    expect(Math.abs(level(1740, 1760) - 0.25)).toBeLessThan(0.03);
    expect(level(1990, 2000)).toBeLessThan(0.03);
    // Monotonic ramps.
    const steps = (from: number) => Array.from({ length: 9 }, (_, i) => level(from + i * 50, from + i * 50 + 50));
    const up = steps(0), down = steps(1050);
    for (let i = 1; i < up.length; i++) { expect(up[i]!).toBeGreaterThan(up[i - 1]!); expect(down[i]!).toBeLessThan(down[i - 1]!); }
  });

  it('exports a muted clip as silence between audible neighbours', async () => {
    const at = (id: string, inMs: number, outMs: number, audio?: EditorClip['audio']) => ({ ...clip(id, inMs, outMs, audio), assetId: src.id });
    const x = decode((await render(project([at('a', 0, 1000), at('m', 1000, 2000, { muted: true, gainDb: 12 }), at('c', 2000, 3000)]))).path);
    expect(x.length).toBe(3000 * 48);
    expect(db(rms(x, 200, 800))).toBeGreaterThan(-24);
    expect(rms(x, 1100, 1900)).toBeLessThan(1e-4); // below -80 dBFS (AAC leaves nothing audible inside the muted clip)
    expect(db(rms(x, 2200, 2800))).toBeGreaterThan(-24);
  });

  it('normalises the joined audio to the loudness target in one pass pair, keeping length and a -1 dBTP ceiling', async () => {
    const at = (id: string, inMs: number, outMs: number, audio?: EditorClip['audio']) => ({ ...clip(id, inMs, outMs, audio), assetId: src.id });
    const clips = [at('a', 0, 3000), at('b', 3000, 6000, { gainDb: -3 }), at('c', 6000, 8000, { fadeOutMs: 500 })];
    const off = await render(project(clips));
    expect(off.job.loudness).toBeUndefined(); // no loudness field in the project: nothing recorded
    const before = loudness(off.path);
    for (const targetLufs of [-14, -23] as const) {
      const on = await render(project(clips, { loudness: { targetLufs } }));
      const after = loudness(on.path);
      console.log(`loudness target ${targetLufs} LUFS: before ${before.i} LUFS, exported ${after.i} LUFS, true peak ${after.tp} dBTP, job ${JSON.stringify(on.job.loudness)}`);
      expect(Math.abs(after.i - targetLufs)).toBeLessThan(1);
      expect(after.tp).toBeLessThanOrEqual(-1 + 0.3);
      expect(on.job.loudness).toMatchObject({ targetLufs, applied: true });
      expect(Math.abs(on.job.loudness!.measuredLufs! - before.i)).toBeLessThan(1);
      expect(on.state).toEqual({ id: on.state.id, status: 'ready', progress: 100, videoUrl: on.state.videoUrl, srtUrl: on.state.srtUrl });
      const x = decode(on.path);
      expect(x.length).toBe(8000 * 48); // sample-exact length after normalisation
      // Linear normalisation: one gain for the whole programme, so the -3 dB clip stays 3 dB under the first.
      expect(Math.abs(db(rms(x, 3500, 5500) / rms(x, 500, 2500)) + 3)).toBeLessThan(0.5);
      expect(Math.abs(db(rms(x, 500, 2500) / (0.1 / Math.SQRT2)) - (targetLufs - before.i))).toBeLessThan(1);
    }
  }, 120_000);

  it('skips normalisation with a note for silent programmes instead of failing the export', async () => {
    const c = { ...clip('m', 0, 2000, { muted: true }), assetId: src.id };
    const silent = await render(project([c], { loudness: { targetLufs: -16 } }));
    expect(silent.job.status).toBe('ready');
    expect(silent.job.loudness).toEqual({ targetLufs: -16, applied: false, note: 'audio is silent or could not be measured: exported without normalisation' });
    expect(rms(decode(silent.path), 0, 2000)).toBe(0);
    const muted = await render(project([{ ...clip('a', 0, 2000), assetId: src.id }], { muted: true, loudness: { targetLufs: -14 } }));
    expect(muted.job.loudness).toEqual({ targetLufs: -14, applied: false, note: 'muted project: nothing to normalise' });
    expect(rms(decode(muted.path), 0, 2000)).toBe(0);
  });
});
