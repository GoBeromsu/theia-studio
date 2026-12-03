import { describe, expect, it } from 'vitest';
import {
  MAX_MUSIC, durationOf, sequenceMusic, validateEditorProjectShape, withMusic,
  type EditorAsset, type EditorMusicClip, type EditorProject,
} from '../editor.ts';
import {
  CLEAN_CHAINS, DUCK_DB, activeAudio, audioFilters, clampAudio, clampFades, cleanFilters, clipPiece, gainLinear, musicFilters, musicGainAt, validAudio,
} from '../editor-audio.ts';
import { COMMANDS, applyCommands, type CommandContext, type CommandResult } from '../editor-commands.ts';
import { duplicateClip, moveClip, removeClip, splitAt, trimClip } from '../editor-edit.ts';
import { cutRange } from '../editor-range.ts';

const freeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
// a: seq [0,10000)  b: seq [10000,20000)
const base = (music?: EditorMusicClip[]): EditorProject => ({
  version: 1, title: 'film', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId: 'va', inMs: 0, outMs: 10_000 }, { id: 'b', assetId: 'vb', inMs: 5000, outMs: 15_000 }],
  captions: [{ id: 'cap1', clipId: 'a', startMs: 1000, endMs: 2000, text: 'hi' }],
  ...(music ? { music } : {}),
});
const M1: EditorMusicClip = { id: 'mu1', assetId: 'song', startMs: 2000, inMs: 1000, outMs: 9000, gainDb: -18, fadeInMs: 1000, fadeOutMs: 2000, duck: true }; // seq 2000..10000
const M2: EditorMusicClip = { id: 'mu2', assetId: 'va', startMs: 15_000, inMs: 0, outMs: 10_000 }; // seq 15000..25000 (5 s past the end)
const ctx: CommandContext = freeze({ assets: { va: { durationMs: 20_000 }, vb: { durationMs: 20_000 }, song: { durationMs: 30_000 } } });
const P = freeze(base([M1, M2]));
const run = (commands: unknown[], project: EditorProject = P) => applyCommands(project, freeze(commands), ctx);
function ok(r: CommandResult) {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  expect(validateEditorProjectShape(r.project)).toBe(true);
  return r;
}
const err = (r: CommandResult) => {
  if (r.ok) throw new Error('expected an error');
  return r.error;
};

describe('music in the project shape', () => {
  it('is optional: a version-1 project without it stays valid and byte-identical through an empty batch', () => {
    const old = freeze(base());
    expect(validateEditorProjectShape(old)).toBe(true);
    expect(JSON.stringify(ok(applyCommands(old, [], ctx)).project)).toBe(JSON.stringify(old));
    expect(JSON.stringify(ok(applyCommands(P, [], ctx)).project)).toBe(JSON.stringify(P));
    expect(Object.keys(ok(run([{ op: 'split_clip', at_ms: 500 }], old)).project)).not.toContain('music');
  });
  it('accepts valid music and an empty list', () => {
    expect(validateEditorProjectShape(P)).toBe(true);
    expect(validateEditorProjectShape(base([]))).toBe(true);
    expect(validateEditorProjectShape(base([{ ...M1, startMs: 86_400_000 }]))).toBe(true);
    expect(validateEditorProjectShape(base([M1, { ...M2, startMs: 10_000 }]))).toBe(true); // touching is not overlapping
  });
  const bad: [string, unknown][] = [
    ['not an array', {}],
    ['more than 32', Array.from({ length: MAX_MUSIC + 1 }, (_, i) => ({ id: `m${i}`, assetId: 'song', startMs: i * 100, inMs: 0, outMs: 100 }))],
    ['duplicate music id', [M1, { ...M2, id: 'mu1' }]],
    ['id shared with a clip', [{ ...M1, id: 'a' }]],
    ['bad id', [{ ...M1, id: 'no spaces' }]],
    ['bad asset id', [{ ...M1, assetId: '' }]],
    ['start past 24 h', [{ ...M1, startMs: 86_400_001 }]],
    ['negative start', [{ ...M1, startMs: -1 }]],
    ['fractional start', [{ ...M1, startMs: 0.5 }]],
    ['empty source range', [{ ...M1, inMs: 9000 }]],
    ['inverted source range', [{ ...M1, inMs: 9001 }]],
    ['gain off the 0.5 dB grid', [{ ...M1, gainDb: -18.2 }]],
    ['gain too high', [{ ...M1, gainDb: 12.5 }]],
    ['fade longer than 10 s', [{ ...M1, inMs: 0, outMs: 30_000, fadeInMs: 10_001, fadeOutMs: 0 }]],
    ['fades longer than the music', [{ ...M1, fadeInMs: 4000, fadeOutMs: 4001 }]],
    ['fade longer than a short piece', [{ id: 'x', assetId: 'song', startMs: 0, inMs: 0, outMs: 500, fadeInMs: 501 }]],
    ['duck not boolean', [{ ...M1, duck: 1 }]],
    ['unknown key', [{ ...M1, muted: true }]],
    ['overlap', [M1, { ...M2, startMs: 9999 }]],
    ['overlap past the sequence end', [M2, { ...M1, startMs: 24_999 }]],
    ['contained', [{ ...M2, startMs: 0, outMs: 20_000 }, M1]],
    ['null item', [null]],
  ];
  it.each(bad)('rejects %s', (_name, music) => {
    expect(validateEditorProjectShape({ ...base(), music })).toBe(false);
  });
  it('asset typing: kind and folder are optional on EditorAsset', () => {
    const video: EditorAsset = { id: 'v', name: 'v.mp4', width: 1920, height: 1080, durationMs: 1000, hasAudio: true, mediaUrl: '/m', posterUrl: '/p' };
    const audio: EditorAsset = { id: 's', name: 's.mp3', width: 0, height: 0, durationMs: 1000, hasAudio: true, mediaUrl: '/m', posterUrl: '', frames: [], kind: 'audio', folder: 'music/bgm' };
    expect(video.kind ?? 'video').toBe('video');
    expect([audio.kind, audio.folder]).toEqual(['audio', 'music/bgm']);
  });
});

describe('sequenceMusic and the shared maths', () => {
  it('clamps to the sequence end, drops what starts after it and sorts by start', () => {
    const late = { id: 'late', assetId: 'song', startMs: 20_000, inMs: 0, outMs: 500 };
    const seq = sequenceMusic({ ...P, music: [M2, late, M1] });
    expect(seq).toEqual([
      { ...M1, seqStartMs: 2000, seqEndMs: 10_000 },
      { id: 'mu2', assetId: 'va', startMs: 15_000, inMs: 0, outMs: 5000, seqStartMs: 15_000, seqEndMs: 20_000 },
    ]);
    expect(sequenceMusic(base())).toEqual([]);
    expect(sequenceMusic({ clips: [], music: [M1] })).toEqual([]);
  });
  it('fades of a clamped piece are clamped to what is heard: fade-in first, fade-out to what is left', () => {
    const m = { id: 'm', assetId: 'song', startMs: 19_000, inMs: 0, outMs: 8000, fadeInMs: 800, fadeOutMs: 3000 };
    expect(sequenceMusic({ ...P, music: [m] })[0]).toMatchObject({ outMs: 1000, fadeInMs: 800, fadeOutMs: 200, seqEndMs: 20_000 });
    expect(clampFades(800, 3000, 1000)).toEqual({ fadeInMs: 800, fadeOutMs: 200 });
    expect(clampFades(undefined, 0, 1000)).toEqual({});
    expect(clampFades(20_000, 20_000, 30_000)).toEqual({ fadeInMs: 10_000, fadeOutMs: 10_000 });
    expect(clampFades(Number.NaN, 1500.4, 1000)).toEqual({ fadeOutMs: 1000 });
  });
  it('musicGainAt = gain x linear fades from the music clip own edges; DUCK_DB is 12', () => {
    expect(DUCK_DB).toBe(12);
    const g = gainLinear(-18);
    expect(musicGainAt(M1, 1000)).toBe(0);
    expect(musicGainAt(M1, 1500)).toBeCloseTo(g * 0.5, 12);
    expect(musicGainAt(M1, 2000)).toBeCloseTo(g, 12);
    expect(musicGainAt(M1, 5000)).toBeCloseTo(g, 12);
    expect(musicGainAt(M1, 8000)).toBeCloseTo(g * 0.5, 12);
    expect(musicGainAt(M1, 9000)).toBe(0);
    expect(musicGainAt(M2, 3000)).toBe(1);
    expect(gainLinear(-DUCK_DB)).toBeCloseTo(0.251189, 6);
  });
  it('musicFilters gives volume then afade at exact 48 kHz sample positions', () => {
    expect(musicFilters(M1)).toEqual(['volume=-18dB', 'afade=t=in:ss=0:ns=48000:curve=tri', 'afade=t=out:ss=288000:ns=96000:curve=tri']);
    expect(musicFilters(M2)).toEqual([]);
    expect(musicFilters({ inMs: 0, outMs: 4000, fadeOutMs: 500 }, 4000)).toEqual(['afade=t=out:ss=168000:ns=24000:curve=tri']);
    const clamped = sequenceMusic({ ...P, music: [{ ...M1, startMs: 15_000 }] })[0]!; // 5 s heard
    expect(musicFilters(clamped)).toEqual(['volume=-18dB', 'afade=t=in:ss=0:ns=48000:curve=tri', 'afade=t=out:ss=144000:ns=96000:curve=tri']);
  });
  it('withMusic omits the key when the list is empty and keeps the key position otherwise', () => {
    expect(Object.keys(withMusic(P, []))).not.toContain('music');
    expect(Object.keys(withMusic(P, [M1]))).toEqual(Object.keys(P));
    expect(withMusic(base(), [M1]).music).toEqual([M1]);
  });
});

describe('voice clean-up on clip audio', () => {
  it('is a valid optional audio key that survives clamping, pieces and defaults-dropping', () => {
    expect(validAudio({ clean: 'light' })).toBe(true);
    expect(validAudio({ clean: 'strong', gainDb: 3 }, 1000)).toBe(true);
    expect(validAudio({ clean: 'off' })).toBe(false);
    expect(validAudio({ clean: true })).toBe(false);
    expect(clampAudio({ clean: 'strong', gainDb: 0 }, 1000)).toEqual({ clean: 'strong' });
    expect(clampAudio({ clean: 'max' as never, muted: true }, 1000)).toEqual({ muted: true });
    expect(activeAudio({ audio: { clean: 'light' } })).toEqual({ clean: 'light' });
    const clip = { id: 'a', assetId: 'v', inMs: 0, outMs: 4000, audio: { clean: 'light' as const, fadeInMs: 500, fadeOutMs: 500 } };
    expect(clipPiece(clip, 'a2', 2000, 4000, false, true).audio).toEqual({ fadeOutMs: 500, clean: 'light' });
    expect(validateEditorProjectShape({ ...base(), clips: [{ ...base().clips[0]!, audio: { clean: 'strong' } }] })).toBe(true);
    expect(validateEditorProjectShape({ ...base(), clips: [{ ...base().clips[0]!, audio: { clean: 'heavy' } }] })).toBe(false);
  });
  it('cleanFilters returns the chain for export and leaves audioFilters to gain and fades', () => {
    expect(cleanFilters({ audio: { clean: 'light' } })).toEqual(['highpass=f=80', 'deesser=i=0.4', 'afftdn=nf=-25:tn=1', 'acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=2']);
    expect(cleanFilters({ audio: { clean: 'strong' } })).toEqual([...CLEAN_CHAINS.light, 'deesser=i=0.6', 'acompressor=threshold=-24dB:ratio=4:attack=5:release=120:makeup=3', 'alimiter=limit=0.891251:level=disabled:latency=1']);
    expect(cleanFilters({ audio: { clean: 'strong', muted: true } })).toEqual([]);
    expect(cleanFilters({ audio: { gainDb: 3 } })).toEqual([]);
    expect(cleanFilters({})).toEqual([]);
    expect(audioFilters({ audio: { clean: 'light' } }, 1000)).toEqual([]);
    expect(audioFilters({ audio: { clean: 'light', gainDb: -3 } }, 1000)).toEqual(['volume=-3dB']);
  });
});

describe('music commands', () => {
  it('registry: three audio-domain ops with Korean titles', () => {
    expect([COMMANDS.add_music, COMMANDS.set_music, COMMANDS.delete_music].map((c) => [c.domain, c.title, c.destructive])).toEqual([
      ['audio', '음악 추가', false], ['audio', '음악 조정', false], ['audio', '음악 삭제', true],
    ]);
  });
  it('add_music takes audio or video assets, defaults to the whole asset and omits defaults', () => {
    const p = base();
    const r = ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 0 }], p));
    expect(r.project.music).toEqual([{ id: 'music_n0', assetId: 'song', startMs: 0, inMs: 0, outMs: 30_000 }]);
    expect(r.created).toEqual([{ index: 0, ids: ['music_n0'] }]);
    expect(r.summary).toEqual(['0초에 음악 추가 (30초)']);
    expect(sequenceMusic(r.project)[0]).toMatchObject({ seqEndMs: 20_000, outMs: 20_000 });
    const video = ok(run([{ op: 'add_music', asset_id: 'vb', start_ms: 10_000, in_ms: 500, out_ms: 2500, gain_db: -18, duck: true }], P));
    expect(video.project.music![2]).toEqual({ id: 'music_n0', assetId: 'vb', startMs: 10_000, inMs: 500, outMs: 2500, gainDb: -18, duck: true });
    expect(ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 0, out_ms: 100, gain_db: 0, duck: false }], p)).project.music![0]).toEqual({ id: 'music_n0', assetId: 'song', startMs: 0, inMs: 0, outMs: 100 });
    expect(Object.keys(r.project).at(-1)).toBe('music');
  });
  it('new music ids avoid clip ids and earlier music ids', () => {
    const p = { ...base(), clips: [{ id: 'music_n0', assetId: 'va', inMs: 0, outMs: 10_000 }], captions: [] };
    const r = ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 0, out_ms: 100 }, { op: 'add_music', asset_id: 'song', start_ms: 200, out_ms: 100 }], p));
    expect(r.project.music!.map((m) => m.id)).toEqual(['music_n0_2', 'music_n1']);
    expect(ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 400, out_ms: 100 }], r.project)).project.music!.at(-1)!.id).toBe('music_n0_3');
    // a split tail id never lands on a music id
    const taken = { ...base(), music: [{ id: 'a_c4000', assetId: 'song', startMs: 0, inMs: 0, outMs: 100 }] };
    expect(ok(run([{ op: 'split_clip', at_ms: 4000 }], taken)).project.clips.map((c) => c.id)).toEqual(['a', 'a_c4000_2', 'b']);
    expect(cutRange(taken, 3000, 4000).clips.map((c) => c.id)).toEqual(['a', 'a_c4000_2', 'b']);
  });
  it('set_music patches one piece and keeps everything left out', () => {
    const moved = ok(run([{ op: 'set_music', music_id: 'mu1', start_ms: 0 }]));
    expect(moved.project.music![0]).toEqual({ ...M1, startMs: 0 });
    expect(moved.summary).toEqual(['음악: 0초로 이동']);
    const levels = ok(run([{ op: 'set_music', music_id: 'mu1', gain_db: 0, fade_in_ms: 0, fade_out_ms: 250, duck: false }])).project.music![0];
    expect(levels).toEqual({ id: 'mu1', assetId: 'song', startMs: 2000, inMs: 1000, outMs: 9000, fadeOutMs: 250 });
    expect(JSON.stringify(ok(run([{ op: 'set_music', music_id: 'mu1', gain_db: -18 }])).project)).toBe(JSON.stringify(P));
    expect(ok(run([{ op: 'set_music', music_id: 'mu2', in_ms: 2000, out_ms: 20_000 }])).summary).toEqual(['음악: 길이 18초']);
  });
  it('set_music trims: inherited fades are clamped to the new length, named fades must fit', () => {
    const short = ok(run([{ op: 'set_music', music_id: 'mu1', out_ms: 2500 }])).project.music![0]!;
    expect(short).toMatchObject({ inMs: 1000, outMs: 2500, fadeInMs: 1000, fadeOutMs: 500 });
    const named = ok(run([{ op: 'set_music', music_id: 'mu1', out_ms: 2500, fade_out_ms: 1200 }])).project.music![0]!;
    expect(named).toMatchObject({ fadeInMs: 300, fadeOutMs: 1200 });
    const whole = ok(run([{ op: 'set_music', music_id: 'mu1', out_ms: 2500, fade_in_ms: 1500 }])).project.music![0]!;
    expect(whole).toMatchObject({ fadeInMs: 1500 });
    expect(whole).not.toHaveProperty('fadeOutMs');
    expect(err(run([{ op: 'set_music', music_id: 'mu1', out_ms: 2500, fade_in_ms: 1000, fade_out_ms: 501 }]))).toMatchObject({
      code: 'invalid_fades', path: 'fade_out_ms', hint: 'fade-in (1000) plus fade-out (501) must fit the music length 1500 ms; shorten one of them',
    });
  });
  it('the lane holds one piece at a time; hints say where the free space is', () => {
    expect(err(run([{ op: 'add_music', asset_id: 'song', start_ms: 9000 }]))).toMatchObject({
      code: 'overlap', path: 'start_ms',
      hint: 'the music would cover 9000..39000 on A2 and overlap music mu1 at 2000..10000; end before 2000 (shorten it with out_ms), start at or after 10000, use lane 3, or change that one first',
    });
    expect(ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 10_000, out_ms: 5000 }])).project.music).toHaveLength(3);
    expect(err(run([{ op: 'add_music', asset_id: 'song', start_ms: 10_000, out_ms: 5001 }])).code).toBe('overlap');
    expect(err(run([{ op: 'set_music', music_id: 'mu2', start_ms: 9999 }])).code).toBe('overlap');
    expect(ok(run([{ op: 'set_music', music_id: 'mu1', start_ms: 2500, out_ms: 8000 }])).project.music![0]).toMatchObject({ startMs: 2500, outMs: 8000 });
    expect(err(run([{ op: 'add_music', asset_id: 'nope', start_ms: 0 }])).hint).toBe('asset_id must be one of: va, vb, song');
    expect(err(run([{ op: 'set_music', music_id: 'x', duck: true }])).hint).toBe('music_id must be one of: mu1, mu2');
    expect(err(run([{ op: 'add_music', asset_id: 'song', start_ms: 20_000 }])).hint).toBe('start_ms must be between 0 and 19999 (the timeline is 20000 ms long)');
  });
  it('delete_music removes pieces and omits the key when none are left', () => {
    expect(ok(run([{ op: 'delete_music', music_ids: ['mu2'] }])).project.music).toEqual([M1]);
    const none = ok(run([{ op: 'delete_music', music_ids: ['mu2', 'mu1'] }]));
    expect(Object.keys(none.project)).not.toContain('music');
    expect(none.summary).toEqual(['음악 2개 삭제']);
  });
  it('music commands are limited to the audio allow-list like any other op', () => {
    expect(err(applyCommands(P, [{ op: 'delete_music', music_ids: ['mu1'] }], { ...ctx, allow: ['split_clip'] })).code).toBe('op_not_allowed');
    expect(ok(applyCommands(P, [{ op: 'delete_music', music_ids: ['mu1'] }], { ...ctx, allow: ['delete_music'] })).project.music).toEqual([M2]);
  });
});

describe('video edits never touch music', () => {
  const same = (p: EditorProject) => {
    expect(validateEditorProjectShape(p)).toBe(true);
    expect(p.music).toEqual(P.music);
  };
  it('pure edit functions', () => {
    const id = (_k: string, b: string, at: number) => `${b}_x${at}`;
    same(splitAt(P, 4000, id));
    same(trimClip(P, 'a', 2000, 6000, 20_000));
    same(removeClip(P, 'a'));
    same(moveClip(P, 'b', 0));
    same(duplicateClip(P, 'a', id));
    same(cutRange(P, 3000, 12_000));
    same(cutRange(P, 0, 19_000));
  });
  it('cut commands, including ones that leave music past the end', () => {
    const r = ok(run([
      { op: 'split_clip', at_ms: 4000 }, { op: 'ripple_delete', start_ms: 1000, end_ms: 9000 }, { op: 'ripple_trim', edge: 'end', at_ms: 5000 },
      { op: 'trim_clip', clip_id: 'a', in_ms: 0, out_ms: 500 }, { op: 'duplicate_clip', clip_id: 'a' }, { op: 'move_clip', clip_id: 'a', to_index: 1 },
      { op: 'delete_clips', clip_ids: ['a_d4'] }, { op: 'add_clip', asset_id: 'va', in_ms: 0, out_ms: 300 },
    ]));
    same(r.project);
    expect(durationOf(r.project)).toBeLessThan(M1.startMs + 3000);
    expect(sequenceMusic(r.project).map((m) => [m.id, m.seqStartMs, m.seqEndMs])).toEqual([['mu1', 2000, durationOf(r.project)]]);
  });
  it('property: random cut batches leave music byte-identical and the project valid', () => {
    let seed = 20261203;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    let applied = 0;
    for (let round = 0; round < 300; round++) {
      let p: EditorProject = P;
      for (let step = 0; step < 6; step++) {
        const total = durationOf(p);
        const a = rnd(total), b = rnd(total + 1);
        const clip = p.clips[rnd(p.clips.length)]!;
        const command = [
          { op: 'split_clip', at_ms: a },
          { op: 'ripple_delete', start_ms: Math.min(a, b), end_ms: Math.max(a, b) },
          { op: 'ripple_trim', edge: rnd(2) ? 'start' : 'end', at_ms: a },
          { op: 'delete_clips', clip_ids: [clip.id] },
          { op: 'move_clip', clip_id: clip.id, to_index: rnd(p.clips.length) },
          { op: 'duplicate_clip', clip_id: clip.id },
          { op: 'trim_clip', clip_id: clip.id, in_ms: clip.inMs + rnd(50), out_ms: clip.outMs - rnd(50) },
        ][rnd(7)]!;
        const r = applyCommands(p, [command], ctx);
        if (!r.ok || !r.project.clips.length) continue;
        applied++;
        p = r.project;
        expect(JSON.stringify(p.music)).toBe(JSON.stringify(P.music));
        expect(validateEditorProjectShape(p)).toBe(true);
        const end = durationOf(p);
        for (const m of sequenceMusic(p)) {
          expect(m.seqEndMs).toBeLessThanOrEqual(end);
          expect(m.seqEndMs - m.seqStartMs).toBe(m.outMs - m.inMs);
          expect((m.fadeInMs ?? 0) + (m.fadeOutMs ?? 0)).toBeLessThanOrEqual(m.outMs - m.inMs);
        }
      }
    }
    expect(applied).toBeGreaterThan(600);
  });
});
