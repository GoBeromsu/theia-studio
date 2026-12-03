import { describe, expect, it } from 'vitest';
import { clampPanel, loadPanels, PANEL_DEFAULTS, PANEL_STORAGE } from './panelLayout.ts';
import { itemCommands } from './TimelineItemMenu.tsx';

describe('panel layout', () => {
  it('clamps to bounds and viewport share', () => {
    expect(clampPanel('left', 10)).toBe(200);
    expect(clampPanel('right', 9999)).toBe(480);
    expect(clampPanel('left', 400, { w: 1000, h: 800 })).toBe(300);
    expect(clampPanel('timeline', 600, { w: 1440, h: 800 })).toBe(480);
    expect(clampPanel('timeline', NaN)).toBe(PANEL_DEFAULTS.timeline);
  });
  it('loads persisted sizes and ignores junk', () => {
    expect(loadPanels({ getItem: k => (k === PANEL_STORAGE ? '{"left":300,"right":"x","timeline":9999}' : null) })).toEqual({ left: 300, right: PANEL_DEFAULTS.right, timeline: 640 });
    expect(loadPanels({ getItem: () => '{broken' })).toEqual(PANEL_DEFAULTS);
  });
});

describe('timeline item commands', () => {
  const clip = { kind: 'clip' as const, id: 'c1', startMs: 1000, endMs: 5000, label: 'a' };
  it('only splits when the playhead is inside the clip', () => {
    expect(itemCommands(clip, { canCommand: true, playheadMs: 2000 }).split).toEqual({ op: 'split_clip', at_ms: 2000 });
    expect(itemCommands(clip, { canCommand: true, playheadMs: 6000 }).split).toBeNull();
  });
  it('offers nothing mutating when read-only', () => {
    const c = itemCommands(clip, { canCommand: false, playheadMs: 2000 });
    expect([c.split, c.duplicate, c.remove]).toEqual([null, null, null]);
  });
  it('targets the right delete op per kind', () => {
    expect(itemCommands({ ...clip, kind: 'caption' }, { canCommand: true, playheadMs: 0 }).remove).toEqual({ op: 'delete_captions', caption_ids: ['c1'] });
    expect(itemCommands({ ...clip, kind: 'graphic' }, { canCommand: true, playheadMs: 0 }).remove).toEqual({ op: 'delete_graphics', graphic_ids: ['c1'] });
  });
});
