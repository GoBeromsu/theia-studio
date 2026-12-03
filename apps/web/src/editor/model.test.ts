import { describe, expect, it } from 'vitest';
import {
  clipAt,
  durationOf,
  sequenceCaptions,
  validateEditorProjectShape,
  type EditorAsset,
  type EditorProject,
} from '../../../../contracts/editor.ts';
import { appendAsset, emptyProject, moveClip, newCaption, removeClip, sampleProject, splitAt, trimClip } from './model.ts';
const p: EditorProject = {
  ...emptyProject('film'),
  clips: [
    { id: 'a', assetId: 'aa', inMs: 1000, outMs: 4000 },
    { id: 'b', assetId: 'bb', inMs: 7000, outMs: 9000 },
  ],
  captions: [
    { id: 'c', clipId: 'a', startMs: 2500, endMs: 3250, text: 'first' },
    { id: 'd', clipId: 'b', startMs: 7400, endMs: 7800, text: 'next' },
  ],
};
describe('non-destructive edit model', () => {
  it('maps source and sequence time including cut boundaries', () => {
    expect(clipAt(p, 2999)?.sourceMs).toBe(3999);
    expect(clipAt(p, 3000)).toMatchObject({ index: 1, offsetMs: 3000, sourceMs: 7000 });
    expect(clipAt(p, 9000)?.sourceMs).toBe(9000);
    expect(durationOf(p)).toBe(5000);
  });
  it('splits crossing captions at the same source frame without modifying input', () => {
    const next = splitAt(p, 2000);
    expect(next.clips).toHaveLength(3);
    expect(next.captions).toHaveLength(3);
    expect(sequenceCaptions(next).map((c) => [c.seqStartMs, c.seqEndMs])).toEqual([
      [1500, 2000],
      [2000, 2250],
      [3400, 3800],
    ]);
    expect(validateEditorProjectShape(next)).toBe(true);
    expect(p.clips).toHaveLength(2);
    expect(splitAt(p, 3000)).toBe(p);
  });
  it('trims source-local text and ripples all later sequence positions', () => {
    const next = trimClip(p, 'a', 2000, 3000, 7000);
    expect(sequenceCaptions(next).map((c) => [c.seqStartMs, c.seqEndMs])).toEqual([
      [500, 1000],
      [1400, 1800],
    ]);
    expect(validateEditorProjectShape(next)).toBe(true);
    expect(trimClip(p, 'a', 4000, 4001, 7000)).toBe(p);
  });
  it('reorder and delete keep text attached to the right clip', () => {
    const next = moveClip(p, 'b', 0);
    expect(sequenceCaptions(next).map((c) => c.text)).toEqual(['next', 'first']);
    const cut = removeClip(next, 'b');
    expect(sequenceCaptions(cut)[0]?.seqStartMs).toBe(1500);
    expect(validateEditorProjectShape(cut)).toBe(true);
  });
  it('adds a new independent instance of an asset and finds a non-overlapping cue slot', () => {
    const next = appendAsset(p, { id: 'aa', durationMs: 3500 } as EditorAsset);
    expect(next.clip.id).not.toBe('a');
    expect(next.project.clips[2]).toMatchObject({ assetId: 'aa', inMs: 0, outMs: 3500 });
    expect(newCaption(p, 1520)).toMatchObject({ clipId: 'a', startMs: 3250, endMs: 4000 });
  });
  it('rejects invalid snapshots, duplicate ids, dangling cues, out-of-trim text and invalid integers', () => {
    for (const x of [
      { ...p, title: ' ' },
      { ...p, aspect: '2:1' },
      { ...p, clips: [p.clips[0], p.clips[0]] },
      { ...p, captions: [{ ...p.captions[0], clipId: 'gone' }] },
      { ...p, captions: [{ ...p.captions[0], endMs: 4100 }] },
      { ...p, clips: [{ ...p.clips[0], inMs: NaN }] },
    ])
      expect(validateEditorProjectShape(x)).toBe(false);
  });
});
describe('caption look of new and old projects', () => {
  it('a new project starts in word-pop; the packaged example keeps the legacy look', () => {
    expect(emptyProject().captionStyle).toEqual({ preset: 'word-pop' });
    expect(validateEditorProjectShape(emptyProject())).toBe(true);
    const demo = sampleProject([{ id: 'shore-1', durationMs: 5000 } as never]);
    expect('captionStyle' in demo).toBe(false);
    expect(demo.clips).toHaveLength(1);
  });
});
