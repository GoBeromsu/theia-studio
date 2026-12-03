import { describe, expect, it } from 'vitest';
import { validateEditorProjectShape, type EditorProject } from '../editor.ts';
import {
  CAPTION_PRESETS, CAPTION_PRESET_IDS, activeCaptionStyle, breakLines, captionParts, captionSafeArea, layoutCaption, resolveCaptionStyle, validCaptionStyle,
  type CaptionMeasure, type EditorCaptionStyle,
} from '../editor-captions.ts';
import { applyCommands } from '../editor-commands.ts';
import { ctx, freeze, pro, rng } from './editor-pro-fixture.ts';

/** Deterministic fake font: Hangul/CJK 1 em, space 0.25 em, everything else 0.5 em. */
const em = (ch: string) => (/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af]/.test(ch) ? 1 : ch === ' ' ? 0.25 : 0.5);
const measure: CaptionMeasure = (text, _font, px) => Array.from(text).reduce((n, ch) => n + em(ch), 0) * px;
const w10 = (s: string) => measure(s, 'default', 10);
const lines = (text: string, maxWidth: number, maxChars = 99, maxLines = 2) => breakLines(text, { maxWidth, maxChars, maxLines }, w10);
const HD = { w: 1920, h: 1080 }, SHORTS = { w: 1080, h: 1920 };

describe('caption style', () => {
  it('lists the ten presets; the default is today’s look and stores nothing', () => {
    expect(CAPTION_PRESET_IDS).toEqual(['clean-bottom', 'creator-bold', 'documentary', 'subtitle-box', 'karaoke-pill', 'minimal-lower', 'shorts-center', 'bilingual', 'word-pop', 'frost']);
    for (const p of CAPTION_PRESETS) {
      expect(/[가-힣]/.test(p.title) && /[가-힣]/.test(p.tip), p.id).toBe(true);
      expect(validCaptionStyle({ preset: p.id })).toBe(true);
      expect(p.style.sizePct >= 2 && p.style.sizePct <= 8 && p.style.maxCharsPerLine >= 12 && p.style.maxCharsPerLine <= 60 && p.style.stroke >= 0 && p.style.stroke <= 6).toBe(true);
    }
    expect(activeCaptionStyle({ preset: 'clean-bottom' })).toBeNull();
    expect(activeCaptionStyle({ sizePct: 5, preset: 'clean-bottom' })).toEqual({ preset: 'clean-bottom', sizePct: 5 });
    expect(Object.keys(activeCaptionStyle({ uppercase: true, color: '#ff0000', preset: 'documentary' })!)).toEqual(['preset', 'color', 'uppercase']);
    expect(resolveCaptionStyle()).toEqual(resolveCaptionStyle({ preset: 'clean-bottom' }));
    expect(resolveCaptionStyle()).toMatchObject({ preset: 'clean-bottom', font: 'default', sizePct: 4.8, position: 'bottom', background: 'box', backgroundColor: '#000000', backgroundOpacity: 0.72, color: '#ffffff', lines: 2, bilingual: false });
    expect(resolveCaptionStyle({ preset: 'karaoke-pill', accent: '#00ff88', font: 'pretendard-bold' })).toMatchObject({ background: 'pill', backgroundColor: '#00ff88', accent: '#00ff88', font: 'pretendard-bold', lines: 1 });
    expect(resolveCaptionStyle({ preset: 'nope' } as EditorCaptionStyle).preset).toBe('clean-bottom');
    expect(resolveCaptionStyle({ preset: 'bilingual' }).bilingual).toBe(true);
  });
  it('validates strictly and the project validator uses it', () => {
    const base = pro();
    const ok: unknown[] = [{ preset: 'creator-bold' }, { preset: 'clean-bottom', font: 'Noto_Sans-KR', sizePct: 2, position: 'top', maxCharsPerLine: 12, lines: 1, background: 'pill', stroke: 6, color: '#00ff88', accent: '#112233', uppercase: true }];
    const bad: unknown[] = [null, [], {}, { preset: 'x' }, { preset: 'clean-bottom', sizePct: 1.9 }, { preset: 'clean-bottom', sizePct: 8.1 }, { preset: 'clean-bottom', position: 'left' },
      { preset: 'clean-bottom', maxCharsPerLine: 11 }, { preset: 'clean-bottom', maxCharsPerLine: 20.5 }, { preset: 'clean-bottom', lines: 3 }, { preset: 'clean-bottom', background: 'blur' },
      { preset: 'clean-bottom', stroke: 7 }, { preset: 'clean-bottom', color: 'red' }, { preset: 'clean-bottom', color: '#FFF' }, { preset: 'clean-bottom', color: '#FFCC00' },
      { preset: 'clean-bottom', uppercase: 'yes' }, { preset: 'clean-bottom', font: 'a b' }, { preset: 'clean-bottom', shadow: 1 }];
    for (const s of ok) {
      expect(validCaptionStyle(s), JSON.stringify(s)).toBe(true);
      expect(validateEditorProjectShape({ ...base, captionStyle: s } as EditorProject)).toBe(true);
    }
    for (const s of bad) {
      expect(validCaptionStyle(s), JSON.stringify(s)).toBe(false);
      expect(validateEditorProjectShape({ ...base, captionStyle: s } as EditorProject)).toBe(false);
    }
  });
});

describe('breakLines', () => {
  it('keeps text that fits on one line', () => {
    expect(lines('안녕하세요 여러분', 200)).toEqual({ lines: ['안녕하세요 여러분'], overflow: false });
    expect(lines('  hello   world  ', 200)).toEqual({ lines: ['hello world'], overflow: false });
    expect(lines('', 200)).toEqual({ lines: [], overflow: false });
  });
  it('breaks only at spaces and balances two lines (Korean breaks between 어절)', () => {
    // widths at 10px: 오늘은 30, 날씨가 30, 정말 20, 좋아서 30, 산책을 30, 나갑니다 40; spaces 2.5
    expect(lines('오늘은 날씨가 정말 좋아서 산책을 나갑니다', 120).lines).toEqual(['오늘은 날씨가 정말', '좋아서 산책을 나갑니다']);
    expect(lines('the quick brown fox jumps over the lazy dog', 150).lines).toEqual(['the quick brown fox', 'jumps over the lazy dog']);
    for (const l of lines('오늘은 날씨가 정말 좋아서 산책을 나갑니다', 120).lines) expect(l.startsWith(' ') || l.endsWith(' ')).toBe(false);
  });
  it('on a tie the earlier break wins, so the second line is the longer one', () => {
    expect(lines('가나 다라 마바 사아', 70).lines).toEqual(['가나 다라', '마바 사아']);
    expect(lines('가나 다라 마바', 50).lines).toEqual(['가나', '다라 마바']);
  });
  it('never leaves one short word alone on the last line when another break exists', () => {
    // The most even split of "aaaaaaaaaa bbbbbbbbbb cc dd ee ff gg hh a" by width would not orphan, so force it:
    expect(lines('긴문장입니다아주 네', 200, 8).lines).toEqual(['긴문장입니다아주 네']); // soft-long but the only split orphans "네"
    expect(lines('하나둘셋넷다섯 여섯일곱 네', 110).lines).toEqual(['하나둘셋넷다섯', '여섯일곱 네']);
    expect(lines('I am here to go', 200, 12).lines).toEqual(['I am here', 'to go']);
    expect(lines('하나둘셋넷다섯여섯 네', 95).lines).toEqual(['하나둘셋넷다섯여섯', '네']); // no other break exists
  });
  it('maxCharsPerLine is soft: it triggers the break and is preferred, but never forces a third line', () => {
    expect(lines('one two three four', 1000, 12).lines).toEqual(['one two', 'three four']);
    expect(lines('one two three four', 1000, 99).lines).toEqual(['one two three four']);
    expect(lines('one two three four', 1000, 12, 1).lines).toEqual(['one two three four']);
    const long = lines('aaaa bbbb cccc dddd eeee ffff gggg hhhh', 1000, 12);
    expect(long).toEqual({ lines: ['aaaa bbbb cccc dddd', 'eeee ffff gggg hhhh'], overflow: false });
    expect(lines('aaaaaaaaaaaaaaaa bb cc', 1000, 12).lines).toEqual(['aaaaaaaaaaaaaaaa', 'bb cc']); // the split that keeps one line inside the limit
  });
  it('cuts inside a word only when that word alone is wider than the line', () => {
    expect(lines('가나다라마바사아자차카타', 50, 99, 2)).toEqual({ lines: ['가나다라마', '바사아자차', '카타'], overflow: true });
    expect(lines('가나다라마바사아', 50).lines).toEqual(['가나다라마', '바사아']);
    expect(lines('짧은 가나다라마바사아', 50).lines).toEqual(['짧은', '가나다라마', '바사아']);
    expect(lines('abc 가나다라마바사아', 80).lines).toEqual(['abc', '가나다라마바사아']);
  });
  it('never drops text: too much for the asked lines wraps greedily and reports overflow', () => {
    const text = '하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉 열';
    const r = lines(text, 60);
    expect(r.overflow).toBe(true);
    expect(r.lines.join(' ')).toBe(text);
    expect(r.lines.every((l) => w10(l) <= 60)).toBe(true);
    expect(lines('하나 둘 셋 넷', 45, 99, 1)).toEqual({ lines: ['하나 둘', '셋 넷'], overflow: true });
  });
  it('keeps typed line breaks', () => {
    expect(lines('첫 줄\n둘째 줄', 500)).toEqual({ lines: ['첫 줄', '둘째 줄'], overflow: false });
    expect(lines('a\r\n\r\nb\nc', 500)).toEqual({ lines: ['a', 'b', 'c'], overflow: true });
  });
  it('every line fits the width and no text is lost (property)', () => {
    const next = rng(21);
    const words = ['가', '나다', '라마바', '사아자차', 'a', 'to', 'the', 'quick', '카타파하거너더', 'extraordinarily'];
    for (let i = 0; i < 400; i++) {
      const text = Array.from({ length: 1 + Math.floor(next() * 12) }, () => words[Math.floor(next() * words.length)]).join(' ');
      const maxWidth = 40 + Math.floor(next() * 200), maxChars = 12 + Math.floor(next() * 30), maxLines = next() < 0.5 ? 1 : 2;
      const r = breakLines(text, { maxWidth, maxChars, maxLines }, w10);
      expect(r.lines.join('').replace(/ /g, ''), text).toBe(text.replace(/ /g, ''));
      for (const l of r.lines) {
        expect(l).toBe(l.trim());
        expect(w10(l) <= maxWidth || Array.from(l).length === 1, `${text} | ${l} | ${maxWidth}`).toBe(true);
      }
      expect(r.overflow).toBe(r.lines.length > maxLines);
      expect(breakLines(text, { maxWidth, maxChars, maxLines }, w10)).toEqual(r);
    }
  });
});

describe('layoutCaption', () => {
  it('safe areas: 5 % sides and 8 % top/bottom for 16:9; Shorts keep clear of the right 12 % and bottom 20 %', () => {
    expect(captionSafeArea(HD)).toEqual({ x: 96, y: 86, width: 1728, height: 908 });
    expect(captionSafeArea({ w: 1080, h: 1080 })).toEqual({ x: 54, y: 86, width: 972, height: 908 });
    expect(captionSafeArea(SHORTS)).toEqual({ x: 54, y: 192, width: 896, height: 1344 });
  });
  it('sizes and places the default style from the frame', () => {
    const l = layoutCaption('안녕하세요', null, HD, measure);
    // fontPx = round(1080 * 4.8 %) = 52; line height 65; padding 21 x 10; text 5 em = 260 px
    expect(l).toMatchObject({ fontId: 'default', fontPx: 52, strokePx: 0, overflow: false });
    expect(l.lines).toEqual([{ text: '안녕하세요', fontPx: 52, role: 'primary', x: 830, y: 919, width: 260, height: 65 }]);
    expect(l.boxes).toEqual([{ x: 809, y: 909, width: 302, height: 85, radius: 8 }]);
    expect(l.bounds).toEqual({ x: 809, y: 909, width: 302, height: 85 });
    expect(l.bounds.y + l.bounds.height).toBe(1080 - 86); // sits on the 8 % bottom margin
  });
  it('positions: bottom, lower, middle, top inside the safe area', () => {
    const at = (position: EditorCaptionStyle['position'], frame = HD) => layoutCaption('가나다', { preset: 'documentary', position }, frame, measure).bounds;
    const safe = captionSafeArea(HD);
    expect(at('bottom').y + at('bottom').height).toBe(safe.y + safe.height);
    expect(at('top').y).toBe(safe.y);
    expect(Math.abs(at('middle').y + at('middle').height / 2 - (safe.y + safe.height / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(at('lower').y + at('lower').height / 2 - (safe.y + safe.height * 0.75))).toBeLessThanOrEqual(1);
    const shorts = captionSafeArea(SHORTS);
    const b = at('bottom', SHORTS);
    expect(b.y + b.height).toBe(1920 - 384);
    expect(Math.abs(b.x + b.width / 2 - (shorts.x + shorts.width / 2))).toBeLessThanOrEqual(1); // centred in the safe area, left of the buttons
    expect(b.x + b.width / 2).toBeLessThan(540);
  });
  it('two balanced lines in a box; a pill per line; no shape without a background', () => {
    const box = layoutCaption('오늘은 날씨가 정말 좋아서 산책을 나갑니다', { preset: 'subtitle-box', maxCharsPerLine: 12 }, HD, measure);
    expect(box.lines.map((l) => l.text)).toEqual(['오늘은 날씨가 정말', '좋아서 산책을 나갑니다']);
    expect(box.boxes).toHaveLength(1);
    expect(box.lines[1]!.y - box.lines[0]!.y).toBe(box.lines[0]!.height);
    for (const l of box.lines) {
      expect(Math.abs(l.x + l.width / 2 - (960))).toBeLessThanOrEqual(1);
      expect(l.x >= box.boxes[0]!.x && l.x + l.width <= box.boxes[0]!.x + box.boxes[0]!.width && l.y >= box.boxes[0]!.y && l.y + l.height <= box.boxes[0]!.y + box.boxes[0]!.height).toBe(true);
    }
    const pill = layoutCaption('하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉 열 열하나 열둘 열셋 열넷 열다섯 열여섯 열일곱 열여덟 열아홉 스물 스물하나 스물둘 스물셋', { preset: 'karaoke-pill' }, SHORTS, measure);
    expect(pill.overflow).toBe(true);
    expect(pill.boxes).toHaveLength(pill.lines.length);
    pill.boxes.forEach((b, i) => {
      expect(b.radius).toBe(b.height / 2);
      expect(pill.lines[i]!.y - b.y).toBe(Math.round(pill.fontPx * 0.2));
      if (i) expect(b.y - (pill.boxes[i - 1]!.y + pill.boxes[i - 1]!.height)).toBe(Math.round(pill.fontPx * 0.15));
    });
    const bare = layoutCaption('가나다', { preset: 'creator-bold' }, HD, measure);
    expect(bare.boxes).toEqual([]);
    expect(bare.strokePx).toBe(5);
    expect(layoutCaption('가나다', { preset: 'creator-bold' }, { w: 1280, h: 720 }, measure).strokePx).toBe(3.3);
    expect(bare.bounds).toEqual({ x: bare.lines[0]!.x, y: bare.lines[0]!.y, width: bare.lines[0]!.width, height: bare.lines[0]!.height });
  });
  it('uppercase, font and size overrides reach the measurer and the lines', () => {
    const seen: [string, string, number][] = [];
    const spy: CaptionMeasure = (t, f, px) => (seen.push([t, f, px]), measure(t, f, px));
    const l = layoutCaption('hello', { preset: 'minimal-lower', uppercase: true, font: 'inter-bold', sizePct: 5 }, HD, spy);
    expect(l.lines[0]!.text).toBe('HELLO');
    expect(l.fontId).toBe('inter-bold');
    expect(seen.every(([t, f, px]) => t === 'HELLO' && f === 'inter-bold' && px === 54)).toBe(true);
  });
  it('two languages: the original on top, the translation under it at 0.75 size', () => {
    expect(captionParts({ text: 'Hello', original: '안녕하세요' }, { preset: 'bilingual' })).toEqual({ primary: '안녕하세요', secondary: 'Hello' });
    expect(captionParts({ text: 'Hello', original: '안녕하세요' }, { preset: 'creator-bold' })).toEqual({ primary: 'Hello', secondary: null });
    expect(captionParts({ text: '안녕하세요' }, { preset: 'bilingual' })).toEqual({ primary: '안녕하세요', secondary: null });
    expect(captionParts({ text: '안녕하세요' })).toEqual({ primary: '안녕하세요', secondary: null });
    const l = layoutCaption('안녕하세요', { preset: 'bilingual' }, HD, measure, 'Hello there');
    expect(l.lines.map((x) => [x.text, x.role, x.fontPx])).toEqual([['안녕하세요', 'primary', 45], ['Hello there', 'secondary', 34]]);
    expect(l.lines[1]!.y).toBe(l.lines[0]!.y + l.lines[0]!.height);
    expect(l.boxes).toHaveLength(1);
    expect(l.bounds.y + l.bounds.height).toBe(994);
  });
  it('stays inside the safe area and is deterministic for every preset and frame (property)', () => {
    const next = rng(5);
    const words = ['오늘', '날씨가', '정말', 'good', 'morning', '여러분', '안녕하세요', 'a', 'I'];
    for (let i = 0; i < 300; i++) {
      const preset = CAPTION_PRESET_IDS[Math.floor(next() * CAPTION_PRESET_IDS.length)]!;
      const frame = [HD, SHORTS, { w: 1080, h: 1080 }][Math.floor(next() * 3)]!;
      const text = Array.from({ length: 1 + Math.floor(next() * 7) }, () => words[Math.floor(next() * words.length)]).join(' ');
      const l = layoutCaption(text, { preset }, frame, measure);
      expect(layoutCaption(text, { preset }, frame, measure)).toEqual(l);
      const safe = l.safe;
      expect(l.bounds.x >= safe.x && l.bounds.x + l.bounds.width <= safe.x + safe.width, `${preset} ${text}`).toBe(true);
      expect(l.bounds.y >= safe.y && l.bounds.y + l.bounds.height <= safe.y + safe.height, `${preset} ${text}`).toBe(true);
      expect(l.lines.every((x) => Number.isInteger(x.x) && Number.isInteger(x.y) && Number.isInteger(x.width))).toBe(true);
      expect(l.lines.map((x) => x.text).join('').replace(/ /g, '')).toBe(text.replace(/ /g, ''));
    }
  });
});

describe('commands: set_caption_style', () => {
  const P = freeze(pro());
  const run = (commands: unknown[], project = P) => applyCommands(project, commands, ctx);
  const style = (commands: unknown[], project = P) => {
    const r = run(commands, project);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.project.captionStyle;
  };
  it('patches overrides, a preset drops the earlier ones, clear puts one back', () => {
    expect(style([{ op: 'set_caption_style', stroke: 3, color: '#FFCC00' }])).toEqual({ preset: 'creator-bold', sizePct: 6, stroke: 3, color: '#ffcc00' });
    expect(style([{ op: 'set_caption_style', preset: 'documentary' }])).toEqual({ preset: 'documentary' });
    expect(style([{ op: 'set_caption_style', preset: 'documentary', lines: 1 }])).toEqual({ preset: 'documentary', lines: 1 });
    expect(style([{ op: 'set_caption_style', clear: ['size_pct'] }])).toEqual({ preset: 'creator-bold' });
    expect(style([{ op: 'set_caption_style', preset: 'clean-bottom' }])).toBeUndefined();
    const bare = freeze({ ...pro(), captionStyle: undefined }) as EditorProject;
    expect(style([{ op: 'set_caption_style', position: 'top' }], bare)).toEqual({ preset: 'clean-bottom', position: 'top' });
    const r = run([{ op: 'set_caption_style', preset: 'karaoke-pill', accent: '#00ff88' }]);
    expect(r.ok && r.summary).toEqual(['자막 스타일: 알약 · 조정 1개']);
  });
  it('rejects bad values with a code and a path', () => {
    const e = (c: unknown) => {
      const r = run([c]);
      return r.ok ? null : [r.error.code, r.error.path];
    };
    expect(e({ op: 'set_caption_style' })).toEqual(['empty_patch', '']);
    expect(e({ op: 'set_caption_style', preset: 'comic' })).toEqual(['out_of_range', 'preset']);
    expect(e({ op: 'set_caption_style', size_pct: 9 })).toEqual(['out_of_range', 'size_pct']);
    expect(e({ op: 'set_caption_style', color: 'red' })).toEqual(['out_of_range', 'color']);
    expect(e({ op: 'set_caption_style', color: 5 })).toEqual(['wrong_type', 'color']);
    expect(e({ op: 'set_caption_style', lines: 3 })).toEqual(['out_of_range', 'lines']);
    expect(e({ op: 'set_caption_style', font: 'a b' })).toEqual(['wrong_type', 'font']);
    expect(e({ op: 'set_caption_style', stroke: 2, clear: ['stroke'] })).toEqual(['conflicting_fields', 'clear[0]']);
    expect(e({ op: 'set_caption_style', clear: ['preset'] })).toEqual(['out_of_range', 'clear[0]']);
  });
});
