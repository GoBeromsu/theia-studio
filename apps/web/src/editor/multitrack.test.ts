import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sequenceOverlays, type EditorAsset, type EditorOverlay, type EditorProject } from '../../../../contracts/editor.ts';
import { Timeline, trackShown } from './Timeline.tsx';
import { Monitor } from './Monitor.tsx';
import { overlayRoom, overlaySlot, overlaysAt } from './timelineTransport.ts';

const noop = () => {};
const asset = (id: string, durationMs: number, w = 1920, h = 1080): EditorAsset => ({ id, name: `${id}.mp4`, width: w, height: h, durationMs, hasAudio: true, mediaUrl: `/m/${id}.mp4`, posterUrl: `/p/${id}.jpg` });
const A = asset('a', 10_000), B = asset('b', 3000), C = asset('c', 3000, 1080, 1920);
const full = (id: string, lane: 2 | 3 | 4, startMs: number, outMs = 3000, assetId = 'b'): EditorOverlay => ({ id, assetId, lane, startMs, inMs: 0, outMs, x: 0.5, y: 0.5, scale: 1, fit: 'contain' });
const project: EditorProject = {
  version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'v1', assetId: 'a', inMs: 0, outMs: 10_000 }], captions: [],
  overlays: [full('o2', 2, 1000), full('o3', 3, 2000), full('o4', 4, 6000, 2000, 'c')],
};
const tl = (p: EditorProject, extra: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(Timeline, { project: p, assets: [A, B, C], time: 2500, selectedId: null, onSeek: noop, onSelect: noop, onCaption: noop, onSplit: noop, onDelete: noop, onTrim: noop, onReorder: noop, onAddAsset: noop, onAddCaption: noop, onUndo: noop, onRedo: noop, canUndo: false, canRedo: false, ...extra }));

describe('upper tracks: overlap, snapping room and track moves', () => {
  it('a drop slot on V4 is refused where a clip already is, and fits in the gap before the next one', () => {
    const list = project.overlays!;
    expect(overlaySlot(list, 4, 6500, 1000, 10_000)).toBeNull(); // inside o4
    expect(overlaySlot(list, 4, 1000, 9000, 10_000)).toEqual({ startMs: 1000, outMs: 5000 }); // shortened to the gap before o4
    expect(overlaySlot(list, 3, 0, 2000, 10_000)).toEqual({ startMs: 0, outMs: 2000 });
    expect(overlaySlot(list, 2, 9950, 3000, 10_000)).toBeNull(); // less than 100 ms of room
  });
  it('moving a clip to another track measures the room on that track only', () => {
    const o2 = project.overlays![0]!;
    expect(overlayRoom(project.overlays!, o2, 3)).toEqual({ prevEnd: 0, nextStart: 2000 }); // o3 starts at 2000: 1000..4000 would not fit on V3
    expect(overlayRoom(project.overlays!, o2, 4)).toEqual({ prevEnd: 0, nextStart: 6000 }); // fits on V4
  });
  it('overlaysAt stacks up to three tracks bottom-up (V2, V3, V4)', () => {
    const seq = sequenceOverlays({ ...project, overlays: [full('x4', 4, 0), full('x2', 2, 0), full('x3', 3, 0)] });
    expect(overlaysAt(seq, 100).map((o) => o.lane)).toEqual([2, 3, 4]);
  });
});

describe('track headers', () => {
  it('progressive disclosure: only V1 and A1 by default; a track appears once it holds a clip or a switch is on', () => {
    const bare = tl({ ...project, overlays: undefined });
    for (const t of ['V1', 'A1']) expect(bare).toContain(`data-testid="tl-track-head-${t}"`);
    for (const t of ['V4', 'V3', 'V2', 'A2', 'A3']) expect(bare).not.toContain(`data-testid="tl-track-head-${t}"`);
    expect(bare).not.toContain('data-testid="tl-overlay-lane"'); expect(bare).not.toContain('data-testid="tl-music-lane"');
    expect(bare).toContain('data-tracks="V1 A1"'); expect(bare).not.toContain('ed-tl-text-row'); // no captions: no C1 row
    expect(bare).toMatch(/data-testid="tl-all-tracks"[^>]*aria-pressed="false"/);
    // In use: V3 holds a clip, A3 is soloed (a switch that changes the sound is never out of sight).
    const some = tl({ ...project, overlays: [full('o3', 3, 2000)], tracks: { A3: { solo: true } } });
    expect(some).toContain('data-tracks="V1 V3 A1 A3"');
    expect(some).not.toContain('data-testid="tl-track-head-V2"');
    const off = { used: false, touched: false, all: false, drag: false };
    expect(trackShown(off)).toBe(false);
    for (const k of ['used', 'touched', 'all', 'drag'] as const) expect(trackShown({ ...off, [k]: true })).toBe(true);
  });
  it('all tracks: V4..V1 and A1..A3 have headers; empty tracks are thin; the eye, lock, M, S states come from the project', () => {
    const empty = tl({ ...project, overlays: undefined }, { allTracks: true });
    for (const t of ['V4', 'V3', 'V2', 'V1', 'A1', 'A2', 'A3']) expect(empty).toContain(`data-testid="tl-track-head-${t}"`);
    expect(empty).not.toContain('data-testid="tl-all-tracks"'); // a host that fixes the choice gets no toggle
    expect(empty.match(/class="ed-tl-gutter-row ed-tl-overlay-row" data-lane="\d" data-empty="true"/g)).toHaveLength(3);
    const used = tl({ ...project, tracks: { V3: { hidden: true }, V2: { locked: true }, A2: { muted: true, solo: true } } }, { onCommands: noop });
    expect(used).not.toMatch(/ed-tl-overlay-row" data-lane="\d" data-empty/);
    expect(used).toMatch(/data-testid="tl-track-hidden-V3" aria-label="V3 [^"]+" aria-pressed="true"/);
    expect(used).toMatch(/data-testid="tl-track-locked-V2" aria-label="V2 [^"]+" aria-pressed="true"/);
    expect(used).toMatch(/data-testid="tl-track-muted-A2" aria-label="A2 [^"]+" aria-pressed="true"/);
    expect(used).toMatch(/data-testid="tl-track-solo-A2" aria-label="A2 [^"]+" aria-pressed="true"/);
    expect(used).toMatch(/data-testid="tl-track-hidden-V4" aria-label="V4 [^"]+" aria-pressed="false"/);
    expect(used).not.toContain('tl-track-muted-V2'); expect(used).not.toContain('tl-track-hidden-A2');
    // A locked track: hatched lane, no trim handles on its clip; a hidden one is drawn dimmed.
    expect(used).toMatch(/data-testid="tl-overlay-lane" data-lane="2" data-locked="true"/);
    expect(used).toMatch(/data-testid="tl-overlay-lane" data-lane="3" data-hidden="true"/);
    const o2 = /data-overlay-id="o2"[\s\S]*?<\/div>/.exec(used)![0];
    expect(o2).not.toContain('data-overlay-trim');
    const o3 = /data-overlay-id="o3"[\s\S]*?<\/div>/.exec(used)![0];
    expect(o3.match(/data-overlay-trim/g)).toHaveLength(2);
    // Switches are read-only without wired commands.
    expect(tl(project)).toMatch(/data-testid="tl-track-locked-V1"[^>]*disabled=""/);
  });
  it('a full-frame clip is marked fit; one with its own sound has a mute badge', () => {
    const html = tl(project, { onCommands: noop });
    expect(html).toMatch(/data-overlay-id="o2" data-lane="2"[^>]*data-fit="contain"/);
    expect(html.match(/data-testid="tl-overlay-sound"/g)).toHaveLength(3);
  });
});

describe('monitor compositing', () => {
  const m = { assets: [A, B, C], playing: false, onTime: noop, onPlaying: noop, onMute: noop, onAspect: noop };
  it('three stacked tracks get three pictures in order, full frame; a hidden track is left out; V1 eye off hides the main picture', () => {
    const html = renderToStaticMarkup(createElement(Monitor, { ...m, project: { ...project, overlays: [full('o2', 2, 0), full('o3', 3, 0), full('o4', 4, 0, 3000, 'c')] }, time: 500 }));
    expect(html.match(/data-testid="mon-overlay"/g)).toHaveLength(3);
    expect(html).toMatch(/data-overlay-id="o2" data-lane="2" data-fit="contain"[^>]*style="left:0%;top:0%;width:100%;height:100%;opacity:1;z-index:2"/);
    // A 9:16 picture contained in a 16:9 frame: centred, full height.
    expect(html).toMatch(/data-overlay-id="o4" data-lane="4" data-fit="contain"[^>]*style="left:34.1796875%;top:0%;width:31.640625%;height:100%;opacity:1;z-index:4"/);
    const hidden = renderToStaticMarkup(createElement(Monitor, { ...m, project: { ...project, overlays: [full('o2', 2, 0), full('o3', 3, 0)], tracks: { V3: { hidden: true }, V1: { hidden: true } } }, time: 500 }));
    expect(hidden).toContain('data-overlay-id="o2"'); expect(hidden).not.toContain('data-overlay-id="o3"');
    expect(hidden).toContain('data-v1-hidden="true"');
  });
  it('A3 music gets its own element', () => {
    const p = { ...project, music: [{ id: 'm2', assetId: 'b', startMs: 0, inMs: 0, outMs: 1000 }, { id: 'm3', assetId: 'b', startMs: 0, inMs: 0, outMs: 1000, lane: 3 as const }] };
    const html = renderToStaticMarkup(createElement(Monitor, { ...m, project: p, time: 0 }));
    expect(html).toContain('data-testid="mon-music"'); expect(html).toContain('data-testid="mon-music-a3"');
  });
});
