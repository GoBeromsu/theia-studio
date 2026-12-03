import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorClip, EditorProject } from '../../../contracts/editor.ts';
import { fxFilters, masterFilters, type EditorAudio } from '../../../contracts/editor-audio.ts';
import { clipAudioGraph, joinArgs } from '../src/editor/render.ts';
import { DENOISE_DELAY, FX_FORMAT, clipFxChain, finalAudioFilter, masterChain , AAC_TP_HEADROOM_DB } from '../src/editor/render-fx.ts';
import { avStudio } from './editor-av-fixture.ts';
import { db, tone } from './editor-render-audio-fixture.ts';

const ffb = (args: string[], input?: Buffer) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 512e6, ...(input ? { input } : {}) });
const floats = (raw: Buffer) => { const o = new Float32Array(raw.length / 4); for (let i = 0; i < o.length; i++) o[i] = raw.readFloatLE(i * 4); return o; };
const left = (raw: Buffer) => { const o = new Float32Array(raw.length / 4); for (let i = 0; i < o.length; i++) o[i] = raw.readInt16LE(i * 4) / 32768; return o; };
const rms = (x: Float32Array, fromMs: number, toMs: number) => { let s = 0; for (let i = fromMs * 48; i < toMs * 48; i++) s += x[i]! * x[i]!; return Math.sqrt(s / ((toMs - fromMs) * 48)); };
/** x through a steep band-pass (two 2-pole high-passes and two low-passes), to measure the energy of one band. */
function band(x: Float32Array, lo: number, hi: number): Float32Array {
  const b = Buffer.alloc(x.length * 4); x.forEach((v, i) => b.writeFloatLE(v, i * 4));
  return floats(ffb(['-f', 'f32le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0', '-af', `highpass=f=${lo}:p=2,highpass=f=${lo}:p=2,lowpass=f=${hi}:p=2,lowpass=f=${hi}:p=2`, '-f', 'f32le', 'pipe:1'], b));
}
/** Integrated loudness and true peak of a file (EBU R128 meter, 4x oversampled peak). */
function meter(path: string): { lufs: number; truePeakDb: number } {
  const log = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64e6 }).stderr.split('Summary:').at(-1)!;
  return { lufs: Number(/I:\s+(-?[\d.]+) LUFS/.exec(log)![1]), truePeakDb: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(log)![1]) };
}
const legacy = (c: EditorClip, seek = 0) =>
  `[0:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=s16:channel_layouts=stereo,atrim=start_sample=${(c.inMs - seek * 1000) * 48},asetpts=PTS-STARTPTS,apad,atrim=end_sample=${(c.outMs - c.inMs) * 48}[a]`;

describe('audio fx and master in the export', () => {
  it('builds clean, then fx in float, then the hold, then gain and fades; nothing for a clip without them', () => {
    const c: EditorClip = { id: 'a', assetId: 'x', inMs: 2500, outMs: 4500 }, hold = 'aformat=sample_fmts=s16:channel_layouts=stereo,asetpts=N/SR/TB,apad,atrim=end_sample=96000';
    const graph = (audio?: EditorAudio) => clipAudioGraph({ muted: false }, { ...c, ...(audio ? { audio } : {}) }, true, 1);
    expect(clipFxChain(c, 2000)).toEqual([]); expect(graph()).toBe(legacy(c, 1)); expect(graph({ gainDb: -3 })).toBe(legacy(c, 1).replace('[a]', ',volume=-3dB[a]'));
    const fx = { hpfHz: 90, presenceDb: 3, comp: { thresholdDb: -20, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 2 } }, chain = fxFilters({ audio: { fx } });
    expect(chain.map(f => f.split('=')[0])).toEqual(['highpass', 'equalizer', 'acompressor']);
    expect(graph({ fx, gainDb: -3, fadeInMs: 100 })).toBe(legacy(c, 1).replace('[a]', `,${FX_FORMAT},${chain.join(',')},${hold},volume=-3dB,afade=t=in:ss=0:ns=4800:curve=tri[a]`));
    // Legacy clean alone is the old block; with fx it runs first.
    const light = 'highpass=f=80,deesser=i=0.4,afftdn=nf=-25:tn=1,acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2';
    expect(graph({ clean: 'light' })).toBe(legacy(c, 1).replace('[a]', `,${light},${hold}[a]`));
    expect(graph({ clean: 'light', fx })).toBe(legacy(c, 1).replace('[a]', `,${light},${FX_FORMAT},${chain.join(',')},${hold}[a]`));
    // The denoiser's latency is fed and cut off, so positions do not move.
    const dn = fxFilters({ audio: { fx: { denoise: 0.5 } } });
    expect(graph({ fx: { denoise: 0.5 } })).toBe(legacy(c, 1).replace('[a]', `,${FX_FORMAT},apad=pad_len=${DENOISE_DELAY},${dn.join(',')},atrim=start_sample=${DENOISE_DELAY},${hold}[a]`));
    // Muted clip or project: silence, no processing.
    expect(graph({ fx, muted: true })).toBe('anullsrc=r=48000:cl=stereo,atrim=end_sample=96000[a]');
    expect(clipAudioGraph({ muted: true }, { ...c, audio: { fx } }, true, 1)).toBe('anullsrc=r=48000:cl=stereo,atrim=end_sample=96000[a]');
  });
  it('splits the master around the loudness pass (width before, limiter last) and adds nothing without it', () => {
    const loud = 'loudnorm=I=-14';
    expect(finalAudioFilter({}, 1000, null)).toBeNull(); expect(finalAudioFilter({}, 1000, loud)).toBe(loud);
    expect(joinArgs('audio.list', finalAudioFilter({}, 1000, null))).toEqual(joinArgs('audio.list', null)); // the final encode of an old project is unchanged
    const p = { master: { limiterDb: -3, widthPct: 150 } }, [width, limiter = ''] = masterFilters(p);
    expect(masterChain(p, 1000)).toEqual({ pre: [width], post: ['aresample=192000', limiter.replace('limit=0.707946', 'limit=0.668344'), 'aresample=48000', 'aformat=sample_fmts=s16:channel_layouts=stereo', 'apad', 'atrim=end_sample=48000'] });
    expect(finalAudioFilter(p, 1000, loud)).toBe(`${width},${loud},aresample=192000,${limiter.replace('limit=0.707946', 'limit=0.668344')},aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=end_sample=48000`);
    expect(finalAudioFilter({ master: { widthPct: 100 } }, 1000, loud)).toBe(loud); expect(finalAudioFilter({ ...p, muted: true }, 1000, null)).toBeNull();
  });

  describe('real FFmpeg, one clip graph', () => {
    let dir: string;
    beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'cutroom-fx-')); });
    afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
    const source = (name: string, graph: string) => { const f = join(dir, `${name}.wav`); ffb(['-f', 'lavfi', '-i', graph, '-ac', '2', '-c:a', 'pcm_s16le', f]); return f; };
    /** The export's own audio graph for one clip [0, ms) of `src`. */
    const run = (src: string, ms: number, audio?: EditorAudio) => {
      const x = left(ffb(['-i', src, '-filter_complex', clipAudioGraph({ muted: false }, { id: 'c', assetId: 'a', inMs: 0, outMs: ms, ...(audio ? { audio } : {}) }, true, 0), '-map', '[a]', '-f', 's16le', 'pipe:1']));
      expect(x.length).toBe(ms * 48); return x;
    };

    it('high-pass: 50 Hz hum falls by the 12 dB/octave curve (15.3 dB at 120 Hz, 19.1 dB at 150 Hz), the voice stays', () => {
      const src = source('hum', "aevalsrc='0.3*sin(2*PI*1000*t)+0.2*sin(2*PI*50*t)':s=48000:d=4"), raw = run(src, 4000);
      for (const hz of [80, 120, 150, 300]) {
        const x = run(src, 4000, { fx: { hpfHz: hz } });
        const hum = db(tone(x, 50, 1000, 3900) / tone(raw, 50, 1000, 3900)), voice = db(tone(x, 1000, 1000, 3900) / tone(raw, 1000, 1000, 3900)), theory = -10 * Math.log10(1 + (hz / 50) ** 4);
        console.log(`hpf ${hz} Hz: hum ${hum.toFixed(2)} dB (2-pole theory ${theory.toFixed(2)}), 1 kHz ${voice.toFixed(2)} dB`);
        expect(Math.abs(hum - theory)).toBeLessThan(0.3); expect(Math.abs(voice)).toBeLessThan(0.1);
        if (hz >= 150) expect(hum).toBeLessThanOrEqual(-18);
        if (hz === 120) expect(hum).toBeLessThanOrEqual(-15);
      }
    });
    it('de-ess: sibilant bursts (6-8 kHz) drop by at least 3 dB, the 1 kHz vowel stays within 1 dB', () => {
      // Speech-like: 300 ms vowel (1 kHz), 150 ms sibilant burst (6-8 kHz noise), 50 ms gap, every 500 ms.
      const src = source('sib', "anoisesrc=c=white:a=1:s=1:r=48000:d=6,highpass=f=6000:p=2,highpass=f=6000:p=2,lowpass=f=8000:p=2,lowpass=f=8000:p=2,volume='6*between(mod(t,0.5),0.3,0.45)':eval=frame[n];aevalsrc='0.25*sin(2*PI*1000*t)*lt(mod(t,0.5),0.3)':s=48000:d=6[t];[n][t]amix=inputs=2:normalize=0");
      const ess = (x: Float32Array) => { const y = band(x, 6000, 8000); let e = 0; for (let k = 2; k < 11; k++) e += rms(y, k * 500 + 320, k * 500 + 440) ** 2; return Math.sqrt(e / 9); };
      const vowel = (x: Float32Array) => { let e = 0; for (let k = 2; k < 11; k++) e += tone(x, 1000, k * 500 + 50, k * 500 + 280); return e / 9; };
      const raw = run(src, 6000); let last = 0.01;
      for (const amount of [0.25, 0.5, 1]) {
        const x = run(src, 6000, { fx: { deEss: amount } }), cut = db(ess(x) / ess(raw)), keep = db(vowel(x) / vowel(raw));
        console.log(`de-ess ${amount}: 6-8 kHz band ${cut.toFixed(2)} dB, 1 kHz vowel ${keep.toFixed(2)} dB`);
        expect(cut).toBeLessThanOrEqual(-3); expect(Math.abs(keep)).toBeLessThan(1); expect(cut).toBeLessThanOrEqual(last); last = cut + 0.01;
      }
    });
    it('compressor: lowers the crest factor of a swelling voice', () => {
      const src = source('dyn', "aevalsrc='sin(2*PI*1000*t)*(0.06+0.74*pow(0.5+0.5*sin(2*PI*1.5*t),2))':s=48000:d=6");
      const crest = (x: Float32Array) => { let p = 0; for (let i = 48000; i < 280000; i++) p = Math.max(p, Math.abs(x[i]!)); return db(p / rms(x, 1000, 5800)); };
      const raw = crest(run(src, 6000));
      const soft = crest(run(src, 6000, { fx: { comp: { thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 0 } } }));
      const hard = crest(run(src, 6000, { fx: { comp: { thresholdDb: -30, ratio: 8, attackMs: 1, releaseMs: 50, makeupDb: 6 } } }));
      console.log(`compressor: crest factor ${raw.toFixed(2)} dB raw, ${soft.toFixed(2)} dB at 3:1, ${hard.toFixed(2)} dB at 8:1`);
      expect(soft).toBeLessThan(raw - 1); expect(hard).toBeLessThan(soft - 1);
    });
    it('gate: lowers the noise between phrases by at least 10 dB and leaves the phrases alone', () => {
      const src = source('gate', "aevalsrc='0.4*sin(2*PI*1000*t)*lt(mod(t,1),0.5)+0.003*(random(0)*2-1)':s=48000:d=4"), raw = run(src, 4000);
      const gap = (x: Float32Array) => (rms(x, 1800, 1980) + rms(x, 2800, 2980)) / 2;
      for (const gateDb of [-30, -40]) {
        const x = run(src, 4000, { fx: { gateDb } }), noise = db(gap(x) / gap(raw)), phrase = db(tone(x, 1000, 2100, 2450) / tone(raw, 1000, 2100, 2450));
        console.log(`gate ${gateDb} dB: noise between phrases ${noise.toFixed(2)} dB, phrase ${phrase.toFixed(2)} dB`);
        expect(noise).toBeLessThanOrEqual(-10); expect(Math.abs(phrase)).toBeLessThan(0.5);
      }
    });
    it('denoise: the broadband floor falls monotonically with the amount, the voice and its position stay', () => {
      const src = source('noisy', "aevalsrc='0.4*sin(2*PI*1000*t)+0.02*(random(0)*2-1)':s=48000:d=8"), raw = run(src, 8000);
      const floor = (x: Float32Array) => { const t = tone(x, 1000, 4000, 7500); return Math.sqrt(Math.max(0, rms(x, 4000, 7500) ** 2 - t * t / 2)); };
      let last = 0; const seen: string[] = [];
      for (const amount of [0.1, 0.25, 0.5, 0.75, 1]) {
        const x = run(src, 8000, { fx: { denoise: amount } }), cut = db(floor(x) / floor(raw));
        seen.push(`${amount}: ${cut.toFixed(2)} dB`);
        expect(cut).toBeLessThan(last - 1); last = cut; expect(Math.abs(db(tone(x, 1000, 4000, 7500) / tone(raw, 1000, 4000, 7500)))).toBeLessThan(0.3);
      }
      console.log(`denoise floor by amount: ${seen.join(', ')}`);
      // A sweep keeps its sample positions: the best alignment of the denoised clip against the raw one is lag 0.
      const sweep = source('sweep', "aevalsrc='0.4*sin(2*PI*(300+200*t)*t)+0.01*(random(0)*2-1)':s=48000:d=4"), a = run(sweep, 4000), b = run(sweep, 4000, { fx: { denoise: 1, hpfHz: 60 } });
      let best = [0, -Infinity];
      for (let lag = -40; lag <= DENOISE_DELAY + 40; lag++) { let sum = 0; for (let i = 96000; i < 110000; i += 3) sum += a[i]! * b[i + lag]!; if (sum > best[1]!) best = [lag, sum]; }
      expect(best[0]).toBe(0);
      expect(rms(b, 3900, 4000)).toBeGreaterThan(0.1); // and the tail is real signal, not padding
    });
  });

  describe('real FFmpeg, whole export', () => {
    let s: Awaited<ReturnType<typeof avStudio>>, hot: EditorAsset, wide: EditorAsset, peaky: EditorAsset;
    const stereo = (path: string) => { const raw = ffb(['-i', path, '-vn', '-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1']); const l = new Float32Array(raw.length / 4), r = new Float32Array(raw.length / 4);
      for (let i = 0; i < l.length; i++) { l[i] = raw.readInt16LE(i * 4) / 32768; r[i] = raw.readInt16LE(i * 4 + 2) / 32768; } return { l, r }; };
    beforeAll(async () => {
      s = await avStudio('cutroom-master-');
      const video = ['-f', 'lavfi', '-i', 'color=0x405060:s=64x64:r=30:d=6'], out = ['-c:v', 'ffv1', '-c:a', 'pcm_s16le'];
      const loudVoice = "0.6*sin(2*PI*997*t)+0.35*sin(2*PI*3331*t)*lt(mod(t,0.5),0.2)";
      hot = await s.make('hot.mkv', ...video, '-f', 'lavfi', '-i', `aevalsrc='${loudVoice}|${loudVoice}':s=48000:d=6`, ...out);
      // Quiet bed with short loud bursts: normalising it to -14 LUFS pushes the bursts up to loudnorm's own -1 dBTP ceiling.
      const bursts = "0.03*sin(2*PI*440*t)+0.5*sin(2*PI*997*t)*lt(mod(t,0.5),0.03)";
      peaky = await s.make('peaky.mkv', ...video, '-f', 'lavfi', '-i', `aevalsrc='${bursts}|${bursts}':s=48000:d=6`, ...out);
      wide = await s.make('wide.mkv', ...video, '-f', 'lavfi', '-i', "aevalsrc='0.2*sin(2*PI*500*t)+0.1*sin(2*PI*2000*t)|0.2*sin(2*PI*500*t)-0.1*sin(2*PI*2000*t)':s=48000:d=6", ...out);
    }, 120_000);
    afterAll(async () => { await s?.close(); });
    const project = (asset: EditorAsset, over: Partial<EditorProject> = {}, audio?: EditorAudio): EditorProject =>
      ({ version: 1, title: 'master', aspect: '1:1', muted: false, clips: [0, 2000, 4000].map((inMs, i) => ({ id: `c${i}`, assetId: asset.id, inMs, outMs: inMs + 2000, ...(audio && i === 1 ? { audio } : {}) })), captions: [], ...over });

    it('limiter: the export\'s true peak sits at the ceiling within 0.3 dB; with a loudness target the limiter is a safety and the target holds', async () => {
      const plain = await s.render(project(hot)); const before = meter(plain.path);
      expect(before.truePeakDb).toBeGreaterThan(-1);
      for (const limiterDb of [-1, -3, -6]) {
        const out = await s.render(project(hot, { master: { limiterDb } })), m = meter(out.path);
        console.log(`limiter ${limiterDb} dB: true peak ${m.truePeakDb} dBFS (unlimited ${before.truePeakDb}); final mix only, ${out.ms} ms`);
        // AAC_TP_HEADROOM_DB: the encoded true peak must hold the ceiling, landing within 0.8 dB under it.
        expect(m.truePeakDb).toBeLessThanOrEqual(limiterDb + 0.05);
        expect(m.truePeakDb).toBeGreaterThan(limiterDb - 0.8);
        expect(out.stats.video).toEqual({ encoded: 0, cached: 3 }); expect(out.stats.audio).toEqual({ encoded: 0, cached: 3 }); // the master is not part of any segment
        expect(stereo(out.path).l.length).toBe(6000 * 48);
      }
      // Width -> loudness -> limiter: the loudness pass normalises to the limiter's ceiling, so the limiter is only a
      // true-peak safety and the target holds within 1 LU; when the ceiling makes that impossible the job says so.
      const only = await s.render(project(peaky, { loudness: { targetLufs: -14 } })), o = meter(only.path);
      for (const limiterDb of [-3, -6]) {
        const both = await s.render(project(peaky, { loudness: { targetLufs: -14 }, master: { limiterDb } })), m = meter(both.path);
        console.log(`loudness -14 + limiter ${limiterDb}: true peak ${m.truePeakDb} dBFS, ${m.lufs} LUFS, job ${JSON.stringify(both.job.loudness)} (loudness alone: ${o.truePeakDb} dBFS, ${o.lufs} LUFS)`);
        expect(m.truePeakDb).toBeLessThanOrEqual(limiterDb + 0.05);
        expect(both.job.loudness).toMatchObject({ targetLufs: -14, applied: true, ceilingDb: limiterDb - AAC_TP_HEADROOM_DB });
        expect(Math.abs(both.job.loudness!.outputLufs! - m.lufs)).toBeLessThanOrEqual(0.3);
        if (Math.abs(both.job.loudness!.outputLufs! + 14) > 1) expect(both.job.loudness!.note).toMatch(/ceiling made the -14 LUFS target impossible/);
        else expect(both.job.loudness!.note).toBeUndefined();
      }
      expect(Math.abs(o.lufs + 14)).toBeLessThanOrEqual(1); expect(only.job.loudness).toMatchObject({ ceilingDb: -1 - AAC_TP_HEADROOM_DB }); expect(only.job.loudness!.note).toBeUndefined();
    }, 300_000);
    it('width: 0 is mono, 200 doubles the side signal, and the loudness target still holds after widening', async () => {
      const side = (x: { l: Float32Array; r: Float32Array }) => { const d = new Float32Array(x.l.length); for (let i = 0; i < d.length; i++) d[i] = (x.l[i]! - x.r[i]!) / 2; return tone(d, 2000, 1000, 5000); };
      const mid = (x: { l: Float32Array; r: Float32Array }) => { const d = new Float32Array(x.l.length); for (let i = 0; i < d.length; i++) d[i] = (x.l[i]! + x.r[i]!) / 2; return tone(d, 500, 1000, 5000); };
      const raw = stereo((await s.render(project(wide))).path); expect(side(raw)).toBeCloseTo(0.1, 2); expect(mid(raw)).toBeCloseTo(0.2, 2);
      const mono = stereo((await s.render(project(wide, { master: { widthPct: 0 } }))).path), doubled = stereo((await s.render(project(wide, { master: { widthPct: 200 } }))).path);
      console.log(`width: side 2 kHz ${db(side(mono) / side(raw)).toFixed(1)} dB at 0 %, ${db(side(doubled) / side(raw)).toFixed(2)} dB at 200 %; mid ${db(mid(mono) / mid(raw)).toFixed(2)} / ${db(mid(doubled) / mid(raw)).toFixed(2)} dB`);
      expect(db(side(mono) / side(raw))).toBeLessThan(-40); expect(Math.abs(db(side(doubled) / side(raw)) - 6.02)).toBeLessThan(0.3);
      expect(Math.abs(db(mid(mono) / mid(raw)))).toBeLessThan(0.2); expect(Math.abs(db(mid(doubled) / mid(raw)))).toBeLessThan(0.2);
      const out = await s.render(project(wide, { loudness: { targetLufs: -16 }, master: { widthPct: 200 } })), m = meter(out.path);
      console.log(`width 200 % + loudness -16: ${m.lufs} LUFS`);
      expect(out.job.loudness?.applied).toBe(true); expect(Math.abs(m.lufs + 16)).toBeLessThanOrEqual(1);
    }, 300_000);
    it('fx on one clip re-renders only that clip\'s sound', async () => {
      const first = await s.render(project(wide));
      expect(first.stats.audio.encoded + first.stats.audio.cached).toBe(3);
      const out = await s.render(project(wide, {}, { fx: { hpfHz: 300, presenceDb: 6 } }));
      expect(out.stats.video).toEqual({ encoded: 0, cached: 3 }); expect(out.stats.audio).toEqual({ encoded: 1, cached: 2 });
      const x = stereo(out.path).l, plain = stereo(first.path).l;
      // 300 Hz high-pass at 500 Hz is about -0.5 dB; the +6 dB bell at 3.5 kHz lifts 2 kHz by about 2 dB: only inside clip 1 (2000..4000 ms).
      for (const [a, b] of [[300, 1700], [4300, 5700]] as const) { expect(Math.abs(db(tone(x, 500, a, b) / tone(plain, 500, a, b)))).toBeLessThan(0.2); expect(Math.abs(db(tone(x, 2000, a, b) / tone(plain, 2000, a, b)))).toBeLessThan(0.2); }
      const lift = db(tone(x, 2000, 2300, 3700) / tone(plain, 2000, 2300, 3700));
      console.log(`fx on the middle clip: 2 kHz ${lift.toFixed(2)} dB inside it`);
      expect(lift).toBeGreaterThan(1);
    }, 300_000);
  });
});
