import { describe, expect, it } from 'vitest';
import {
  CAPTION_HIGHLIGHT, CAPTION_NEW_PROJECT_PRESET, CAPTION_PRESETS, WORD_MIN_MS, captionBaseline, captionSafeArea, captionWordTimes, captionWords, estimateWordTimes, fontChain, fontIndexFor,
  fontRuns, layoutCaption, resolveCaptionStyle, tableWidth, type CaptionFontMetrics, type CaptionMeasure,
} from '../editor-captions.ts';
import { rng } from './editor-pro-fixture.ts';

const em = (ch: string) => (/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af]/.test(ch) ? 1 : ch === ' ' ? 0.25 : 0.5);
const measure: CaptionMeasure = (text, _font, px) => Array.from(text).reduce((n, ch) => n + em(ch), 0) * px;
const HD = { w: 1920, h: 1080 }, SHORTS = { w: 1080, h: 1920 };

describe('estimateWordTimes', () => {
  it('splits the span in proportion to character counts, contiguous, in whole ms', () => {
    expect(estimateWordTimes('ab abcd ab', 1000, 3000)).toEqual([{ word: 'ab', startMs: 1000, endMs: 1500 }, { word: 'abcd', startMs: 1500, endMs: 2500 }, { word: 'ab', startMs: 2500, endMs: 3000 }]);
    expect(estimateWordTimes('  하나   둘셋 \n 넷  ', 0, 900).map((t) => [t.word, t.startMs, t.endMs])).toEqual([['하나', 0, 360], ['둘셋', 360, 720], ['넷', 720, 900]]);
    expect(estimateWordTimes('', 0, 1000)).toEqual([]);
    expect(estimateWordTimes('one', 5, 6)).toEqual([{ word: 'one', startMs: 5, endMs: 6 }]);
  });
  it('gives every word at least 120 ms when the span allows it, equal shares when it does not', () => {
    // 'a' would get 2000/21 = 95 ms: it is lifted to 120 and the long word pays for it.
    const t = estimateWordTimes('a abcdefghijklmnopqrst', 0, 2000);
    expect(t.map((x) => x.endMs - x.startMs)).toEqual([WORD_MIN_MS, 1880]);
    const many = estimateWordTimes('i i i abcdefghijklmnopqrstuvwxyz i', 0, 1000);
    expect(many.map((x) => x.endMs - x.startMs)).toEqual([120, 120, 120, 520, 120]);
    expect(estimateWordTimes('aa bbbbbbbb cc', 0, 300).map((x) => x.endMs - x.startMs)).toEqual([100, 100, 100]);
    expect(estimateWordTimes('a b', 10, 10)).toEqual([{ word: 'a', startMs: 10, endMs: 10 }, { word: 'b', startMs: 10, endMs: 10 }]);
  });
  it('holds its invariants on random input and never changes its answer', () => {
    const next = rng(11), pool = ['a', '나', 'word', '단어를', 'highlighting', 'I', '그리고요', 'x1'];
    for (let n = 0; n < 400; n++) {
      const text = Array.from({ length: 1 + Math.floor(next() * 9) }, () => pool[Math.floor(next() * pool.length)]).join(' ');
      const start = Math.floor(next() * 5000), end = start + Math.floor(next() * 6000);
      const t = estimateWordTimes(text, start, end), words = text.split(' ');
      expect(t.map((x) => x.word)).toEqual(words);
      expect(t[0]!.startMs).toBe(start); expect(t.at(-1)!.endMs).toBe(end);
      for (let i = 0; i < t.length; i++) {
        expect(Number.isInteger(t[i]!.startMs) && Number.isInteger(t[i]!.endMs) && t[i]!.endMs >= t[i]!.startMs).toBe(true);
        if (i) expect(t[i]!.startMs).toBe(t[i - 1]!.endMs);
        if (end - start >= WORD_MIN_MS * words.length) expect(t[i]!.endMs - t[i]!.startMs, text).toBeGreaterThanOrEqual(WORD_MIN_MS - 1);
      }
      expect(estimateWordTimes(text, start, end)).toEqual(t);
    }
  });
});

describe('word-pop and frost', () => {
  it('are the owner’s two looks; the first eight presets keep their numbers', () => {
    expect(CAPTION_NEW_PROJECT_PRESET).toBe('word-pop');
    expect(resolveCaptionStyle({ preset: 'word-pop' })).toMatchObject({ weight: 700, sizePct: 5.2, background: 'none', stroke: 5, accent: CAPTION_HIGHLIGHT, bilingual: true, highlight: true, secondScale: 1, lines: 2, align: 'center' });
    expect(resolveCaptionStyle({ preset: 'frost' })).toMatchObject({ weight: 500, background: 'box', backgroundColor: '#000000', backgroundOpacity: 0.42, stroke: 0, highlight: false, bilingual: false, align: 'left', lines: 2 });
    for (const p of CAPTION_PRESETS.slice(0, 8)) expect(p.style, p.id).toMatchObject({ highlight: false, tracking: 0, lineHeight: 1.25, padX: 0.4, padY: 0.2, radius: 0.15, secondScale: 0.75, portraitScale: 1, align: 'center' });
    // The contract numbers the first presets always had (frozen here so new fields cannot move them).
    const l = layoutCaption('가나다라 마바사', { preset: 'subtitle-box' }, HD, measure);
    expect([l.fontPx, l.lines[0]!.height, l.boxes[0]]).toEqual([45, 56, { x: 779, y: 920, width: 363, height: 74, radius: 7 }]);
    expect(layoutCaption('가나다', { preset: 'creator-bold' }, SHORTS, measure).strokePx).toBe(8.9);
  });
  it('word-pop: one long line, the two languages the same size, smaller type and stroke on Shorts', () => {
    const en = 'why she matters: she spent years building the React Compiler', ko = '그녀가 중요한 이유예요. 몇 년간 React Compiler를 만들었기에';
    const l = layoutCaption(en, { preset: 'word-pop' }, HD, measure, ko);
    expect(l.lines.map((x) => [x.role, x.fontPx, x.height])).toEqual([['primary', 56, 63], ['secondary', 56, 63]]);
    expect(l.strokePx).toBe(5);
    // Tracking -0.015 em per character narrows the line.
    expect(l.lines[0]!.width).toBe(Math.ceil(measure(en, '', 56) - 0.015 * 56 * en.length));
    expect(l.bounds.y + l.bounds.height).toBe(captionSafeArea(HD).y + captionSafeArea(HD).height);
    const s = layoutCaption(en, { preset: 'word-pop' }, SHORTS, measure, ko);
    expect([s.fontPx, s.strokePx]).toEqual([62, 5.5]);
    expect(s.lines.every((x) => x.x >= s.safe.x && x.x + x.width <= s.safe.x + s.safe.width)).toBe(true);
  });
  it('frost: a left-anchored rounded box with left-aligned lines', () => {
    const l = layoutCaption('So the way I use Neovim has changed a lot: these days I mainly use it to review code', { preset: 'frost' }, HD, measure);
    expect(l.fontPx).toBe(35);
    expect(l.lines).toHaveLength(2);
    expect(l.boxes).toHaveLength(1);
    const box = l.boxes[0]!;
    expect([box.x, box.radius, box.y + box.height]).toEqual([l.safe.x, 35, l.safe.y + l.safe.height]);
    expect(l.lines.map((x) => x.x)).toEqual([box.x + 32, box.x + 32]);
    expect(box.width).toBe(Math.max(...l.lines.map((x) => x.width)) + 64);
    expect(l.lines[0]!.y - box.y).toBe(25);
  });
  it('captionWords: one box per word of the first language, where the text is', () => {
    const l = layoutCaption('ab 가나 cd', { preset: 'word-pop', maxCharsPerLine: 42 }, HD, measure, '번역 줄');
    const words = captionWords(l, measure), line = l.lines[0]!;
    expect(words.map((w) => w.text)).toEqual(['ab', '가나', 'cd']);
    const w = (t: string) => measure(t, '', 56) - 0.015 * 56 * Array.from(t).length;
    expect(words[1]).toEqual({ text: '가나', line: 0, x: Math.round(line.x + w('ab ')) - 8, y: Math.round(line.y + (line.height - 65) / 2), width: Math.ceil(w('가나')) + 16, height: 65, radius: 6 });
    expect(words[0]!.x).toBe(line.x - 8);
    expect(captionWordTimes(words, 0, 900).map((t) => t.word)).toEqual(['ab', '가나', 'cd']);
    // Two lines: words continue on the second line; other presets have no word boxes.
    const two = layoutCaption('하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉 열 열하나 열둘 열셋 열넷 열다섯 열여섯 열일곱 열여덟 열아홉 스물 스물하나 스물둘 스물셋', { preset: 'word-pop' }, SHORTS, measure);
    expect(new Set(captionWords(two, measure).map((x) => x.line)).size).toBe(two.lines.length);
    expect(captionWords(layoutCaption('ab cd', { preset: 'frost' }, HD, measure), measure)).toEqual([]);
    expect(captionBaseline({ y: 100, height: 60, fontPx: 40 }, { ascent: 1, descent: 0.25 })).toBe(145);
  });
});

describe('font chain and table measurer', () => {
  const f = (familyId: string, weight: number, id = `${familyId}-${weight}`) => ({ id, familyId, family: familyId, weight });
  const fonts = [f('pretendard', 400), f('pretendard', 700), f('pretendard', 800), f('inter', 400), f('inter', 700), f('ibm-plex-sans-kr', 400), f('ibm-plex-sans-kr', 700), f('mine-1234abcd', 300, 'mine-1234abcd')];
  it('resolves a family to its nearest weight, an exact id to that file, then the fallback families', () => {
    expect(fontChain(fonts, 'pretendard', 800).map((x) => x.id)).toEqual(['pretendard-800', 'ibm-plex-sans-kr-700']);
    expect(fontChain(fonts, 'inter', 500).map((x) => x.id)).toEqual(['inter-400', 'pretendard-400', 'ibm-plex-sans-kr-400']);
    expect(fontChain(fonts, 'inter', 550).map((x) => x.id)).toEqual(['inter-700', 'pretendard-700', 'ibm-plex-sans-kr-700']);
    expect(fontChain(fonts, 'inter-700', 400).map((x) => x.id)).toEqual(['inter-700', 'pretendard-700', 'ibm-plex-sans-kr-700']);
    expect(fontChain(fonts, 'mine-1234abcd', 800).map((x) => x.id)).toEqual(['mine-1234abcd', 'pretendard-400', 'ibm-plex-sans-kr-400']);
    expect(fontChain(fonts, 'gone', 700).map((x) => x.id)).toEqual(['pretendard-700', 'ibm-plex-sans-kr-700']);
    expect(fontChain([], 'pretendard', 400)).toEqual([]);
  });
  const latin: CaptionFontMetrics = { unitsPerEm: 1000, ascent: 900, descent: 250, advances: [0x20, 0x20, 250, 0x41, 0x5a, 600, 0x61, 0x7a, 500] };
  const hangul: CaptionFontMetrics = { unitsPerEm: 2048, ascent: 1900, descent: 500, advances: [0x20, 0x20, 512, 0xac00, 0xd7a3, 1792] };
  it('sums advances per font, falling through the chain per character', () => {
    expect(tableWidth('Ab c', [latin], 100)).toBeCloseTo(60 + 50 + 25 + 50, 9);
    expect(tableWidth('Ab 가', [latin, hangul], 100)).toBeCloseTo(60 + 50 + 25 + 87.5, 9);
    expect(fontIndexFor([latin, hangul], 0xac00)).toBe(1);
    expect(fontIndexFor([latin, hangul], 0x4e00)).toBe(-1);
    // Nothing has it: 1 em for wide characters, 0.6 em otherwise, 0 for invisible ones.
    expect(tableWidth('漢1\u200b', [latin, hangul], 100)).toBeCloseTo(100 + 60, 9);
    expect(tableWidth('', [latin], 100)).toBe(0);
    expect(tableWidth('abc', [], 10)).toBeCloseTo(18, 9);
  });
  it('cuts text into font runs; spaces stay with the run before them', () => {
    expect(fontRuns('Ab 가나 cd', [latin, hangul])).toEqual([{ text: 'Ab ', font: 0 }, { text: '가나 ', font: 1 }, { text: 'cd', font: 0 }]);
    expect(fontRuns('漢 a', [latin, hangul])).toEqual([{ text: '漢 ', font: -1 }, { text: 'a', font: 0 }]);
    expect(fontRuns('', [latin])).toEqual([]);
  });
  it('is monotonic: a longer string is never narrower', () => {
    const next = rng(5), pool = Array.from('abcXYZ 가나다 漢1');
    for (let n = 0; n < 300; n++) {
      const text = Array.from({ length: Math.floor(next() * 20) }, () => pool[Math.floor(next() * pool.length)]).join('');
      expect(tableWidth(text + pool[Math.floor(next() * pool.length)], [latin, hangul], 48)).toBeGreaterThanOrEqual(tableWidth(text, [latin, hangul], 48));
    }
  });
});
