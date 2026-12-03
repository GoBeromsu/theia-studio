import { describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { lintProject, readingChars } from '../src/editor/edit-lint.ts';

const base = (): EditorProject => ({ version: 1, title: 'My Own Agent', aspect: '16:9', muted: false, loudness: { targetLufs: -14 },
  clips: [{ id: 'a', assetId: 'x', inMs: 0, outMs: 10_000 }, { id: 'b', assetId: 'x', inMs: 20_000, outMs: 30_000 }], captions: [] });
const rules = (p: EditorProject, o = {}) => lintProject(p, o).map((f) => f.rule);

describe('lintProject', () => {
  it('a clean project has no findings', () => { expect(lintProject(base())).toEqual([]); });
  it('counts reading load: Hangul 1, Latin in a Korean line 0.5, spaces and punctuation 0', () => {
    expect(readingChars('옵시디언 AI, 4만')).toEqual({ chars: 4 + 1 + 1 + 1, korean: true });
    expect(readingChars('Hello, 42!')).toEqual({ chars: 7, korean: false });
  });
  it('flags fast, short and overlapping captions in sequence time and checks the English line too', () => {
    const p = base();
    p.captions = [{ id: 'k1', clipId: 'a', startMs: 0, endMs: 1000, text: '가나다라마바사아자차카타파하' }, { id: 'k2', clipId: 'a', startMs: 900, endMs: 1400, text: '네' },
      { id: 'k3', clipId: 'b', startMs: 21_000, endMs: 23_000, text: '좋아요' }];
    p.translations = { en: { k3: 'This English line is far too long to read in two seconds' } };
    const f = lintProject(p);
    expect(f.filter((x) => x.rule === 'caption_reading_speed').map((x) => x.id)).toEqual(['k1', 'k3']);
    expect(f.find((x) => x.rule === 'caption_too_short')).toMatchObject({ id: 'k2', at_ms: 900 });
    expect(f.find((x) => x.rule === 'caption_overlap')).toMatchObject({ id: 'k2' });
    expect(f.find((x) => x.id === 'k3')!.at_ms).toBe(11_000);
  });
  it('flags an opening card that repeats the title, short and colliding graphics, and too much full-frame explainer', () => {
    const p = base();
    p.graphics = [{ id: 'g1', clipId: 'a', startMs: 0, endMs: 3600, kind: 'hook', text: 'My Own Agent' }, { id: 'g2', clipId: 'a', startMs: 5000, endMs: 5800, kind: 'callout', text: 'Note' },
      { id: 'g3', clipId: 'b', startMs: 20_000, endMs: 30_000, kind: 'term', text: 'MCP', display: 'full' } as never, { id: 'g4', clipId: 'a', startMs: 5200, endMs: 9000, kind: 'callout', text: 'Second' },
      { id: 'g5', clipId: 'a', startMs: 500, endMs: 9900, kind: 'term', text: 'Skill', display: 'full' } as never];
    expect(rules(p)).toEqual(expect.arrayContaining(['opening_repeats_title', 'graphic_too_short', 'graphics_collide', 'explain_mode_share']));
    p.graphics[0]!.text = 'If the folder has 40,000 files';
    expect(rules(p)).not.toContain('opening_repeats_title');
  });
  it('flags flash cuts, a missing loudness target, a hot limiter and heavy processing; a muted project skips sound', () => {
    const p = base(); delete p.loudness; p.clips[0]!.outMs = 200; (p as { master?: object }).master = { limiterDb: -0.3 };
    p.clips[1]!.audio = { fx: { denoise: 0.9, comp: { thresholdDb: -20, ratio: 12, attackMs: 5, releaseMs: 80, makeupDb: 0 } } };
    expect(rules(p)).toEqual(expect.arrayContaining(['flash_cut', 'no_loudness_target', 'limiter_ceiling_high', 'denoise_heavy', 'compression_heavy']));
    p.muted = true; expect(rules(p)).toEqual(['flash_cut']);
  });
  it('checks thumbnail wording only when it is given', () => {
    const p = base();
    expect(rules(p, { thumbnailText: 'one two three four five six seven' })).toEqual(['thumbnail_too_many_words']);
    expect(rules(p, { thumbnailText: 'my own AGENT!' })).toEqual(['thumbnail_repeats_title']);
    expect(rules(p, { thumbnailText: 'Can AI find my notes?', videoTitle: 'Why I need my own agent' })).toEqual([]);
  });
});
