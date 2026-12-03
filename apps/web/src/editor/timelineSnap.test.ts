import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EditorAsset, EditorProject } from '../../../../contracts/editor.ts';
import { Timeline, type TimelineProps } from './Timeline.tsx';
import { indexSequence } from './timelineTransport.ts';
import { bladeCut, formatDelta, frameDelta, guideLabel, nearestTarget, SNAP_PX, snapTargets, snapTime } from './timelineSnap.ts';

const asset = { id: 'a', name: 'A.mp4', durationMs: 20000 } as EditorAsset;
const clips = [
  { id: 'c1', assetId: 'a', inMs: 0, outMs: 2000 },
  { id: 'c2', assetId: 'a', inMs: 5000, outMs: 8000 },
  { id: 'c3', assetId: 'a', inMs: 10000, outMs: 11000 },
] as EditorProject['clips'];
const spans = indexSequence(clips, [asset]); // cuts at 0, 2000, 5000, 6000
const scale = 0.1; // 0.1 px/ms → 8 px = 80 ms

describe('snap targets', () => {
  it('lists cuts, playhead, marks, captions and graphics; skips self edges and excluded kinds', () => {
    const all = snapTargets({ spans, playhead: 3100, marks: { inMs: 1000, outMs: null }, captions: [{ seqStartMs: 400, seqEndMs: 900 }], graphics: [{ seqStartMs: 4400, seqEndMs: 4800 }] });
    expect(all.filter(t => t.kind === 'cut').map(t => t.ms)).toEqual([0, 2000, 5000, 6000]);
    expect(all.map(t => t.kind)).toEqual(expect.arrayContaining(['playhead', 'in', 'caption', 'graphic']));
    expect(all.some(t => t.kind === 'out')).toBe(false);
    const self = snapTargets({ spans }, { skipMs: [2000, 5000] });
    expect(self.map(t => t.ms)).toEqual([0, 6000]);
    expect(snapTargets({ spans, playhead: 10 }, { skip: ['cut'] })).toEqual([{ ms: 10, kind: 'playhead' }]);
  });
});

describe('marker snapping', () => {
  it('lists markers as their own kind and can exclude them', () => {
    const src = { spans, markers: [{ seqMs: 1234 }, { seqMs: Number.NaN }] };
    expect(snapTargets(src).filter(t => t.kind === 'marker')).toEqual([{ ms: 1234, kind: 'marker' }]);
    expect(snapTargets(src, { skip: ['marker'] }).some(t => t.kind === 'marker')).toBe(false);
  });
  it('ranks a marker below In/Out and cuts, above captions and graphics', () => {
    const at = (kinds: Parameters<typeof nearestTarget>[1]) => nearestTarget(1000, kinds, scale)?.kind;
    const m = { ms: 1000, kind: 'marker' as const };
    expect(at([m, { ms: 1000, kind: 'in' }])).toBe('in');
    expect(at([m, { ms: 1000, kind: 'out' }])).toBe('out');
    expect(at([m, { ms: 1000, kind: 'cut' }])).toBe('cut');
    expect(at([{ ms: 1000, kind: 'caption' }, m])).toBe('marker');
    expect(at([{ ms: 1000, kind: 'graphic' }, m])).toBe('marker');
    expect(snapTime(1030, [m], scale, { enabled: true, total: 6000 })).toEqual({ ms: 1000, kind: 'marker' });
    expect(guideLabel('seek', { ms: 1000, kind: 'marker' })).toContain('마커');
  });
});

describe('snapTime', () => {
  const targets = snapTargets({ spans, playhead: 3100 });
  it('magnetises within a fixed pixel radius, independent of zoom', () => {
    expect(snapTime(2050, targets, scale, { enabled: true, total: 6000 })).toEqual({ ms: 2000, kind: 'cut' });
    expect(SNAP_PX / scale).toBe(80);
    expect(snapTime(2081, targets, scale, { enabled: true, total: 6000 }).kind).not.toBe('cut');
    // zoomed in 10×: the same 50 ms is now 50 px away — no snap
    expect(snapTime(2050, targets, 1, { enabled: true, total: 6000 }).kind).not.toBe('cut');
    expect(snapTime(3140, targets, scale, { enabled: true, total: 6000 })).toEqual({ ms: 3100, kind: 'playhead' });
  });
  it('falls back to the frame grid and never leaves [0,total]', () => {
    const r = snapTime(2050, targets, scale, { enabled: false, total: 6000 });
    expect(r.kind).toBe('frame'); expect(r.ms).toBe(2034);
    expect(snapTime(-50, [], scale, { enabled: true, total: 6000 }).ms).toBe(0);
    expect(snapTime(9999, [], scale, { enabled: true, total: 6000 }).ms).toBe(6000);
    expect(snapTime(1000, [], scale, { enabled: true, total: 6000 })).toEqual({ ms: 1000, kind: 'none' });
  });
  it('prefers the playhead/marks over a cut at equal distance', () => {
    const t = nearestTarget(1000, [{ ms: 1040, kind: 'cut' }, { ms: 960, kind: 'in' }], scale);
    expect(t).toEqual({ ms: 960, kind: 'in' });
    expect(nearestTarget(1000, [{ ms: 1500, kind: 'cut' }], scale)).toBeNull();
  });
});

describe('blade and readouts', () => {
  it('cuts only strictly inside a clip with one frame of margin', () => {
    expect(bladeCut(spans, 1000)).toMatchObject({ ms: 1000, span: { clip: { id: 'c1' } } });
    expect(bladeCut(spans, 2000)).toBeNull();
    expect(bladeCut(spans, 2020)).toBeNull();
    expect(bladeCut(spans, 1980)).toBeNull();
    expect(bladeCut(spans, 6000)).toBeNull();
    expect(bladeCut(spans, 5500)?.span.clip.id).toBe('c3');
  });
  it('formats signed trim deltas and labels', () => {
    expect(formatDelta(-400)).toBe('−0.40s (−12f)');
    expect(formatDelta(1000)).toBe('+1.00s (+30f)');
    expect(frameDelta(50)).toBe(67);
    expect(frameDelta(-10)).toBe(0);
    expect(frameDelta(2033)).toBe(2034); expect(frameDelta(-100)).toBe(-100);
    expect(guideLabel('blade', { ms: 1000, kind: 'playhead' })).toBe('자르기 00:00:01:00 · ⟂ 재생 헤드');
    expect(guideLabel('trim', { ms: 0, kind: 'none' }, '끝 x')).toBe('끝 x');
  });
});

describe('Timeline workbench markup', () => {
  const noop = () => {};
  const project = { id: 'p', title: 't', clips, captions: [] } as unknown as EditorProject;
  const base: TimelineProps = { project, assets: [asset], time: 1000, selectedId: 'c1', onSeek: noop, onSelect: noop, onCaption: noop, onSplit: noop, onDelete: noop, onTrim: noop, onReorder: noop, onAddAsset: noop, onAddCaption: noop, onUndo: noop, onRedo: noop, canUndo: false, canRedo: false };
  const wb = (o: Partial<NonNullable<TimelineProps['workbench']>> = {}) => ({ marks: { inMs: 1000, outMs: 3000 }, onMark: noop, onClear: noop, onRipple: noop, onPreview: noop, onBladeAt: noop, editable: true, previewing: false, ...o });
  const html = (extra: Partial<TimelineProps>) => renderToStaticMarkup(createElement(Timeline, { ...base, ...extra }));
  it('keeps prior accessible names and adds grouped workbench tools', () => {
    const h = html({ workbench: wb() });
    for (const name of ['실행 취소', '다시 실행', '클립 분할', '선택 항목 삭제', '자막 추가', '타임라인 축소', '타임라인 확대', '전체 구간 맞춤', '선택 도구', '블레이드 도구', '스냅', 'In 지정', 'Out 지정', '범위 리플 삭제', '범위 미리보기', '범위 지우기'])
      expect(h).toContain(`aria-label="${name}"`);
    expect(h).toContain('data-testid="tl-range" data-in-ms="1000" data-out-ms="3000" data-duration-ms="2000"');
    expect(h).toContain('data-testid="tl-mark-in" data-ms="1000"');
    expect(h).toContain('data-testid="tl-playhead"');
    expect(h).toMatch(/aria-label="스냅"[^>]*aria-pressed="true"/);
    expect(h).toMatch(/aria-label="범위 리플 삭제"(?![^>]*disabled)/);
  });
  it('without workbench: no range UI, no blade, legacy controls intact', () => {
    const h = html({});
    expect(h).not.toMatch(/tl-range|블레이드 도구|In 지정/);
    expect(h).toContain('data-trim="out"');
    expect(h).toMatch(/aria-label="클립 분할"(?![^>]*disabled)/);
  });
  it('guards a read-only (proposal) timeline', () => {
    const h = html({ workbench: wb({ editable: false }) });
    expect(h).toMatch(/aria-label="블레이드 도구"[^>]*disabled/);
    expect(h).toMatch(/aria-label="범위 리플 삭제"[^>]*disabled/);
    expect(h).toMatch(/aria-label="In 지정"[^>]*disabled/);
    expect(h).toMatch(/aria-label="클립 분할"[^>]*disabled/);
    expect(h).not.toContain('data-trim=');
  });
  it('invalid or partial marks show pennants but no band, ripple disabled', () => {
    const h = html({ workbench: wb({ marks: { inMs: 3000, outMs: 1000 } }) });
    expect(h).not.toContain('data-testid="tl-range"');
    expect(h).toContain('data-testid="tl-mark-out" data-ms="1000" data-invalid="true"');
    expect(h).toMatch(/aria-label="범위 리플 삭제"[^>]*disabled/);
    expect(html({ workbench: wb({ marks: { inMs: null, outMs: null } }) })).toMatch(/aria-label="범위 지우기"[^>]*disabled/);
  });
  it('clamps stale marks after reopening a shorter project and handles a 30-minute sequence', () => {
    const h = html({ workbench: wb({ marks: { inMs: 5000, outMs: 90000 } }) }); // sequence is 6000 ms
    expect(h).toContain('data-testid="tl-mark-out" data-ms="6000" data-invalid="true"');
    expect(h).not.toContain('data-testid="tl-range"'); // shared usableRange rejects an out-of-bounds mark
    expect(h).toMatch(/aria-label="범위 리플 삭제"[^>]*disabled/);
    const long = { ...project, clips: [{ id: 'L', assetId: 'b', inMs: 0, outMs: 1_800_000 }] } as unknown as EditorProject;
    const b = { id: 'b', name: 'long.mp4', durationMs: 1_800_000 } as EditorAsset;
    const lh = html({ project: long, assets: [b], time: 1_799_990, workbench: wb({ marks: { inMs: 60_000, outMs: 1_740_000 } }) });
    expect(lh).toContain('data-duration-ms="1680000"');
    expect(lh).toContain('data-time-ms="1799990"');
    expect(lh).toContain('30:00');
    const sp = indexSequence(long.clips, [b]);
    expect(bladeCut(sp, 1_799_990)).toBeNull();
    expect(bladeCut(sp, 900_000)?.ms).toBe(900_000);
  });
});

