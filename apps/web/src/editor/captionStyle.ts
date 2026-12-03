import { sequenceCaptions, type EditorProject } from '../../../../contracts/editor.ts';
import { frameAt, frameShownAt } from '../../../../contracts/editor-clock.ts';
import {
  captionBaseline, captionParts, captionSpokenTiming, captionWords, fontChain, layoutCaption, resolveCaptionStyle, tableWidth,
  CAPTION_DEFAULT_FAMILY, type CaptionFontInfo, type CaptionFontMetrics, type CaptionLayout, type CaptionMeasure, type CaptionWord,
} from '../../../../contracts/editor-captions.ts';

/** Pure caption preview model: the SAME layout, line breaks and word timing the exporter burns in
 * (apps/server/src/editor/render-captions.ts), computed from the contract with the browser's measurer. */
export type CaptionFrame = { w: number; h: number };
export const CAPTION_FRAMES: Record<EditorProject['aspect'], CaptionFrame> = { '16:9': { w: 1920, h: 1080 }, '9:16': { w: 1080, h: 1920 }, '1:1': { w: 1080, h: 1080 } };
export type CaptionProject = Pick<EditorProject, 'clips' | 'captions' | 'aspect' | 'captionStyle' | 'translations' | 'captionLang'>;
/** A font file the browser can load, as listed by GET /editor/fonts. */
export interface WebFont extends CaptionFontInfo { url?: string; metricsUrl?: string }
/** Fonts and the advance tables loaded so far (by font id). */
export interface FontBook { fonts: readonly WebFont[]; metrics: ReadonlyMap<string, CaptionFontMetrics> }
export const EMPTY_BOOK: FontBook = { fonts: [], metrics: new Map() };
export const cssFamily = (id: string) => `cutfont-${id}`;
/** The font files for a style, first to last (same order as the exporter's fallback chain). */
export const styleChain = (book: FontBook, fontId: string, weight: number): WebFont[] =>
  fontChain(book.fonts, fontId === 'default' ? CAPTION_DEFAULT_FAMILY : fontId, weight);
/** Ascent and descent (em) used when the font's table is not loaded yet: Pretendard's. */
export const FALLBACK_EM = { ascent: 0.952, descent: 0.241 };
const wide = (cp: number) => (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || cp >= 0x1f000;
/** Rough width used only until the font tables arrive (or when the server has no font route). */
export const estimateWidth: CaptionMeasure = (text, _font, px) => Array.from(text).reduce((n, ch) => n + (ch === ' ' ? 0.25 : wide(ch.codePointAt(0)!) ? 0.92 : 0.56), 0) * px;
/** The measurer for a style: summed advances from the font tables (exactly what the exporter uses)
 * once every font of the chain has its table; the estimate before that. `exact` says which. */
export function styleMeasure(book: FontBook, fontId: string, weight: number): { measure: CaptionMeasure; exact: boolean; chain: WebFont[]; em: { ascent: number; descent: number } } {
  const chain = styleChain(book, fontId, weight), tables = chain.map((f) => book.metrics.get(f.id));
  if (!chain.length || tables.some((t) => !t)) return { measure: estimateWidth, exact: false, chain, em: FALLBACK_EM };
  const ready = tables as CaptionFontMetrics[], first = ready[0]!;
  return { measure: (text, _font, px) => tableWidth(text, ready, px), exact: true, chain, em: { ascent: first.ascent / first.unitsPerEm, descent: first.descent / first.unitsPerEm } };
}
export interface CaptionDraw {
  layout: CaptionLayout;
  /** Baseline y of every layout line. */
  baselines: number[];
  /** Word boxes of the first language (empty unless the preset highlights words). */
  words: CaptionWord[];
  /** Index into `words` of the word being said on this frame; -1 = none. */
  activeWord: number;
  timing?: ReturnType<typeof captionSpokenTiming>['mode'];
  sourceTimed?:boolean;
}
/** What the exporter draws on the frame shown at `timeMs`, or null when no caption is up.
 * One caption up: its layout (with the second language for two-language presets) and the current word.
 * Several at once: their texts stacked as typed lines, no word highlight. */
export function captionDrawAt(project: CaptionProject, lang: string | null | undefined, timeMs: number, frame: CaptionFrame, measure: CaptionMeasure, em = FALLBACK_EM): CaptionDraw | null {
  const style = project.captionStyle;
  if (!style) return null;
  const k = frameShownAt(timeMs);
  const active = sequenceCaptions(project, lang).filter((c) => frameAt(c.seqStartMs) <= k && k < frameAt(c.seqEndMs) && c.text.trim());
  if (!active.length) return null;
  const finish = (layout: CaptionLayout, words: CaptionWord[], activeWord: number): CaptionDraw =>
    ({ layout, baselines: layout.lines.map((l) => captionBaseline(l, em)), words, activeWord });
  if (active.length > 1) return finish(layoutCaption(active.map((c) => c.text.trim()).join('\n'), style, frame, measure), [], -1);
  const cue = active[0]!, parts = captionParts({ text: cue.text.trim(), ...(cue.original === undefined ? {} : { original: cue.original.trim() }) }, style);
  const layout = layoutCaption(parts.primary, style, frame, measure, parts.secondary);
  const words = captionWords(layout, measure);
  if (!words.length) return finish(layout, words, -1);
  // Move the displayed frame onto the original asset's clock; do not extend an ASR word through a pause.
  const clip = project.clips.find((c) => c.id === cue.clipId);
  const shift = cue.seqStartMs - Math.max(cue.startMs, clip?.inMs ?? cue.startMs);
  const timing = captionSpokenTiming(words, cue);
  const current = timing.windows.find(t => frameAt(t.startMs + shift) <= k && k < frameAt(t.endMs + shift));
  return {...finish(layout, words, current?.index ?? -1), timing:timing.mode,sourceTimed:!!cue.words?.length};
}
/** Font weight of the preset a style resolves to (for loading the right file). */
export const styleFont = (project: Pick<EditorProject, 'captionStyle'>) => { const s = resolveCaptionStyle(project.captionStyle); return { font: s.font, weight: s.weight }; };
