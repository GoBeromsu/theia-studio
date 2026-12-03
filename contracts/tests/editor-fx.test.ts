import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorProject } from '../editor.ts';
import {
  AUDIO_FX_PRESETS, CLEAN_CHAINS, CLEAN_FX, COMP_DEFAULT, activeAudio, activeFx, activeMaster, audioFilters, clampAudio, clampFx, cleanFilters, clipPiece, denoiseParams,
  fxFilters, fxNodes, masterFilters, validAudio, validFx, validMaster, withAudio, withMaster, type EditorAudioFx,
} from '../editor-audio.ts';
import { applyCommands } from '../editor-commands.ts';
import { splitAt } from '../editor-edit.ts';
import { cutRange } from '../editor-range.ts';
import { ctx, freeze, pro, rng } from './editor-pro-fixture.ts';

const comp = { thresholdDb: -20, ratio: 3, attackMs: 5, releaseMs: 100, makeupDb: 3 };
const full: EditorAudioFx = { hpfHz: 120, lowShelfDb: -2, presenceDb: 3, airDb: 1.5, deEss: 0.3, denoise: 0.6, gateDb: -50, comp };

describe('audio fx validation', () => {
  it('accepts every control at its bounds and an empty object', () => {
    for (const fx of [{}, full, { hpfHz: 20 }, { hpfHz: 300 }, { lowShelfDb: -12, presenceDb: 12, airDb: 0 }, { deEss: 0, denoise: 1 }, { gateDb: -80 }, { gateDb: -20 },
      { comp: { thresholdDb: -60, ratio: 1, attackMs: 0.1, releaseMs: 10, makeupDb: 0 } }, { comp: { thresholdDb: 0, ratio: 20, attackMs: 200, releaseMs: 2000, makeupDb: 24 } }]) {
      expect(validFx(fx), JSON.stringify(fx)).toBe(true);
      expect(validAudio({ fx })).toBe(true);
    }
  });
  it('rejects out-of-range, non-finite, unknown-key, partial-compressor and non-plain values', () => {
    const bad: unknown[] = [null, 1, [], 'x', { hpfHz: 19 }, { hpfHz: 301 }, { hpfHz: 0 }, { lowShelfDb: 12.1 }, { presenceDb: -13 }, { airDb: NaN }, { deEss: 1.01 }, { denoise: -0.1 },
      { gateDb: -19 }, { gateDb: -81 }, { hpfHz: '80' }, { gain: 1 }, { comp: {} }, { comp: { ...comp, ratio: 0.5 } }, { comp: { ...comp, ratio: 21 } }, { comp: { ...comp, attackMs: 0 } },
      { comp: { ...comp, releaseMs: 2001 } }, { comp: { ...comp, makeupDb: 25 } }, { comp: { ...comp, thresholdDb: 1 } }, { comp: { thresholdDb: -20, ratio: 3 } }, { comp: { ...comp, knee: 6 } },
      Object.assign(Object.create({ hpfHz: 80 }), {})];
    for (const fx of bad) {
      expect(validFx(fx), String(JSON.stringify(fx))).toBe(false);
      expect(validAudio({ fx })).toBe(false);
      expect(activeFx(fx)).toBeNull();
      expect(fxNodes(fx)).toEqual({ nodes: [], exportOnly: [] });
    }
    const p: EditorProject = { ...pro(), clips: [{ id: 'a', assetId: 'aa', inMs: 0, outMs: 5000, audio: { fx: { hpfHz: 10 } } }], captions: [], translations: undefined };
    expect(validateEditorProjectShape(p)).toBe(false);
  });
  it('writers drop zero controls, keep a fixed key order and omit empty fx', () => {
    expect(activeFx({ comp, airDb: 0, deEss: 0, denoise: 0, presenceDb: 2, hpfHz: 80 })).toEqual({ hpfHz: 80, presenceDb: 2, comp });
    expect(Object.keys(activeFx({ comp, gateDb: -40, presenceDb: 2, hpfHz: 80 })!)).toEqual(['hpfHz', 'presenceDb', 'gateDb', 'comp']);
    expect(activeFx({ lowShelfDb: 0 })).toBeNull();
    expect(activeAudio({ audio: { fx: { lowShelfDb: 0 } } })).toBeNull();
    expect(clampAudio({ gainDb: 0, fx: { presenceDb: 0 } }, 1000)).toEqual({});
    expect(clampAudio({ gainDb: -3, fx: { presenceDb: 2 } }, 1000)).toEqual({ gainDb: -3, fx: { presenceDb: 2 } });
    expect(clampAudio({ fx: { hpfHz: 5 } } as never, 1000)).toEqual({});
    expect(withAudio({ id: 'c', assetId: 'a', inMs: 0, outMs: 1000 }, { fx: {} })).toEqual({ id: 'c', assetId: 'a', inMs: 0, outMs: 1000 });
    expect(clampFx({ hpfHz: 5, presenceDb: 40, deEss: 2, comp: { ratio: 50 } })).toEqual({ hpfHz: 20, presenceDb: 12, deEss: 1, comp: { ...COMP_DEFAULT, ratio: 20 } });
    expect(clampFx(null)).toEqual({});
  });
});

describe('fxFilters: one fixed FFmpeg chain', () => {
  it('emits gate, hpf, denoise, de-ess, EQ, comp in that order with the documented numbers', () => {
    expect(fxFilters({ audio: { fx: full } })).toEqual([
      'agate=threshold=0.003162:range=0.063096:ratio=4:attack=5:release=150:knee=2.818383',
      'highpass=f=120:t=q:w=0.707:p=2',
      'afftdn=nr=16.8:nf=-35:tn=1',
      'deesser=i=0.3:m=0.5:f=0.5:s=o',
      'lowshelf=f=120:t=s:w=1:g=-2',
      'equalizer=f=3500:t=q:w=1:g=3',
      'highshelf=f=10000:t=s:w=1:g=1.5',
      'acompressor=threshold=0.1:ratio=3:attack=5:release=100:makeup=1.412538:knee=1.995262:detection=rms',
    ]);
  });
  it('maps denoise 0..1 onto 6..24 dB reduction and a -50..-25 dB noise floor', () => {
    expect(denoiseParams(0)).toEqual({ nr: 6, nf: -50 });
    expect(denoiseParams(0.5)).toEqual({ nr: 15, nf: -37.5 });
    expect(denoiseParams(1)).toEqual({ nr: 24, nf: -25 });
  });
  it('adds nothing for an untouched, zeroed or muted clip, and never changes audioFilters', () => {
    expect(fxFilters({})).toEqual([]);
    expect(fxFilters({ audio: { gainDb: -3 } })).toEqual([]);
    expect(fxFilters({ audio: { fx: { presenceDb: 0, deEss: 0, denoise: 0 } } })).toEqual([]);
    expect(fxFilters({ audio: { muted: true, fx: full } })).toEqual([]);
    expect(audioFilters({ audio: { gainDb: -3, fx: full } }, 1000)).toEqual(audioFilters({ audio: { gainDb: -3 } }, 1000));
    expect(audioFilters({ audio: { fx: full } }, 1000)).toEqual([]);
  });
  it('only emits the stages that are set', () => {
    expect(fxFilters({ audio: { fx: { hpfHz: 80 } } })).toEqual(['highpass=f=80:t=q:w=0.707:p=2']);
    expect(fxFilters({ audio: { fx: { gateDb: -80, airDb: -12 } } })).toEqual(['agate=threshold=0.0001:range=0.063096:ratio=4:attack=5:release=150:knee=2.818383', 'highshelf=f=10000:t=s:w=1:g=-12']);
  });
  it('the legacy clean chains are untouched and can run before fx', () => {
    expect(CLEAN_CHAINS.light).toEqual(['highpass=f=80', 'deesser=i=0.4', 'afftdn=nf=-25:tn=1', 'acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2']);
    expect(cleanFilters({ audio: { clean: 'light', fx: { hpfHz: 80 } } })).toEqual([...CLEAN_CHAINS.light]);
    expect(validAudio({ clean: 'strong', fx: full })).toBe(true);
    for (const fx of Object.values(CLEAN_FX)) expect(validFx(fx)).toBe(true);
  });
});

describe('fxNodes: the Web Audio preview of the same chain', () => {
  it('describes biquads, compressor and make-up gain; gate and denoise are export-only', () => {
    expect(fxNodes(full)).toEqual({
      nodes: [
        { type: 'biquad', id: 'hpf', filter: 'highpass', frequency: 120, q: 0.707, gainDb: 0 },
        { type: 'biquad', id: 'deEss', filter: 'peaking', frequency: 6500, q: 2, gainDb: -2.4 },
        { type: 'biquad', id: 'lowShelf', filter: 'lowshelf', frequency: 120, q: 1, gainDb: -2 },
        { type: 'biquad', id: 'presence', filter: 'peaking', frequency: 3500, q: 1, gainDb: 3 },
        { type: 'biquad', id: 'air', filter: 'highshelf', frequency: 10000, q: 1, gainDb: 1.5 },
        { type: 'compressor', id: 'comp', thresholdDb: -20, ratio: 3, kneeDb: 6, attackS: 0.005, releaseS: 0.1 },
        { type: 'gain', id: 'makeup', gainDb: 3 },
      ],
      exportOnly: ['gate', 'denoise'],
    });
    expect(fxNodes({ comp: { ...comp, releaseMs: 2000, makeupDb: 0 } }).nodes).toEqual([{ type: 'compressor', id: 'comp', thresholdDb: -20, ratio: 3, kneeDb: 6, attackS: 0.005, releaseS: 1 }]);
    expect(fxNodes({})).toEqual({ nodes: [], exportOnly: [] });
  });
});

describe('presets and master', () => {
  it('lists the five presets, each valid, with Korean title and tooltip', () => {
    expect(AUDIO_FX_PRESETS.map((x) => x.id)).toEqual(['voice-outdoor', 'voice-room', 'voice-podcast', 'music-bed', 'raw']);
    for (const x of AUDIO_FX_PRESETS) {
      expect(validFx(x.fx), x.id).toBe(true);
      expect(activeFx(x.fx) ?? {}).toEqual(x.fx);
      expect(/[가-힣]/.test(x.title) && /[가-힣]/.test(x.tip)).toBe(true);
    }
    expect(AUDIO_FX_PRESETS.at(-1)!.fx).toEqual({});
  });
  it('master: validation, defaults dropped, filters with the limiter last', () => {
    for (const m of [{}, { limiterDb: -6 }, { limiterDb: 0 }, { widthPct: 0 }, { widthPct: 200 }, { limiterDb: -1, widthPct: 100 }]) expect(validMaster(m), JSON.stringify(m)).toBe(true);
    for (const m of [null, [], { limiterDb: 0.1 }, { limiterDb: -6.5 }, { widthPct: 201 }, { widthPct: -1 }, { widthPct: 50.5 }, { limiterDb: '0' }, { gain: 1 }]) expect(validMaster(m), JSON.stringify(m)).toBe(false);
    expect(activeMaster({ master: { widthPct: 100 } })).toBeNull();
    expect(masterFilters({})).toEqual([]);
    expect(masterFilters({ master: { widthPct: 100 } })).toEqual([]);
    expect(masterFilters({ master: { limiterDb: -1, widthPct: 150 } })).toEqual(['extrastereo=m=1.5:c=0', 'alimiter=limit=0.891251:attack=5:release=50:level=disabled:latency=1']);
    expect(masterFilters({ master: { limiterDb: 0, widthPct: 0 } })).toEqual(['extrastereo=m=0:c=0', 'alimiter=limit=1:attack=5:release=50:level=disabled:latency=1']);
    const p = pro();
    expect(Object.keys(withMaster(p, { limiterDb: -2 }))).toEqual(Object.keys(p));
    expect('master' in withMaster(p, { widthPct: 100 })).toBe(false);
    expect(validateEditorProjectShape({ ...p, master: { limiterDb: 1 } })).toBe(false);
  });
});

describe('commands: set_audio_fx and set_master', () => {
  const P = freeze(pro());
  const run = (commands: unknown[], project = P) => applyCommands(project, commands, ctx);
  const fxOf = (commands: unknown[], id = 'a') => {
    const r = run(commands);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.project.clips.find((c) => c.id === id)!.audio?.fx;
  };
  it('patches fields, keeps the rest of the audio and the other fx', () => {
    const r = run([{ op: 'set_audio_fx', clip_id: 'a', hpf_hz: 100, air_db: 1 }]);
    expect(r.ok && r.project.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 300, fadeOutMs: 200, fx: { hpfHz: 100, presenceDb: 2, airDb: 1, deEss: 0.4, comp: P.clips[0]!.audio!.fx!.comp } });
    expect(r.ok && r.summary).toEqual(['오디오 효과: 5개 적용']);
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'b', gate_db: -45 }], 'b')).toEqual({ gateDb: -45 });
  });
  it('set_audio keeps fx; zero drops a control; clear and comp:false switch stages off', () => {
    expect(fxOf([{ op: 'set_audio', clip_id: 'a', gain_db: 0, fade_in_ms: 0, fade_out_ms: 0 }])).toEqual(P.clips[0]!.audio!.fx);
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'a', presence_db: 0, de_ess: 0 }])).toEqual({ hpfHz: 80, comp: P.clips[0]!.audio!.fx!.comp });
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'a', clear: ['hpf_hz', 'comp'] }])).toEqual({ presenceDb: 2, deEss: 0.4 });
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'a', comp: false }])).toEqual({ hpfHz: 80, presenceDb: 2, deEss: 0.4 });
    const bare = run([{ op: 'set_audio_fx', clip_id: 'b', clear: ['hpf_hz'] }]);
    expect(bare.ok && Object.keys(bare.project.clips[1]!)).toEqual(['id', 'assetId', 'inMs', 'outMs']);
  });
  it('comp:true starts from the defaults, comp_* fields patch or create the compressor', () => {
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'b', comp: true }], 'b')).toEqual({ comp: COMP_DEFAULT });
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'b', comp_ratio: 6 }], 'b')).toEqual({ comp: { ...COMP_DEFAULT, ratio: 6 } });
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'a', comp_makeup_db: 6 }])!.comp).toEqual({ ...P.clips[0]!.audio!.fx!.comp, makeupDb: 6 });
  });
  it('preset replaces the chain, other fields apply on top, raw clears everything', () => {
    const outdoor = AUDIO_FX_PRESETS[0]!.fx;
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'a', preset: 'voice-outdoor' }])).toEqual(outdoor);
    expect(fxOf([{ op: 'set_audio_fx', clip_id: 'a', preset: 'voice-outdoor', denoise: 0.2, clear: ['gate_db'] }])).toEqual({ ...outdoor, denoise: 0.2, gateDb: undefined });
    const raw = run([{ op: 'set_audio_fx', clip_id: 'a', preset: 'raw' }]);
    expect(raw.ok && raw.project.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 300, fadeOutMs: 200 });
    expect(raw.ok && raw.summary).toEqual(['오디오 효과: 원본 · 모두 끔']);
    expect(AUDIO_FX_PRESETS[0]!.fx).toEqual(outdoor);
  });
  it('rejects bad values with a code, a path and a hint', () => {
    const e = (c: unknown) => {
      const r = run([c]);
      return r.ok ? null : [r.error.code, r.error.path];
    };
    expect(e({ op: 'set_audio_fx', clip_id: 'a' })).toEqual(['empty_patch', '']);
    expect(e({ op: 'set_audio_fx', clip_id: 'zz', hpf_hz: 80 })).toEqual(['unknown_clip', 'clip_id']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', hpf_hz: 10 })).toEqual(['out_of_range', 'hpf_hz']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', gate_db: 0 })).toEqual(['out_of_range', 'gate_db']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', preset: 'loud' })).toEqual(['out_of_range', 'preset']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', comp_ratio: 0 })).toEqual(['out_of_range', 'comp_ratio']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', clear: ['volume'] })).toEqual(['out_of_range', 'clear[0]']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', clear: ['hpf_hz', 'hpf_hz'] })).toEqual(['duplicate_id', 'clear[1]']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', hpf_hz: 80, clear: ['hpf_hz'] })).toEqual(['conflicting_fields', 'clear[0]']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', comp: false, comp_ratio: 2 })).toEqual(['conflicting_fields', 'comp_ratio']);
    expect(e({ op: 'set_audio_fx', clip_id: 'a', comp: true, clear: ['comp'] })).toEqual(['conflicting_fields', 'clear[0]']);
    expect(e({ op: 'set_master', limiter_db: 1 })).toEqual(['out_of_range', 'limiter_db']);
    expect(e({ op: 'set_master', width_pct: 50.5 })).toEqual(['wrong_type', 'width_pct']);
    expect(e({ op: 'set_master', limiter_db: -1, clear: ['limiter_db'] })).toEqual(['conflicting_fields', 'clear[0]']);
  });
  it('set_master patches, clears and omits the key at its defaults', () => {
    const r = run([{ op: 'set_master', limiter_db: -3 }]);
    expect(r.ok && r.project.master).toEqual({ limiterDb: -3, widthPct: 120 });
    const cleared = run([{ op: 'set_master', clear: ['limiter_db'], width_pct: 100 }]);
    expect(cleared.ok && 'master' in cleared.project).toBe(false);
    expect(cleared.ok && cleared.summary).toEqual(['마스터: 스테레오 폭 100% · 리미터 끔']);
    const fresh = run([{ op: 'set_master', width_pct: 0 }], freeze({ ...pro(), master: undefined }) as EditorProject);
    expect(fresh.ok && fresh.project.master).toEqual({ widthPct: 0 });
  });
});

describe('carry rules: fx stays on every piece of a clip', () => {
  it('split, range cut and duplicate keep fx exactly (property)', () => {
    const next = rng(4);
    const P = freeze(pro());
    const fx = P.clips[0]!.audio!.fx;
    for (let i = 0; i < 200; i++) {
      const at = 34 + Math.floor(next() * 2900);
      const split = splitAt(P, at, (_k, base, ms) => `${base}_c${ms}`);
      const a = Math.floor(next() * 2900), b = a + 1 + Math.floor(next() * (2999 - a));
      const cut = cutRange(P, a, b);
      for (const p of [split, cut]) {
        expect(validateEditorProjectShape(p)).toBe(true);
        for (const c of p.clips.filter((c) => c.id === 'a' || c.id.startsWith('a_c'))) expect(c.audio?.fx, `${at} ${a} ${b}`).toEqual(fx);
        expect(p.clips.find((c) => c.id === 'b')!.audio).toBeUndefined();
      }
    }
    const dup = applyCommands(P, [{ op: 'duplicate_clip', clip_id: 'a' }], ctx);
    expect(dup.ok && dup.project.clips[1]!.audio).toEqual(P.clips[0]!.audio);
    expect(clipPiece(P.clips[0]!, 'z', 1000, 1100, false, false).audio).toEqual({ gainDb: -3, fx });
  });
});
