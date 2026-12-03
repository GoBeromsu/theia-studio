import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorClip, type EditorProject } from '../editor.ts';
import {
  activeAudio, audioFilters, clampAudio, clipGainAt, clipPiece, fadeGainAt, gainLinear, validAudio, withAudio,
} from '../editor-audio.ts';

const clip = (audio?: unknown, inMs = 1000, outMs = 4000) =>
  ({ id: 'c1', assetId: 'a1', inMs, outMs, ...(audio === undefined ? {} : { audio }) }) as EditorClip;
const project = (audio?: unknown): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false, captions: [], clips: [clip(audio)] });

describe('audio validation', () => {
  it('keeps old projects valid and accepts bounded audio, defaults included', () => {
    expect(validateEditorProjectShape(project())).toBe(true);
    for (const a of [{}, { gainDb: 0 }, { gainDb: -60 }, { gainDb: 12 }, { gainDb: -3.5 }, { muted: true }, { muted: false },
      { fadeInMs: 3000 }, { fadeOutMs: 3000 }, { fadeInMs: 1500, fadeOutMs: 1500 }, { gainDb: 6, muted: true, fadeInMs: 0, fadeOutMs: 250 }]) {
      expect(validAudio(a, 3000), JSON.stringify(a)).toBe(true);
      expect(validateEditorProjectShape(project(a)), JSON.stringify(a)).toBe(true);
    }
  });
  it('rejects out-of-range, off-step, non-integer, oversize, extra-key and non-plain audio', () => {
    const bad: unknown[] = [null, 1, [], 'x', { gainDb: -60.5 }, { gainDb: 12.5 }, { gainDb: 0.25 }, { gainDb: NaN }, { gainDb: '3' },
      { muted: 1 }, { fadeInMs: -1 }, { fadeInMs: 1.5 }, { fadeInMs: 3001 }, { fadeOutMs: 3001 }, { fadeInMs: 2000, fadeOutMs: 1001 },
      { fadeInMs: 10_001 }, { gainDb: 0, path: '/etc' }, Object.assign(Object.create({ gainDb: 3 }), { muted: true })];
    for (const a of bad) {
      expect(validAudio(a, 3000), String(JSON.stringify(a))).toBe(false);
      expect(validateEditorProjectShape(project(a))).toBe(false);
    }
    expect(validAudio({ fadeInMs: 10_000 }, 60_000)).toBe(true);
    expect(validAudio({ fadeInMs: 10_001 })).toBe(false);
    expect(validAudio({ fadeInMs: 10_000, fadeOutMs: 10_000 })).toBe(true); // no length given: only the per-fade cap
  });
  it('activeAudio drops defaults and returns null for an untouched, absent or invalid clip', () => {
    expect(activeAudio(null)).toBeNull();
    expect(activeAudio(clip())).toBeNull();
    expect(activeAudio(clip({ gainDb: 0, muted: false, fadeInMs: 0, fadeOutMs: 0 }))).toBeNull();
    expect(activeAudio(clip({ gainDb: 99 }))).toBeNull();
    expect(activeAudio(clip({ fadeInMs: 3001 }))).toBeNull();
    expect(activeAudio(clip({ gainDb: 0, muted: true, fadeInMs: 200, fadeOutMs: 0 }))).toEqual({ muted: true, fadeInMs: 200 });
    expect(activeAudio({ audio: { gainDb: -6 } })).toEqual({ gainDb: -6 });
  });
  it('clampAudio snaps, clamps fade-in first then fade-out, and omits defaults', () => {
    expect(clampAudio({}, 3000)).toEqual({});
    expect(clampAudio(null, 3000)).toEqual({});
    expect(clampAudio({ gainDb: 3.26 }, 3000)).toEqual({ gainDb: 3.5 });
    expect(clampAudio({ gainDb: -0.2 }, 3000)).toEqual({});
    expect(Object.is(clampAudio({ gainDb: -0.2, muted: true }, 3000).gainDb, undefined)).toBe(true);
    expect(clampAudio({ gainDb: 99 }, 3000)).toEqual({ gainDb: 12 });
    expect(clampAudio({ gainDb: -99 }, 3000)).toEqual({ gainDb: -60 });
    expect(clampAudio({ gainDb: NaN, fadeInMs: Infinity, muted: 'yes' as unknown as boolean }, 3000)).toEqual({});
    expect(clampAudio({ fadeInMs: 2500.4, fadeOutMs: 2500 }, 3000)).toEqual({ fadeInMs: 2500, fadeOutMs: 500 });
    expect(clampAudio({ fadeInMs: 99_999, fadeOutMs: 99_999 }, 60_000)).toEqual({ fadeInMs: 10_000, fadeOutMs: 10_000 });
    expect(clampAudio({ fadeInMs: -5, fadeOutMs: 50 }, 20)).toEqual({ fadeOutMs: 20 });
    for (const a of [{ gainDb: 7.77, fadeInMs: 123456, fadeOutMs: 5 }, { muted: true, fadeOutMs: 1e9 }])
      expect(validAudio(clampAudio(a, 3000), 3000)).toBe(true);
  });
  it('withAudio sets clamped audio and removes it when it is all defaults, without touching the input', () => {
    const c = Object.freeze(clip({ gainDb: 3 }));
    expect(withAudio(c, { gainDb: 0 })).toEqual(clip());
    expect(withAudio(c, null)).toEqual(clip());
    expect('audio' in withAudio(c, {})).toBe(false);
    expect(withAudio(c, { muted: true, fadeInMs: 5000 })).toEqual(clip({ muted: true, fadeInMs: 3000 }));
    expect(c.audio).toEqual({ gainDb: 3 });
  });
});

describe('fade ownership on pieces', () => {
  const full = clip({ gainDb: -3, muted: true, fadeInMs: 500, fadeOutMs: 400 });
  it('head keeps the fade-in, tail keeps the fade-out, gain and mute go to both', () => {
    expect(clipPiece(full, 'c1', 1000, 2000, true, false).audio).toEqual({ gainDb: -3, muted: true, fadeInMs: 500 });
    expect(clipPiece(full, 't', 2000, 4000, false, true)).toEqual({ id: 't', assetId: 'a1', inMs: 2000, outMs: 4000, audio: { gainDb: -3, muted: true, fadeOutMs: 400 } });
  });
  it('clamps surviving fades to the new length and drops audio that becomes all defaults', () => {
    expect(clipPiece(full, 'c1', 1000, 1300, true, false).audio).toEqual({ gainDb: -3, muted: true, fadeInMs: 300 });
    expect(clipPiece(full, 'c1', 1000, 1700).audio).toEqual({ gainDb: -3, muted: true, fadeInMs: 500, fadeOutMs: 200 });
    expect('audio' in clipPiece(clip({ fadeInMs: 500 }), 't', 2000, 4000, false, true)).toBe(false);
    expect('audio' in clipPiece(clip(), 't', 2000, 4000)).toBe(false);
  });
  it('keeps framing and other clip properties', () => {
    const c = { ...full, framing: { zoom: 2, x: 0, y: 1 } };
    expect(clipPiece(c, 't', 2000, 4000, false, true).framing).toEqual({ zoom: 2, x: 0, y: 1 });
  });
});

describe('shared gain maths', () => {
  it('gainLinear is the 20·log10 amplitude law', () => {
    expect(gainLinear(0)).toBe(1);
    expect(gainLinear(20)).toBeCloseTo(10, 12);
    expect(gainLinear(-20)).toBeCloseTo(0.1, 12);
    expect(gainLinear(6)).toBeCloseTo(1.9953, 4);
    expect(gainLinear(-60)).toBeCloseTo(0.001, 12);
    expect(gainLinear(NaN)).toBe(1);
  });
  it('fadeGainAt ramps linearly from the clip edges and is 1 in between', () => {
    const c = clip({ fadeInMs: 500, fadeOutMs: 400 });
    expect([1000, 1125, 1250, 1500, 2500, 3600, 3800, 3900, 4000].map((t) => fadeGainAt(c, t))).toEqual([0, 0.25, 0.5, 1, 1, 1, 0.5, 0.25, 0]);
    expect(fadeGainAt(c, 0)).toBe(0);
    expect(fadeGainAt(c, 99_999)).toBe(0);
    expect(fadeGainAt(c, NaN)).toBe(1);
    expect(fadeGainAt(clip(), 1000)).toBe(1);
    let last = -1;
    for (let t = 1000; t <= 1500; t++) {
      const g = fadeGainAt(c, t);
      expect(g).toBeGreaterThan(last);
      last = g;
    }
  });
  it('clipGainAt combines mute, gain and fades', () => {
    expect(clipGainAt(clip(), 2000)).toBe(1);
    expect(clipGainAt(clip({ muted: true, gainDb: 12 }), 2000)).toBe(0);
    expect(clipGainAt(clip({ gainDb: -20 }), 2000)).toBeCloseTo(0.1, 12);
    expect(clipGainAt(clip({ gainDb: -20, fadeInMs: 500 }), 1250)).toBeCloseTo(0.05, 12);
  });
});

describe('FFmpeg audio filters', () => {
  it('is empty for an untouched clip and volume=0 for a muted one', () => {
    expect(audioFilters(clip(), 3000)).toEqual([]);
    expect(audioFilters(clip({ gainDb: 0, fadeInMs: 0 }), 3000)).toEqual([]);
    expect(audioFilters(clip({ gainDb: 99 }), 3000)).toEqual([]);
    expect(audioFilters(clip({ muted: true, gainDb: 6, fadeInMs: 100 }), 3000)).toEqual(['volume=0']);
  });
  it('emits gain in dB and fades at exact 48 kHz sample positions', () => {
    expect(audioFilters(clip({ gainDb: -6.5 }), 3000)).toEqual(['volume=-6.5dB']);
    expect(audioFilters(clip({ gainDb: 3, fadeInMs: 500, fadeOutMs: 400 }), 3000)).toEqual([
      'volume=3dB', 'afade=t=in:ss=0:ns=24000:curve=tri', 'afade=t=out:ss=124800:ns=19200:curve=tri',
    ]);
    expect(audioFilters(clip({ fadeOutMs: 1 }), 3000)).toEqual(['afade=t=out:ss=143952:ns=48:curve=tri']);
  });
  it('clamps fades to the rendered duration so the two ramps never overlap', () => {
    expect(audioFilters(clip({ fadeInMs: 500, fadeOutMs: 400 }), 600)).toEqual(['afade=t=in:ss=0:ns=24000:curve=tri', 'afade=t=out:ss=24000:ns=4800:curve=tri']);
    expect(audioFilters(clip({ fadeInMs: 500, fadeOutMs: 400 }), 300)).toEqual(['afade=t=in:ss=0:ns=14400:curve=tri']);
    expect(audioFilters(clip({ fadeInMs: 500 }), NaN)).toEqual([]);
  });
  it('preview ramp equals the afade tri curve at every millisecond', () => {
    const c = clip({ fadeInMs: 500, fadeOutMs: 400 });
    const [fin, fout] = audioFilters(c, 3000);
    const ns = (s: string) => Number(/ns=(\d+)/.exec(s)![1]), ss = (s: string) => Number(/ss=(\d+)/.exec(s)![1]);
    for (let t = 0; t <= 3000; t += 7) {
      const sample = t * 48;
      const ffmpeg = Math.min(1, sample / ns(fin!)) * Math.min(1, Math.max(0, (ss(fout!) + ns(fout!) - sample) / ns(fout!)));
      expect(fadeGainAt(c, 1000 + t)).toBeCloseTo(ffmpeg, 12);
    }
  });
});
