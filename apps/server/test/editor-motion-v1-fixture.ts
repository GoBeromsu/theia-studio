import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorProject } from '../../../contracts/editor.ts';
import { motionFilters } from '../src/editor/render-motion.ts';

/** A version-1 project using only the three original kinds and no `style`: the byte-compat reference. */
export const v1Project = (aspect: EditorProject['aspect']): EditorProject => ({
  version: 1, title: 'v1', aspect, muted: false,
  clips: [{ id: 'lead', assetId: 'a', inMs: 0, outMs: 300 }, { id: 'main', assetId: 'a', inMs: 200, outMs: 2400 }],
  captions: [],
  graphics: [
    { id: 'g-title', clipId: 'main', kind: 'title', text: 'Cutroom 모션 タイトル 標題', startMs: 200, endMs: 1000 },
    { id: 'g-lower', clipId: 'main', kind: 'lower-third', text: '고범수 · Beomsu Koh — 서비스를 만들고 일과 삶을 기록합니다 Building software', startMs: 1000, endMs: 1800 },
    { id: 'g-call', clipId: 'main', kind: 'callout', text: '구독 Subscribe 登録', startMs: 1800, endMs: 2400 },
    { id: 'g-short', clipId: 'lead', kind: 'title', text: 'Hi', startMs: 100, endMs: 200 },
  ],
});
/** Filter text + the text data files FFmpeg would read, with the host font name masked. */
export async function v1Filters(p: EditorProject) {
  const dir = await mkdtemp(join(tmpdir(), 'cutroom-v1-'));
  try {
    let offset = 0; const filters: string[][] = [];
    for (const [i, clip] of p.clips.entries()) {
      filters.push((await motionFilters(p, clip, offset, dir, i)).map(f => f.replace(/font='[^']*'/, "font='<font>'")));
      offset += clip.outMs - clip.inMs;
    }
    const files: Record<string, string> = {};
    for (const name of (await readdir(dir)).sort()) files[name] = await readFile(join(dir, name), 'utf8');
    return { filters, files };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
