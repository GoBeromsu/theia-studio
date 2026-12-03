import { describe, expect, it } from 'vitest';
import {
  overlayRect, renderedProject, sequenceOverlays, trackState, validateEditorProjectShape, withTrack, OVERLAY_LANES, TRACK_IDS,
  type EditorOverlay, type EditorProject,
} from '../editor.ts';
import { applyCommands, type CommandContext, type CommandResult } from '../editor-commands.ts';

const base = (): EditorProject => ({
  version: 1, title: 'multi', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId: 'aa', inMs: 0, outMs: 6000 }, { id: 'b', assetId: 'bb', inMs: 0, outMs: 4000 }], // 0..10000
  captions: [],
  music: [{ id: 'mu1', assetId: 'song', startMs: 0, inMs: 0, outMs: 5000 }],
  overlays: [{ id: 'ov1', assetId: 'bb', lane: 2, startMs: 1000, inMs: 0, outMs: 2000, x: 0.5, y: 0.5, scale: 1, fit: 'contain' }],
});
const ctx: CommandContext = { assets: { aa: { durationMs: 10_000 }, bb: { durationMs: 8000 }, cc: { durationMs: 3000 }, song: { durationMs: 30_000 } } };
const run = (commands: unknown[], p: EditorProject = base()) => applyCommands(p, commands, ctx);
function ok(r: CommandResult) {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  expect(validateEditorProjectShape(r.project)).toBe(true);
  return r.project;
}
const err = (r: CommandResult) => { if (r.ok) throw new Error('expected an error'); return r.error; };

describe('multi-track model', () => {
  it('has V2..V4 and seven tracks top to bottom', () => {
    expect(OVERLAY_LANES).toEqual([2, 3, 4]);
    expect(TRACK_IDS).toEqual(['V4', 'V3', 'V2', 'V1', 'A1', 'A2', 'A3']);
  });
  it('validates lanes, fit, music tracks and the tracks map', () => {
    const p = base();
    expect(validateEditorProjectShape(p)).toBe(true);
    expect(validateEditorProjectShape({ ...p, overlays: [{ ...p.overlays![0]!, lane: 4 }] })).toBe(true);
    expect(validateEditorProjectShape({ ...p, overlays: [{ ...p.overlays![0]!, fit: 'cover' }] })).toBe(true);
    expect(validateEditorProjectShape({ ...p, overlays: [{ ...p.overlays![0]!, fit: 'fill' as never }] })).toBe(false);
    // music: A2 and A3 may overlap each other, never within one track
    const m = p.music![0]!;
    expect(validateEditorProjectShape({ ...p, music: [m, { ...m, id: 'mu2', lane: 3 }] })).toBe(true);
    expect(validateEditorProjectShape({ ...p, music: [m, { ...m, id: 'mu2', lane: 2 }] })).toBe(false);
    expect(validateEditorProjectShape({ ...p, music: [{ ...m, lane: 4 as never }] })).toBe(false);
    for (const tracks of [{ V2: { hidden: true } }, { A2: { muted: true, solo: true } }, { V1: { locked: true }, A1: { locked: true } }])
      expect(validateEditorProjectShape({ ...p, tracks: tracks as never }), JSON.stringify(tracks)).toBe(true);
    for (const tracks of [[], { V5: { hidden: true } }, { V2: {} }, { V2: { hidden: false } }, { V2: { muted: true } }, { A2: { hidden: true } }, { A2: { muted: 1 } }, { A2: { muted: true, extra: true } }])
      expect(validateEditorProjectShape({ ...p, tracks: tracks as never }), JSON.stringify(tracks)).toBe(false);
  });
  it('full-frame geometry: contain letterboxes, cover crops, same aspect fills exactly', () => {
    const frame = { w: 1920, h: 1080 };
    const fit = (f: 'contain' | 'cover', w: number, h: number) => overlayRect({ x: 0.83, y: 0.83, scale: 0.3, fit: f }, { w, h }, frame);
    expect(fit('contain', 1920, 1080)).toEqual({ width: 1920, height: 1080, left: 0, top: 0 });
    expect(fit('contain', 640, 360)).toEqual({ width: 1920, height: 1080, left: 0, top: 0 });
    expect(fit('contain', 1080, 1920)).toEqual({ width: 608, height: 1080, left: 656, top: 0 });
    expect(fit('cover', 1080, 1920)).toEqual({ width: 1920, height: 3414, left: 0, top: -1167 });
    // Without fit nothing changes (the picture-in-picture box).
    expect(overlayRect({ x: 0.5, y: 0.5, scale: 0.3 }, { w: 1920, h: 1080 }, frame)).toEqual({ width: 576, height: 324, left: 672, top: 378 });
  });
  it('sequenceOverlays orders by start then lane, V4 included', () => {
    const p = base(), o = p.overlays![0]!;
    const list: EditorOverlay[] = [{ ...o, id: 'v4', lane: 4 }, { ...o, id: 'v3', lane: 3 }, o];
    expect(sequenceOverlays({ clips: p.clips, overlays: list }).map((x) => x.id)).toEqual(['ov1', 'v3', 'v4']);
  });
});

describe('track commands', () => {
  it('add_overlay with fit is full frame; x/y/scale with fit conflict', () => {
    const p = ok(run([{ op: 'add_overlay', asset_id: 'cc', lane: 4, start_ms: 5000, fit: 'contain' }]));
    expect(p.overlays!.at(-1)).toEqual({ id: 'overlay_n0', assetId: 'cc', lane: 4, startMs: 5000, inMs: 0, outMs: 3000, x: 0.5, y: 0.5, scale: 1, fit: 'contain' });
    expect(err(run([{ op: 'add_overlay', asset_id: 'cc', lane: 3, start_ms: 0, fit: 'cover', scale: 0.3 }]))).toMatchObject({ code: 'conflicting_fields', path: 'scale' });
    // Without fit the old default (35 % centred box) is unchanged.
    expect(ok(run([{ op: 'add_overlay', asset_id: 'cc', lane: 3, start_ms: 0 }])).overlays!.at(-1)).toMatchObject({ scale: 0.35, x: 0.5, y: 0.5 });
    expect(ok(run([{ op: 'add_overlay', asset_id: 'cc', lane: 3, start_ms: 0 }])).overlays!.at(-1)).not.toHaveProperty('fit');
  });
  it('set_overlay: picture-in-picture preset turns fit off; fit resets the box', () => {
    const pip = ok(run([{ op: 'set_overlay', overlay_id: 'ov1', fit: 'none', x: 0.83, y: 0.83, scale: 0.3 }])).overlays![0]!;
    expect(pip).toMatchObject({ x: 0.83, y: 0.83, scale: 0.3 });
    expect(pip).not.toHaveProperty('fit');
    // A box field alone also leaves full frame (a drag of the box on the monitor).
    expect(ok(run([{ op: 'set_overlay', overlay_id: 'ov1', x: 0.2 }])).overlays![0]).not.toHaveProperty('fit');
    const back = ok(run([{ op: 'set_overlay', overlay_id: 'ov1', fit: 'cover' }], { ...base(), overlays: [pip] })).overlays![0]!;
    expect(back).toMatchObject({ x: 0.5, y: 0.5, scale: 1, fit: 'cover' });
    expect(err(run([{ op: 'set_overlay', overlay_id: 'ov1', fit: 'contain', y: 0.1 }]))).toMatchObject({ code: 'conflicting_fields', path: 'y' });
    // Move between tracks; overlap hints name the free tracks.
    expect(ok(run([{ op: 'set_overlay', overlay_id: 'ov1', lane: 4 }])).overlays![0]!.lane).toBe(4);
    const two = ok(run([{ op: 'add_overlay', asset_id: 'cc', lane: 3, start_ms: 1500, fit: 'contain' }]));
    expect(err(run([{ op: 'set_overlay', overlay_id: 'ov1', lane: 3 }], two))).toMatchObject({ code: 'overlap', path: 'lane' });
    expect(err(run([{ op: 'set_overlay', overlay_id: 'ov1', lane: 3 }], two)).hint).toContain('or use lane 2 or 4');
  });
  it('split_overlay keeps the fit, splits the fades and does not ripple', () => {
    const p = ok(run([{ op: 'set_overlay', overlay_id: 'ov1', fade_in_ms: 300, fade_out_ms: 400 }, { op: 'split_overlay', overlay_id: 'ov1', at_ms: 2000 }]));
    expect(p.overlays).toEqual([
      { id: 'ov1', assetId: 'bb', lane: 2, startMs: 1000, inMs: 0, outMs: 1000, x: 0.5, y: 0.5, scale: 1, fit: 'contain', fadeInMs: 300 },
      { id: 'ov1_c1000', assetId: 'bb', lane: 2, startMs: 2000, inMs: 1000, outMs: 2000, x: 0.5, y: 0.5, scale: 1, fit: 'contain', fadeOutMs: 400 },
    ]);
    expect(p.clips).toEqual(base().clips);
    expect(err(run([{ op: 'split_overlay', overlay_id: 'ov1', at_ms: 1010 }])).code).toBe('too_close_to_edge');
    expect(err(run([{ op: 'split_overlay', overlay_id: 'nope', at_ms: 1500 }])).code).toBe('unknown_overlay');
  });
  it('duplicate_overlay lands right after on the same track, or where told, never on top of another', () => {
    const p = ok(run([{ op: 'duplicate_overlay', overlay_id: 'ov1' }]));
    expect(p.overlays![1]).toMatchObject({ id: 'ov1_d0', lane: 2, startMs: 3000, inMs: 0, outMs: 2000, fit: 'contain' });
    expect(ok(run([{ op: 'duplicate_overlay', overlay_id: 'ov1', start_ms: 1000, lane: 3 }])).overlays![1]).toMatchObject({ lane: 3, startMs: 1000 });
    expect(err(run([{ op: 'duplicate_overlay', overlay_id: 'ov1', start_ms: 2000 }])).code).toBe('overlap');
    expect(err(run([{ op: 'duplicate_overlay', overlay_id: 'ov1', start_ms: 10_000 }])).code).toBe('outside_timeline');
  });
  it('music on A3 may overlap A2; lane moves', () => {
    const p = ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 1000, out_ms: 2000, lane: 3 }]));
    expect(p.music![1]).toEqual({ id: 'music_n0', assetId: 'song', startMs: 1000, inMs: 0, outMs: 2000, lane: 3 });
    expect(err(run([{ op: 'add_music', asset_id: 'song', start_ms: 1000, out_ms: 2000 }])).hint).toContain('use lane 3');
    expect(ok(run([{ op: 'set_music', music_id: 'music_n0', lane: 2, start_ms: 6000 }], p)).music![1]).not.toHaveProperty('lane');
  });
  it('set_track stores only true flags and omits the map when everything is off', () => {
    const r = run([{ op: 'set_track', track: 'V3', hidden: true }, { op: 'set_track', track: 'A2', muted: true, solo: true }]);
    const p = ok(r);
    expect(p.tracks).toEqual({ V3: { hidden: true }, A2: { muted: true, solo: true } });
    expect(r.ok && r.summary).toEqual(['V3: 숨김', 'A2: 음소거 · 솔로']);
    const off = ok(run([{ op: 'set_track', track: 'V3', hidden: false }, { op: 'set_track', track: 'A2', muted: false, solo: false }], p));
    expect(off).not.toHaveProperty('tracks');
    expect(err(run([{ op: 'set_track', track: 'V2', muted: true }]))).toMatchObject({ code: 'out_of_range', path: 'muted' });
    expect(err(run([{ op: 'set_track', track: 'A3', hidden: true }]))).toMatchObject({ code: 'out_of_range', path: 'hidden' });
    expect(err(run([{ op: 'set_track', track: 'V5', hidden: true }])).code).toBe('out_of_range');
    expect(err(run([{ op: 'set_track', track: 'V2' }])).code).toBe('empty_patch');
    expect(trackState(p, 'V3')).toEqual({ hidden: true });
    expect(trackState(base(), 'V3')).toEqual({});
  });
  it('a locked track refuses every edit of its clips; set_track still unlocks it', () => {
    const locked = (t: string) => ok(run([{ op: 'set_track', track: t, locked: true }]));
    const v2 = locked('V2');
    expect(err(run([{ op: 'add_overlay', asset_id: 'cc', lane: 2, start_ms: 5000 }], v2))).toMatchObject({ code: 'track_locked', path: 'lane' });
    expect(err(run([{ op: 'set_overlay', overlay_id: 'ov1', x: 0.1 }], v2))).toMatchObject({ code: 'track_locked', path: 'overlay_id' });
    expect(err(run([{ op: 'delete_overlays', overlay_ids: ['ov1'] }], v2))).toMatchObject({ code: 'track_locked', path: 'overlay_ids[0]' });
    expect(err(run([{ op: 'split_overlay', overlay_id: 'ov1', at_ms: 1500 }], v2)).code).toBe('track_locked');
    expect(ok(run([{ op: 'add_overlay', asset_id: 'cc', lane: 3, start_ms: 5000 }], v2)).overlays).toHaveLength(2);
    // Moving a clip INTO a locked track is refused too.
    const v3 = ok(run([{ op: 'set_track', track: 'V3', locked: true }]));
    expect(err(run([{ op: 'set_overlay', overlay_id: 'ov1', lane: 3 }], v3))).toMatchObject({ code: 'track_locked', path: 'lane' });
    expect(err(run([{ op: 'split_clip', at_ms: 2000 }], locked('V1')))).toMatchObject({ code: 'track_locked', hint: 'track V1 is locked; unlock it first with {"op":"set_track","track":"V1","locked":false}' });
    expect(err(run([{ op: 'set_audio', clip_id: 'a', gain_db: -3 }], locked('A1'))).code).toBe('track_locked');
    expect(err(run([{ op: 'delete_music', music_ids: ['mu1'] }], locked('A2'))).code).toBe('track_locked');
    expect(ok(run([{ op: 'add_music', asset_id: 'song', start_ms: 0, out_ms: 1000, lane: 3 }], locked('A2'))).music).toHaveLength(2);
    expect(ok(run([{ op: 'set_track', track: 'V2', locked: false }, { op: 'delete_overlays', overlay_ids: ['ov1'] }], v2))).not.toHaveProperty('overlays');
  });
});

describe('renderedProject: what preview and export leave out', () => {
  it('returns the very same object for a project without tracks (old projects render unchanged)', () => {
    const p = base();
    expect(renderedProject(p)).toBe(p);
    expect(renderedProject(withTrack(p, 'A2', { solo: true }))).toEqual(withTrack(p, 'A2', { solo: true }));
  });
  it('drops hidden video tracks and muted audio tracks; a muted A1 silences the V1 clips', () => {
    let p = ok(run([{ op: 'add_overlay', asset_id: 'cc', lane: 3, start_ms: 0, fit: 'contain' }, { op: 'add_music', asset_id: 'song', start_ms: 0, out_ms: 1000, lane: 3 }]));
    p = withTrack(withTrack(withTrack(p, 'V3', { hidden: true }), 'A2', { muted: true }), 'A1', { muted: true });
    const r = renderedProject(p);
    expect(r.overlays!.map((o) => o.lane)).toEqual([2]);
    expect(r.music!.map((m) => m.id)).toEqual(['music_n1']);
    expect(r.clips.every((c) => c.audio?.muted === true)).toBe(true);
    expect(validateEditorProjectShape(r)).toBe(true);
  });
});
