/** Cutroom short templates: six looks for a 9:16 short, each written as an ordinary list of edit commands
 * (contracts/editor-commands.ts). Pure: no I/O, no randomness, no Date. Applying a template gives a normal project the
 * owner can keep editing; nothing here is a special mode.
 *
 * What a template sets, in this order:
 *   set_sequence       the title, when one is given
 *   set_caption_style  a caption preset with size, position and line length chosen for a 1080x1920 frame
 *   set_transform      a punch-in on every clip (a clip's own anchor is kept when it already has one)
 *   add_graphic        an opening card on the first clip (templates with `hook`), when the text and the range are free
 *   set_video_fade     a fade from / to black on the first / last clip (templates with `fade`)
 *
 * Caption zone. Captions are placed by the contract layout (layoutCaption), which keeps them inside its portrait safe
 * area: 5 % left, 12 % right, 10 % top, 20 % bottom. Templates aim at a stricter zone (SHORTS_ZONE: 5 % left, 14 %
 * right, 15 % top, 22 % bottom clear). YouTube publishes no safe-zone numbers for organic Shorts; these come from
 * secondary sources and are deliberately conservative. Two things keep captions inside it:
 *   - no template uses position 'bottom' (it rests on the 20 % line); they use 'lower' or 'middle';
 *   - fitCaptionSize lowers the font size in steps of 0.2 down to 2.6 % until every caption of the short fits the
 *     zone in the lines the style allows, measured with estimateCaptionWidth.
 * estimateCaptionWidth is an estimate (Korean and other full-width glyphs 1 em, Latin 0.58-0.68 em), not the font's
 * real metrics, and a caption too long for two lines at 2.6 % still leaves the zone; `outside` says how many do.
 * Opening cards (hook, title) use the graphic layout of contracts/editor-motion.ts, which templates cannot move: they
 * sit between 36 % and about 50 % of the height, centred, up to 84 % wide.
 *
 * Not expressible with the current contracts (so not faked): a blurred copy of the picture behind a centred 16:9
 * frame. Framing is one static crop per clip and the pad is always black. The `podcast` template therefore shows the
 * whole 16:9 picture centred on black (zoom 1). A blur-pad needs a contract change, e.g. a project-level
 * `pad?: 'black' | 'blur'` read by the exporter and the preview. */
import { durationOf, sequenceCaptions, type EditorProject } from '../../../../contracts/editor.ts';
import { layoutCaption, type CaptionMeasure, type CaptionPosition, type EditorCaptionStyle, type Rect } from '../../../../contracts/editor-captions.ts';
import { applyCommands, type CommandContext, type EditorCommand } from '../../../../contracts/editor-commands.ts';
import { FRAMING_MAX_ZOOM, FRAMING_MIN_ZOOM, activeFraming } from '../../../../contracts/editor-framing.ts';
import { MAX_GRAPHICS, OUTPUT_SIZE, sequenceGraphics, validGraphicText, type EditorGraphicKind, type EditorGraphicStyle } from '../../../../contracts/editor-motion.ts';

export type ShortTemplateId = 'clean' | 'creator-bold' | 'podcast' | 'tutorial' | 'quote' | 'minimal';
export interface ShortTemplate {
  id: ShortTemplateId;
  /** Korean name. */
  title: string;
  /** Korean one-line description. */
  hint: string;
  caption: { preset: string; sizePct: number; position: Exclude<CaptionPosition, 'bottom'>; maxCharsPerLine: number; lines: 1 | 2 };
  /** Punch-in for every clip; 1 = the whole picture, centred on black. */
  zoom: number;
  /** Opening card on the first clip. `chars` is the longest text used. */
  hook: { kind: EditorGraphicKind; style?: EditorGraphicStyle; ms: number; chars: number } | null;
  fade: { inMs: number; outMs: number } | null;
}
export const SHORT_TEMPLATES: readonly ShortTemplate[] = [
  { id: 'clean', title: '깔끔', hint: '상자 자막을 중하단에 두고 화면을 1.8배로 채웁니다.',
    caption: { preset: 'clean-bottom', sizePct: 3.4, position: 'lower', maxCharsPerLine: 16, lines: 2 }, zoom: 1.8, hook: null, fade: null },
  { id: 'creator-bold', title: '크리에이터', hint: '굵고 큰 자막을 화면 가운데에 두고 2.5배로 당깁니다.',
    caption: { preset: 'shorts-center', sizePct: 4.2, position: 'middle', maxCharsPerLine: 12, lines: 2 }, zoom: 2.5, hook: null, fade: null },
  { id: 'podcast', title: '팟캐스트', hint: '16:9 화면을 그대로 가운데 두고 첫 제목과 큰 자막을 얹습니다.',
    caption: { preset: 'creator-bold', sizePct: 4, position: 'lower', maxCharsPerLine: 12, lines: 2 }, zoom: 1, hook: { kind: 'title', style: 'bold', ms: 2500, chars: 40 }, fade: null },
  { id: 'tutorial', title: '튜토리얼', hint: '처음 3초 동안 제목 띠를 보이고 상자 자막을 답니다.',
    caption: { preset: 'subtitle-box', sizePct: 3.4, position: 'lower', maxCharsPerLine: 16, lines: 2 }, zoom: 1.6, hook: { kind: 'title', style: 'box', ms: 3000, chars: 40 }, fade: null },
  { id: 'quote', title: '인용', hint: '첫 2초에 훅 카드를 띄우고 알약 자막으로 넘깁니다.',
    caption: { preset: 'karaoke-pill', sizePct: 3.6, position: 'lower', maxCharsPerLine: 12, lines: 2 }, zoom: 2, hook: { kind: 'hook', style: 'bold', ms: 2000, chars: 40 }, fade: { inMs: 0, outMs: 300 } },
  { id: 'minimal', title: '미니멀', hint: '작은 자막과 약한 확대, 처음과 끝의 페이드만 씁니다.',
    caption: { preset: 'minimal-lower', sizePct: 3, position: 'lower', maxCharsPerLine: 18, lines: 2 }, zoom: 1.4, hook: null, fade: { inMs: 300, outMs: 300 } },
];
export const SHORT_TEMPLATE_IDS: readonly ShortTemplateId[] = SHORT_TEMPLATES.map((t) => t.id);
export const DEFAULT_SHORT_TEMPLATE: ShortTemplateId = 'clean';
export const isShortTemplate = (v: unknown): v is ShortTemplateId => typeof v === 'string' && (SHORT_TEMPLATE_IDS as readonly string[]).includes(v);
export const shortTemplate = (id: ShortTemplateId): ShortTemplate => SHORT_TEMPLATES.find((t) => t.id === id)!;
/** Listing for the picker (GET /editor/shorts/templates, list_short_templates). */
export const shortTemplateList = () => SHORT_TEMPLATES.map((t) => ({
  id: t.id, title: t.title, hint: t.hint,
  preview: { captionPreset: t.caption.preset, captionPosition: t.caption.position, captionSizePct: t.caption.sizePct, hook: t.hook !== null, ...(t.hook ? { hookKind: t.hook.kind } : {}), zoom: t.zoom, fade: t.fade !== null },
}));

// ---------------------------------------------------------------------------------------------
// Caption zone
/** Share of the frame kept clear on each side (see the file header). */
export const SHORTS_ZONE = { left: 0.05, right: 0.14, top: 0.15, bottom: 0.22 } as const;
export const SHORTS_FRAME = { w: OUTPUT_SIZE['9:16'][0], h: OUTPUT_SIZE['9:16'][1] } as const;
export const CAPTION_FIT = { minSizePct: 2.6, stepPct: 0.2 } as const;
export function shortsZone(frame: { w: number; h: number } = SHORTS_FRAME): Rect {
  const x = Math.round(frame.w * SHORTS_ZONE.left), y = Math.round(frame.h * SHORTS_ZONE.top);
  return { x, y, width: Math.round(frame.w * (1 - SHORTS_ZONE.right)) - x, height: Math.round(frame.h * (1 - SHORTS_ZONE.bottom)) - y };
}
const emOf = (ch: string) =>
  /\s/u.test(ch) ? 0.3 : /[MW@%]/.test(ch) ? 0.95 : /[A-Z0-9]/.test(ch) ? 0.68 : /[a-z]/.test(ch) ? 0.58 : /[\x21-\x7e]/.test(ch) ? 0.4 : 1;
/** Width estimate in pixels for a heavy sans face: full-width glyphs 1 em, Latin capitals and digits 0.68, lower case
 * 0.58, ASCII punctuation 0.4, space 0.3. Meant to err on the wide side; it is not the font's real metrics. */
export const estimateCaptionWidth: CaptionMeasure = (text, _font, px) => Array.from(text).reduce((n, ch) => n + emOf(ch), 0) * px;
const inside = (b: Rect, z: Rect, grow: number) => b.x - grow >= z.x && b.y - grow >= z.y && b.x + b.width + grow <= z.x + z.width && b.y + b.height + grow <= z.y + z.height;
/** How many of the given caption texts leave the zone (or need more lines than the style has) under `style`. */
export function captionsOutside(texts: readonly string[], style: EditorCaptionStyle, frame: { w: number; h: number } = SHORTS_FRAME, measure: CaptionMeasure = estimateCaptionWidth): number {
  const zone = shortsZone(frame);
  return texts.filter((text) => {
    const l = layoutCaption(text, style, frame, measure);
    return l.overflow || (l.lines.length > 0 && !inside(l.bounds, zone, l.strokePx));
  }).length;
}
const styleOf = (t: ShortTemplate, sizePct: number): EditorCaptionStyle =>
  ({ preset: t.caption.preset, sizePct, position: t.caption.position, maxCharsPerLine: t.caption.maxCharsPerLine, lines: t.caption.lines });
/** The largest size, from the template's own down to CAPTION_FIT.minSizePct, at which every caption stays in the zone.
 * When none does, the smallest size is used and `outside` counts the captions that still leave it. */
export function fitCaptionSize(texts: readonly string[], t: ShortTemplate, measure: CaptionMeasure = estimateCaptionWidth): { sizePct: number; outside: number } {
  const steps = Math.max(0, Math.round((t.caption.sizePct - CAPTION_FIT.minSizePct) / CAPTION_FIT.stepPct));
  let last = { sizePct: t.caption.sizePct, outside: 0 };
  for (let i = 0; i <= steps; i++) {
    const sizePct = Number((t.caption.sizePct - i * CAPTION_FIT.stepPct).toFixed(1));
    last = { sizePct, outside: captionsOutside(texts, styleOf(t, sizePct), SHORTS_FRAME, measure) };
    if (!last.outside) break;
  }
  return last;
}

// ---------------------------------------------------------------------------------------------
// Commands
export interface ShortTemplateOptions {
  /** Project title to set (one line, 1..160). Absent = the title stays. */
  title?: string;
  /** Text of the opening card. Absent = templates with a card use the project title. */
  hookText?: string;
  /** Punch-in instead of the template's, 1..2.5. */
  zoom?: number;
  /** True leaves every clip's framing alone (footage that is already vertical). */
  keepFraming?: boolean;
}
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
const head = (s: string, max: number) => Array.from(s).slice(0, max).join('').trim();
const roundZoom = (z: number) => Number(Math.min(FRAMING_MAX_ZOOM, Math.max(FRAMING_MIN_ZOOM, z)).toFixed(2));

/** The commands of one template for this short, plus what was left out and why (Korean). Same input, same output. */
export function templateCommands(short: EditorProject, id: ShortTemplateId, opts: ShortTemplateOptions = {}): { commands: EditorCommand[]; notes: string[]; captionSizePct: number; captionsOutside: number } {
  const t = shortTemplate(id);
  const commands: EditorCommand[] = [], notes: string[] = [];
  const title = typeof opts.title === 'string' ? head(oneLine(opts.title), 160) : '';
  if (title) commands.push({ op: 'set_sequence', title });

  const texts = sequenceCaptions(short).map((c) => c.text);
  const fit = fitCaptionSize(texts, t);
  commands.push({ op: 'set_caption_style', preset: t.caption.preset, size_pct: fit.sizePct, position: t.caption.position, max_chars_per_line: t.caption.maxCharsPerLine, lines: t.caption.lines });
  if (fit.outside) notes.push(`자막 ${fit.outside}개는 가장 작은 크기에서도 안전 구역을 벗어납니다. 자막을 나누거나 줄이세요.`);

  if (!opts.keepFraming) {
    const zoom = roundZoom(typeof opts.zoom === 'number' && Number.isFinite(opts.zoom) ? opts.zoom : t.zoom);
    for (const clip of short.clips) {
      const old = activeFraming(clip);
      // zoom 1 clears a punch-in; a clip that has none needs no command.
      if (zoom > FRAMING_MIN_ZOOM) commands.push({ op: 'set_transform', clip_id: clip.id, zoom, x: old?.x ?? 0.5, y: old?.y ?? 0.5 });
      else if (old) commands.push({ op: 'set_transform', clip_id: clip.id, zoom: 1, x: 0.5, y: 0.5 });
    }
  }

  const first = short.clips[0], last = short.clips[short.clips.length - 1];
  if (t.hook && first) {
    const text = head(oneLine(opts.hookText ?? opts.title ?? short.title), t.hook.chars);
    const endMs = Math.min(t.hook.ms, first.outMs - first.inMs);
    const taken = sequenceGraphics(short).some((g) => g.kind === t.hook!.kind && g.seqStartMs < endMs && g.seqEndMs > 0);
    if (!validGraphicText(text)) notes.push('첫 카드에 쓸 문구가 없어 카드를 넣지 않았습니다.');
    else if (endMs < 500) notes.push('첫 클립이 너무 짧아 첫 카드를 넣지 않았습니다.');
    else if (taken) notes.push('같은 종류의 그래픽이 이미 처음에 있어 첫 카드를 넣지 않았습니다.');
    else if ((short.graphics?.length ?? 0) >= MAX_GRAPHICS) notes.push(`그래픽이 이미 ${MAX_GRAPHICS}개라 첫 카드를 넣지 않았습니다.`);
    else commands.push({ op: 'add_graphic', kind: t.hook.kind, start_ms: 0, end_ms: endMs, text, ...(t.hook.style ? { style: t.hook.style } : {}) });
  }
  if (t.fade && first && last) {
    const len = (c: { inMs: number; outMs: number }) => c.outMs - c.inMs;
    // Each fade takes at most a third of its clip, so both fit even when the short is a single clip.
    const fadeIn = Math.min(t.fade.inMs, Math.floor(len(first) / 3)), fadeOut = Math.min(t.fade.outMs, Math.floor(len(last) / 3));
    if (first === last) {
      if (fadeIn || fadeOut) commands.push({ op: 'set_video_fade', clip_id: first.id, fade_in_ms: fadeIn, fade_out_ms: fadeOut });
    } else {
      // The other edge of each clip is set to 0 so a fade carried over from the long edit cannot break the sum rule.
      if (t.fade.inMs) commands.push({ op: 'set_video_fade', clip_id: first.id, fade_in_ms: fadeIn, fade_out_ms: 0 });
      if (t.fade.outMs) commands.push({ op: 'set_video_fade', clip_id: last.id, fade_in_ms: 0, fade_out_ms: fadeOut });
    }
  }
  return { commands, notes, captionSizePct: fit.sizePct, captionsOutside: fit.outside };
}

/** Assets a template batch can touch: none are added, so the lengths already used by the clips are enough. */
function context(p: EditorProject): CommandContext {
  const assets: CommandContext['assets'] = {};
  for (const c of [...p.clips, ...(p.music ?? []), ...(p.overlays ?? [])]) assets[c.assetId] = { durationMs: Math.max(assets[c.assetId]?.durationMs ?? 0, c.outMs) };
  return { assets };
}
export type TemplateResult =
  | { ok: true; project: EditorProject; commands: EditorCommand[]; summary: string[]; notes: string[]; captionSizePct: number; captionsOutside: number }
  | { ok: false; code: string; hint: string };
/** templateCommands run through applyCommands (all or nothing; `short` is never mutated). */
export function applyShortTemplate(short: EditorProject, id: ShortTemplateId, opts: ShortTemplateOptions = {}): TemplateResult {
  if (durationOf(short) <= 0) return { ok: false, code: 'empty_timeline', hint: 'the short has no clips' };
  const { commands, notes, captionSizePct, captionsOutside: outside } = templateCommands(short, id, opts);
  const done = applyCommands(short, commands, context(short));
  if (!done.ok) return { ok: false, code: done.error.code, hint: `commands[${done.error.index}] ${done.error.op}: ${done.error.hint}` };
  return { ok: true, project: done.project, commands, summary: done.summary, notes, captionSizePct, captionsOutside: outside };
}
