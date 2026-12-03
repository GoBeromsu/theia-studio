import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EditorAsset, EditorProject } from '../../../contracts/editor.ts';
import { planPlacement, pipBox, type PlaceItem } from '../src/editor/track-tools.ts';
import { parseArrangement } from '../src/editor/skills.ts';
import { skillStudio, type Studio } from './editor-skill-fixture.ts';

const asset = (id: string, durationMs: number, kind?: 'audio'): EditorAsset => ({ id, name: `${id}.mp4`, width: kind ? 0 : 1920, height: kind ? 0 : 1080, durationMs, hasAudio: true, mediaUrl: '', posterUrl: '', ...(kind ? { kind } : {}) });
const LIB = new Map([['talk', asset('talk', 10_000)], ['intro', asset('intro', 2000)], ['demo', asset('demo', 3000)], ['song', asset('song', 20_000, 'audio')]]);
const media = (id: string) => LIB.get(id) ?? null;
const fail = (status: number, code: string, path: string, hint: string) => Object.assign(new Error(hint), { status, code, path });
const empty: EditorProject = { version: 1, title: 'x', aspect: '16:9', muted: false, clips: [], captions: [] };

describe('place_clips planner (pure)', () => {
  it('"intro then demo on V2 over talk": V1 first, then the upper track end to end from 0, full frame', () => {
    const items: PlaceItem[] = [{ asset_id: 'intro', track: 'V2' }, { asset_id: 'demo', track: 'V2' }, { asset_id: 'talk', track: 'V1' }, { asset_id: 'song', track: 'A2', start_ms: 0 }];
    const plan = planPlacement(empty, items, media, 'contain', fail);
    expect(plan.commands).toEqual([
      { op: 'add_clip', asset_id: 'talk' },
      { op: 'add_overlay', asset_id: 'intro', lane: 2, start_ms: 0, fit: 'contain' },
      { op: 'add_overlay', asset_id: 'demo', lane: 2, start_ms: 2000, fit: 'contain' },
      { op: 'add_music', asset_id: 'song', start_ms: 0 },
    ]);
    expect(plan.placements.map((p) => [p.track, p.start_ms, p.end_ms, p.clipped])).toEqual([['V2', 0, 2000, false], ['V2', 2000, 5000, false], ['V1', 0, 10_000, false], ['A2', 0, 20_000, true]]);
    expect(plan.project.overlays!.map((o) => [o.lane, o.startMs, o.fit])).toEqual([[2, 0, 'contain'], [2, 2000, 'contain']]);
    expect(plan.summary.en).toContain('intro.mp4 -> V2 0.0-2.0 s');
  });
  it('staggered tracks with gaps; after previous follows the item before it whatever its track; pip preset', () => {
    const base: EditorProject = { ...empty, clips: [{ id: 'c', assetId: 'talk', inMs: 0, outMs: 10_000 }] };
    const plan = planPlacement(base, [{ asset_id: 'intro', track: 'V3', start_ms: 2000 }, { asset_id: 'demo', track: 'V2', after: 'previous' }, { asset_id: 'intro', track: 'V4', start_ms: 8000, out_ms: 1500 }], media, 'pip', fail);
    expect(plan.placements.map((p) => [p.track, p.start_ms, p.end_ms])).toEqual([['V3', 2000, 4000], ['V2', 4000, 7000], ['V4', 8000, 9500]]);
    expect(plan.commands[0]).toEqual({ op: 'add_overlay', asset_id: 'intro', lane: 3, start_ms: 2000, ...pipBox(LIB.get('intro')!, '16:9') });
    expect(pipBox(LIB.get('intro')!, '16:9')).toEqual({ scale: 0.3, x: 0.8417, y: 0.8352 });
  });
  it('refuses with the item index and a fixing hint: overlap, wrong kind, V1 with a time, locked track', () => {
    const base: EditorProject = { ...empty, clips: [{ id: 'c', assetId: 'talk', inMs: 0, outMs: 10_000 }] };
    const err = (items: PlaceItem[], p = base) => { try { planPlacement(p, items, media, 'contain', fail); } catch (e) { return e as { code: string; path: string; message: string }; } throw Error('expected a failure'); };
    expect(err([{ asset_id: 'intro', track: 'V2', start_ms: 0 }, { asset_id: 'demo', track: 'V2', start_ms: 1000 }])).toMatchObject({ code: 'overlap', path: 'items[1]' });
    expect(err([{ asset_id: 'song', track: 'V2' }])).toMatchObject({ code: 'unknown_asset', path: 'items[0].track' });
    expect(err([{ asset_id: 'talk', track: 'V1', start_ms: 5 }])).toMatchObject({ code: 'invalid_arguments', path: 'items[0].start_ms' });
    expect(err([{ asset_id: 'nope', track: 'V2' }])).toMatchObject({ code: 'unknown_asset', path: 'items[0].asset_id' });
    expect(err([{ asset_id: 'intro', track: 'V2' }], { ...base, tracks: { V2: { locked: true } } })).toMatchObject({ code: 'track_locked', path: 'items[0]' });
    expect(err([{ asset_id: 'intro', track: 'V2', start_ms: 10_000 }])).toMatchObject({ code: 'outside_timeline' });
  });
  it('parses the /배치 order text', () => {
    const lib = [{ asset_id: 'a1', name: 'Intro.mov' }, { asset_id: 'a2', name: 'demo render.mp4' }, { asset_id: 'a3', name: 'talk.mp4' }, { asset_id: 'a4', name: 'talk-2.mp4' }];
    expect(parseArrangement('intro then demo render on V2 over talk.mp4', lib)).toEqual({ items: [{ asset_id: 'a1', track: 'V2' }, { asset_id: 'a2', track: 'V2' }, { asset_id: 'a3', track: 'V1' }] });
    expect(parseArrangement('Intro, demo over talk', lib)).toEqual({ items: [{ asset_id: 'a1', track: 'V2' }, { asset_id: 'a2', track: 'V2' }, { asset_id: 'a3', track: 'V1' }] });
    expect(parseArrangement('demo V3', lib)).toEqual({ items: [{ asset_id: 'a2', track: 'V3' }] });
    expect(parseArrangement('talk then intro', lib)).toEqual({ items: [{ asset_id: 'a3', track: 'V1' }, { asset_id: 'a1', track: 'V1' }] });
    expect(parseArrangement('ta on V2', lib)).toEqual({ error: 'no single media item is called "ta"' });
  });
});

describe('list_tracks, place_clips and /배치 through the registry', () => {
  let s: Studio, talk: EditorAsset, intro: EditorAsset, demo: EditorAsset;
  beforeAll(async () => {
    s = await skillStudio();
    talk = await s.media('talk.mkv', 6, 'sine=f=220:r=48000:d=6,pan=stereo|c0=c0|c1=c0[a]');
    intro = await s.media('intro.mkv', 2, 'sine=f=440:r=48000:d=2,pan=stereo|c0=c0|c1=c0[a]');
    demo = await s.media('demo.mkv', 2, 'sine=f=660:r=48000:d=2,pan=stereo|c0=c0|c1=c0[a]');
  }, 60_000);
  afterAll(async () => { await s?.close(); });
  it('place_clips returns commands that apply_commands accepts as they are; list_tracks shows them; set_track goes through', async () => {
    const id = await s.project({ clips: [{ id: 'c', assetId: talk.id, inMs: 0, outMs: 6000 }] });
    const draft = (await s.call('create_draft', { project_id: id })).body;
    const plan = (await s.call('place_clips', { project_id: draft.project_id, items: [{ asset_id: intro.id, track: 'V2', start_ms: 500 }, { asset_id: demo.id, track: 'V3', start_ms: 3000 }, { asset_id: demo.id, track: 'A3', start_ms: 0 }] })).body;
    expect(plan.commands).toHaveLength(3);
    const applied = (await s.call('apply_commands', { project_id: draft.project_id, expected_revision: plan.revision, commands: [...plan.commands, { op: 'set_track', track: 'V3', hidden: true }] })).body;
    expect(applied).toMatchObject({ saved: true, summary: [expect.stringContaining('V2'), expect.stringContaining('V3'), expect.stringContaining('음악'), 'V3: 숨김'] });
    const tracks = (await s.call('list_tracks', { project_id: draft.project_id })).body.tracks as { track: string; hidden: boolean; clips: { start_ms: number; end_ms: number; full_frame?: boolean }[] }[];
    expect(tracks.map((t) => [t.track, t.clips.length])).toEqual([['V4', 0], ['V3', 1], ['V2', 1], ['V1', 1], ['A1', 1], ['A2', 0], ['A3', 1]]);
    expect(tracks[1]).toMatchObject({ hidden: true, clips: [{ start_ms: 3000, end_ms: 5000, full_frame: true }] });
    // A locked track: the planner and apply_commands both refuse.
    await s.call('apply_commands', { project_id: draft.project_id, expected_revision: applied.revision, commands: [{ op: 'set_track', track: 'V2', locked: true }] });
    const refused = (await s.call('place_clips', { project_id: draft.project_id, items: [{ asset_id: demo.id, track: 'V2', start_ms: 4000 }] }));
    expect(refused.status).toBe(422); expect(refused.body.error).toMatchObject({ code: 'track_locked', path: 'items[0]' });
  });
  it('/배치 lays named media in order on a draft', async () => {
    const id = await s.project({ clips: [] });
    const run = (await s.call('run_skill', { skill: 'arrange', project_id: id, args: { order: 'intro then demo on V2 over talk' }, wait: true })).body;
    expect(run).toMatchObject({ skill: 'arrange', status: 'ready' });
    const tracks = (await s.call('list_tracks', { project_id: run.draft_id })).body.tracks as { track: string; clips: { asset_id: string; start_ms: number }[] }[];
    expect(tracks.find((t) => t.track === 'V1')!.clips.map((c) => c.asset_id)).toEqual([talk.id]);
    expect(tracks.find((t) => t.track === 'V2')!.clips.map((c) => [c.asset_id, c.start_ms])).toEqual([[intro.id, 0], [demo.id, 2000]]);
    // The original is untouched.
    expect((await s.call('get_project', { project_id: id })).body.project.clips).toEqual([]);
  }, 60_000);
});
