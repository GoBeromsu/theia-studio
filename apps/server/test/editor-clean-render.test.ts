import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EditorAsset, EditorClip, EditorProject } from '../../../contracts/editor.ts';
import { clipAudioGraph } from '../src/editor/render.ts';
import { db, decode, studio, tone } from './editor-render-audio-fixture.ts';

const legacy = (c: EditorClip, seek: number) =>
  `[0:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=s16:channel_layouts=stereo,atrim=start_sample=${(c.inMs-seek*1000)*48},asetpts=PTS-STARTPTS,apad,atrim=end_sample=${(c.outMs-c.inMs)*48}[a]`;
/** RMS of everything except the 1 kHz tone and the 50 Hz hum: the broadband noise floor. */
function floor(x: Float32Array, fromMs: number, toMs: number): number {
  let sum = 0; const a = fromMs * 48, b = toMs * 48;
  for (let i = a; i < b; i++) sum += x[i]! * x[i]!;
  const t = tone(x, 1000, fromMs, toMs), h = tone(x, 50, fromMs, toMs);
  return Math.sqrt(Math.max(0, sum / (b - a) - t * t / 2 - h * h / 2));
}

describe('voice clean-up in the export', () => {
  it('adds the clean chain before gain and fades and leaves clips without it byte-identical', () => {
    const c: EditorClip = { id: 'a', assetId: 'x', inMs: 2500, outMs: 4500 };
    expect(clipAudioGraph({ muted: false }, c, true, 1)).toBe(legacy(c, 1));
    expect(clipAudioGraph({ muted: false }, { ...c, audio: { gainDb: -3 } }, true, 1)).toBe(legacy(c, 1).replace('[a]', ',volume=-3dB[a]'));
    const hold = 'aformat=sample_fmts=s16:channel_layouts=stereo,asetpts=N/SR/TB,apad,atrim=end_sample=96000';
    const light = 'highpass=f=80,deesser=i=0.4,afftdn=nf=-25:tn=1,acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2';
    expect(clipAudioGraph({ muted: false }, { ...c, audio: { clean: 'light', gainDb: -3, fadeInMs: 100 } }, true, 1)).toBe(
      legacy(c, 1).replace('[a]', `,${light},${hold},volume=-3dB,afade=t=in:ss=0:ns=4800:curve=tri[a]`));
    expect(clipAudioGraph({ muted: false }, { ...c, audio: { clean: 'strong' } }, true, 1)).toBe(
      legacy(c, 1).replace('[a]', `,${light},deesser=i=0.6,acompressor=threshold=-24dB:ratio=4:attack=5:release=120:makeup=3,alimiter=limit=0.891251:level=disabled:latency=1,${hold}[a]`));
    // Muted clip or project: silence, no clean-up.
    expect(clipAudioGraph({ muted: false }, { ...c, audio: { clean: 'strong', muted: true } }, true, 1)).toBe('anullsrc=r=48000:cl=stereo,atrim=end_sample=96000[a]');
    expect(clipAudioGraph({ muted: true }, { ...c, audio: { clean: 'light' } }, true, 1)).toBe('anullsrc=r=48000:cl=stereo,atrim=end_sample=96000[a]');
  });

  describe('real FFmpeg', () => {
    let s: Awaited<ReturnType<typeof studio>>, src: EditorAsset;
    beforeAll(async () => {
      s = await studio('cutroom-clean-');
      // A steady 1 kHz "voice" at speech level, a 50 Hz mains hum and white noise, 10 s.
      src = await s.upload('noisy.mkv', 10, '0.4*sin(2*PI*1000*t)+0.06*sin(2*PI*50*t)+0.02*(random(0)*2-1)');
    }, 120_000);
    afterAll(async () => { await s?.close(); });
    const project = (clips: EditorClip[]): EditorProject => ({ version: 1, title: 'clean', aspect: '1:1', muted: false, clips, captions: [] });

    it('lowers hum and noise floor, keeps the voice within 3 dB and the sample count exact', async () => {
      const clip = (clean?: 'light' | 'strong'): EditorClip => ({ id: 'c', assetId: src.id, inMs: 500, outMs: 8500, ...(clean ? { audio: { clean } } : {}) });
      const raw = decode((await s.render(project([clip()]))).path);
      expect(raw.length).toBe(8000 * 48);
      // Measured after the denoiser has settled (it tracks the noise over the first seconds).
      const at = [4000, 7500] as const;
      const base = { voice: tone(raw, 1000, ...at), hum: tone(raw, 50, ...at), floor: floor(raw, ...at) };
      for (const mode of ['light', 'strong'] as const) {
        const out = await s.render(project([clip(mode)])); const x = decode(out.path);
        expect(x.length).toBe(8000 * 48);
        const voice = db(tone(x, 1000, ...at) / base.voice), hum = db(tone(x, 50, ...at) / base.hum), noise = db(floor(x, ...at) / base.floor);
        console.log(`clean ${mode}: voice ${voice.toFixed(2)} dB, hum ${hum.toFixed(2)} dB, noise floor ${noise.toFixed(2)} dB (render ${out.ms} ms)`);
        expect(Math.abs(voice)).toBeLessThan(3);
        expect(hum).toBeLessThan(-6);
        expect(noise).toBeLessThan(-3);
        expect(hum - voice).toBeLessThan(-6); expect(noise - voice).toBeLessThan(-3); // also relative to the voice
      }
    }, 120_000);

    it('cleans one clip only: its neighbours keep their samples and positions', async () => {
      const at = (id: string, inMs: number, outMs: number, audio?: EditorClip['audio']): EditorClip => ({ id, assetId: src.id, inMs, outMs, ...(audio ? { audio } : {}) });
      const plain = decode((await s.render(project([at('a', 0, 2000), at('b', 2000, 6000), at('c', 6000, 8000)]))).path);
      const x = decode((await s.render(project([at('a', 0, 2000), at('b', 2000, 6000, { clean: 'light', gainDb: -6 }), at('c', 6000, 8000)]))).path);
      expect(x.length).toBe(8000 * 48); expect(plain.length).toBe(8000 * 48);
      for (const w of [[300, 1700], [6300, 7700]] as [number, number][]) {
        expect(Math.abs(db(tone(x, 50, ...w) / tone(plain, 50, ...w)))).toBeLessThan(0.3);
        expect(Math.abs(db(tone(x, 1000, ...w) / tone(plain, 1000, ...w)))).toBeLessThan(0.3);
      }
      // Gain comes after the clean-up chain: voice about 6 dB down, hum further.
      const voice = db(tone(x, 1000, 4500, 5800) / tone(plain, 1000, 4500, 5800)), hum = db(tone(x, 50, 4500, 5800) / tone(plain, 50, 4500, 5800));
      console.log(`cleaned middle clip at -6 dB: voice ${voice.toFixed(2)} dB, hum ${hum.toFixed(2)} dB`);
      expect(Math.abs(voice + 6)).toBeLessThan(3);
      expect(hum).toBeLessThan(-12);
    }, 120_000);
  });
});
