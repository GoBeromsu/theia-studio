import { gradeFilters, videoFadeFilters } from '../../../../contracts/editor-grade.ts';
import type { EditorClip } from '../../../../contracts/editor.ts';

/** Colour for one clip segment, placed after framing + format=yuv420p and before overlays, graphics and captions:
 * grade and look in 8-bit R'G'B' (contracts/editor-grade.ts gradeFilters: the preview's maths), back to yuv420p
 * (FFmpeg keeps the source matrix across the RGB round trip), then the fades to/from black on the clip's own
 * output frames. Returns [] for a clip with no grade, look or video fade, so such a segment's graph and cache key
 * are what they were before colour existed. Never changes the frame count or timing. */
export function gradeAndFadeFilters(x: { clip: Pick<EditorClip, 'grade' | 'look' | 'videoFade'>; frames: number }): string[] {
  const grade = gradeFilters(x.clip);
  return [...(grade.length ? [...grade, 'format=yuv420p'] : []), ...videoFadeFilters(x.clip, x.frames)];
}
