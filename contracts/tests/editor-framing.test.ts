import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorProject } from '../editor.ts';
import {
  FRAMING_ANCHORS, activeFraming, clampFraming, frameCrop, framePreviewStyle, framingFilters, validFraming, withFraming,
} from '../editor-framing.ts';

const project = (framing?: unknown): EditorProject => ({
  version: 1, title: 't', aspect: '16:9', muted: false, captions: [],
  clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 1000, ...(framing === undefined ? {} : { framing }) } as EditorProject['clips'][0]],
});

describe('framing validation', () => {
  it('keeps old projects (no framing) valid and accepts bounded framing', () => {
    expect(validateEditorProjectShape(project())).toBe(true);
    for (const f of [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 2.5, x: 0, y: 1 }, { zoom: 1.25, x: 0.3, y: 0.7 }])
      expect(validateEditorProjectShape(project(f)), JSON.stringify(f)).toBe(true);
  });
  it('rejects out-of-range, non-finite, missing, extra-key and non-plain framing', () => {
    const bad: unknown[] = [null, 1, [], 'x', { zoom: 0.99, x: 0.5, y: 0.5 }, { zoom: 2.51, x: 0.5, y: 0.5 }, { zoom: NaN, x: 0, y: 0 },
      { zoom: Infinity, x: 0, y: 0 }, { zoom: 1.5, x: -0.1, y: 0 }, { zoom: 1.5, x: 0, y: 1.01 }, { zoom: 1.5, x: 0 },
      { zoom: '1.5', x: 0, y: 0 }, { zoom: 1.5, x: 0, y: 0, path: '/etc' }, Object.assign(Object.create({ zoom: 1 }), { x: 0, y: 0 })];
    for (const f of bad) {
      expect(validFraming(f), String(JSON.stringify(f))).toBe(false);
      expect(validateEditorProjectShape(project(f))).toBe(false);
    }
  });
  it('treats zoom 1 as identity and withFraming removes it', () => {
    expect(activeFraming({ framing: { zoom: 1, x: 0, y: 0 } })).toBeNull();
    const c: EditorProject['clips'][0] = { id: 'c', assetId: 'a', inMs: 0, outMs: 5 };
    expect(withFraming(c, { zoom: 1, x: 0, y: 0 })).toEqual(c);
    expect(withFraming({ ...c, framing: { zoom: 2, x: 0, y: 0 } }, null)).toEqual(c);
    expect(withFraming(c, { zoom: 9, x: -1, y: 2 }).framing).toEqual({ zoom: 2.5, x: 0, y: 1 });
    expect(clampFraming({ zoom: NaN, x: Infinity })).toEqual({ zoom: 1, x: 0.5, y: 0.5 });
  });
});

describe('framing geometry', () => {
  const sizes = [[1920, 1080], [1080, 1920], [1080, 1080]] as const;
  it('produces even, in-bounds crops whose anchor proportion maps onto itself', () => {
    for (const [W, H] of sizes) for (const zoom of [1.05, 1.25, 1.5, 1.77, 2, 2.33, 2.5]) for (const a of FRAMING_ANCHORS) {
      const r = frameCrop({ zoom, ...a }, W, H);
      for (const v of Object.values(r)) expect(v % 2).toBe(0);
      expect(r.left + r.width).toBeLessThanOrEqual(W); expect(r.top + r.height).toBeLessThanOrEqual(H);
      expect(Math.abs(r.width - W / zoom)).toBeLessThanOrEqual(1); expect(Math.abs(r.height - H / zoom)).toBeLessThanOrEqual(1);
      if (a.x === 0) expect(r.left).toBe(0); if (a.x === 1) expect(r.left + r.width).toBe(W);
      if (a.y === 0) expect(r.top).toBe(0); if (a.y === 1) expect(r.top + r.height).toBe(H);
      if (a.x === 0.5) expect(Math.abs(r.left + r.width / 2 - W / 2)).toBeLessThanOrEqual(1);
    }
  });
  it('emits crop+scale filters only for an active framing', () => {
    expect(framingFilters({}, '16:9')).toEqual([]);
    expect(framingFilters({ framing: { zoom: 1, x: 0, y: 0 } }, '16:9')).toEqual([]);
    expect(framingFilters({ framing: { zoom: 2, x: 0, y: 0 } }, '16:9')).toEqual(['crop=960:540:0:0:exact=1', 'scale=1920:1080:flags=bicubic', 'setsar=1']);
    expect(framingFilters({ framing: { zoom: 2, x: 1, y: 1 } }, '9:16')[0]).toBe('crop=540:960:540:960:exact=1');
  });
  it('preview transform maps the same integer crop rectangle onto the full frame', () => {
    expect(framePreviewStyle(undefined, '16:9')).toEqual({});
    expect(framePreviewStyle({ framing: { zoom: 1, x: 1, y: 1 } }, '16:9')).toEqual({});
    for (const [aspect, [W, H]] of [['16:9', sizes[0]], ['9:16', sizes[1]], ['1:1', sizes[2]]] as const)
      for (const zoom of [1.25, 1.5, 2, 2.5]) for (const a of FRAMING_ANCHORS) {
        const f = { zoom, ...a }, r = frameCrop(f, W, H), s = framePreviewStyle({ framing: f }, aspect) as { transform: string; transformOrigin: string };
        const [sx, sy] = /scale\(([\d.]+), ([\d.]+)\)/.exec(s.transform)!.slice(1).map(Number);
        const [ox, oy] = s.transformOrigin.split(' ').map(v => (parseFloat(v) / 100));
        // CSS: p' = o + (p - o) * s with o in px. Crop corners must land on the frame corners.
        const map = (p: number, o: number, k: number) => o + (p - o) * k;
        expect(map(r.left, ox! * W, sx!)).toBeCloseTo(0, 3); expect(map(r.left + r.width, ox! * W, sx!)).toBeCloseTo(W, 3);
        expect(map(r.top, oy! * H, sy!)).toBeCloseTo(0, 3); expect(map(r.top + r.height, oy! * H, sy!)).toBeCloseTo(H, 3);
      }
  });
});
