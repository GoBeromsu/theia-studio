import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { CutDesk, activeLineId, cutLines, filterLines, rangeState } from './CutDesk.tsx';

const base: EditorProject = {
  version: 1, title: 't', aspect: '16:9', muted: false,
  clips: [{ id: 'a', assetId: 'x', inMs: 1000, outMs: 4000 }, { id: 'b', assetId: 'x', inMs: 10000, outMs: 12000 }],
  captions: [
    { id: 'c2', clipId: 'b', startMs: 10000, endMs: 11000, text: 'Second Step' },
    { id: 'c1', clipId: 'a', startMs: 1500, endMs: 2500, text: 'hello world' },
  ],
};
const noop = () => {};
const props: Parameters<typeof CutDesk>[0] = { project: base, time: 600, marks: { inMs: null, outMs: null }, readonly: false, onSeek: noop, onSetRange: noop, onMark: noop, onClear: noop, onRipple: noop, onPreview: noop, previewing: false, onAgent: noop };
const html = (p: Partial<Parameters<typeof CutDesk>[0]> = {}) => renderToStaticMarkup(<CutDesk {...props} {...p} />);

describe('CutDesk', () => {
  it('uses actual captions mapped to sequence time, sorted, nothing synthesized', () => {
    expect(cutLines(base)).toEqual([
      { id: 'c1', text: 'hello world', startMs: 500, endMs: 1500 },
      { id: 'c2', text: 'Second Step', startMs: 3000, endMs: 4000 },
    ]);
  });
  it('searches case-insensitively and finds the active line', () => {
    const l = cutLines(base);
    expect(filterLines(l, ' STEP ').map((x) => x.id)).toEqual(['c2']);
    expect(filterLines(l, '')).toHaveLength(2);
    expect(activeLineId(l, 600)).toBe('c1');
    expect(activeLineId(l, 2000)).toBeNull();
  });
  it('validates range: incomplete, inverted, entire, readonly', () => {
    expect(rangeState(5000, null, 100, false)).toMatchObject({ ok: false, reason: 'incomplete' });
    expect(rangeState(5000, 300, 300, false)).toMatchObject({ reason: 'inverted' });
    expect(rangeState(5000, 0, 5000, false)).toMatchObject({ reason: 'entire' });
    expect(rangeState(5000, 100, 200, true)).toMatchObject({ reason: 'readonly' });
    expect(rangeState(5000, 0, 4000, false)).toMatchObject({ ok: true, durMs: 4000 });
  });
  it('matches Studio usableRange: exact ms marks, no snapping; outside and entire rejected', () => {
    expect(rangeState(5000, 1010, 2020, false)).toEqual({ ok: true, durMs: 1010, startMs: 1010, endMs: 2020 });
    expect(rangeState(5000, 1001, 1002, false)).toMatchObject({ ok: true, durMs: 1 });
    expect(rangeState(5000, -5, 100, false).ok).toBe(false);
    expect(rangeState(5000, 100, 5001, false).ok).toBe(false);
    expect(rangeState(5000, 0, 5000, false).ok).toBe(false);
  });
  it('shows exact millisecond marks and duration', () => {
    const h = html({ marks: { inMs: 1010, outMs: 2020 } });
    expect(h).toContain('00:01.010');
    expect(h).toContain('00:02.020');
    expect(h).toContain('1.010초');
  });
  it('renders accessible rows, active state and disabled ripple without a range', () => {
    const h = html();
    expect(h).toContain('aria-current="true"');
    expect(h).toContain('이 줄을 In/Out으로 선택: hello world');
    expect(h).toMatch(/data-testid="cut-ripple"[^>]*disabled/);
  });
  it('enables ripple with duration for a valid partial range', () => {
    const h = html({ marks: { inMs: 500, outMs: 1500 } });
    expect(h).toContain('1.000초');
    expect(h).not.toMatch(/data-testid="cut-ripple"[^>]*disabled/);
  });
  it('disables ripple for the entire range', () => {
    expect(html({ marks: { inMs: 0, outMs: 5000 } })).toMatch(/data-testid="cut-ripple"[^>]*disabled/);
  });
  it('explains local auto-caption when there are no captions', () => {
    const h = html({ project: { ...base, captions: [] } });
    expect(h).toContain('cut-no-captions');
    expect(h).toContain('자동 자막');
    expect(h).not.toContain('cut-search');
  });
});
