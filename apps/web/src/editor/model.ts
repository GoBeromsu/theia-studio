import {
  clipAt,
  durationOf,
  type EditorProject,
  type EditorAsset,
  type EditorClip,
  type EditorCaption,
} from '../../../../contracts/editor.ts';
import * as edit from '../../../../contracts/editor-edit.ts';
import { captionBounds } from '../../../../contracts/editor-edit.ts';
import { CAPTION_NEW_PROJECT_PRESET } from '../../../../contracts/editor-captions.ts';
/** The pure edit functions live in contracts/editor-edit.ts (one implementation for web and server). */
export { captionBounds, clipStart, duplicateClip, moveClip, removeClip, trimClip } from '../../../../contracts/editor-edit.ts';
export const uid = () => crypto.randomUUID();
/** A new project: captions start in the `word-pop` preset (bilingual-ready, word highlight). Saved projects
 * without `captionStyle` keep the legacy look; nothing rewrites them. */
export const emptyProject = (title = '제목 없는 프로젝트'): EditorProject => ({
  version: 1,
  title,
  aspect: '16:9',
  muted: false,
  clips: [],
  captions: [],
  captionStyle: { preset: CAPTION_NEW_PROJECT_PRESET },
});
/** The packaged 예제 keeps the look it always had (no captionStyle), so its saved copies stay byte-identical. */
export function sampleProject(assets: EditorAsset[]): EditorProject {
  const demo = emptyProject('해안선의 기록');
  delete demo.captionStyle;
  const captions = [
    '해안선을 따라 천천히 걷습니다.',
    '파도가 지나간 자리에 잠시 머뭅니다.',
    '바다 너머로 하루가 저물어 갑니다.',
  ];
  for (const [i, id] of ['shore-1', 'shore-2', 'shore-3'].entries()) {
    const a = assets.find((v) => v.id === id);
    if (!a) continue;
    const c = { id: `coast-clip-${i + 1}`, assetId: id, inMs: 0, outMs: a.durationMs };
    demo.clips.push(c);
    const start = Math.min(550, Math.floor(a.durationMs / 8)),
      end = Math.max(start + 1, Math.min(a.durationMs - 250, start + 4200));
    demo.captions.push({
      id: `coast-text-${i + 1}`,
      clipId: c.id,
      startMs: start,
      endMs: end,
      text: captions[i]!,
    });
  }
  return demo;
}
/** Web-originated splits use random ids; applyCommands passes derived ids to the same function. */
export const splitAt = (p: EditorProject, time: number): EditorProject => edit.splitAt(p, time, uid);
export function appendAsset(p: EditorProject, a: EditorAsset): { project: EditorProject; clip: EditorClip } {
  const clip = { id: uid(), assetId: a.id, inMs: 0, outMs: a.durationMs };
  return { clip, project: { ...p, clips: [...p.clips, clip] } };
}
export function newCaption(p: EditorProject, time: number): EditorCaption | null {
  const loc = clipAt(p, Math.min(Math.round(time), durationOf(p) - 1));
  if (!loc) return null;
  let start = Math.min(loc.sourceMs, loc.clip.outMs - 1);
  const existing = p.captions.filter((c) => c.clipId === loc.clip.id).sort((a, b) => a.startMs - b.startMs);
  for (const c of existing) if (start >= c.startMs && start < c.endMs) start = c.endMs;
  const end = captionBounds(p, loc.clip.id, start);
  return end && end - start >= 34
    ? { id: uid(), clipId: loc.clip.id, startMs: start, endMs: Math.min(end, start + 2500), text: '새 자막' }
    : null;
}
export function shortTime(ms: number) {
  const t = Math.max(0, Math.round(ms));
  return `${String(Math.floor(t / 60000)).padStart(2, '0')}:${String(Math.floor(t / 1000) % 60).padStart(2, '0')}`;
}
export function preciseTime(ms: number) {
  return `${shortTime(ms)}.${String(Math.floor((ms % 1000) / 10)).padStart(2, '0')}`;
}
