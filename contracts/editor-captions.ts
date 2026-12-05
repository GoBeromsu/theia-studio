/** Cutroom caption styling v1: style presets and the ONE pure layout used by the browser preview and
 * the FFmpeg exporter. Each side passes its own text measurer; everything else (line breaks, font
 * size, positions, boxes) is computed here in output pixels, so both draw the same thing.
 *
 * Absent `project.captionStyle` = the look Cutroom always had. The exporter keeps its original
 * drawtext path for it, so old projects export byte-identically. Writers (withCaptionStyle) store
 * nothing for the plain 'clean-bottom' preset; 'clean-bottom' WITH overrides goes through this layout.
 *
 * Numbers (all rounded to whole pixels):
 *   font size      fontPx = round(frame.h * sizePct / 100)                    sizePct 2..8
 *                  (x the preset's portraitScale on portrait frames; 1 for the first eight presets)
 *   line height    round(fontPx * lineHeight)                                 1.25 unless the preset says otherwise
 *   padding        background 'box' or 'pill': x = round(fontPx * padX), y = round(fontPx * padY) (0.4, 0.2); 'none': 0
 *   corner radius  box: round(fontPx * radius) (0.15); pill: half the pill height
 *   tracking       every character is `tracking` em wider (0 unless the preset says otherwise)
 *   text in a line the font's ascent + descent box is centred in the line box (captionBaseline)
 *   word box       presets with `highlight`: behind each word of the first language, see captionWords
 *   pill gap       round(fontPx * 0.15) between the pills of two lines
 *   stroke         strokePx = stroke * frame.h / 1080 (one decimal)           stroke 0..6
 *                  (x portraitScale on portrait frames, like the font)
 *   soft limit     a PRESET may use up to 60 characters ('word-pop': one long line like the owner's
 *                  reference); an override stays within 12..42
 *   second language (preset 'bilingual') is drawn at 0.75 x fontPx under the original
 *   safe area      landscape and square (w >= h): 5 % left and right, 8 % top and bottom
 *                  portrait (Shorts, h > w): 5 % left, 12 % right, 10 % top, 20 % bottom
 *                  (the Shorts buttons sit on the right, the title and channel row at the bottom)
 *   position       bottom: the block sits on the bottom of the safe area
 *                  lower:  block centre at 75 % of the safe area's height
 *                  middle: block centre at 50 %
 *                  top:    the block hangs from the top of the safe area
 *                  The block is centred horizontally in the safe area (preset 'frost': it starts at the
 *                  left edge and its lines are left-aligned) and never leaves it vertically
 *                  unless it is taller than the safe area (then it is pinned to the top).
 *
 * Line breaking (breakLines), Korean-aware because Korean breaks between 어절 exactly like English
 * breaks between words:
 *   - lines only break at spaces; a word is cut (by code point) only when that single word is wider
 *     than the line;
 *   - a line may never be wider than the safe area minus padding (hard limit); `maxCharsPerLine`
 *     (counted in code points, spaces included) is a soft limit: it decides WHEN to break, and a
 *     break that keeps every line within it is preferred, but it never forces a third line;
 *   - with `lines: 2`, text that does not fit one line is split where the two lines are closest in
 *     width (ties: the earlier break, so the second line is the longer one);
 *   - a single word shorter than 3 characters is never left alone on the last line when another
 *     break exists;
 *   - line breaks typed in the caption are kept as they are;
 *   - text is never dropped: when it cannot fit in `lines` lines it is wrapped greedily into more
 *     lines and the layout says `overflow: true` so the editor can warn. */

import { spokenWordTiming, type WordTime } from './editor-word-alignment.ts';
export type { WordTime } from './editor-word-alignment.ts';
export { wordTimingLabels } from './editor-word-alignment.ts';
export type CaptionPosition = 'bottom' | 'lower' | 'middle' | 'top';
export type CaptionBackground = 'none' | 'box' | 'pill';
export interface EditorCaptionStyle {
  /** One of CAPTION_PRESETS. */
  preset: string;
  /** Font id from the font library (the server resolves it). Absent = the preset's font. */
  font?: string;
  /** Font size in percent of the frame height, 2..8. */
  sizePct?: number;
  position?: CaptionPosition;
  /** Soft limit, 12..42 code points. */
  maxCharsPerLine?: number;
  lines?: 1 | 2;
  background?: CaptionBackground;
  /** Outline width 0..6, in pixels at 1080 frame height. */
  stroke?: number;
  /** Text colour, '#rrggbb'. */
  color?: string;
  /** Accent colour, '#rrggbb': the pill fill and emphasis. */
  accent?: string;
  uppercase?: boolean;
}
export const CAPTION_STYLE_KEYS = ['preset', 'font', 'sizePct', 'position', 'maxCharsPerLine', 'lines', 'background', 'stroke', 'color', 'accent', 'uppercase'] as const;
export const CAPTION_POSITIONS: readonly CaptionPosition[] = ['bottom', 'lower', 'middle', 'top'];
export const CAPTION_BACKGROUNDS: readonly CaptionBackground[] = ['none', 'box', 'pill'];
export const CAPTION_RANGE = { sizePct: [2, 8], maxCharsPerLine: [12, 42], stroke: [0, 6] } as const;
/** The font id every preset uses unless the style names one: the library's default text face. */
export const CAPTION_DEFAULT_FONT = 'default';
export const CAPTION_DEFAULT_PRESET = 'clean-bottom';
export const CAPTION_SECOND_SCALE = 0.75;
/** The preset a NEW project starts with (owner's reference look); old projects keep what they stored. */
export const CAPTION_NEW_PROJECT_PRESET = 'word-pop';
/** Crimson of the owner's reference video: the current-word box. */
export const CAPTION_HIGHLIGHT = '#b3243f';
/** Repainted glyphs on a timed speech badge, in both the monitor and the rendered file. Not UI ink. */
export const CAPTION_SPEECH_INK = '#ffffff';
/** Solid, high-contrast speech badge. Respect a custom accent; old estimate-only look is unchanged. */
export const speechAccent = (accent:string) => accent===CAPTION_HIGHLIGHT ? '#cd2045' : accent;

export interface ResolvedCaptionStyle {
  preset: string;
  font: string;
  weight: 400 | 500 | 600 | 700 | 800;
  sizePct: number;
  position: CaptionPosition;
  maxCharsPerLine: number;
  lines: 1 | 2;
  background: CaptionBackground;
  /** Fill of the box or pill and its opacity 0..1. */
  backgroundColor: string;
  backgroundOpacity: number;
  stroke: number;
  strokeColor: string;
  color: string;
  accent: string;
  uppercase: boolean;
  /** True = draw the original and the translation together (see captionParts). */
  bilingual: boolean;
  /** True = a box in the accent colour sits behind the word being said (captionWords + estimateWordTimes). */
  highlight: boolean;
  /** Letter spacing in em (added after every character). */
  tracking: number;
  /** Line box height as a multiple of the font size. */
  lineHeight: number;
  /** Padding of a box or pill in em (x, y) and the corner radius of a box in em. */
  padX: number;
  padY: number;
  radius: number;
  /** Size of the second language relative to the first. */
  secondScale: number;
  /** Font size multiplier on portrait frames (Shorts), where a line holds far fewer characters. */
  portraitScale: number;
  /** 'left' = the block starts at the left edge of the safe area and its lines are left-aligned. */
  align: 'center' | 'left';
}
export interface CaptionPreset {
  id: string;
  /** Korean name. */
  title: string;
  /** Korean one-line tooltip. */
  tip: string;
  style: Readonly<Omit<ResolvedCaptionStyle, 'preset' | 'font' | 'backgroundColor'>>;
}
const BASE = { weight: 500, sizePct: 4.8, position: 'bottom', maxCharsPerLine: 42, lines: 2, background: 'box', backgroundOpacity: 0.72, stroke: 0, strokeColor: '#000000', color: '#ffffff', accent: '#ffe14a', uppercase: false, bilingual: false, highlight: false, tracking: 0, lineHeight: 1.25, padX: 0.4, padY: 0.2, radius: 0.15, secondScale: CAPTION_SECOND_SCALE, portraitScale: 1, align: 'center' } as const;
export const CAPTION_PRESETS: readonly CaptionPreset[] = [
  { id: 'clean-bottom', title: '기본', tip: '아래 가운데, 반투명 검정 상자 위 흰 글자. 지금까지 쓰던 기본 자막입니다.', style: { ...BASE, weight: 400 } },
  { id: 'creator-bold', title: '크리에이터', tip: '굵고 큰 글자에 두꺼운 외곽선. 말이 빠른 브이로그나 리액션에 씁니다.', style: { ...BASE, weight: 800, sizePct: 6.5, position: 'lower', maxCharsPerLine: 16, background: 'none', stroke: 5 } },
  { id: 'documentary', title: '다큐멘터리', tip: '작고 얇은 글자에 가는 외곽선. 화면을 가리지 않아야 하는 인터뷰나 풍경에 씁니다.', style: { ...BASE, weight: 400, sizePct: 3.8, background: 'none', stroke: 2, color: '#f4f1ea' } },
  { id: 'subtitle-box', title: '자막 상자', tip: '진한 상자로 어떤 배경에서도 읽힙니다. 강의나 정보 전달 영상에 씁니다.', style: { ...BASE, sizePct: 4.2, maxCharsPerLine: 36, backgroundOpacity: 0.85 } },
  { id: 'karaoke-pill', title: '알약', tip: '강조색 알약 안에 한 줄씩 보여 줍니다. 짧은 문장을 리듬 있게 넘길 때 씁니다.', style: { ...BASE, weight: 700, sizePct: 5, position: 'lower', maxCharsPerLine: 20, lines: 1, background: 'pill', backgroundOpacity: 1, color: '#111111' } },
  { id: 'minimal-lower', title: '미니멀', tip: '작은 글자 한 줄을 아래쪽에 조용히 둡니다. 영상미가 중요한 컷에 씁니다.', style: { ...BASE, weight: 400, sizePct: 3.4, position: 'lower', maxCharsPerLine: 32, lines: 1, background: 'none', stroke: 1 } },
  { id: 'shorts-center', title: '쇼츠 가운데', tip: '화면 가운데 굵은 두 줄. 세로 영상에서 시선을 놓치지 않게 할 때 씁니다.', style: { ...BASE, weight: 800, sizePct: 6, position: 'middle', maxCharsPerLine: 14, background: 'none', stroke: 6 } },
  { id: 'bilingual', title: '두 언어', tip: '원문 아래에 번역을 작게 함께 보여 줍니다. 해외 시청자도 같이 볼 영상에 씁니다.', style: { ...BASE, sizePct: 4.2, maxCharsPerLine: 36, lines: 1, backgroundOpacity: 0.8, bilingual: true } },
  { id: 'word-pop', title: '단어 강조', tip: '굵은 흰 글자에 검은 외곽선, 지금 말하는 단어 뒤에 진홍 상자가 따라갑니다. 번역이 있으면 원문 아래에 함께 보여 줍니다. 원본 음성에 맞추며 시점이 없는 단어는 추정으로 구분합니다.', style: { ...BASE, weight: 700, sizePct: 5.2, maxCharsPerLine: 60, background: 'none', stroke: 5, accent: CAPTION_HIGHLIGHT, bilingual: true, highlight: true, tracking: -0.015, lineHeight: 1.12, secondScale: 1, portraitScale: 0.62 } },
  { id: 'frost', title: '프로스트', tip: '왼쪽 아래 둥근 반투명 상자에 작고 가벼운 글자 두 줄. 영상미를 해치지 않고 조용히 읽히게 할 때 씁니다.', style: { ...BASE, weight: 500, sizePct: 3.2, backgroundOpacity: 0.42, lineHeight: 1.24, padX: 0.9, padY: 0.7, radius: 1, portraitScale: 0.85, align: 'left' } },
];
export const CAPTION_PRESET_IDS: readonly string[] = CAPTION_PRESETS.map((p) => p.id);

const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const FONT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const COLOR = /^#[0-9a-f]{6}$/;
export const validFontId = (v: unknown): v is string => typeof v === 'string' && FONT_ID.test(v);
/** '#rrggbb' in lower case. */
export const validCaptionColor = (v: unknown): v is string => typeof v === 'string' && COLOR.test(v);
const inRange = (v: unknown, r: readonly [number, number]) => typeof v === 'number' && Number.isFinite(v) && v >= r[0] && v <= r[1];
/** Strict: a plain object with a known preset and only the optional override keys, each in range. */
export function validCaptionStyle(v: unknown): v is EditorCaptionStyle {
  if (!plain(v) || !Object.keys(v).every((k) => (CAPTION_STYLE_KEYS as readonly string[]).includes(k))) return false;
  if (typeof v.preset !== 'string' || !CAPTION_PRESET_IDS.includes(v.preset)) return false;
  return (v.font === undefined || validFontId(v.font)) &&
    (v.sizePct === undefined || inRange(v.sizePct, CAPTION_RANGE.sizePct)) &&
    (v.position === undefined || CAPTION_POSITIONS.includes(v.position as CaptionPosition)) &&
    (v.maxCharsPerLine === undefined || (inRange(v.maxCharsPerLine, CAPTION_RANGE.maxCharsPerLine) && Number.isInteger(v.maxCharsPerLine))) &&
    (v.lines === undefined || v.lines === 1 || v.lines === 2) &&
    (v.background === undefined || CAPTION_BACKGROUNDS.includes(v.background as CaptionBackground)) &&
    (v.stroke === undefined || inRange(v.stroke, CAPTION_RANGE.stroke)) &&
    (v.color === undefined || validCaptionColor(v.color)) &&
    (v.accent === undefined || validCaptionColor(v.accent)) &&
    (v.uppercase === undefined || typeof v.uppercase === 'boolean');
}
/** The style to store: keys in a fixed order, or null when it is the plain default preset (store nothing). */
export function activeCaptionStyle(v: unknown): EditorCaptionStyle | null {
  if (!validCaptionStyle(v)) return null;
  const out = Object.fromEntries(CAPTION_STYLE_KEYS.flatMap((k) => (v[k] === undefined ? [] : [[k, v[k]]]))) as unknown as EditorCaptionStyle;
  return out.preset === CAPTION_DEFAULT_PRESET && Object.keys(out).length === 1 ? null : out;
}
/** Preset values with the style's overrides applied. Absent or invalid style = the default preset. */
export function resolveCaptionStyle(style?: EditorCaptionStyle | null): ResolvedCaptionStyle {
  const s = validCaptionStyle(style) ? style : { preset: CAPTION_DEFAULT_PRESET };
  const base = CAPTION_PRESETS.find((p) => p.id === s.preset)!.style;
  const background = s.background ?? base.background;
  const accent = s.accent ?? base.accent;
  return {
    ...base,
    preset: s.preset,
    font: s.font ?? CAPTION_DEFAULT_FONT,
    sizePct: s.sizePct ?? base.sizePct,
    position: s.position ?? base.position,
    maxCharsPerLine: s.maxCharsPerLine ?? base.maxCharsPerLine,
    lines: s.lines ?? base.lines,
    background,
    backgroundColor: background === 'pill' ? accent : '#000000',
    stroke: s.stroke ?? base.stroke,
    color: s.color ?? base.color,
    accent,
    uppercase: s.uppercase ?? base.uppercase,
  };
}

// ---------------------------------------------------------------------------------------------
// Line breaking.
/** Width in pixels of `text` set in font `fontId` at `px`. Must be deterministic and additive enough
 * that a longer string is never narrower. */
export type CaptionMeasure = (text: string, fontId: string, px: number) => number;
export interface BreakOptions {
  /** Hard limit in pixels. */
  maxWidth: number;
  /** Soft limit in code points. */
  maxChars: number;
  maxLines: number;
}
const chars = (s: string) => Array.from(s).length;
type Token = { t: string; space: boolean };
const join = (tokens: readonly Token[], from: number, to: number) => {
  let s = '';
  for (let i = from; i < to; i++) s += (i > from && tokens[i]!.space ? ' ' : '') + tokens[i]!.t;
  return s;
};
/** Words of one paragraph; a word wider than the line is cut into the widest pieces that fit. */
function tokens(paragraph: string, maxWidth: number, width: (s: string) => number): Token[] {
  const out: Token[] = [];
  for (const word of paragraph.split(' ').filter(Boolean)) {
    if (width(word) <= maxWidth) {
      out.push({ t: word, space: true });
      continue;
    }
    let piece = '', first = true;
    for (const ch of Array.from(word)) {
      if (piece && width(piece + ch) > maxWidth) {
        out.push({ t: piece, space: first });
        first = false;
        piece = '';
      }
      piece += ch;
    }
    if (piece) out.push({ t: piece, space: first });
  }
  return out;
}
const ORPHAN_CHARS = 3;
const orphan = (tk: readonly Token[], from: number, to: number) => to - from === 1 && chars(tk[from]!.t) < ORPHAN_CHARS;
function greedy(tk: readonly Token[], maxWidth: number, width: (s: string) => number): [number, number][] {
  const spans: [number, number][] = [];
  let from = 0;
  for (let to = 1; to <= tk.length; to++) {
    if (to < tk.length && width(join(tk, from, to + 1)) <= maxWidth) continue;
    spans.push([from, to]);
    from = to;
  }
  // Do not leave one short word alone on the last line: pull the previous line's last word down.
  const last = spans.at(-1), prev = spans.at(-2);
  if (last && prev && orphan(tk, last[0], last[1]) && prev[1] - prev[0] > 1 && width(join(tk, prev[1] - 1, last[1])) <= maxWidth) {
    prev[1] -= 1;
    last[0] -= 1;
  }
  return spans;
}
/** Break `text` into lines by the rules in the file header. `width` measures a string in pixels. */
export function breakLines(text: string, opts: BreakOptions, width: (s: string) => number): { lines: string[]; overflow: boolean } {
  const maxWidth = Math.max(1, opts.maxWidth), maxLines = Math.max(1, Math.floor(opts.maxLines)), maxChars = Math.max(1, opts.maxChars);
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n').map((p) => p.replace(/[ \t\u00a0\u3000]+/g, ' ').trim()).filter(Boolean);
  if (!paragraphs.length) return { lines: [], overflow: false };
  if (paragraphs.length > 1) {
    // Typed line breaks are kept; a paragraph is wrapped further only when it is wider than the frame.
    const lines = paragraphs.flatMap((p) => {
      const tk = tokens(p, maxWidth, width);
      return greedy(tk, maxWidth, width).map(([a, b]) => join(tk, a, b));
    });
    return { lines, overflow: lines.length > maxLines };
  }
  const tk = tokens(paragraphs[0]!, maxWidth, width);
  const all = join(tk, 0, tk.length);
  const fitsOne = width(all) <= maxWidth;
  if (fitsOne && (chars(all) <= maxChars || maxLines < 2 || tk.length < 2)) return { lines: [all], overflow: false };
  if (maxLines >= 2) {
    let best: { k: number; cost: number } | null = null;
    for (let k = 1; k < tk.length; k++) {
      const a = join(tk, 0, k), b = join(tk, k, tk.length);
      const wa = width(a), wb = width(b);
      if (wa > maxWidth || wb > maxWidth) continue;
      const over = Math.max(0, chars(a) - maxChars) + Math.max(0, chars(b) - maxChars);
      const cost = Math.abs(wa - wb) + over * 1e6 + (orphan(tk, k, tk.length) ? 1e12 : 0);
      if (!best || cost < best.cost) best = { k, cost };
    }
    // Two lines that both pass the soft limit badly are still better than three; a line that fits the
    // frame stays one line when the only split would leave a short word alone.
    if (best && !(fitsOne && best.cost >= 1e12)) return { lines: [join(tk, 0, best.k), join(tk, best.k, tk.length)], overflow: false };
    if (fitsOne) return { lines: [all], overflow: false };
  }
  const lines = greedy(tk, maxWidth, width).map(([a, b]) => join(tk, a, b));
  return { lines, overflow: lines.length > maxLines };
}

// ---------------------------------------------------------------------------------------------
// Layout.
export interface Rect { x: number; y: number; width: number; height: number }
export interface CaptionLine extends Rect {
  /** The text to draw (upper-cased when the style says so). x/y is the top-left of the line box. */
  text: string;
  fontPx: number;
  role: 'primary' | 'secondary';
}
export interface CaptionLayout {
  style: ResolvedCaptionStyle;
  fontId: string;
  /** Size of the primary text. */
  fontPx: number;
  strokePx: number;
  lines: CaptionLine[];
  /** Background shapes behind the text: one for 'box', one per line for 'pill', none for 'none'. */
  boxes: (Rect & { radius: number })[];
  /** Everything drawn (boxes or, without a background, the text lines). */
  bounds: Rect;
  /** The area the caption must stay inside. */
  safe: Rect;
  /** True when the text needed more lines than the style asks for. */
  overflow: boolean;
}
/** The caption-safe area of a frame (see the file header). */
export function captionSafeArea(frame: { w: number; h: number }): Rect {
  const portrait = frame.h > frame.w;
  const left = Math.round(frame.w * 0.05), right = Math.round(frame.w * (portrait ? 0.12 : 0.05));
  const top = Math.round(frame.h * (portrait ? 0.1 : 0.08)), bottom = Math.round(frame.h * (portrait ? 0.2 : 0.08));
  return { x: left, y: top, width: frame.w - left - right, height: frame.h - top - bottom };
}
/** What to draw for one caption: with the 'bilingual' preset and a translation, the original on top
 * and the translation under it; otherwise just the caption's text. `original` is what
 * sequenceCaptions(project, lang) adds to a translated caption. */
export function captionParts(caption: { text: string; original?: string }, style?: EditorCaptionStyle | null): { primary: string; secondary: string | null } {
  const bilingual = resolveCaptionStyle(style).bilingual;
  if (bilingual && typeof caption.original === 'string' && caption.original !== caption.text) return { primary: caption.original, secondary: caption.text };
  return { primary: caption.text, secondary: null };
}
/** Lay out one caption (and, for two languages, its second text) in output pixels. */
export function layoutCaption(
  text: string, style: EditorCaptionStyle | null | undefined, frame: { w: number; h: number }, measure: CaptionMeasure, secondary?: string | null,
): CaptionLayout {
  const normal = layoutAt(text,style,frame,measure,secondary);
  if (!normal.style.bilingual || normal.bounds.height <= normal.safe.height) return normal;
  // Bilingual captions must keep BOTH rows on screen; fit only oversized blocks. Old presets
  // and normally sized blocks keep their original baseline, font size and wrapping.
  let lo=1,hi=normal.fontPx-1,best=layoutAt(text,style,frame,measure,secondary,1);
  while(lo<=hi){const mid=(lo+hi)>>>1, l=layoutAt(text,style,frame,measure,secondary,mid);
    if(l.bounds.height<=l.safe.height){best=l;lo=mid+1;}else hi=mid-1;}
  return {...best,overflow:true};
}
function layoutAt(text:string,style:EditorCaptionStyle|null|undefined,frame:{w:number;h:number},measure:CaptionMeasure,secondary?:string|null,fit?:number):CaptionLayout {
  const s = resolveCaptionStyle(style);
  const safe = captionSafeArea(frame);
  const nominalPx = Math.max(1, Math.round((frame.h * s.sizePct * (frame.h > frame.w ? s.portraitScale : 1)) / 100));
  const fontPx = fit ?? nominalPx;
  const boxed = s.background !== 'none';
  const padX = boxed ? Math.round(fontPx * s.padX) : 0, padY = boxed ? Math.round(fontPx * s.padY) : 0;
  const gap = s.background === 'pill' ? Math.round(fontPx * 0.15) : 0;
  const maxWidth = Math.max(1, safe.width - 2 * padX);
  const parts = [{ text, scale: 1, role: 'primary' as const }, ...(secondary ? [{ text: secondary, scale: s.secondScale, role: 'secondary' as const }] : [])];
  let overflow = false;
  const rows = parts.flatMap((part) => {
    const px = Math.max(1, Math.round(fontPx * part.scale));
    const width = (t: string) => measure(t, s.font, px) + s.tracking * px * chars(t);
    const broken = breakLines(s.uppercase ? part.text.toUpperCase() : part.text, { maxWidth, maxChars: s.maxCharsPerLine, maxLines: s.lines }, width);
    overflow ||= broken.overflow;
    return broken.lines.map((line) => ({ text: line, fontPx: px, role: part.role, width: Math.ceil(width(line)), height: Math.round(px * s.lineHeight) }));
  });
  const pill = s.background === 'pill';
  const pitch = (row: { height: number }) => row.height + (pill ? 2 * padY + gap : 0);
  const blockHeight = rows.reduce((n, r) => n + pitch(r), 0) - (pill && rows.length ? gap : 0) + (pill ? 0 : 2 * padY);
  const cx = safe.x + safe.width / 2;
  const centre = s.position === 'lower' ? safe.y + safe.height * 0.75 : safe.y + safe.height * 0.5;
  const wanted = s.position === 'bottom' ? safe.y + safe.height - blockHeight : s.position === 'top' ? safe.y : centre - blockHeight / 2;
  const top = Math.round(Math.max(safe.y, Math.min(safe.y + safe.height - blockHeight, wanted)));
  const lines: CaptionLine[] = [];
  const boxes: (Rect & { radius: number })[] = [];
  let y = top + (pill ? 0 : padY);
  for (const row of rows) {
    const x = s.align === 'left' ? safe.x + padX : Math.round(cx - row.width / 2);
    if (pill) {
      boxes.push({ x: x - padX, y, width: row.width + 2 * padX, height: row.height + 2 * padY, radius: (row.height + 2 * padY) / 2 });
      lines.push({ text: row.text, fontPx: row.fontPx, role: row.role, x, y: y + padY, width: row.width, height: row.height });
    } else lines.push({ text: row.text, fontPx: row.fontPx, role: row.role, x, y, width: row.width, height: row.height });
    y += pitch(row);
  }
  const widest = Math.max(0, ...rows.map((r) => r.width));
  if (s.background === 'box' && rows.length)
    boxes.push({ x: s.align === 'left' ? safe.x : Math.round(cx - widest / 2) - padX, y: top, width: widest + 2 * padX, height: blockHeight, radius: Math.round(fontPx * s.radius) });
  const shapes: Rect[] = boxes.length ? boxes : lines;
  const x0 = Math.min(...shapes.map((r) => r.x)), y0 = Math.min(...shapes.map((r) => r.y));
  const bounds = shapes.length
    ? { x: x0, y: y0, width: Math.max(...shapes.map((r) => r.x + r.width)) - x0, height: Math.max(...shapes.map((r) => r.y + r.height)) - y0 }
    : { x: Math.round(cx), y: top, width: 0, height: 0 };
  return { style: s, fontId: s.font, fontPx, strokePx: Number(((s.stroke * frame.h * (frame.h > frame.w ? s.portraitScale : 1)) / 1080 * (fontPx/nominalPx)).toFixed(1)), lines, boxes, bounds, safe, overflow };
}

// ---------------------------------------------------------------------------------------------
// Legacy no-evidence fallback. Measured source windows use captionSpokenTiming below.
export const WORD_MIN_MS = 120;
/** Split [startMs, endMs) between the words of `text` (split at white space) in proportion to their
 * character counts, each word at least WORD_MIN_MS when the span allows it (otherwise equal shares).
 * Whole milliseconds, contiguous, first start = startMs, last end = endMs. Pure and deterministic. */
export function estimateWordTimes(text: string, startMs: number, endMs: number): WordTime[] {
  const words = text.split(/\s+/).filter(Boolean);
  const span = Math.max(0, endMs - startMs);
  if (!words.length) return [];
  const weight = words.map((w) => Math.max(1, chars(w)));
  let share: number[];
  if (span < WORD_MIN_MS * words.length) share = words.map(() => span / words.length);
  else {
    // Water-filling: words that would be shorter than the minimum get exactly the minimum, the
    // others share what is left in proportion to their length.
    const fixed = new Set<number>();
    for (;;) {
      const rest = span - WORD_MIN_MS * fixed.size;
      const total = weight.reduce((n, w, i) => (fixed.has(i) ? n : n + w), 0);
      const short = weight.flatMap((w, i) => (!fixed.has(i) && (rest * w) / total < WORD_MIN_MS ? [i] : []));
      if (!short.length) {
        share = weight.map((w, i) => (fixed.has(i) ? WORD_MIN_MS : (rest * w) / total));
        break;
      }
      for (const i of short) fixed.add(i);
    }
  }
  let acc = 0, at = startMs;
  return words.map((word, i) => {
    acc += share[i]!;
    const end = i === words.length - 1 ? endMs : Math.round(startMs + acc);
    const out = { word, startMs: at, endMs: end };
    at = end;
    return out;
  });
}
export interface CaptionWord extends Rect {
  text: string;
  /** Index into layout.lines. */
  line: number;
  radius: number;
}
/** Width of `text` in a layout's style, tracking included (what layoutCaption used). */
export const captionTextWidth = (text: string, style: Pick<ResolvedCaptionStyle, 'font' | 'tracking'>, px: number, measure: CaptionMeasure) =>
  measure(text, style.font, px) + style.tracking * px * chars(text);
/** The words of the first language in reading order with the box drawn behind each when it is the
 * current word: x padding round(0.14 em), height round(1.16 em) centred on the line box, radius
 * round(0.1 em). Empty unless the style has `highlight`. */
export function captionWords(layout: CaptionLayout, measure: CaptionMeasure): CaptionWord[] {
  if (!layout.style.highlight) return [];
  const out: CaptionWord[] = [];
  layout.lines.forEach((line, index) => {
    if (line.role !== 'primary') return;
    const px = line.fontPx, pad = Math.round(px * 0.14), height = Math.round(px * 1.16);
    let before = '';
    for (const word of line.text.split(' ')) {
      if (word) {
        const x = line.x + captionTextWidth(before, layout.style, px, measure);
        const safe=layout.safe,left=Math.max(safe.x,Math.round(x)-pad),top=Math.max(safe.y,Math.round(line.y+(line.height-height)/2));
        const right=Math.min(safe.x+safe.width,Math.round(x)+Math.ceil(captionTextWidth(word,layout.style,px,measure))+pad);
        out.push({text:word,line:index,x:left,y:top,width:right-left,height:Math.min(height,safe.y+safe.height-top),radius:Math.round(px*0.1)});
      }
      before += word + ' ';
    }
  });
  return out;
}
/** Word timings for a laid-out caption: one entry per captionWords entry, same order. */
export const captionWordTimes = (words: readonly CaptionWord[], startMs: number, endMs: number) =>
  estimateWordTimes(words.map((w) => w.text).join(' '), startMs, endMs);
/** Shared by preview and ASS. Input is always the spoken (original) row, never its translation. */
export const captionSpokenTiming = (words: readonly {text:string}[], cue:{startMs:number;endMs:number;words?:readonly WordTime[]}) =>
  spokenWordTiming(words,cue.words,cue.startMs,cue.endMs,estimateWordTimes);
/** Baseline of a line: the font's ascent + descent box (em fractions) centred in the line box. */
export const captionBaseline = (line: Pick<CaptionLine, 'y' | 'height' | 'fontPx'>, font: { ascent: number; descent: number }) =>
  line.y + (line.height - (font.ascent + font.descent) * line.fontPx) / 2 + font.ascent * line.fontPx;

// ---------------------------------------------------------------------------------------------
// Font library view shared by the server (FFmpeg) and the browser (owner TYPE).
export interface CaptionFontInfo {
  /** Unique id of one font FILE, e.g. 'pretendard-700' or an uploaded font's id. */
  id: string;
  /** Family id shared by its weights, e.g. 'pretendard'. A caption style may name either. */
  familyId: string;
  family: string;
  weight: number;
}
export const CAPTION_DEFAULT_FAMILY = 'pretendard';
/** Families tried, in order, for characters the chosen font lacks. */
export const CAPTION_FALLBACK_FAMILIES: readonly string[] = [CAPTION_DEFAULT_FAMILY, 'ibm-plex-sans-kr'];
const nearest = <T extends CaptionFontInfo>(fonts: readonly T[], familyId: string, weight: number): T | undefined =>
  fonts.filter((f) => f.familyId === familyId).sort((a, b) => Math.abs(a.weight - weight) - Math.abs(b.weight - weight) || b.weight - a.weight || (a.id < b.id ? -1 : 1))[0];
/** The font files to try, first to last, for a style's font id and weight: the exact file when `fontId`
 * names one, else the family's nearest weight (ties: the heavier); then the fallback families.
 * 'default' and unknown ids resolve to the default family. */
export function fontChain<T extends CaptionFontInfo>(fonts: readonly T[], fontId: string, weight: number): T[] {
  const exact = fonts.find((f) => f.id === fontId);
  const chain = [exact ?? nearest(fonts, fontId, weight), ...CAPTION_FALLBACK_FAMILIES.map((id) => nearest(fonts, id, exact?.weight ?? weight))];
  return chain.filter((f, i): f is T => !!f && chain.findIndex((g) => g?.id === f.id) === i);
}
/** What a measurer needs from one font file. Advances are flat triples [first code point, last code
 * point, advance in font units], sorted; ascent/descent are the OS/2 win metrics in font units. */
export interface CaptionFontMetrics { unitsPerEm: number; ascent: number; descent: number; advances: readonly number[] }
function advanceOf(m: CaptionFontMetrics, cp: number): number | null {
  const a = m.advances;
  let lo = 0, hi = a.length / 3 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < a[mid * 3]!) hi = mid - 1;
    else if (cp > a[mid * 3 + 1]!) lo = mid + 1;
    else return a[mid * 3 + 2]!;
  }
  return null;
}
const invisible = (cp: number) => (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x2060 || cp === 0xfeff || (cp >= 0x300 && cp <= 0x36f);
const wide = (cp: number) => (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || cp >= 0x1f000;
/** Index of the first font in `chain` that has `cp`; -1 when none has it (the renderer's own fallback draws it). */
export const fontIndexFor = (chain: readonly CaptionFontMetrics[], cp: number) => chain.findIndex((m) => advanceOf(m, cp) !== null);
/** Text cut into runs of one font each (index into `chain`; -1 = no bundled font has these characters).
 * White space and invisible characters stay with the run before them. */
export function fontRuns(text: string, chain: readonly CaptionFontMetrics[]): { text: string; font: number }[] {
  const runs: { text: string; font: number }[] = [];
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0)!;
    const last = runs.at(-1);
    let font = fontIndexFor(chain, cp);
    if (last && (invisible(cp) || (ch === ' ' && (last.font < 0 || advanceOf(chain[last.font]!, cp) !== null)))) font = last.font;
    if (last && last.font === font) last.text += ch;
    else runs.push({ text: ch, font });
  }
  return runs;
}
/** Width in pixels by summed advances (no kerning, no ligatures: both renderers turn them off).
 * A character no font has counts 1 em when it is East Asian wide or an emoji, else 0.6 em. */
export function tableWidth(text: string, chain: readonly CaptionFontMetrics[], px: number): number {
  let sum = 0;
  for (const run of fontRuns(text, chain)) {
    const m = chain[run.font];
    for (const ch of Array.from(run.text)) {
      const cp = ch.codePointAt(0)!;
      const adv = m ? advanceOf(m, cp) : null;
      sum += adv !== null && m ? adv / m.unitsPerEm : invisible(cp) ? 0 : wide(cp) ? 1 : 0.6;
    }
  }
  return sum * px;
}
