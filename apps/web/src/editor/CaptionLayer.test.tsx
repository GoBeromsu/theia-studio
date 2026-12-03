import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { captionWordTimes, captionWords, layoutCaption, tableWidth, type CaptionFontMetrics, type CaptionMeasure, type EditorCaptionStyle } from '../../../../contracts/editor-captions.ts';
import { frameAt, frameMs } from '../../../../contracts/editor-clock.ts';
import { CaptionLayer } from './CaptionLayer.tsx';
import { captionDrawAt, estimateWidth, styleChain, styleMeasure, type FontBook } from './captionStyle.ts';

/** A synthetic font: Latin 520, space 260, Hangul 900 units of 1000; ascent 950, descent 250. */
const table: CaptionFontMetrics = { unitsPerEm: 1000, ascent: 950, descent: 250, advances: [0x20, 0x20, 260, 0x21, 0x7e, 520, 0xac00, 0xd7a3, 900] };
const narrow: CaptionFontMetrics = { ...table, advances: [0x20, 0x20, 200, 0x21, 0x7e, 400] };
const fonts = [400, 500, 700, 800].flatMap((weight) => [{ id: `pretendard-${weight}`, familyId: 'pretendard', family: 'Pretendard', weight, url: `/api/editor/fonts/pretendard-${weight}/file` }, { id: `inter-${weight}`, familyId: 'inter', family: 'Inter', weight }]);
const book: FontBook = { fonts, metrics: new Map(fonts.map((f) => [f.id, f.familyId === 'inter' ? narrow : table])) };
const measure: CaptionMeasure = (text, _f, px) => tableWidth(text, [table], px);
const project = (captionStyle: EditorCaptionStyle | undefined, text: string, more: Partial<EditorProject> = {}): EditorProject => ({
  version: 1, id: 'p', title: 'p', aspect: '16:9', muted: false, clips: [{ id: 'a', assetId: 'x', inMs: 0, outMs: 1000 }, { id: 'b', assetId: 'x', inMs: 2000, outMs: 6000 }],
  captions: [{ id: 'k', clipId: 'b', startMs: 2000, endMs: 6000, text }], ...(captionStyle ? { captionStyle } : {}), ...more,
} as EditorProject);
const HD = { w: 1920, h: 1080 };
const lines = (html: string) => [...html.matchAll(/<text[^>]*data-role="(\w+)"[^>]*x="([\d.]+)" y="([\d.]+)" font-size="(\d+)"[^>]*>([^<]*)<\/text>/g)].map((m) => ({ role: m[1], x: Number(m[2]), y: Number(m[3]), px: Number(m[4]), text: m[5] }));

describe('CaptionLayer', () => {
  const long = '긴 자막은 계약의 줄바꿈 규칙대로 두 줄로 나뉘어야 하고 미리보기와 내보내기가 같은 자리에서 끊어져야 합니다 정말로요';
  it('breaks lines exactly where the contract does, for every preset and both aspects', () => {
    for (const preset of ['creator-bold', 'documentary', 'subtitle-box', 'karaoke-pill', 'minimal-lower', 'shorts-center', 'frost', 'word-pop']) for (const aspect of ['16:9', '9:16'] as const) {
      const p = { ...project({ preset }, long), aspect }, frame = aspect === '16:9' ? HD : { w: 1080, h: 1920 };
      const want = layoutCaption(long, { preset }, frame, measure);
      const html = renderToStaticMarkup(<CaptionLayer project={p} timeMs={2000} book={book}/>);
      expect(html, preset).toContain(`viewBox="0 0 ${frame.w} ${frame.h}"`);
      expect(html).toContain('data-metrics="font"');
      expect(lines(html).map((l) => [l.text, l.x, l.px]), `${preset} ${aspect}`).toEqual(want.lines.map((l) => [l.text, l.x, l.fontPx]));
      expect((html.match(/data-part="box"/g) ?? []).length).toBe(want.boxes.length);
      expect(want.lines.length).toBeGreaterThan(1);
    }
  });
  it('uses the chosen font file and the fallback chain, in the exporter’s order', () => {
    expect(styleChain(book, 'default', 800).map((f) => f.id)).toEqual(['pretendard-800']);
    expect(styleChain(book, 'inter', 600).map((f) => f.id)).toEqual(['inter-700', 'pretendard-700']);
    const html = renderToStaticMarkup(<CaptionLayer project={project({ preset: 'documentary', font: 'inter' }, 'Latin then 한글')} timeMs={2000} book={book}/>);
    expect(html).toContain('font-family="&quot;cutfont-inter-400&quot;,&quot;cutfont-pretendard-400&quot;,sans-serif"');
    // Latin is measured in Inter (400/1000), Hangul falls through to Pretendard (900/1000): 5 + 4 Latin, 2 spaces, 2 Hangul at 41 px.
    const m = styleMeasure(book, 'inter', 400);
    expect(m.exact).toBe(true);
    expect(m.measure('Latin then 한글', 'inter', 41)).toBeCloseTo((9 * 400 + 2 * 200 + 2 * 900) / 1000 * 41, 6);
    // No tables yet: an estimate, flagged, never a crash.
    const blank = renderToStaticMarkup(<CaptionLayer project={project({ preset: 'frost' }, 'abc')} timeMs={2000} book={{ fonts: [], metrics: new Map() }}/>);
    expect(blank).toContain('data-metrics="estimate"');
    expect(styleMeasure({ fonts, metrics: new Map() }, 'default', 400).measure).toBe(estimateWidth);
  });
  it('highlights the word of the frame on screen and pairs the two languages', () => {
    const style = { preset: 'word-pop' }, text = 'one two three four';
    const p = project(style, text, { translations: { ko: { k: '하나 둘 셋 넷' } }, captionLang: 'ko' });
    const layout = layoutCaption(text, style, HD, measure, '하나 둘 셋 넷'), words = captionWords(layout, measure), times = captionWordTimes(words, 2000, 6000);
    // Clip b starts at sequence 1000, so media ms 2000 is sequence ms 1000.
    for (const [i, t] of times.entries()) {
      const first = frameAt(t.startMs - 1000);
      for (const [frame, want] of [[first, i], [first - 1, Math.max(0, i - 1)]] as const) {
        const d = captionDrawAt(p, 'ko', frameMs(Math.max(frame, frameAt(1000))), HD, measure)!;
        expect(d.activeWord, `word ${i} frame ${frame}`).toBe(frame < frameAt(1000) ? 0 : want);
      }
    }
    const html = renderToStaticMarkup(<CaptionLayer project={p} timeMs={3000} book={book}/>);
    const w = words[captionDrawAt(p, 'ko', 3000, HD, measure)!.activeWord]!;
    expect(html).toContain(`data-part="word" data-word="${words.indexOf(w)}" x="${w.x}" y="${w.y}" width="${w.width}" height="${w.height}" rx="${w.radius}" fill="#b3243f"`);
    expect(lines(html).map((l) => [l.role, l.text])).toEqual([['primary', text], ['secondary', '하나 둘 셋 넷']]);
    expect(html).toMatch(/stroke="#000000" stroke-width="10"/);
    // lang={null} = the original only; nothing outside the caption's frames.
    expect(lines(renderToStaticMarkup(<CaptionLayer project={p} lang={null} timeMs={3000} book={book}/>)).map((l) => l.text)).toEqual([text]);
    expect(renderToStaticMarkup(<CaptionLayer project={p} timeMs={500} book={book}/>)).toBe('');
    expect(renderToStaticMarkup(<CaptionLayer project={p} timeMs={5000} book={book}/>)).toBe('');
  });
  it('keeps the legacy markup when the project has no caption style', () => {
    const p = project(undefined, '옛 자막', { translations: { en: { k: 'Old caption' } } });
    expect(renderToStaticMarkup(<CaptionLayer project={p} timeMs={1500}/>)).toBe('<div class="ed-mon-captions"><span>옛 자막</span></div>');
    expect(renderToStaticMarkup(<CaptionLayer project={{ ...p, captionLang: 'en' }} timeMs={1500}/>)).toBe('<div class="ed-mon-captions" data-caption-lang="en"><span>Old caption</span></div>');
    expect(renderToStaticMarkup(<CaptionLayer project={p} timeMs={500}/>)).toBe('');
  });
});
