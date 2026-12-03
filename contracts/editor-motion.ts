/** Cutroom motion graphics v1: bounded, deterministic overlays shared by the browser monitor and the
 * burned FFmpeg export. Graphics reference ORIGINAL source time on a clip (like captions) and are
 * clipped to that clip's in/out bounds when sequenced. Every animated value is a pure function of
 * the 30fps output frame index, so preview and MP4 agree frame-for-frame. */
import type { EditorClip, EditorProject } from './editor.ts';
import { frameAt } from './editor-clock.ts';

export type EditorGraphicKind = 'title' | 'lower-third' | 'callout' | 'hook' | 'quote' | 'chapter' | 'cta' | 'term';
/** Look of a graphic. Absent = 'clean' (the v1 look), so projects saved before styles existed are unchanged. */
export type EditorGraphicStyle = 'clean' | 'bold' | 'box';
export interface EditorGraphic {
  id: string;
  clipId: string;
  kind: EditorGraphicKind;
  text: string;
  startMs: number;
  endMs: number;
  /** Omitted when 'clean'. */
  style?: EditorGraphicStyle;
  /** Optional font id from the font library (resolved by the server). Absent = the template's font. */
  font?: string;
  /** Glossary card ('term' kind only; all four present or absent together with the kind): `text` is the term, `def` a short English definition. */
  def?: string;
  /** Optional Korean gloss under the English definition ('term' only). */
  ko?: string;
  /** Built-in pixel icon id ('term' only). Absent = 'info'. Only ids from EXPLAINER_ICONS exist: no model-supplied artwork. */
  icon?: ExplainerIcon;
  /** Where the graphic sits. 'term': one of EXPLAINER_PLACES, absent = 'left'. Every other kind: one of GRAPHIC_PLACES (safe anchors clear of the
   * caption band and the title-safe margins), absent = the kind's fixed v1 position, so projects saved before places existed render unchanged. */
  place?: GraphicPlace;
  /** 'term' only. 'full' = full-frame explainer cutaway (dark plate over the whole picture, icon + term + definition + Korean line centred);
   * audio and captions keep playing over it. Absent or 'card' = the card at `place`. */
  display?: TermDisplay;
}
export const TERM_DISPLAYS = ['card', 'full'] as const;
export type TermDisplay = (typeof TERM_DISPLAYS)[number];
export const validTermDisplay = (v: unknown): v is TermDisplay => v === 'card' || v === 'full';
/** The three kinds that existed before the template catalogue (kept for callers that pin the v1 set). */
export const GRAPHIC_KINDS_V1 = ['title', 'lower-third', 'callout'] as const satisfies readonly EditorGraphicKind[];
/** Graphics available to the text-only generalist. Term definitions come from the reviewed glossary planner or inspector. */
export const MOTION_ROLE_KINDS: readonly EditorGraphicKind[] = [...GRAPHIC_KINDS_V1, 'hook', 'quote', 'chapter', 'cta'];
export const GRAPHIC_KINDS: readonly EditorGraphicKind[] = [...MOTION_ROLE_KINDS, 'term'];
export const GRAPHIC_STYLES: readonly EditorGraphicStyle[] = ['clean', 'bold', 'box'];
export const validGraphicStyle = (v: unknown): v is EditorGraphicStyle => typeof v === 'string' && (GRAPHIC_STYLES as readonly string[]).includes(v);
export interface GraphicTemplate {
  /** Korean name shown on the gallery tile. */
  title: string;
  /** Korean tooltip, at most 12 characters. */
  hint: string;
  /** Duration a new graphic of this kind gets. */
  defaultMs: number;
  /** Text length the gallery offers (the stored limit stays MAX_GRAPHIC_TEXT; longer text shrinks the type). */
  maxChars: number;
  /** Pre-filled text and the text of the gallery preview. */
  sample: string;
  /** Extra pre-filled fields of the 'term' template. */
  sampleTerm?: { def: string; ko: string; icon: ExplainerIcon; place: ExplainerPlace };
}
/** Template catalogue: one entry per kind; every kind is available in every GRAPHIC_STYLES look. */
export const GRAPHIC_TEMPLATES: Record<EditorGraphicKind, GraphicTemplate> = {
  title: { title: '타이틀', hint: '가운데 큰 제목', defaultMs: 3000, maxChars: 60, sample: '오늘의 주제' },
  'lower-third': { title: '하단 정보', hint: '이름·소속 표시', defaultMs: 4000, maxChars: 60, sample: '고범수 · 개발자' },
  callout: { title: '강조 문구', hint: '오른쪽 위 강조', defaultMs: 2500, maxChars: 60, sample: '여기를 보세요' },
  hook: { title: '훅 카드', hint: '첫 3초 훅', defaultMs: 2500, maxChars: 40, sample: '3초 안에 끝냅니다' },
  quote: { title: '인용', hint: '말을 크게 인용', defaultMs: 4000, maxChars: 60, sample: '평범함이 쌓이면 비범함이 된다' },
  chapter: { title: '챕터', hint: '왼쪽 위 구간 이름', defaultMs: 3000, maxChars: 24, sample: '1. 시작하기' },
  cta: { title: '엔드 카드', hint: '끝에서 행동 유도', defaultMs: 3000, maxChars: 30, sample: '구독하고 다음 편 보기' },
  term: { title: '용어 카드', hint: '낯선 용어 설명', defaultMs: 3500, maxChars: 24, sample: 'Embedding',
    sampleTerm: { def: 'Text turned into numbers so similar meanings sit close together.', ko: '뜻이 비슷한 글을 가깝게 두는 숫자 표현', icon: 'vector', place: 'left' } },
};
/** Project-level motion of the graphics (editor-motion-fx.ts). Absent = the v1 motion, unchanged for projects saved before it existed. */
export const PROJECT_MOTIONS = ['calm', 'standard', 'lively'] as const;
export type ProjectMotion = (typeof PROJECT_MOTIONS)[number];
export const validProjectMotion = (v: unknown): v is ProjectMotion => typeof v === 'string' && (PROJECT_MOTIONS as readonly string[]).includes(v);
export const MAX_GRAPHICS = 32;
export const MAX_GRAPHIC_TEXT = 60;
export const MOTION_FPS = 30;
/** Output raster per aspect; layout below is computed in these pixels and mirrored as % in CSS. */
export const OUTPUT_SIZE = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] } as const;

const gid = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(v);
export const MAX_TERM_DEF = 90, MAX_TERM_KO = 48;
export const EXPLAINER_PLACES = ['left', 'right', 'upper-left', 'upper-right', 'top', 'lower'] as const;
export type ExplainerPlace = (typeof EXPLAINER_PLACES)[number];
export const EXPLAINER_ICON_IDS = ['agent', 'skill', 'note', 'vector', 'search', 'database', 'chip', 'info'] as const;
export type ExplainerIcon = (typeof EXPLAINER_ICON_IDS)[number];
/** Safe anchors for every non-term kind: three columns (left / centre / right inside the 6 % side margins) x four rows
 * (top 8 %, upper ~30 %, middle ~46 %, lower ending at 72 %, above the bottom caption band). A superset of EXPLAINER_PLACES. */
export const GRAPHIC_PLACES = ['top-left', 'top', 'top-right', 'upper-left', 'upper-right', 'left', 'center', 'right', 'lower-left', 'lower', 'lower-right'] as const;
export type GraphicPlace = (typeof GRAPHIC_PLACES)[number];
export const validGraphicPlace = (v: unknown): v is GraphicPlace => typeof v === 'string' && (GRAPHIC_PLACES as readonly string[]).includes(v);
export const GRAPHIC_PLACE_NAMES: Record<GraphicPlace, string> = { 'top-left': '왼쪽 맨 위', top: '맨 위', 'top-right': '오른쪽 맨 위', 'upper-left': '왼쪽 위', 'upper-right': '오른쪽 위', left: '왼쪽', center: '가운데', right: '오른쪽', 'lower-left': '왼쪽 아래', lower: '아래', 'lower-right': '오른쪽 아래' };
/** Places a kind may take (term cards keep their own card places). */
export const placesFor = (kind: EditorGraphicKind): readonly GraphicPlace[] => (kind === 'term' ? EXPLAINER_PLACES : GRAPHIC_PLACES);
export const validExplainerPlace = (v: unknown): v is ExplainerPlace => typeof v === 'string' && (EXPLAINER_PLACES as readonly string[]).includes(v);
export const validExplainerIcon = (v: unknown): v is ExplainerIcon => typeof v === 'string' && (EXPLAINER_ICON_IDS as readonly string[]).includes(v);
const gms = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 86_400_000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** Graphic text: one logical line, trimmed, 1..60 code points, no control/bidi-override characters. */
export function validGraphicText(v: unknown): v is string {
  if (typeof v !== 'string' || !v.trim() || v !== v.trim() || CONTROL.test(v)) return false;
  return Array.from(v).length <= MAX_GRAPHIC_TEXT;
}
/** One-line card copy: trimmed, 1..max code points, no control/bidi characters. */
export const validCardLine = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v === v.trim() && !CONTROL.test(v) && Array.from(v).length <= max;
/** Validates `project.graphics` (absent is valid) against already-validated clip bounds. */
export function validateEditorGraphics(v: unknown, clips: ReadonlyMap<string, { inMs: number; outMs: number }>): boolean {
  if (v === undefined) return true;
  if (!Array.isArray(v) || v.length > MAX_GRAPHICS) return false;
  const ids = new Set<string>();
  for (const g of v as unknown[]) {
    if (typeof g !== 'object' || g === null || Array.isArray(g)) return false;
    const o = g as Record<string, unknown>;
    if (!gid(o.id) || ids.has(o.id) || !gid(o.clipId) || !GRAPHIC_KINDS.includes(o.kind as EditorGraphicKind) ||
      !gms(o.startMs) || !gms(o.endMs) || o.endMs <= o.startMs || !validGraphicText(o.text) ||
      (o.style !== undefined && !validGraphicStyle(o.style)) || (o.font !== undefined && !gid(o.font))) return false;
    if (o.kind === 'term') {
      if (!validCardLine(o.def, MAX_TERM_DEF) || (o.ko !== undefined && !validCardLine(o.ko, MAX_TERM_KO)) ||
        (o.icon !== undefined && !validExplainerIcon(o.icon)) || (o.place !== undefined && !validExplainerPlace(o.place)) || (o.display !== undefined && !validTermDisplay(o.display))) return false;
    } else if (o.def !== undefined || o.ko !== undefined || o.icon !== undefined || o.display !== undefined || (o.place !== undefined && !validGraphicPlace(o.place))) return false;
    const clip = clips.get(o.clipId);
    if (!clip || o.startMs < clip.inMs || o.endMs > clip.outMs) return false;
    ids.add(o.id);
  }
  return true;
}

/** Frame numbering comes from the shared integer edit clock (contracts/editor-clock.ts):
 * frameAt = first output frame whose canonical stamp ceil(k*100/3) is >= ms (same rule the exporter
 * uses for captions and cuts); frameShownAt = output frame displayed at sequence time ms. */
export { frameAt, frameShownAt } from './editor-clock.ts';

export interface SequencedGraphic extends EditorGraphic {
  seqStartMs: number;
  seqEndMs: number;
  /** Inclusive first / exclusive last output frame on the global 30fps clock. */
  startFrame: number;
  endFrame: number;
}
/** Maps graphics to sequence time, clipped to their clip bounds; drops orphaned/empty ones. */
export function sequenceGraphics(p: Pick<EditorProject, 'clips'> & { graphics?: EditorGraphic[] }): SequencedGraphic[] {
  let offset = 0;
  const spans = new Map<string, { c: EditorClip; at: number }>();
  for (const c of p.clips) { spans.set(c.id, { c, at: offset }); offset += c.outMs - c.inMs; }
  return (p.graphics ?? [])
    .flatMap((g) => {
      const s = spans.get(g.clipId);
      if (!s) return [];
      const a = Math.max(g.startMs, s.c.inMs), b = Math.min(g.endMs, s.c.outMs);
      if (a >= b) return [];
      const seqStartMs = s.at + a - s.c.inMs, seqEndMs = s.at + b - s.c.inMs;
      const startFrame = frameAt(seqStartMs), endFrame = frameAt(seqEndMs);
      return endFrame > startFrame ? [{ ...g, seqStartMs, seqEndMs, startFrame, endFrame }] : [];
    })
    .sort((a, b) => a.seqStartMs - b.seqStartMs || a.seqEndMs - b.seqEndMs || a.id.localeCompare(b.id));
}

/** Animation timing in frames: 400ms ease-out intro, 267ms linear outro, shrunk for short graphics. */
export function motionTiming(frames: number) {
  return { inFrames: Math.min(12, Math.max(1, Math.floor(frames / 3))), outFrames: Math.min(8, Math.max(1, Math.floor(frames / 4))) };
}
/** Intro easing of the slide. 'cubic' = ease-out cubic (v1); 'back' = ease-out back, which overshoots then settles. */
export type MotionEase = 'cubic' | 'back';
/** Ease-out-back constants (overshoot ~10%); the exporter writes the same polynomial as an FFmpeg expression. */
export const BACK_C1 = 1.70158, BACK_C3 = 2.70158;
export interface MotionState {
  /** 0..1 eased intro progress (drives rule growth and opacity). */
  enter: number;
  /** 0..1 overall opacity (intro ease x outro fade). */
  opacity: number;
  /** Slide progress: equals `enter` for 'cubic'; passes 1 before settling on it for 'back'. */
  slide: number;
}
/** Pure animation state for frame k (0-based) of a graphic lasting `frames` frames. */
export function motionState(k: number, frames: number, ease: MotionEase = 'cubic'): MotionState {
  const { inFrames, outFrames } = motionTiming(frames);
  const p = Math.min(1, (k + 1) / inFrames);
  const enter = 1 - (1 - p) ** 3;
  const slide = ease === 'back' ? 1 - BACK_C3 * (1 - p) ** 3 + BACK_C1 * (1 - p) ** 2 : enter;
  return { enter, opacity: enter * Math.min(1, (frames - k) / outFrames), slide };
}

export interface GraphicLayout {
  kind: EditorGraphicKind;
  width: number; height: number;
  fontSize: number; lineHeight: number;
  /** Extra glyph weight as an outline in the text colour (px; FFmpeg borderw, CSS text-stroke x2). */
  stroke: number;
  align: 'center' | 'left' | 'right';
  /** Wrapped text lines (identical in browser and export). */
  lines: string[];
  /** Text block top-left (title: center x) in output px; `anchorX` meaning depends on align. */
  anchorX: number; top: number;
  /** Slide offset at enter=0, applied along `slideAxis` and eased to 0. */
  slide: number; slideAxis: 'x' | 'y';
  /** Slide easing; absent = 'cubic'. */
  ease?: MotionEase;
  color: string; shadow: number;
  /** Optional background plate drawn around the text (padding in px). */
  plate?: { color: string; opacity: number; pad: number };
  /** Accent rule. Grows along `grow` with `enter`. */
  rule?: { x: number; y: number; w: number; h: number; color: string; grow: 'center-x' | 'down' };
  /** Glossary card geometry ('term' kind): replaces the single text block. */
  card?: TermCard;
}
/** Owner brand (bstack youtube-upload assets/brand/brand.json): crimson fills, pink lines/small text on dark. Neutral plates carry the rest. */
export const MOTION_ACCENT = '#A32142', MOTION_ACCENT_TEXT = '#F7B6C6';
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
const widthEm = (g: string) => (/^\s$/.test(g) ? 0.33 : /^[\x21-\x7e]$/.test(g) ? (/[MW@%]/.test(g) ? 0.94 : 0.64) : 1);
/** Deterministic grapheme-aware wrap (CJK breaks anywhere, Latin prefers spaces). */
export function wrapGraphicText(text: string, widthInEm: number): string[] {
  const lines: string[] = [];
  let words: string[] = [], used = 0;
  for (const { segment } of graphemes.segment(text.trim())) {
    if (used + widthEm(segment) > widthInEm && words.length) {
      const split = words.findLastIndex((v) => /\s/.test(v));
      // Break at the last space unless the word after it is itself wider than a line (then it has to be split anyway).
      // CJK text has few spaces: there the old rule stays (a space in the first half of the line is ignored).
      const tail = split >= 0 ? words.slice(split + 1).reduce((n, g) => n + widthEm(g), 0) + widthEm(segment) : Infinity;
      const latinWord = split >= 0 && words.slice(split + 1).every((g) => /^[\x21-\x7e]$/.test(g)) && tail <= widthInEm * 0.9;
      const before = split > words.length / 2 || latinWord ? words.splice(0, split + 1) : words.splice(0);
      lines.push(before.join('').trim());
      while (words[0] && /\s/.test(words[0])) words.shift();
      used = words.reduce((n, g) => n + widthEm(g), 0);
    }
    if (!words.length && /\s/.test(segment)) continue;
    words.push(segment); used += widthEm(segment);
  }
  if (words.length) lines.push(words.join('').trim());
  return lines.filter(Boolean);
}
/** Line advance as a multiple of font size; the exporter sets drawtext line spacing to match. */
export const LINE_HEIGHT = 1.25;
/** Natural line advance of the export font (ascent+descent) measured in FFmpeg drawtext. */
export const FONT_ADVANCE = 1.2;
/** Extra px FFmpeg must add between lines so its advance equals `lineHeight`. */
export const lineGap = (l: Pick<GraphicLayout, 'fontSize' | 'lineHeight'>) => l.lineHeight - Math.round(l.fontSize * FONT_ADVANCE);
/** Max wrapped lines per kind; font size shrinks in fixed 5% steps (to 50%) until the text fits. */
export const MAX_GRAPHIC_LINES = { title: 3, 'lower-third': 3, callout: 3, hook: 3, quote: 4, chapter: 2, cta: 2, term: 2 } as const;
/** Burn-in palette. These are picture content (identical in every UI theme and in the MP4), not UI chrome. */
export const MOTION_WHITE = '#FFFFFF', MOTION_INK = '#111318', MOTION_PLATE = '#0B0D12';
/** 'bold' enlarges the type by this factor before wrapping. */
export const BOLD_SCALE = 1.2;
type Styled = Pick<EditorGraphic, 'kind' | 'text'> & Partial<Pick<EditorGraphic, 'def' | 'ko' | 'icon' | 'place' | 'display'>> & { style?: EditorGraphicStyle };
/** Layout of a graphic in output pixels. One definition per kind x style, consumed by the preview and the exporter.
 *
 * Kinds (clean look):
 *  title        centred headline under an accent rule that grows from its centre; rises into place.
 *  lower-third  dark plate + accent bar bottom-left, above the captions; slides in from the left.
 *  callout      accent plate top-right with dark text; drops in.
 *  hook         large centred headline around 42% height; rises into place.
 *  quote        left-aligned text block centred on 46% height beside an accent bar that grows down; slides in from the left.
 *  chapter      small dark label top-left with an accent bar; slides in from the left.
 *  cta          centred accent plate with dark text ending at 72% height; rises into place.
 * Styles, applied on top of the kind:
 *  clean  as above (v1 look; ease-out cubic).
 *  bold   type x1.2, heavier stroke, slide x1.5 with ease-out back; text on no plate or a dark plate turns accent
 *         (a rule on plain text turns white); text on an accent plate stays dark.
 *  box    plain text gains a dark plate; a dark plate becomes white with dark text; an accent plate becomes dark with accent text. */
export function graphicLayout(g: Styled, aspect: EditorProject['aspect']): GraphicLayout {
  if (g.kind === 'term') return termLayout(g, aspect);
  let layout = layoutAt(g, aspect, 20);
  for (let step = 19; step >= 10 && layout.lines.length > MAX_GRAPHIC_LINES[g.kind]; step--) layout = layoutAt(g, aspect, step);
  return layout;
}
function layoutAt(g: Styled, aspect: EditorProject['aspect'], step: number): GraphicLayout {
  const style = g.style ?? 'clean';
  return style === 'clean' ? baseLayout(g, aspect, step, 1, 0) : restyle(baseLayout(g, aspect, step, style === 'bold' ? BOLD_SCALE : 1, style === 'box' ? 1 : 0), style);
}
function restyle(l: GraphicLayout, style: 'bold' | 'box'): GraphicLayout {
  if (style === 'bold') {
    const bold: GraphicLayout = { ...l, stroke: Math.max(2, Math.round(l.fontSize * 0.045)), slide: Math.round(l.slide * 1.5), ease: 'back' };
    if (!l.plate) return { ...bold, color: MOTION_ACCENT_TEXT, ...(l.rule ? { rule: { ...l.rule, color: MOTION_WHITE } } : {}) };
    return l.plate.color === MOTION_ACCENT ? bold : { ...bold, color: MOTION_ACCENT_TEXT, plate: { ...l.plate, opacity: 0.85 } };
  }
  // Plain-text kinds already received their dark plate from baseLayout (its padding moves the geometry).
  if (l.plate?.color === MOTION_ACCENT) return { ...l, color: MOTION_ACCENT_TEXT, plate: { ...l.plate, color: MOTION_PLATE, opacity: 0.9 } };
  if (l.plate && l.color === MOTION_WHITE && l.plate.opacity < 0.8) return { ...l, color: MOTION_INK, plate: { ...l.plate, color: MOTION_WHITE, opacity: 1 } };
  return l;
}
/** `k` scales the type; `boxed` = 1 asks plain-text kinds for a dark plate (ignored by kinds that own a plate). */
function baseLayout(g: Styled, aspect: EditorProject['aspect'], step: number, k: number, boxed: 0 | 1): GraphicLayout {
  if (g.place !== undefined && validGraphicPlace(g.place)) return placedLayout(g, g.place, aspect, step, k, boxed);
  const [width, height] = OUTPUT_SIZE[aspect];
  const u = Math.min(width, height) / 100;
  const r = Math.round, size = (base: number) => r((base * u * step * k) / 20);
  const box = (pad: number) => ({ shadow: 0, plate: { color: MOTION_PLATE, opacity: 0.82, pad } });
  if (g.kind === 'title') {
    const fontSize = size(7.2), ruleH = Math.max(2, r(0.7 * u)), ruleW = r(16 * u), ruleY = r(height * 0.36);
    return { kind: g.kind, width, height, fontSize, lineHeight: r(fontSize * LINE_HEIGHT), stroke: Math.max(1, r(fontSize * 0.02)), align: 'center',
      lines: wrapGraphicText(g.text, (width * 0.84) / fontSize), anchorX: r(width / 2), top: ruleY + ruleH + r(2.6 * u),
      slide: r(3 * u), slideAxis: 'y', color: '#FFFFFF', shadow: Math.max(1, r(0.35 * u)), ...(boxed ? box(r(1.6 * u)) : {}),
      rule: { x: r((width - ruleW) / 2), y: ruleY, w: ruleW, h: ruleH, color: MOTION_ACCENT, grow: 'center-x' } };
  }
  if (g.kind === 'lower-third') {
    const fontSize = size(4.6), pad = r(1.4 * u), lineHeight = r(fontSize * LINE_HEIGHT);
    const barX = r(width * 0.06), barW = Math.max(3, r(0.8 * u)), textX = barX + barW + r(1.2 * u) + pad;
    const lines = wrapGraphicText(g.text, (width * 0.9 - textX - pad) / fontSize);
    const top = r(height * 0.78) - lines.length * lineHeight;
    return { kind: g.kind, width, height, fontSize, lineHeight, stroke: 1, align: 'left', lines, anchorX: textX, top,
      slide: -r(4 * u), slideAxis: 'x', color: '#FFFFFF', shadow: 0, plate: { color: '#0B0D12', opacity: 0.66, pad },
      rule: { x: barX, y: top - pad, w: barW, h: lines.length * lineHeight + 2 * pad, color: MOTION_ACCENT, grow: 'down' } };
  }
  if (g.kind === 'hook') {
    const fontSize = size(9), lineHeight = r(fontSize * LINE_HEIGHT);
    const lines = wrapGraphicText(g.text, (width * 0.84) / fontSize);
    return { kind: g.kind, width, height, fontSize, lineHeight, stroke: Math.max(2, r(fontSize * 0.035)), align: 'center', lines,
      anchorX: r(width / 2), top: r(height * 0.42) - r((lines.length * lineHeight) / 2),
      slide: r(5 * u), slideAxis: 'y', color: MOTION_WHITE, shadow: Math.max(1, r(0.5 * u)), ...(boxed ? box(r(1.8 * u)) : {}) };
  }
  if (g.kind === 'quote') {
    const fontSize = size(5.4), lineHeight = r(fontSize * LINE_HEIGHT), pad = boxed ? r(1.4 * u) : 0;
    const barX = r(width * 0.12), barW = Math.max(3, r(0.8 * u)), textX = barX + barW + r(2 * u) + pad;
    const lines = wrapGraphicText(g.text, (width * 0.88 - textX - pad) / fontSize);
    const top = r(height * 0.46) - r((lines.length * lineHeight) / 2);
    return { kind: g.kind, width, height, fontSize, lineHeight, stroke: Math.max(1, r(fontSize * 0.02)), align: 'left', lines, anchorX: textX, top,
      slide: -r(3 * u), slideAxis: 'x', color: MOTION_WHITE, shadow: Math.max(1, r(0.35 * u)), ...(boxed ? box(pad) : {}),
      rule: { x: barX, y: top - pad, w: barW, h: lines.length * lineHeight + 2 * pad, color: MOTION_ACCENT, grow: 'down' } };
  }
  if (g.kind === 'chapter') {
    const fontSize = size(3.4), lineHeight = r(fontSize * LINE_HEIGHT), pad = r(1.1 * u);
    const barX = r(width * 0.06), barW = Math.max(3, r(0.6 * u)), textX = barX + barW + pad;
    const lines = wrapGraphicText(g.text, (width * (width > height ? 0.36 : 0.56)) / fontSize);
    const top = r(height * 0.08) + pad;
    return { kind: g.kind, width, height, fontSize, lineHeight, stroke: 1, align: 'left', lines, anchorX: textX, top,
      slide: -r(3 * u), slideAxis: 'x', color: MOTION_WHITE, shadow: 0, plate: { color: MOTION_PLATE, opacity: 0.66, pad },
      rule: { x: barX, y: top - pad, w: barW, h: lines.length * lineHeight + 2 * pad, color: MOTION_ACCENT, grow: 'down' } };
  }
  if (g.kind === 'cta') {
    const fontSize = size(5), lineHeight = r(fontSize * LINE_HEIGHT), pad = r(1.8 * u);
    const lines = wrapGraphicText(g.text, (width * 0.7) / fontSize);
    return { kind: g.kind, width, height, fontSize, lineHeight, stroke: 1, align: 'center', lines, anchorX: r(width / 2),
      top: r(height * 0.72) - pad - lines.length * lineHeight, slide: r(4 * u), slideAxis: 'y', color: MOTION_WHITE, shadow: 0,
      plate: { color: MOTION_ACCENT, opacity: 1, pad } };
  }
  const fontSize = size(4.2), pad = r(1.3 * u), right = r(width * 0.06);
  return { kind: g.kind, width, height, fontSize, lineHeight: r(fontSize * LINE_HEIGHT), stroke: 1, align: 'right',
    lines: wrapGraphicText(g.text, (width * (width > height ? 0.4 : 0.62)) / fontSize), anchorX: width - right - pad, top: r(height * 0.08) + pad,
    slide: -r(3 * u), slideAxis: 'y', color: MOTION_WHITE, shadow: 0, plate: { color: MOTION_ACCENT, opacity: 1, pad } };
}
/** Per-kind look of a placed graphic: base type size (% of the short side), plate, decoration, slide amount and wrap widths
 * (fraction of the frame width: side places landscape / portrait, centre places). Same numbers as the kind's v1 layout. */
const PLACED: Record<Exclude<EditorGraphicKind, 'term'>, { size: number; plate?: { color: string; opacity: number; pad: number }; boxPad: number; deco: 'bar' | 'rule' | 'none'; barW: number; barGap: number; slide: number; stroke: (f: number) => number; shadow: number; side: [number, number]; center: number }> = {
  title: { size: 7.2, boxPad: 1.6, deco: 'rule', barW: 0.7, barGap: 2.6, slide: 3, stroke: (f) => Math.max(1, Math.round(f * 0.02)), shadow: 0.35, side: [0.44, 0.84], center: 0.84 },
  'lower-third': { size: 4.6, plate: { color: MOTION_PLATE, opacity: 0.66, pad: 1.4 }, boxPad: 1.4, deco: 'bar', barW: 0.8, barGap: 1.2, slide: 4, stroke: () => 1, shadow: 0, side: [0.42, 0.8], center: 0.8 },
  callout: { size: 4.2, plate: { color: MOTION_ACCENT, opacity: 1, pad: 1.3 }, boxPad: 1.3, deco: 'none', barW: 0, barGap: 0, slide: 3, stroke: () => 1, shadow: 0, side: [0.4, 0.62], center: 0.62 },
  hook: { size: 9, boxPad: 1.8, deco: 'none', barW: 0, barGap: 0, slide: 5, stroke: (f) => Math.max(2, Math.round(f * 0.035)), shadow: 0.5, side: [0.44, 0.84], center: 0.84 },
  quote: { size: 5.4, boxPad: 1.4, deco: 'bar', barW: 0.8, barGap: 2, slide: 3, stroke: (f) => Math.max(1, Math.round(f * 0.02)), shadow: 0.35, side: [0.4, 0.78], center: 0.76 },
  chapter: { size: 3.4, plate: { color: MOTION_PLATE, opacity: 0.66, pad: 1.1 }, boxPad: 1.1, deco: 'bar', barW: 0.6, barGap: 0, slide: 3, stroke: () => 1, shadow: 0, side: [0.36, 0.56], center: 0.56 },
  cta: { size: 5, plate: { color: MOTION_ACCENT, opacity: 1, pad: 1.8 }, boxPad: 1.8, deco: 'none', barW: 0, barGap: 0, slide: 4, stroke: () => 1, shadow: 0, side: [0.42, 0.7], center: 0.7 },
};
/** Title-safe box all places keep inside (fractions): 6 % side margins, 8 % top, and the bottom edge of the lower row at 72 %, above the bottom caption band (74-96 %). */
export const PLACE_SAFE = { x0: 0.06, x1: 0.94, y0: 0.08, y1: 0.72 } as const;
/** Column and row of a place. */
export function placeAxes(place: GraphicPlace): { col: 'left' | 'center' | 'right'; row: 'top' | 'upper' | 'middle' | 'lower' } {
  const col = place.endsWith('left') ? 'left' : place.endsWith('right') ? 'right' : place === 'left' ? 'left' : place === 'right' ? 'right' : 'center';
  const row = place.startsWith('top') ? 'top' : place.startsWith('upper') ? 'upper' : place.startsWith('lower') ? 'lower' : 'middle';
  return { col, row };
}
/** A non-term graphic at an explicit place. Columns: text left-aligned from the left margin, right-aligned to the right margin, or centred;
 * kinds with a side bar (lower-third, quote, chapter) put it on the outer side, and in the centre column turn it into a short rule above the text.
 * Rows: top = block top at 8 %, upper = centred on 30 %, middle = centred on 46 %, lower = block bottom at 72 %; always clamped into PLACE_SAFE.
 * Slide: top row drops in, lower/centre rise, side places slide in from their own edge. */
function placedLayout(g: Styled, place: GraphicPlace, aspect: EditorProject['aspect'], step: number, k: number, boxed: 0 | 1): GraphicLayout {
  const kind = g.kind as Exclude<EditorGraphicKind, 'term'>, spec = PLACED[kind];
  const [W, H] = OUTPUT_SIZE[aspect], u = Math.min(W, H) / 100, r = Math.round, { col, row } = placeAxes(place);
  const fontSize = r((spec.size * u * step * k) / 20), lineHeight = r(fontSize * LINE_HEIGHT);
  const plate = spec.plate ? { ...spec.plate, pad: r(spec.plate.pad * u) } : boxed ? { color: MOTION_PLATE, opacity: 0.82, pad: r(spec.boxPad * u) } : undefined;
  const pad = plate?.pad ?? 0, x0 = r(W * PLACE_SAFE.x0), x1 = r(W * PLACE_SAFE.x1), yTop = r(H * PLACE_SAFE.y0), yBottom = r(H * PLACE_SAFE.y1);
  const sideBar = spec.deco === 'bar' && col !== 'center', topRule = spec.deco === 'rule' || (spec.deco === 'bar' && col === 'center');
  const barW = sideBar ? Math.max(3, r(spec.barW * u)) : 0, barGap = sideBar ? r(spec.barGap * u) : 0;
  const ruleH = topRule ? Math.max(spec.deco === 'rule' ? 2 : 3, r(spec.barW * u)) : 0, ruleGap = topRule ? r((spec.deco === 'rule' ? 2.6 : 1.6) * u) : 0;
  const wrap = col === 'center' ? spec.center * W : spec.side[W > H ? 0 : 1] * W;
  const lines = wrapGraphicText(g.text, (wrap - barW - barGap - 2 * pad) / fontSize), textH = lines.length * lineHeight;
  const blockH = ruleH + ruleGap + textH + 2 * pad;
  const want = row === 'top' ? yTop : row === 'upper' ? r(H * 0.3 - blockH / 2) : row === 'middle' ? r(H * 0.46 - blockH / 2) : yBottom - blockH;
  const blockTop = Math.max(yTop, Math.min(want, yBottom - blockH)), top = blockTop + ruleH + ruleGap + pad;
  const align = col === 'left' ? 'left' as const : col === 'right' ? 'right' as const : 'center' as const;
  const anchorX = col === 'left' ? x0 + barW + barGap + pad : col === 'right' ? x1 - barW - barGap - pad : r(W / 2);
  const amount = r(spec.slide * u);
  const [slide, slideAxis] = row === 'top' ? [-amount, 'y' as const] : col === 'left' ? [-amount, 'x' as const] : col === 'right' ? [amount, 'x' as const] : [amount, 'y' as const];
  const ruleW = r((spec.deco === 'rule' ? 16 : 10) * u);
  const rule = sideBar ? { x: col === 'left' ? x0 : x1 - barW, y: top - pad, w: barW, h: textH + 2 * pad, color: MOTION_ACCENT, grow: 'down' as const }
    : topRule ? { x: col === 'left' ? x0 : col === 'right' ? x1 - ruleW : r((W - ruleW) / 2), y: blockTop, w: ruleW, h: ruleH, color: MOTION_ACCENT, grow: 'center-x' as const } : undefined;
  return { kind, width: W, height: H, fontSize, lineHeight, stroke: spec.stroke(fontSize), align, lines, anchorX, top, slide, slideAxis,
    color: MOTION_WHITE, shadow: plate ? 0 : Math.max(1, r(spec.shadow * u)), ...(plate ? { plate } : {}), ...(rule ? { rule } : {}) };
}
/** Estimated drawn width of one line in px (the wrap estimator's em widths); drawtext's real width differs by a few percent. */
export const lineWidthEstimate = (line: string, fontSize: number) => Math.round([...graphemes.segment(line)].reduce((n, { segment }) => n + widthEm(segment), 0) * fontSize);
/** Box a graphic occupies at rest, in output px: text block (estimated width + 4 % + stroke) with its plate padding, united with its rule; a term card's rect.
 * Used by the placement planner and the review; drawing never depends on it. */
export function graphicRect(l: GraphicLayout): { x: number; y: number; w: number; h: number } {
  if (l.card) return { ...l.card.rect };
  const pad = l.plate?.pad ?? 0, tw = Math.round(Math.max(0, ...l.lines.map((s) => lineWidthEstimate(s, l.fontSize))) * 1.04) + 2 * l.stroke;
  const x = l.align === 'left' ? l.anchorX : l.align === 'right' ? l.anchorX - tw : l.anchorX - Math.round(tw / 2);
  let x0 = x - pad, y0 = l.top - pad, x1 = x + tw + pad, y1 = l.top + l.lines.length * l.lineHeight + pad + l.shadow;
  if (l.rule) { x0 = Math.min(x0, l.rule.x); y0 = Math.min(y0, l.rule.y); x1 = Math.max(x1, l.rule.x + l.rule.w); y1 = Math.max(y1, l.rule.y + l.rule.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
/** Rule rectangle at a given intro progress (integer px, possibly empty). */
export function ruleAt(rule: NonNullable<GraphicLayout['rule']>, enter: number) {
  if (rule.grow === 'center-x') {
    const w = Math.round(rule.w * enter);
    return { x: rule.x + Math.floor((rule.w - w) / 2), y: rule.y, w, h: rule.h };
  }
  return { x: rule.x, y: rule.y, w: rule.w, h: Math.round(rule.h * enter) };
}
export interface GraphicFrame { graphic: SequencedGraphic; layout: GraphicLayout; state: MotionState; offset: number; rule?: { x: number; y: number; w: number; h: number } }
/** Everything visible at output frame `frame`: the single helper both renderers consume. */
export function graphicsAtFrame(p: Pick<EditorProject, 'clips' | 'aspect'> & { graphics?: EditorGraphic[] }, frame: number, sequenced = sequenceGraphics(p)): GraphicFrame[] {
  return sequenced.filter((g) => g.startFrame <= frame && frame < g.endFrame).map((graphic) => {
    const layout = graphicLayout(graphic, p.aspect);
    const state = motionState(frame - graphic.startFrame, graphic.endFrame - graphic.startFrame, layout.ease);
    return { graphic, layout, state, offset: layout.slide * (1 - state.slide), ...(layout.rule ? { rule: ruleAt(layout.rule, state.enter) } : {}) };
  });
}

// ---------------------------------------------------------------------------------------------- glossary / explainer card
/** Built-in 9x9 pixel icons ('#' = ink). One consistent family, drawn as filled rectangles by both the monitor and the exporter
 * (drawbox), so no image file, remote asset or model-written SVG is ever involved. */
export const EXPLAINER_ICONS: Record<ExplainerIcon, readonly string[]> = {
  agent: ['....#....', '....#....', '.#######.', '.#######.', '.##.#.##.', '.#######.', '.#.###.#.', '##.....##', '.........'],
  skill: ['....#....', '...###...', '...###...', '.#######.', '#########', '.#######.', '...###...', '...###...', '....#....'],
  note: ['.#######.', '.#.....#.', '.#.###.#.', '.#.....#.', '.#.###.#.', '.#.....#.', '.#.##..#.', '.#.....#.', '.#######.'],
  vector: ['#........', '#...##...', '#...##...', '#........', '#....#.##', '#......##', '#........', '#........', '#########'],
  search: ['..####...', '.#....#..', '#......#.', '#......#.', '#......#.', '.#....#..', '..####.#.', '.......##', '........#'],
  database: ['.#######.', '#########', '.........', '.#######.', '#########', '.........', '.#######.', '#########', '.........'],
  chip: ['..#.#.#..', '.#######.', '##.....##', '.#.###.#.', '##.###.##', '.#.###.#.', '##.....##', '.#######.', '..#.#.#..'],
  info: ['..#####..', '.#######.', '###.#.###', '#########', '###...###', '####.####', '####.####', '.#######.', '..#####..'],
};
export const EXPLAINER_ICON_NAMES: Record<ExplainerIcon, string> = { agent: '에이전트', skill: '스킬', note: '노트', vector: '벡터', search: '검색', database: '저장소', chip: '모델', info: '정보' };
export const EXPLAINER_PLACE_NAMES: Record<ExplainerPlace, string> = { left: '왼쪽', right: '오른쪽', 'upper-left': '왼쪽 위', 'upper-right': '오른쪽 위', top: '위', lower: '아래' };
/** Filled rectangles (cell units) covering the icon: horizontal runs merged vertically. */
export function iconRects(id: ExplainerIcon): { x: number; y: number; w: number; h: number }[] {
  const rows = EXPLAINER_ICONS[id], out: { x: number; y: number; w: number; h: number }[] = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== '#') continue;
      let w = 1; while (row[x + w] === '#') w++;
      const same = out.find((r) => r.x === x && r.w === w && r.y + r.h === y);
      if (same) same.h++; else out.push({ x, y, w, h: 1 });
      x += w - 1;
    }
  });
  return out;
}
/** `align` absent = left edge at x; 'center' = every line centred on x (full-frame explainer). */
export interface TermCardText { role: 'term' | 'def' | 'ko'; align?: 'center'; lines: string[]; x: number; top: number; fontSize: number; lineHeight: number; stroke: number; color: string; alpha: number }
export interface TermCard {
  place: ExplainerPlace;
  rect: { x: number; y: number; w: number; h: number };
  plate: { color: string; opacity: number };
  tile: { x: number; y: number; size: number; color: string };
  glyph: { x: number; y: number; w: number; h: number; color: string }[];
  texts: TermCardText[];
}
/** Caption lanes (fraction of frame height) a card must not sit in; mirrors the caption presets' positions. */
export const CAPTION_BANDS = { bottom: [0.74, 0.96], lower: [0.62, 0.9], middle: [0.38, 0.62], top: [0.04, 0.26] } as const;
const DEFAULT_SUBJECT = { landscape: { x: 0.27, y: 0.06, w: 0.46, h: 0.94 }, portrait: { x: 0.08, y: 0.24, w: 0.84, h: 0.42 }, square: { x: 0.2, y: 0.1, w: 0.6, h: 0.9 } } as const;
/** Normalised box where a selfie speaker usually is; cards keep clear of it. */
export const defaultSubject = (aspect: EditorProject['aspect']) => DEFAULT_SUBJECT[aspect === '16:9' ? 'landscape' : aspect === '9:16' ? 'portrait' : 'square'];
/** Layout of a glossary card in output pixels. Hierarchy: icon tile, term (largest, stroked), English definition, Korean gloss (muted).
 * Side places stack tile above the text; 'top' / 'lower' banners put the tile beside it. Styles: clean = dark plate; bold = bigger, accent term, ease-out back;
 * box = light plate with dark text. */
export function termLayout(g: Styled, aspect: EditorProject['aspect']): GraphicLayout {
  if (g.display === 'full') return fullTermLayout(g, aspect);
  const [W, H] = OUTPUT_SIZE[aspect], u = Math.min(W, H) / 100, r = Math.round;
  const style = g.style ?? 'clean', k = style === 'bold' ? 1.1 : 1, place: ExplainerPlace = validExplainerPlace(g.place) ? g.place : 'left', side = place !== 'top' && place !== 'lower';
  const light = style === 'box', plate = light ? MOTION_WHITE : MOTION_PLATE, ink = light ? MOTION_INK : MOTION_WHITE;
  const pad = r(1.6 * u), gap = r(1 * u), small = r(0.7 * u), cell = Math.max(2, r(0.78 * u)), tile = 11 * cell;
  const cardW = r(W * (side ? (W > H ? 0.21 : 0.46) : W > H ? 0.5 : 0.88)), innerW = cardW - 2 * pad - (side ? 0 : tile + gap);
  const fit = (text: string, base: number, maxLines: number, room = 1) => {
    let size = r(base * u * k), lines = wrapGraphicText(text, (innerW * room) / size);
    for (let i = 0; i < 4 && lines.length > maxLines; i++) { size = Math.max(10, r(size * 0.92)); lines = wrapGraphicText(text, (innerW * room) / size); }
    return { size, lines: lines.slice(0, maxLines) };
  };
  const term = fit(g.text, 3.9, 2), def = g.def ? fit(g.def, 2.5, 4, 1.12) : null, ko = g.ko ? fit(g.ko, 2.35, 2) : null;
  const lh = (s: number) => r(s * LINE_HEIGHT);
  const blocks = [{ role: 'term' as const, ...term, stroke: Math.max(1, r(term.size * (style === 'bold' ? 0.045 : 0.025))), color: style === 'bold' && !light ? MOTION_ACCENT_TEXT : ink, alpha: 1 },
    ...(def ? [{ role: 'def' as const, ...def, stroke: 0, color: ink, alpha: 0.92 }] : []), ...(ko ? [{ role: 'ko' as const, ...ko, stroke: 0, color: ink, alpha: 0.7 }] : [])];
  const textH = blocks.reduce((n, b, i) => n + b.lines.length * lh(b.size) + (i ? small : 0), 0);
  const cardH = side ? 2 * pad + tile + gap + textH : 2 * pad + Math.max(tile, textH);
  const x = place === 'left' || place === 'upper-left' ? r(W * 0.035) : place === 'right' || place === 'upper-right' ? W - r(W * 0.035) - cardW : r((W - cardW) / 2);
  const y = place === 'left' || place === 'right' ? Math.max(r(H * 0.09), r(H * 0.4 - cardH / 2)) : place === 'upper-left' || place === 'upper-right' ? r(H * 0.09)
    : place === 'top' ? r(H * (W > H ? 0.09 : 0.105)) : r(H * 0.765) - cardH;
  const tileX = x + pad, tileY = y + pad, textX = side ? x + pad : x + pad + tile + gap;
  let top = side ? y + pad + tile + gap : y + pad;
  const texts: TermCardText[] = blocks.map((b, i) => { if (i) top += small; const t = { role: b.role, lines: b.lines, x: textX, top, fontSize: b.size, lineHeight: lh(b.size), stroke: b.stroke, color: b.color, alpha: b.alpha }; top += b.lines.length * lh(b.size); return t; });
  const tileColor = light ? MOTION_INK : MOTION_ACCENT, glyphColor = light ? MOTION_ACCENT : MOTION_WHITE;
  const card: TermCard = { place, rect: { x, y, w: cardW, h: cardH }, plate: { color: plate, opacity: light ? 0.97 : 0.88 }, tile: { x: tileX, y: tileY, size: tile, color: tileColor },
    glyph: iconRects(g.icon ?? 'info').map((q) => ({ x: tileX + cell * (q.x + 1), y: tileY + cell * (q.y + 1), w: cell * q.w, h: cell * q.h, color: glyphColor })), texts };
  const axisX = side, amount = r((side ? 4 : 3) * u) * (place === 'left' || place === 'upper-left' || place === 'top' ? -1 : 1);
  return { kind: 'term', width: W, height: H, fontSize: term.size, lineHeight: lh(term.size), stroke: 1, align: 'left', lines: texts[0]!.lines, anchorX: textX, top: texts[0]!.top,
    slide: style === 'bold' ? r(amount * 1.5) : amount, slideAxis: axisX ? 'x' : 'y', ...(style === 'bold' ? { ease: 'back' as const } : {}), color: ink, shadow: 0, plate: { color: plate, opacity: card.plate.opacity, pad }, card };
}
/** Axis-aligned overlap of a card rect (output px, at rest) with a normalised box, inflated by `margin` (fraction). */
export const cardOverlaps = (rect: { x: number; y: number; w: number; h: number }, W: number, H: number, box: { x: number; y: number; w: number; h: number }, margin = 0.012) =>
  rect.x < (box.x + box.w + margin) * W && rect.x + rect.w > (box.x - margin) * W && rect.y < (box.y + box.h + margin) * H && rect.y + rect.h > (box.y - margin) * H;

/** Full-frame explainer: the whole picture under a near-opaque plate, icon tile and three centred text tiers stacked above the caption lane.
 * Fades in and out without a slide. Same TermCard geometry, so the preview and the exporter draw it with their card code. */
function fullTermLayout(g: Styled, aspect: EditorProject['aspect']): GraphicLayout {
  const [W, H] = OUTPUT_SIZE[aspect], u = Math.min(W, H) / 100, r = Math.round;
  const style = g.style ?? 'clean', light = style === 'box', k = style === 'bold' ? 1.1 : 1;
  const plate = light ? MOTION_WHITE : MOTION_PLATE, ink = light ? MOTION_INK : MOTION_WHITE;
  const cell = Math.max(3, r(1.3 * u)), tile = 11 * cell, gap = r(2.4 * u), small = r(1.2 * u), innerW = r(W * (W > H ? 0.66 : 0.84));
  const fit = (text: string, base: number, maxLines: number) => {
    let size = r(base * u * k), lines = wrapGraphicText(text, innerW / size);
    for (let i = 0; i < 4 && lines.length > maxLines; i++) { size = Math.max(10, r(size * 0.92)); lines = wrapGraphicText(text, innerW / size); }
    return { size, lines: lines.slice(0, maxLines) };
  };
  const term = fit(g.text, 7.4, 2), def = g.def ? fit(g.def, 3.8, 3) : null, ko = g.ko ? fit(g.ko, 3.3, 2) : null, lh = (s: number) => r(s * LINE_HEIGHT);
  const blocks = [{ role: 'term' as const, ...term, stroke: Math.max(1, r(term.size * (style === 'bold' ? 0.045 : 0.025))), color: style === 'bold' && !light ? MOTION_ACCENT_TEXT : ink, alpha: 1 },
    ...(def ? [{ role: 'def' as const, ...def, stroke: 0, color: ink, alpha: 0.92 }] : []), ...(ko ? [{ role: 'ko' as const, ...ko, stroke: 0, color: ink, alpha: 0.72 }] : [])];
  const textH = blocks.reduce((n, b, i) => n + b.lines.length * lh(b.size) + (i ? small : 0), 0), stackH = tile + gap + textH;
  // Centred on 44% height, but never into the bottom caption lane (captions keep running over the plate).
  const y0 = Math.max(r(H * 0.06), Math.min(r(H * 0.44 - stackH / 2), r(H * 0.72) - stackH)), cx = r(W / 2);
  const tileX = cx - r(tile / 2), tileY = y0;
  let top = y0 + tile + gap;
  const texts: TermCardText[] = blocks.map((b, i) => { if (i) top += small; const t = { role: b.role, align: 'center' as const, lines: b.lines, x: cx, top, fontSize: b.size, lineHeight: lh(b.size), stroke: b.stroke, color: b.color, alpha: b.alpha }; top += b.lines.length * lh(b.size); return t; });
  const tileColor = light ? MOTION_INK : MOTION_ACCENT, glyphColor = light ? MOTION_ACCENT : MOTION_WHITE;
  const card: TermCard = { place: validExplainerPlace(g.place) ? g.place : 'left', rect: { x: 0, y: 0, w: W, h: H }, plate: { color: plate, opacity: light ? 0.97 : 0.94 }, tile: { x: tileX, y: tileY, size: tile, color: tileColor },
    glyph: iconRects(g.icon ?? 'info').map((q) => ({ x: tileX + cell * (q.x + 1), y: tileY + cell * (q.y + 1), w: cell * q.w, h: cell * q.h, color: glyphColor })), texts };
  return { kind: 'term', width: W, height: H, fontSize: term.size, lineHeight: lh(term.size), stroke: 1, align: 'center', lines: texts[0]!.lines, anchorX: cx, top: texts[0]!.top,
    slide: 0, slideAxis: 'y', color: ink, shadow: 0, plate: { color: plate, opacity: card.plate.opacity, pad: 0 }, card };
}
