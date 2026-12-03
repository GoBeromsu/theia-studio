import { describe, expect, it } from 'vitest';
import { durationOf, sequenceMarkers, validMarkerLabel, validateEditorProjectShape, type EditorProject } from '../editor.ts';
import { duplicateClip, moveClip, removeClip, splitAt, trimClip, withMarkers, type MakeId } from '../editor-edit.ts';
import { cutRange } from '../editor-range.ts';

const freeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
// a: seq [0,3000)  b: seq [3000,5000)
const base = (): EditorProject => ({
  version: 1, title: 'film', aspect: '16:9', muted: false,
  clips: [
    { id: 'a', assetId: 'aa', inMs: 1000, outMs: 4000, framing: { zoom: 1.5, x: 0.5, y: 0.5 }, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 400 } },
    { id: 'b', assetId: 'bb', inMs: 7000, outMs: 9000 },
  ],
  captions: [{ id: 'cap1', clipId: 'a', startMs: 1500, endMs: 3500, text: 'spans' }],
  graphics: [{ id: 'g1', clipId: 'a', kind: 'title', text: 'Title', startMs: 1200, endMs: 3900 }],
  markers: [
    { id: 'm1', clipId: 'a', atMs: 1000, label: 'start of a' },
    { id: 'm2', clipId: 'a', atMs: 3000, label: 'late in a' },
    { id: 'm3', clipId: 'b', atMs: 8000, label: '' },
  ],
});
const derive: MakeId = (kind, id, at) => `${id}_${kind}_${at}`;
const marks = (p: EditorProject) => sequenceMarkers(p).map((m) => [m.id, m.clipId, m.atMs, m.seqMs]);

describe('marker and loudness validation', () => {
  const p = base();
  it('accepts markers inside their clip (half-open) and the three loudness targets', () => {
    expect(validateEditorProjectShape(p)).toBe(true);
    for (const targetLufs of [-14, -16, -23]) expect(validateEditorProjectShape({ ...p, loudness: { targetLufs } })).toBe(true);
    expect(validateEditorProjectShape({ ...p, markers: [] })).toBe(true);
    expect(validateEditorProjectShape({ ...p, markers: [{ ...p.markers![0]!, atMs: 3999 }] })).toBe(true);
  });
  it('rejects bad markers and bad loudness', () => {
    const m = p.markers![0]!;
    const bad: unknown[] = [
      {}, null, [m, m], [{ ...m, clipId: 'gone' }], [{ ...m, atMs: 999 }], [{ ...m, atMs: 4000 }], [{ ...m, atMs: 1.5 }],
      [{ ...m, id: 'bad id' }], [{ ...m, label: 'x'.repeat(81) }], [{ ...m, label: 'two\nlines' }], [{ ...m, label: 5 }], [{ id: 'm', clipId: 'a', atMs: 1000 }],
      Array.from({ length: 201 }, (_, i) => ({ ...m, id: `m${i}` })),
    ];
    for (const markers of bad) expect(validateEditorProjectShape({ ...p, markers }), JSON.stringify(markers)?.slice(0, 80)).toBe(false);
    for (const loudness of [null, {}, { targetLufs: -15 }, { targetLufs: '-14' }, { targetLufs: -14, extra: 1 }, -14])
      expect(validateEditorProjectShape({ ...p, loudness }), JSON.stringify(loudness)).toBe(false);
    expect(validateEditorProjectShape({ ...p, markers: Array.from({ length: 200 }, (_, i) => ({ ...m, id: `m${i}` })) })).toBe(true);
  });
  it('labels are 0..80 code points on one line', () => {
    expect(validMarkerLabel('')).toBe(true);
    expect(validMarkerLabel('가'.repeat(80))).toBe(true);
    expect(validMarkerLabel('😀'.repeat(80))).toBe(true);
    expect(validMarkerLabel('가'.repeat(81))).toBe(false);
    expect(validMarkerLabel('a\u202eb')).toBe(false);
    expect(validMarkerLabel(undefined)).toBe(false);
  });
  it('sequenceMarkers maps to sequence time, sorts, and drops orphans and out-of-range markers', () => {
    expect(marks(p)).toEqual([['m1', 'a', 1000, 0], ['m2', 'a', 3000, 2000], ['m3', 'b', 8000, 4000]]);
    expect(marks(moveClip(p, 'b', 0))).toEqual([['m3', 'b', 8000, 1000], ['m1', 'a', 1000, 2000], ['m2', 'a', 3000, 4000]]);
    expect(sequenceMarkers({ clips: p.clips })).toEqual([]);
    expect(sequenceMarkers({ clips: p.clips, markers: [{ id: 'x', clipId: 'gone', atMs: 0, label: '' }, { id: 'y', clipId: 'a', atMs: 4000, label: '' }] })).toEqual([]);
  });
  it('withMarkers omits an empty list and keeps the key position otherwise', () => {
    expect('markers' in withMarkers(p, [])).toBe(false);
    expect('markers' in withMarkers(p, undefined)).toBe(false);
    const withLoudness = { ...p, loudness: { targetLufs: -14 as const } };
    expect(Object.keys(withMarkers(withLoudness, p.markers))).toEqual(Object.keys(withLoudness));
  });
});

describe('edits carry markers, audio and framing', () => {
  it('split: markers at or after the cut move to the tail; fade-in stays on the head, fade-out on the tail', () => {
    const p = freeze(base());
    const next = splitAt(p, 2000, derive); // source 3000 of clip a
    expect(validateEditorProjectShape(next)).toBe(true);
    expect(next.clips.map((c) => [c.id, c.inMs, c.outMs, c.audio, c.framing?.zoom])).toEqual([
      ['a', 1000, 3000, { gainDb: -3, fadeInMs: 500 }, 1.5],
      ['a_clip_3000', 3000, 4000, { gainDb: -3, fadeOutMs: 400 }, 1.5],
      ['b', 7000, 9000, undefined, undefined],
    ]);
    expect(marks(next)).toEqual([['m1', 'a', 1000, 0], ['m2', 'a_clip_3000', 3000, 2000], ['m3', 'b', 8000, 4000]]);
    expect(next.captions.map((c) => [c.id, c.clipId])).toEqual([['cap1', 'a'], ['cap1_caption_3000', 'a_clip_3000']]);
    expect(next.graphics!.map((g) => [g.id, g.clipId])).toEqual([['g1', 'a'], ['g1_graphic_3000', 'a_clip_3000']]);
    expect(splitAt(p, 2000, derive)).toEqual(next);
  });
  it('split clamps each fade to its own piece', () => {
    const next = splitAt(freeze(base()), 300, derive); // head 300 ms, tail 2700 ms
    expect(next.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 300 });
    expect(next.clips[1]!.audio).toEqual({ gainDb: -3, fadeOutMs: 400 });
    const late = splitAt(freeze(base()), 2800, derive); // tail 200 ms
    expect(late.clips[1]!.audio).toEqual({ gainDb: -3, fadeOutMs: 200 });
    expect(validateEditorProjectShape(late)).toBe(true);
  });
  it('split leaves a project without markers or audio without those keys', () => {
    const { markers: _m, ...plain } = base();
    plain.clips = plain.clips.map(({ audio: _a, ...c }) => c);
    const next = splitAt(freeze(plain), 2000, derive);
    expect('markers' in next).toBe(false);
    expect(next.clips.every((c) => !('audio' in c))).toBe(true);
  });
  it('range cut inside one clip: head/tail fade ownership, markers follow or drop', () => {
    const p = freeze(base());
    const next = cutRange(p, 1500, 2500); // removes source [2500,3500) of a, so m2 (3000) is removed
    expect(durationOf(next)).toBe(4000);
    expect(next.clips.map((c) => [c.id, c.inMs, c.outMs, c.audio])).toEqual([
      ['a', 1000, 2500, { gainDb: -3, fadeInMs: 500 }],
      ['a_c3500', 3500, 4000, { gainDb: -3, fadeOutMs: 400 }],
      ['b', 7000, 9000, undefined],
    ]);
    expect(marks(next)).toEqual([['m1', 'a', 1000, 0], ['m3', 'b', 8000, 3000]]);
    expect(cutRange(p, 1500, 2500)).toEqual(next);
    const keep = cutRange(p, 500, 1000); // removes source [1500,2000): m2 moves to the tail fragment
    expect(marks(keep)).toEqual([['m1', 'a', 1000, 0], ['m2', 'a_c2000', 3000, 1500], ['m3', 'b', 8000, 3500]]);
    expect(keep.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 500 });
  });
  it('range cut that only shortens a clip keeps both fades (clamped) and drops removed markers', () => {
    const p = freeze(base());
    const head = cutRange(p, 0, 2500); // a keeps source [3500,4000) under its own id
    expect(head.clips[0]).toMatchObject({ id: 'a', inMs: 3500, outMs: 4000, audio: { gainDb: -3, fadeInMs: 500 } });
    expect(marks(head)).toEqual([['m3', 'b', 8000, 1500]]);
    const across = cutRange(p, 2700, 3500); // a loses its last 300 ms, b its first 500 ms
    expect(across.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 500, fadeOutMs: 400 });
    expect(marks(across)).toEqual([['m1', 'a', 1000, 0], ['m2', 'a', 3000, 2000], ['m3', 'b', 8000, 3200]]);
    const gone = cutRange(p, 3000, 5000); // clip b removed whole
    expect(marks(gone)).toEqual([['m1', 'a', 1000, 0], ['m2', 'a', 3000, 2000]]);
    for (const x of [head, across, gone]) expect(validateEditorProjectShape(x)).toBe(true);
  });
  it('range cut omits the markers key when none survive', () => {
    const p = base();
    p.markers = [p.markers![2]!];
    expect('markers' in cutRange(freeze(p), 3000, 5000)).toBe(false);
  });
  it('trim crops markers and clamps fades; delete drops the clip’s markers', () => {
    const p = freeze(base());
    const next = trimClip(p, 'a', 2000, 2600, 10_000);
    expect(next.clips[0]).toMatchObject({ inMs: 2000, outMs: 2600, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 100 } });
    expect(marks(next)).toEqual([['m3', 'b', 8000, 1600]]);
    expect(validateEditorProjectShape(next)).toBe(true);
    const cut = removeClip(p, 'a');
    expect(marks(cut)).toEqual([['m3', 'b', 8000, 1000]]);
    expect('markers' in removeClip(cut, 'b')).toBe(false);
    expect(removeClip(p, 'zz')).toBe(p);
  });
  it('duplicate copies captions, graphics, markers, audio and framing right after the original', () => {
    const p = freeze(base());
    const next = duplicateClip(p, 'a', (kind, id) => `${id}_${kind}_copy`);
    expect(validateEditorProjectShape(next)).toBe(true);
    expect(next.clips.map((c) => c.id)).toEqual(['a', 'a_clip_copy', 'b']);
    expect(next.clips[1]).toEqual({ ...p.clips[0], id: 'a_clip_copy' });
    expect(next.captions).toEqual([p.captions[0], { ...p.captions[0], id: 'cap1_caption_copy', clipId: 'a_clip_copy' }]);
    expect(next.graphics).toEqual([p.graphics![0], { ...p.graphics![0], id: 'g1_graphic_copy', clipId: 'a_clip_copy' }]);
    expect(next.markers!.map((m) => [m.id, m.clipId])).toEqual([['m1', 'a'], ['m1_marker_copy', 'a_clip_copy'], ['m2', 'a'], ['m2_marker_copy', 'a_clip_copy'], ['m3', 'b']]);
    expect(durationOf(next)).toBe(8000);
    expect(duplicateClip(p, 'zz', derive)).toBe(p);
  });
});
