/** Cutroom YouTube thumbnail maker. One 1280x720 JPEG from the CLEAN source frame at a sequence time: the
 * clip's framing is applied, captions and graphics are never drawn. A horizontal dark scrim sits on the text side
 * and the title is set in the heaviest Korean-capable font this machine has. Text only ever reaches FFmpeg via
 * data files (expansion=none). The same input produces the same bytes; the id is a hash of that input, so a repeat
 * request returns the stored file. Upload to YouTube lives in thumbnail-publish.ts.
 *
 * Candidates (POST /editor/thumbnails/candidates): up to three thumbnails from different moments, each in a
 * different layout, picked without any model:
 *  1. Sample times. Along the edited timeline, at source times that are multiples of the step (1 s, longer when the
 *     project needs more than CANDIDATE.maxSamples samples), never within 300 ms of a timeline cut. A clip too short
 *     for that gives its midpoint. Cuts inside the source footage itself are not known and not avoided.
 *  2. Frame numbers. FFmpeg decodes the CLEAN source frame at each time, scaled to 480x270 RGB (not aspect-true:
 *     the numbers are only compared with each other); frameStats computes, in plain arithmetic:
 *       sharpness     variance of the 4-neighbour Laplacian of luma (higher = more fine detail)
 *       exposure      mean luma, and the share of pixels below 16 or above 239
 *       colourfulness Hasler-Suesstrunk M = sqrt(var(R-G) + var((R+G)/2-B)) + 0.3 x the length of their means
 *       skin          share of pixels passing a fixed RGB skin-colour rule, weighted towards the frame centre
 *     The numbers are cached per asset (thumbnail-stats/<asset>.json, dropped when the file changes).
 *  3. Score 0..100 = 45 sharpness + 25 exposure + 15 colour + 15 skin, each part 0..1:
 *       sharpness  sqrt(variance / the highest variance among this request's samples)
 *       exposure   1 for mean luma 80..175, falling in a line to 0 at 30 and at 235, x (1 - clipped share over 10 %, 0 at 60 %)
 *       colour     min(1, M / 70)
 *       skin       rises to 1 at a 6 % weighted share, stays 1 to 35 %, falls to 0.3 at 70 %
 *     The skin part is a PROXY for "a face is probably in the middle", not face detection: it cannot tell a face from
 *     sand, wood or a warm wall, and a fixed RGB rule works unevenly across skin tones and lighting. That is why it
 *     carries only 15 points.
 *  4. Pick. Best score first (ties: earlier), each at least 20 s from those already picked; when the project is too
 *     short for that (under count x 20 s) the timeline is split into `count` equal parts and the best sample of each
 *     part is taken.
 *  5. Faces and composition (thumbnail-face.ts, thumbnail-compose.ts, thumbnail.md): the best 10 x count frames get an Apple Vision
 *     face check, a clear face with open eyes lifts the score, and each pick is composed as scene / split / band around the
 *     protected head, or keeps the whole frame visible (band / panel / top) when the face is unknown.
 * The same project and text give the same candidates and the same thumbnail ids. */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { clipAt, durationOf, validateEditorProjectShape, type EditorProject } from '../../../../contracts/editor.ts';
import { frameShownAt } from '../../../../contracts/editor-clock.ts';
import { activeFraming, framingFilters } from '../../../../contracts/editor-framing.ts';
import type { AppDeps } from '../runtime.ts';
import { ffmpegLog } from './analysis.ts';
import { resolveEditorAsset } from './media.ts';
import { storageError } from './media-errors.ts';
import { editorJson, ffBase, localFile, localInput, mediaError, mediaTool, safeId, sendEditorFile } from './media-tools.ts';
import { editorProjectStore } from './projects.ts';
import { graphicFont } from './render-motion.ts';
import { seekSeconds } from './render.ts';
import { BASE_H, BASE_W, MIN_TITLE, OUT_H, OUT_W, checkPlan, choosePlan, planBand, planScene, planSplit, protectedHead, safePlan, type ComposePlan, type Rect } from './thumbnail-compose.ts';
import { detectFaces, judgeFaces, type FaceVerdict } from './thumbnail-face.ts';
import { registerThumbnailPublish } from './thumbnail-publish.ts';
import type { EditorTool } from './tools.ts';

export const THUMB_W = 1280, THUMB_H = 720, THUMB_MAX_BYTES = 2_000_000;
/** Text (and its box) stays inside this share of the width, measured from the chosen edge. */
export const THUMB_TEXT_SHARE = 0.55;
export const THUMB_SIDES = ['left', 'right'] as const;
export const THUMB_STYLES = ['clean', 'bold', 'box'] as const;
export type ThumbSide = typeof THUMB_SIDES[number];
export type ThumbStyle = typeof THUMB_STYLES[number];
export interface ThumbnailInput { project: EditorProject; timeMs: number; title: string; kicker?: string; side: ThumbSide; style: ThumbStyle;
  /** Composition from thumbnail-compose.ts (candidates only; the plain route never accepts it). Without it the legacy scrim layout is drawn. */
  plan?: ComposePlan }
export interface ThumbnailMeta {
  id: string; width: number; height: number; bytes: number; sha256: string; quality: number;
  title: string; kicker?: string; side: ThumbSide; style: ThumbStyle; timeMs: number; assetId: string; sourceMs: number; font: string; fontSize: number;
  /** Set when the picture was composed from a plan: concept, fit, the protected head and the title block (output px). */
  compose?: { concept: string; fit: string; why: string; head: Rect | null; textBlock: Rect; titleSize: number };
}

/** Bump when the picture changes for the same input: ids are content addresses. */
const VERSION = 1;
const MARGIN = 64, SAFE = 8, BOX_PAD_X = 0.24, BOX_PAD_Y = 0.14;
const TEXT_EDGE = Math.floor(THUMB_W * THUMB_TEXT_SHARE);
const ACCENT = '0xF7B6C6', BOX = '0xE5342B', QUALITIES = [2, 3, 5, 8, 12, 18, 25, 31];
const dimensions = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] } as const;

const bad = (code: string, message: string) => mediaError(400, code, message);
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F]/u;
const count = (s: string) => [...s].length;

/** Strict request check. Errors are Korean and say how to fix the call. */
export function thumbnailInput(body: unknown): ThumbnailInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid_request', '편집본, 시점, 제목을 JSON으로 보내 주세요.');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !['project', 'timeMs', 'title', 'kicker', 'side', 'style'].includes(k)))
    throw bad('invalid_request', 'project, timeMs, title, kicker, side, style만 보낼 수 있습니다. 파일 경로는 지정할 수 없습니다.');
  if (!validateEditorProjectShape(b.project) || !b.project.clips.length) throw bad('editor_invalid_project', '클립이 하나 이상 있는 편집본을 보내 주세요.');
  const total = durationOf(b.project);
  if (typeof b.timeMs !== 'number' || !Number.isSafeInteger(b.timeMs) || b.timeMs < 0 || b.timeMs >= total)
    throw bad('invalid_time', `시점은 0 이상 ${total} 미만의 정수(밀리초)로 보내 주세요.`);
  if (typeof b.title !== 'string') throw bad('invalid_title', '썸네일 문구를 1~40자로 입력해 주세요.');
  const lines = b.title.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim());
  const title = lines.join('\n');
  if (lines.length > 2 || lines.some((l) => !l) || CONTROL.test(title) || count(lines.join('')) > 40)
    throw bad('invalid_title', '썸네일 문구는 1~40자, 최대 두 줄입니다. 빈 줄과 제어 문자는 빼 주세요.');
  let kicker: string | undefined;
  if (b.kicker !== undefined) {
    if (typeof b.kicker !== 'string' || /[\u0000-\u001F\u007F]/u.test(b.kicker) || count(b.kicker.trim()) > 20)
      throw bad('invalid_kicker', '작은 문구는 한 줄, 20자까지 입력할 수 있습니다.');
    kicker = b.kicker.trim() || undefined;
  }
  if (b.side !== undefined && !THUMB_SIDES.includes(b.side as ThumbSide)) throw bad('invalid_side', '문구 위치는 left 또는 right로 보내 주세요.');
  if (b.style !== undefined && !THUMB_STYLES.includes(b.style as ThumbStyle)) throw bad('invalid_style', '스타일은 clean, bold, box 가운데 하나로 보내 주세요.');
  return { project: b.project, timeMs: b.timeMs, title, ...(kicker ? { kicker } : {}), side: (b.side as ThumbSide | undefined) ?? 'left', style: (b.style as ThumbStyle | undefined) ?? 'clean' };
}

// ---------------------------------------------------------------------------------------------
// Font: the exporter's discovery (fontconfig charset cover), with a heavy weight tried first.
const HEAVY: readonly (readonly [string, string])[] = [
  ['Noto Sans KR', 'Black'], ['Noto Sans CJK KR', 'Black'], ['Apple SD Gothic Neo', 'Heavy'], ['Pretendard', 'Black'],
  ['Apple SD Gothic Neo', 'ExtraBold'], ['Noto Sans CJK KR', 'Bold'], ['Noto Sans KR', 'Bold'],
];
const fontCache = new Map<string, Promise<boolean>>();
function hasFont(family: string, style: string, text: string) {
  const hex = [...new Set(Array.from(text.replace(/\s/g, ''), (c) => c.codePointAt(0)!.toString(16)))].sort().join(' ');
  const key = `${family}\0${style}\0${hex}`;
  if (!fontCache.has(key)) fontCache.set(key, new Promise((done) => {
    execFile('fc-list', [`:family=${family}:style=${style}:charset=${hex}`, 'family'], { timeout: 5000, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      (err, out) => done(!err && String(out).trim().length > 0));
  }));
  return fontCache.get(key)!;
}
export interface ThumbFont { family: string; style?: string }
export async function thumbnailFont(text: string): Promise<ThumbFont> {
  for (const [family, style] of HEAVY) if (await hasFont(family, style, text)) return { family, style };
  return { family: await graphicFont(text) };
}
/** drawtext font options. drawtext adds `font` to a fontconfig pattern as a plain family name, so a weight cannot
 * go there. A `fontfile` that is not a file is parsed as that pattern instead, which is how the style is chosen. */
const fontOption = (f: ThumbFont) => (f.style ? `fontfile='\\:style=${f.style}':` : '') + `font='${f.family}'`;

// ---------------------------------------------------------------------------------------------
// Layout. Ink widths are measured once at 100 px by FFmpeg itself (bbox), then scaled.
const REF = 100;
async function inkWidth(dir: string, name: string, font: ThumbFont): Promise<number> {
  const log = await ffmpegLog(['-f', 'lavfi', '-i', `color=black:s=4800x320:r=1:d=1`, '-frames:v', '1',
    '-vf', `drawtext=${fontOption(font)}:textfile=${name}:expansion=none:fontsize=${REF}:fontcolor=white:x=40:y=60,bbox=min_val=64`, '-f', 'null', '-'], { cwd: dir, timeoutMs: 20_000 });
  const m = /x1:(\d+) x2:(\d+)/.exec(log);
  return m ? Math.max(1, Number(m[2]) - 40 + 1) : REF;
}
const graphemes = new Intl.Segmenter('ko', { granularity: 'grapheme' });
/** Two balanced lines: the space nearest the middle, or the middle grapheme when there is no space. */
export function balance(line: string): string[] {
  const g = [...graphemes.segment(line)].map((s) => s.segment);
  if (g.length < 2) return [line];
  const mid = g.length / 2;
  const spaces = g.map((c, i) => (/\s/.test(c) ? i : -1)).filter((i) => i > 0 && i < g.length - 1);
  if (spaces.length) {
    const at = spaces.reduce((best, i) => (Math.abs(i - mid) < Math.abs(best - mid) ? i : best));
    return [g.slice(0, at).join('').trim(), g.slice(at + 1).join('').trim()];
  }
  const at = Math.ceil(mid);
  return [g.slice(0, at).join(''), g.slice(at).join('')];
}
interface Layout { lines: string[]; size: number; kickerSize: number; font: ThumbFont; /** ink width of each line at `size`, px */ widths: number[] }
/** `room` is the width the text may use, `height` the height of its zone (both default to the legacy side layout). */
async function layout(dir: string, input: ThumbnailInput, opts: { room?: number; height?: number } = {}): Promise<Layout> {
  const font = await thumbnailFont(input.title + (input.kicker ?? ''));
  // A box grows with the text: its side padding is BOX_PAD_X of the font size on both sides.
  const room = opts.room ?? TEXT_EDGE - MARGIN - SAFE, grow = input.style === 'box' ? 2 * BOX_PAD_X : 0;
  // Height cap (only with a zone height): each line takes 1.18 em (+ box padding), the kicker about 0.7 em, the rule 0.4 em.
  const cap = (n: number) => (opts.height === undefined ? Infinity
    : Math.floor((opts.height - 24) / ((1.18 + (input.style === 'box' ? 2 * BOX_PAD_Y : 0)) * n + (input.kicker ? 0.7 : 0) + (input.style === 'bold' ? 0.4 : 0))));
  let ink: number[] = [];
  const fit = async (lines: string[], max: number) => {
    ink = [];
    for (const [i, l] of lines.entries()) { await writeFile(join(dir, `m${i}.txt`), l); ink.push(await inkWidth(dir, `m${i}.txt`, font)); }
    const widest = Math.max(1, ...ink);
    return Math.max(12, Math.min(max, cap(lines.length), Math.floor(room / (widest / REF + grow))));
  };
  let lines = input.title.split('\n');
  let size = await fit(lines, lines.length === 1 ? 116 : 98);
  if (lines.length === 1 && size < 80) {
    const two = balance(lines[0]!);
    if (two.length === 2 && two.every(Boolean)) { const keep = ink; const s2 = await fit(two, 98); if (s2 > size || opts.height === undefined) { lines = two; size = s2; } else ink = keep; }
  }
  let kickerSize = 0;
  if (input.kicker) {
    await writeFile(join(dir, 'mk.txt'), input.kicker);
    kickerSize = Math.max(12, Math.min(38, Math.max(18, Math.round(size * 0.42)), Math.floor(room * REF / await inkWidth(dir, 'mk.txt', font))));
  }
  return { lines, size, kickerSize, font, widths: ink.map((w) => Math.ceil(w * size / REF)) };
}

/** Width the title needs at MIN_TITLE px, laid out as the maker would in a narrow zone (two balanced lines when it has one). */
async function titleNeed(dir: string, input: ThumbnailInput): Promise<number> {
  const font = await thumbnailFont(input.title + (input.kicker ?? ''));
  let lines = input.title.split('\n');
  if (lines.length === 1) { const two = balance(lines[0]!); if (two.length === 2 && two.every(Boolean)) lines = two; }
  let widest = 1;
  for (const [i, l] of lines.entries()) { await writeFile(join(dir, `n${i}.txt`), l); widest = Math.max(widest, await inkWidth(dir, `n${i}.txt`, font)); }
  return Math.ceil(widest * MIN_TITLE / REF) + 8;
}

/** FFmpeg filters that draw scrim and text on a 1280x720 yuv444p frame. Pure, given a layout. */
function overlay(input: ThumbnailInput, l: Layout): string[] {
  const left = input.side === 'left';
  // Darkness 0.88 at the text edge, easing to 0 at 70% of the width.
  const p = `clip(1-${left ? 'X' : `(${THUMB_W - 1}-X)`}/${Math.round(THUMB_W * 0.7)},0,1)`;
  const keep = `(1-0.88*(1-(1-${p})*(1-${p})))`;
  const filters = [`geq=lum='16+(lum(X,Y)-16)*${keep}':cb='128+(cb(X,Y)-128)*${keep}':cr='128+(cr(X,Y)-128)*${keep}'`];
  const box = input.style === 'box', padX = box ? Math.round(l.size * BOX_PAD_X) : 0, padY = box ? Math.round(l.size * BOX_PAD_Y) : 0;
  const lineHeight = Math.round(l.size * 1.18) + 2 * padY;
  const kickerHeight = l.kickerSize ? Math.round(l.kickerSize * 1.3) + Math.round(l.size * 0.1) + padY : 0;
  const ruleGap = Math.round(l.size * 0.3), ruleHeight = Math.max(6, Math.round(l.size * 0.09));
  const rule = input.style === 'bold' ? ruleGap + ruleHeight : 0;
  const top = Math.round((THUMB_H - (kickerHeight + lineHeight * l.lines.length + rule)) / 2 - l.size * 0.1);
  const x = (inset: number) => (left ? `${MARGIN + inset}` : `${THUMB_W - MARGIN - inset}-tw`);
  const text = (name: string, size: number, inset: number, y: number, colour: string, extra: string) =>
    `drawtext=${fontOption(l.font)}:textfile=${name}:expansion=none:fontsize=${size}:fontcolor=${colour}:y_align=font:x=${x(inset)}:y=${y}${extra}`;
  const shadow = ':shadowcolor=0x000000@0.55:shadowx=0:shadowy=3';
  if (l.kickerSize) filters.push(text('kicker.txt', l.kickerSize, 0, top, ACCENT, shadow));
  for (const [i] of l.lines.entries()) {
    const y = top + kickerHeight + i * lineHeight + padY;
    filters.push(text(`line${i}.txt`, l.size, padX, y, 'white',
      box ? `:box=1:boxcolor=${BOX}:boxborderw=${padY}|${padX}` : input.style === 'bold' ? `:borderw=${Math.max(2, Math.round(l.size / 22))}:bordercolor=0x000000@0.9${shadow}` : shadow));
  }
  if (rule) {
    const y = top + kickerHeight + lineHeight * l.lines.length + ruleGap, width = Math.round(l.size * 1.7);
    filters.push(`drawbox=x=${left ? MARGIN : THUMB_W - MARGIN - width}:y=${y}:w=${width}:h=${ruleHeight}:color=${ACCENT}:t=fill`);
  }
  return filters;
}

/** Composed thumbnail: picture cut and placed by the plan, flat panels, then the title in the plan's zone. Filters run on a
 * 1280x720 yuv444p frame. Returns the filters and the title block (output px) that was drawn. */
function planOverlay(plan: ComposePlan, l: Layout): { filters: string[]; block: Rect } {
  const style: ThumbStyle = plan.look === 'box' ? 'box' : plan.look === 'bold' ? 'bold' : 'clean';
  const z = plan.zone, box = style === 'box', padX = box ? Math.round(l.size * BOX_PAD_X) : 0, padY = box ? Math.round(l.size * BOX_PAD_Y) : 0;
  const lineHeight = Math.round(l.size * 1.18) + 2 * padY;
  const kickerHeight = l.kickerSize ? Math.round(l.kickerSize * 1.3) + Math.round(l.size * 0.1) + padY : 0;
  const ruleGap = Math.round(l.size * 0.3), ruleHeight = Math.max(6, Math.round(l.size * 0.09)), rule = style === 'bold' ? ruleGap + ruleHeight : 0;
  const total = kickerHeight + lineHeight * l.lines.length + rule;
  const top = Math.round(z.y + (z.h - total) / 2 - l.size * 0.1);
  const filters: string[] = [];
  if (plan.scrim) {
    const edge = plan.scrim.side === 'left' ? 'X' : `(${OUT_W - 1}-X)`, p = `clip(1-${edge}/${Math.max(1, plan.scrim.reach)},0,1)`, keep = `(1-0.82*(1-(1-${p})*(1-${p})))`;
    filters.push(`geq=lum='16+(lum(X,Y)-16)*${keep}':cb='128+(cb(X,Y)-128)*${keep}':cr='128+(cr(X,Y)-128)*${keep}'`);
  }
  for (const p of plan.panels) filters.push(`drawbox=x=${p.rect.x}:y=${p.rect.y}:w=${p.rect.w}:h=${p.rect.h}:color=${p.colour}:t=fill`);
  const x = (w: number, i: number) => plan.align === 'left' ? `${z.x + padX}` : plan.align === 'right' ? `${z.x + z.w - padX}-tw` : `${z.x + Math.round((z.w - (l.widths[i] ?? w)) / 2)}`;
  const text = (name: string, size: number, i: number, y: number, colour: string, extra: string) =>
    `drawtext=${fontOption(l.font)}:textfile=${name}:expansion=none:fontsize=${size}:fontcolor=${colour}:y_align=font:x=${x(l.widths[i] ?? 0, i)}:y=${y}${extra}`;
  const shadow = plan.look === 'plain' ? '' : ':shadowcolor=0x000000@0.55:shadowx=0:shadowy=3';
  if (l.kickerSize) filters.push(text('kicker.txt', l.kickerSize, 0, top, plan.kickerColour, shadow));
  for (const [i] of l.lines.entries()) {
    const y = top + kickerHeight + i * lineHeight + padY;
    filters.push(text(`line${i}.txt`, l.size, i, y, plan.textColour,
      box ? `:box=1:boxcolor=${BOX}:boxborderw=${padY}|${padX}` : style === 'bold' ? `:borderw=${Math.max(2, Math.round(l.size / 22))}:bordercolor=0x000000@0.9${shadow}` : shadow));
  }
  const widest = Math.max(...l.widths, 1), widthOf = (i: number) => (l.widths[i] ?? widest) + 2 * padX;
  const x0 = plan.align === 'left' ? z.x : plan.align === 'right' ? z.x + z.w - widest - 2 * padX : Math.min(...l.lines.map((_, i) => z.x + Math.round((z.w - (l.widths[i] ?? widest)) / 2) - padX));
  const x1 = plan.align === 'center' ? Math.max(...l.lines.map((_, i) => z.x + Math.round((z.w - (l.widths[i] ?? widest)) / 2) - padX + widthOf(i))) : x0 + widest + 2 * padX;
  if (rule) {
    const y = top + kickerHeight + lineHeight * l.lines.length + ruleGap, width = Math.round(l.size * 1.7);
    filters.push(`drawbox=x=${plan.align === 'right' ? z.x + z.w - width : z.x}:y=${y}:w=${width}:h=${ruleHeight}:color=${ACCENT}:t=fill`);
  }
  return { filters, block: { x: Math.round(x0), y: Math.max(0, top), w: Math.round(x1 - x0), h: Math.round(total) } };
}

/** Pass 2 graph: the 1920x1080 base png in, the 1280x720 composed frame out (yuv444p, panels and text drawn). */
function composeGraph(plan: ComposePlan, draw: string[]): string {
  const { crop: c, dest: d } = plan;
  const toYuv = 'scale=in_range=pc:out_range=tv:out_color_matrix=bt709:flags=bicubic,format=yuv444p';
  const pic = `crop=${c.w}:${c.h}:${c.x}:${c.y},scale=${d.w}:${d.h}:flags=lanczos`;
  const back = plan.backdrop.kind === 'solid'
    ? `color=c=${plan.backdrop.colour}:s=${OUT_W}x${OUT_H}:r=1,format=yuv444p[bg]`
    : `[a]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${OUT_H},gblur=sigma=26,${toYuv},lutyuv=y='16+(val-16)*0.5'[bg]`;
  const full = d.w === OUT_W && d.h === OUT_H && d.x === 0 && d.y === 0;
  const parts = plan.backdrop.kind === 'solid'
    ? [`[0:v]${pic},${toYuv}[p]`, back, `[bg][p]overlay=${d.x}:${d.y}:format=yuv444[m]`]
    : full ? [`[0:v]${pic},${toYuv}[m]`]
      : [`[0:v]split=2[a][b0]`, `[b0]${pic},${toYuv}[p]`, back, `[bg][p]overlay=${d.x}:${d.y}:format=yuv444[m]`];
  return `${parts.join(';')};[m]${[...draw, 'scale=in_range=tv:out_range=pc:in_color_matrix=bt709:out_color_matrix=bt601', 'format=yuvj444p'].join(',')}[v]`;
}

const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
let queue: Promise<unknown> = Promise.resolve();
/** One at a time: a thumbnail never competes with itself while an export is encoding. */
const serial = <T>(job: () => Promise<T>): Promise<T> => {
  const next = queue.then(job, job);
  queue = next.catch(() => {});
  return next;
};

/** FFmpeg graph for the clean source frame number `frame` of `clip` (framing applied, no captions or graphics), scaled to
 * ow x oh in yuv444p, then `tail`. A vertical or square edit sits whole on a blurred, darkened fill of itself. */
export function frameGraph(project: EditorProject, clip: EditorProject['clips'][number], frame: number, ow: number, oh: number, tail: string[]): string {
  const [w, h] = dimensions[project.aspect];
  const picked = ['fps=30:start_time=0', 'tpad=stop_mode=clone:stop_duration=2', `trim=start_frame=${frame}:end_frame=${frame + 1}`, 'setpts=PTS-STARTPTS',
    `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`, 'setsar=1', ...framingFilters(clip, project.aspect)];
  return project.aspect === '16:9'
    ? `[0:v:0]${[...picked, `scale=${ow}:${oh}:flags=lanczos`, 'format=yuv444p', ...tail].join(',')}[v]`
    : `[0:v:0]${picked.join(',')},split=2[a][b];[a]scale=${ow}:${oh}:force_original_aspect_ratio=increase,crop=${ow}:${oh},gblur=sigma=${Math.round(28 * ow / THUMB_W)},format=yuv444p,lutyuv=y='16+(val-16)*0.55'[bg];` +
      `[b]scale=${ow}:${oh}:force_original_aspect_ratio=decrease:flags=lanczos,format=yuv444p[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2:format=yuv444,${['format=yuv444p', ...tail].join(',')}[v]`;
}

export function resolveThumbnail(root: string, id: string): { path: string; meta: ThumbnailMeta } {
  const missing = () => mediaError(404, 'thumbnail_missing', '썸네일을 찾을 수 없습니다. 썸네일을 다시 만들어 주세요.');
  if (!safeId(id) || !existsSync(join(root, 'thumbnails', id, 'meta.json'))) throw missing();
  const meta = editorJson<ThumbnailMeta>(localFile(root, 'thumbnails', id, 'meta.json'));
  if (meta?.id !== id) throw missing();
  return { path: localFile(root, 'thumbnails', id, 'thumb.jpg'), meta };
}

export function makeThumbnail(root: string, input: ThumbnailInput): Promise<ThumbnailMeta> {
  const at = clipAt(input.project, input.timeMs);
  if (!at) throw bad('invalid_time', '이 시점에 클립이 없습니다. 타임라인 안의 시점을 골라 주세요.');
  const { clip } = at;
  const { path } = resolveEditorAsset(root, clip.assetId);
  // The frame the monitor shows at this time: source ms snapped down to the 30 fps grid of the decode.
  const seek = seekSeconds(at.sourceMs), frame = frameShownAt(at.sourceMs - seek * 1000);
  const id = sha(JSON.stringify([VERSION, clip.assetId, seek, frame, input.project.aspect, activeFraming(clip), input.title, input.kicker ?? null, input.side, input.style, ...(input.plan ? [input.plan] : [])])).slice(0, 32);
  return serial(async () => {
    try { return resolveThumbnail(root, id).meta; } catch { /* not made yet */ }
    const home = resolve(root, 'thumbnails'), work = join(home, `.work-${randomUUID()}`);
    try {
      await mkdir(work, { recursive: true, mode: 0o700 });
      const plan = input.plan;
      const look: ThumbStyle = plan ? (plan.look === 'box' ? 'box' : plan.look === 'bold' ? 'bold' : 'clean') : input.style;
      const l = await layout(work, { ...input, style: look }, plan ? { room: plan.zone.w, height: plan.zone.h } : {});
      for (const [i, line] of l.lines.entries()) await writeFile(join(work, `line${i}.txt`), line);
      if (input.kicker) await writeFile(join(work, 'kicker.txt'), input.kicker);
      const frameG = (ow: number, oh: number, tail: string[]) => frameGraph(input.project, clip, frame, ow, oh, tail);
      const jpeg = ['-map', '[v]', '-an', '-frames:v', '1', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-c:v', 'mjpeg'];
      let quality = QUALITIES[0]!, bytes = 0, block: Rect | undefined;
      let inputs: string[], graph: string, guard = localInput;
      if (plan) {
        // Pass 1: the clean 1920x1080 frame as a lossless picture. Pass 2: cut it by the plan, panels, title.
        await writeFile(join(work, 'base.txt'), frameG(BASE_W, BASE_H, ['scale=in_range=tv:out_range=pc:in_color_matrix=bt709,format=rgb24']));
        await mediaTool('ffmpeg', [...ffBase, ...localInput, '-threads', '2', '-ss', String(seek), '-t', String(at.sourceMs / 1000 - seek + 2), '-i', path, '-/filter_complex', 'base.txt',
          '-map', '[v]', '-an', '-frames:v', '1', '-map_metadata', '-1', '-c:v', 'png', '-f', 'image2', '-update', '1', 'base.png'], { cwd: work, render: true, timeoutMs: 120_000 });
        const drawn = planOverlay(plan, l);
        block = drawn.block;
        const problems = checkPlan(plan, block);
        if (problems.length) throw bad('thumbnail_layout', `썸네일 배치를 만들지 못했습니다: ${problems.join(', ')}`);
        graph = composeGraph(plan, drawn.filters);
        inputs = ['-threads', '2', '-i', 'base.png'];
        guard = []; // the picture is our own file in the work folder: the source whitelist only lists video containers
      } else {
        graph = frameG(THUMB_W, THUMB_H, [...overlay(input, l), 'scale=in_range=tv:out_range=pc:in_color_matrix=bt709:out_color_matrix=bt601', 'format=yuvj444p']);
        inputs = ['-threads', '2', '-ss', String(seek), '-t', String(at.sourceMs / 1000 - seek + 2), '-i', path];
      }
      await writeFile(join(work, 'filter.txt'), graph);
      for (quality of QUALITIES) {
        await mediaTool('ffmpeg', [...ffBase, ...guard, ...inputs, '-/filter_complex', 'filter.txt', ...jpeg, '-q:v', String(quality), '-f', 'image2', '-update', '1', 'thumb.jpg'],
        { cwd: work, render: true, timeoutMs: 120_000 });
        bytes = (await stat(join(work, 'thumb.jpg'))).size;
        if (bytes <= THUMB_MAX_BYTES) break;
      }
      if (!bytes || bytes > THUMB_MAX_BYTES) throw mediaError(422, 'thumbnail_too_large', '썸네일을 2 MB 이하로 만들지 못했습니다. 다른 장면을 골라 다시 시도하세요.');
      const meta: ThumbnailMeta = { id, width: THUMB_W, height: THUMB_H, bytes, sha256: sha(await readFile(join(work, 'thumb.jpg'))), quality,
        title: input.title, ...(input.kicker ? { kicker: input.kicker } : {}), side: input.side, style: input.style, timeMs: input.timeMs, assetId: clip.assetId, sourceMs: at.sourceMs, font: [l.font.family, l.font.style].filter(Boolean).join(' '), fontSize: l.size,
        ...(plan && block ? { compose: { concept: plan.concept, fit: plan.fit, why: plan.why, head: plan.head, textBlock: block, titleSize: l.size } } : {}) };
      const dir = join(home, id);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { mode: 0o700 });
      await rename(join(work, 'thumb.jpg'), join(dir, 'thumb.jpg'));
      await writeFile(join(dir, 'meta.tmp'), JSON.stringify(meta)); await rename(join(dir, 'meta.tmp'), join(dir, 'meta.json'));
      return meta;
    } catch (e) { throw storageError(e); }
    finally { await rm(work, { recursive: true, force: true }); }
  });
}

const publicMeta = (m: ThumbnailMeta) => ({ id: m.id, width: m.width, height: m.height, bytes: m.bytes, imageUrl: `/api/editor/thumbnails/${m.id}/image` });

/** Routes: POST /editor/thumbnails, GET /editor/thumbnails/:id/image, POST /editor/publish/thumbnail. */
export function registerEditorThumbnails(app: FastifyInstance, root: string, deps: AppDeps, present?: () => Promise<boolean>) {
  app.post('/editor/thumbnails', {
    bodyLimit: 1024 * 1024,
    errorHandler(error) {
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (error instanceof HttpError) throw error;
      if (status === 413) throw mediaError(413, 'editor_project_too_large', '편집본 데이터가 1 MiB를 넘습니다.');
      if (status === 400 || status === 415) throw mediaError(status, 'invalid_request', '썸네일 요청은 JSON 형식으로 보내 주세요.');
      throw storageError(error);
    },
  }, async (req, reply) => reply.code(201).header('Cache-Control', 'no-store').send(publicMeta(await makeThumbnail(root, thumbnailInput(req.body)))));
  app.post('/editor/thumbnails/candidates', {
    bodyLimit: 1024 * 1024,
    errorHandler(error) {
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (error instanceof HttpError) throw error;
      if (status === 413) throw mediaError(413, 'editor_project_too_large', '편집본 데이터가 1 MiB를 넘습니다.');
      if (status === 400 || status === 415) throw mediaError(status, 'invalid_request', '썸네일 요청은 JSON 형식으로 보내 주세요.');
      throw storageError(error);
    },
  }, async (req, reply) => reply.code(201).header('Cache-Control', 'no-store').send({ candidates: await thumbnailCandidates(root, candidatesInput(req.body)) }));
  app.get<{ Params: { id: string } }>('/editor/thumbnails/:id/image', async (req, reply) => {
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    return sendEditorFile(req, reply, resolveThumbnail(root, req.params.id).path, 'image/jpeg');
  });
  registerThumbnailPublish(app, root, deps, present);
}

// ---------------------------------------------------------------------------------------------
// Candidates
export const CANDIDATE = { maxCount: 3, gapMs: 20_000, cutGuardMs: 300, maxSamples: 90, stepMs: 1000, width: 480, height: 270, weights: { sharpness: 45, exposure: 25, colour: 15, skin: 15 } } as const;
export const THUMB_LAYOUTS = [
  { id: 'left-bold', side: 'left', style: 'bold' }, { id: 'right-box', side: 'right', style: 'box' }, { id: 'left-clean', side: 'left', style: 'clean' },
] as const satisfies readonly { id: string; side: ThumbSide; style: ThumbStyle }[];
export type ThumbLayout = typeof THUMB_LAYOUTS[number]['id'];
/** Raw numbers of one frame (see the file header). */
export interface FrameStats { sharpness: number; meanLuma: number; clipped: number; colour: number; skin: number }
const STATS_VERSION = 1;
/** Numbers of one RGB24 frame of w x h pixels. Pure. */
export function frameStats(rgb: Uint8Array, w: number, h: number): FrameStats {
  const n = w * h, luma = new Float32Array(n);
  let sumY = 0, clipped = 0, sRg = 0, sYb = 0, qRg = 0, qYb = 0, skin = 0, weight = 0;
  for (let y = 0; y < h; y++) {
    const dy = (y + 0.5) / h - 0.5;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, r = rgb[i * 3]!, g = rgb[i * 3 + 1]!, b = rgb[i * 3 + 2]!;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      luma[i] = l; sumY += l;
      if (l < 16 || l > 239) clipped++;
      const rg = r - g, yb = (r + g) / 2 - b;
      sRg += rg; sYb += yb; qRg += rg * rg; qYb += yb * yb;
      // Centre weight: a Gaussian with sigma a quarter of the frame, so the edges count about 13 %.
      const dx = (x + 0.5) / w - 0.5, wt = Math.exp(-(dx * dx + dy * dy) / (2 * 0.25 * 0.25));
      weight += wt;
      // Fixed daylight RGB skin rule (Kovac, Peer, Solina 2003). A colour test, not a face detector.
      if (r > 95 && g > 40 && b > 20 && Math.max(r, g, b) - Math.min(r, g, b) > 15 && Math.abs(r - g) > 15 && r > g && r > b) skin += wt;
    }
  }
  let sum = 0, sq = 0, m = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, v = luma[i - 1]! + luma[i + 1]! + luma[i - w]! + luma[i + w]! - 4 * luma[i]!;
    sum += v; sq += v * v; m++;
  }
  const mRg = sRg / n, mYb = sYb / n;
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    sharpness: r3(m ? sq / m - (sum / m) ** 2 : 0), meanLuma: r3(sumY / n), clipped: r3(clipped / n),
    colour: r3(Math.sqrt(Math.max(0, qRg / n - mRg * mRg) + Math.max(0, qYb / n - mYb * mYb)) + 0.3 * Math.sqrt(mRg * mRg + mYb * mYb)),
    skin: r3(weight ? skin / weight : 0),
  };
}
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
/** Score 0..100 in steps of 0.1 and its four parts (0..1). `sharpest` is the highest sharpness among the samples compared. */
export function frameScore(s: FrameStats, sharpest: number): { score: number; parts: { sharpness: number; exposure: number; colour: number; skin: number } } {
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const parts = {
    sharpness: r2(Math.sqrt(clamp01(s.sharpness / Math.max(sharpest, 1)))),
    exposure: r2(clamp01(s.meanLuma < 80 ? (s.meanLuma - 30) / 50 : s.meanLuma > 175 ? (235 - s.meanLuma) / 60 : 1) * (1 - clamp01((s.clipped - 0.1) / 0.5))),
    colour: r2(clamp01(s.colour / 70)),
    skin: r2(s.skin <= 0.06 ? s.skin / 0.06 : s.skin <= 0.35 ? 1 : Math.max(0.3, 1 - 0.7 * (s.skin - 0.35) / 0.35)),
  };
  const w = CANDIDATE.weights;
  return { score: Math.round((w.sharpness * parts.sharpness + w.exposure * parts.exposure + w.colour * parts.colour + w.skin * parts.skin) * 10) / 10, parts };
}
/** Sequence times to look at: source-aligned multiples of the step inside every clip, at least 300 ms from its cuts. */
export function sampleTimes(project: EditorProject): { timeMs: number; assetId: string; sourceMs: number }[] {
  const total = durationOf(project), step = Math.max(CANDIDATE.stepMs, Math.ceil(total / CANDIDATE.maxSamples / CANDIDATE.stepMs) * CANDIDATE.stepMs);
  const out: { timeMs: number; assetId: string; sourceMs: number }[] = [];
  let at = 0;
  for (const c of project.clips) {
    const lo = c.inMs + CANDIDATE.cutGuardMs, hi = c.outMs - CANDIDATE.cutGuardMs;
    let any = false;
    for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) { out.push({ timeMs: at + t - c.inMs, assetId: c.assetId, sourceMs: t }); any = true; }
    // A clip with no aligned sample still gets one look, at its middle.
    if (!any && c.outMs - c.inMs >= 2) { const t = c.inMs + Math.floor((c.outMs - c.inMs) / 2); out.push({ timeMs: at + t - c.inMs, assetId: c.assetId, sourceMs: t }); }
    at += c.outMs - c.inMs;
  }
  return out.filter((s) => s.timeMs < total);
}
/** Rule 4 of the file header. Input and output carry a score; the result is best first. */
export function pickMoments<T extends { timeMs: number; score: number }>(samples: readonly T[], count: number, totalMs: number): T[] {
  const ranked = [...samples].sort((a, b) => b.score - a.score || a.timeMs - b.timeMs);
  if (totalMs < count * CANDIDATE.gapMs) {
    const part = totalMs / count, best = new Map<number, T>();
    for (const s of ranked) { const k = Math.min(count - 1, Math.floor(s.timeMs / part)); if (!best.has(k)) best.set(k, s); }
    return [...best.values()].sort((a, b) => b.score - a.score || a.timeMs - b.timeMs);
  }
  const kept: T[] = [];
  // The gap is halved only when the footage cannot give `count` moments 20 s apart.
  for (let gap: number = CANDIDATE.gapMs; kept.length < Math.min(count, ranked.length) && gap >= 1000; gap = Math.floor(gap / 2))
    for (const s of ranked) { if (kept.length >= count) break; if (!kept.includes(s) && kept.every((k) => Math.abs(k.timeMs - s.timeMs) >= gap)) kept.push(s); }
  return kept.sort((a, b) => b.score - a.score || a.timeMs - b.timeMs);
}

type StatFile = { version: number; bytes: number; mtimeMs: number; samples: Record<string, FrameStats> };
const statMemory = new Map<string, StatFile>();
/** For tests: forget the in-memory copy (the files stay). */
export function clearThumbnailStats() { statMemory.clear(); }
/** How many frames were decoded since the process started (cache misses); tests read it. */
export const thumbnailStatsCounters = { decoded: 0 };
export async function assetStats(root: string, assetId: string, path: string, times: readonly number[]): Promise<Map<number, FrameStats>> {
  const st = statSync(path), file = join(root, 'thumbnail-stats', `${assetId}.json`), key = `${root}\0${assetId}`;
  let rec = statMemory.get(key);
  if (!rec && safeId(assetId) && existsSync(file)) { try { rec = JSON.parse(readFileSync(file, 'utf8')) as StatFile; } catch { rec = undefined; } }
  if (!rec || rec.version !== STATS_VERSION || rec.bytes !== st.size || rec.mtimeMs !== st.mtimeMs || typeof rec.samples !== 'object' || !rec.samples)
    rec = { version: STATS_VERSION, bytes: st.size, mtimeMs: st.mtimeMs, samples: {} };
  const record = rec;
  const missing = [...new Set(times)].filter((t) => !record.samples[t]);
  let next = 0;
  const { width: w, height: h } = CANDIDATE;
  const worker = async () => {
    while (next < missing.length) {
      const t = missing[next++]!;
      const raw = await mediaTool('ffmpeg', [...ffBase, ...localInput, '-threads', '1', '-ss', (t / 1000).toFixed(3), '-i', path, '-map', '0:v:0', '-an', '-sn', '-frames:v', '1',
        '-vf', `scale=${w}:${h}:flags=bicubic,format=rgb24`, '-f', 'rawvideo', 'pipe:1'], { timeoutMs: 60_000 }).catch(() => null);
      thumbnailStatsCounters.decoded++;
      // No frame at this time (past the last frame, or unreadable): the moment is simply not a candidate.
      if (raw && raw.length === w * h * 3) record.samples[t] = frameStats(raw, w, h);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker));
  statMemory.set(key, record);
  if (missing.length && safeId(assetId)) {
    try {
      await mkdir(join(root, 'thumbnail-stats'), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(record), { mode: 0o600 }); await rename(tmp, file);
    } catch { /* the cache is an optimisation */ }
  }
  return new Map(times.flatMap((t) => (record.samples[t] ? [[t, record.samples[t]!] as const] : [])));
}
export interface ThumbnailCandidate { thumbnailId: string; timeMs: number; layout: string; imageUrl: string; score: number; parts: { sharpness: number; exposure: number; colour: number; skin: number };
  /** What the face finder said about the frame: one clear face (with its confidence), none, uncertain, or not run. */
  face: { status: 'one' | 'none' | 'uncertain' | 'unavailable'; reason: string; confidence?: number }; why: string; width: number; height: number; bytes: number }
export interface CandidatesInput { project: EditorProject; title: string; kicker?: string; count: number }
/** Strict request check for the candidates route. */
export function candidatesInput(body: unknown): CandidatesInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid_request', '편집본과 제목을 JSON으로 보내 주세요.');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !['project', 'title', 'kicker', 'count'].includes(k))) throw bad('invalid_request', 'project, title, kicker, count만 보낼 수 있습니다.');
  if (b.count !== undefined && (typeof b.count !== 'number' || !Number.isSafeInteger(b.count) || b.count < 1 || b.count > CANDIDATE.maxCount))
    throw bad('invalid_count', `후보 수는 1~${CANDIDATE.maxCount}의 정수로 보내 주세요.`);
  // Project, title and kicker follow the single-thumbnail rules.
  const one = thumbnailInput({ project: b.project, timeMs: 0, title: b.title, ...(b.kicker !== undefined ? { kicker: b.kicker } : {}) });
  return { project: one.project, title: one.title, ...(one.kicker ? { kicker: one.kicker } : {}), count: (b.count as number | undefined) ?? CANDIDATE.maxCount };
}
/** Face part of a frame's score, 0..1: a clear, confident face that is big enough to read on a phone (face height 28-70 % of the frame). */
export function faceUnit(v: FaceVerdict): number {
  if (v.status !== 'one') return 0;
  const conf = clamp01((v.face.conf - 0.5) / 0.4), size = v.face.h >= 0.28 && v.face.h <= 0.7 ? 1 : v.face.h < 0.28 ? clamp01(v.face.h / 0.28) : clamp01(1 - (v.face.h - 0.7) / 0.2);
  // A face box that touches the left or right picture edge usually means ears and hair are cut by the camera: lift it less.
  const edge = Math.min(v.face.x, 1 - v.face.x - v.face.w) < 0.03 ? 0.6 : 1;
  // Closed or squinting eyes (eye outline height/width under 0.3: 0.22 and below is a blink; the vlog's open eyes measured 0.3-1.0) lose most of the face part; a flat 'eyes' is unknown, not closed.
  const eyes = v.face.eyes === undefined ? 1 : v.face.eyes >= 0.3 ? 1 : v.face.eyes >= 0.22 ? 0.6 : 0.2;
  return Math.round((0.6 * conf + 0.4 * size) * edge * eyes * 100) / 100;
}
/** Up to `count` thumbnails from distinct moments, best first (file header, steps 1-4 plus faces). The best 10 x count frames by
 * the plain score get a face check; those with one clear face are lifted (score = 0.7 x plain + 30 x faceUnit), and each pick
 * is composed by thumbnail-compose.ts: a different concept per rank, never a title over the head. Frames whose face is
 * unknown (none, uncertain, or no detector) keep the whole picture visible. */
export async function thumbnailCandidates(root: string, input: CandidatesInput): Promise<ThumbnailCandidate[]> {
  const samples = sampleTimes(input.project);
  const byAsset = new Map<string, number[]>();
  for (const s of samples) byAsset.set(s.assetId, [...(byAsset.get(s.assetId) ?? []), s.sourceMs]);
  const stats = new Map<string, Map<number, FrameStats>>();
  try { for (const [assetId, times] of byAsset) stats.set(assetId, await assetStats(root, assetId, resolveEditorAsset(root, assetId).path, times)); }
  catch (e) { throw storageError(e); }
  const measured = samples.flatMap((s) => { const st = stats.get(s.assetId)?.get(s.sourceMs); return st ? [{ ...s, stats: st }] : []; });
  if (!measured.length) throw mediaError(422, 'thumbnail_no_frames', '썸네일 후보로 쓸 장면을 읽지 못했습니다. 시점을 직접 골라 썸네일을 만들어 주세요.');
  const sharpest = Math.max(...measured.map((m) => m.stats.sharpness)), total = durationOf(input.project);
  const scored = measured.map((m) => ({ ...m, ...frameScore(m.stats, sharpest) }));
  const work = join(resolve(root, 'thumbnails'), `.faces-${randomUUID()}`);
  try {
    await mkdir(work, { recursive: true, mode: 0o700 });
    // Face check on the pool, in the same framing the thumbnail will use.
    const pool = pickMoments(scored, Math.min(scored.length, input.count * 10), total);
    const files = new Map<number, string>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, pool.length) }, async () => {
      while (next < pool.length) {
        const p = pool[next++]!, at = clipAt(input.project, p.timeMs);
        if (!at) continue;
        const seek = seekSeconds(at.sourceMs), frame = frameShownAt(at.sourceMs - seek * 1000), out = join(work, `f${p.timeMs}.jpg`);
        try {
          await mediaTool('ffmpeg', [...ffBase, ...localInput, '-threads', '1', '-ss', String(seek), '-t', String(at.sourceMs / 1000 - seek + 2), '-i', resolveEditorAsset(root, at.clip.assetId).path,
            '-/filter_complex', await filterFile(work, `g${p.timeMs}.txt`, frameGraph(input.project, at.clip, frame, THUMB_W, THUMB_H, ['scale=in_range=tv:out_range=pc:in_color_matrix=bt709:out_color_matrix=bt601', 'format=yuvj444p'])),
            '-map', '[v]', '-an', '-frames:v', '1', '-q:v', '2', '-f', 'image2', '-update', '1', out], { cwd: work, render: true, timeoutMs: 60_000 });
          files.set(p.timeMs, out);
        } catch { /* no frame: the moment simply gets no face check */ }
      }
    }));
    const scans = await detectFaces(root, [...files.values()]);
    const verdicts = new Map<number, FaceVerdict>();
    if (scans) for (const [t, f] of files) verdicts.set(t, judgeFaces(scans.get(f)));
    const rescored = pool.map((p) => {
      const v = verdicts.get(p.timeMs);
      return v ? { ...p, score: Math.round((0.7 * p.score + 30 * faceUnit(v)) * 10) / 10 } : p;
    });
    const look = (p: ComposePlan): ThumbStyle => (p.look === 'box' ? 'box' : p.look === 'bold' ? 'bold' : 'clean');
    const first = rescored[0] ?? scored[0]!;
    const base = (t: number): ThumbnailInput => ({ project: input.project, timeMs: t, title: input.title, ...(input.kicker ? { kicker: input.kicker } : {}), side: 'left', style: 'clean' });
    const need = await titleNeed(work, base(first.timeMs));
    const fitMemo = new Map<string, boolean>();
    /** The title reaches MIN_TITLE in the plan's zone and clears head and stamp. Same zone and look, same answer. */
    const fits = async (cand: ComposePlan) => {
      const key = JSON.stringify([cand.zone, cand.look, cand.align, cand.head]);
      if (!fitMemo.has(key)) {
        const l = await layout(work, { ...base(first.timeMs), style: look(cand) }, { room: cand.zone.w, height: cand.zone.h });
        fitMemo.set(key, l.size >= MIN_TITLE && checkPlan(cand, planOverlay(cand, l).block).length === 0);
      }
      return fitMemo.get(key)!;
    };
    // Three concepts, each from the best frame that can really carry it (a face-aware plan that fits), 20 s apart.
    const gap = total >= input.count * CANDIDATE.gapMs ? CANDIDATE.gapMs : Math.floor(total / input.count / 2);
    const chosen: { p: typeof rescored[number]; plan: ComposePlan }[] = [];
    const far = (t: number) => chosen.every((c) => Math.abs(c.p.timeMs - t) >= gap);
    const ranked = [...rescored].sort((a, b) => b.score - a.score || a.timeMs - b.timeMs);
    for (const concept of ['scene', 'split', 'band'] as const) {
      if (chosen.length >= input.count) break;
      for (const p of ranked) {
        const v = verdicts.get(p.timeMs);
        if (v?.status !== 'one' || !far(p.timeMs) || chosen.some((c) => c.p === p)) continue;
        const plan = concept === 'scene' ? planScene(protectedHead(v.face), need) : concept === 'split' ? planSplit(protectedHead(v.face)) : planBand(protectedHead(v.face, 0.03));
        if (!plan || plan.fit === 'contain' || !(await fits(plan))) continue;
        chosen.push({ p, plan }); break;
      }
    }
    // Still short: the best remaining frames, face-aware where a plan fits, otherwise the whole frame stays visible.
    for (const p of ranked) {
      if (chosen.length >= input.count) break;
      if (!far(p.timeMs) || chosen.some((c) => c.p === p)) continue;
      const v = verdicts.get(p.timeMs);
      chosen.push({ p, plan: await choosePlan(chosen.length, v?.status === 'one' ? protectedHead(v.face) : null, fits, need, v?.status === 'one' ? protectedHead(v.face, 0.03) : null) });
    }
    if (chosen.length < input.count) for (const p of ranked) {
      // The gap could not be kept (too few distinct moments): halve it, as pickMoments does.
      if (chosen.length >= input.count) break;
      if (!chosen.some((c) => c.p === p) && chosen.every((c) => Math.abs(c.p.timeMs - p.timeMs) >= Math.min(gap, 1000))) chosen.push({ p, plan: safePlan(chosen.length) });
    }
    chosen.sort((a, b) => b.p.score - a.p.score || a.p.timeMs - b.p.timeMs);
    const out: ThumbnailCandidate[] = [];
    for (const { p, plan } of chosen) {
      const v = verdicts.get(p.timeMs);
      const meta = await makeThumbnail(root, { ...base(p.timeMs), side: plan.align === 'right' ? 'right' : 'left', style: look(plan), plan });
      out.push({ thumbnailId: meta.id, timeMs: p.timeMs, layout: plan.concept, imageUrl: `/api/editor/thumbnails/${meta.id}/image`, score: p.score, parts: p.parts,
        face: v ? { status: v.status, reason: v.reason, ...(v.status === 'one' ? { confidence: Math.round(v.face.conf * 100) / 100 } : {}) } : { status: 'unavailable', reason: scans ? 'frame not read' : 'no face detector on this machine' },
        why: plan.why, width: meta.width, height: meta.height, bytes: meta.bytes });
    }
    return out;
  } finally { await rm(work, { recursive: true, force: true }); }
}
async function filterFile(dir: string, name: string, graph: string) { await writeFile(join(dir, name), graph); return name; }

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
/** `make_thumbnail` for the tool registry (REST, MCP, CLI). Making a thumbnail never uploads it. */
export function thumbnailTools(root: string): EditorTool[] {
  const store = editorProjectStore(root);
  return [{
    name: 'make_thumbnail', title: '썸네일 만들기', readOnly: false, destructive: false,
    description: 'Make a 1280x720 JPEG YouTube thumbnail from the clean source frame at time_ms on the edited timeline (no burned captions or graphics; the clip framing is kept), with a dark scrim and large title text on one side. Deterministic: the same arguments return the same thumbnail_id. Returns the local file path and an image_url under the web /api base. Never uploads anything.',
    inputSchema: obj({
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects or create_draft.' },
      time_ms: { type: 'integer', minimum: 0, maximum: 360_000_000, description: 'Frame time on the edited timeline (sequence ms), inside the sequence.' },
      title: { type: 'string', minLength: 1, maxLength: 41, description: 'Thumbnail text, 1-40 characters. Use one \\n for two lines. A long single line is split into two.' },
      kicker: { type: 'string', maxLength: 20, description: 'Optional small accent line above the title, up to 20 characters.' },
      side: { enum: [...THUMB_SIDES], description: 'Side of the frame the text sits on. Default left.' },
      style: { enum: [...THUMB_STYLES], description: 'clean = white text with shadow; bold = outlined text with an accent rule; box = text on a red box. Default clean.' },
    }, ['project_id', 'time_ms', 'title']),
    handler: async (a) => {
      const f = store.read(String(a.project_id));
      const meta = await makeThumbnail(root, thumbnailInput({ project: f.project, timeMs: a.time_ms, title: a.title,
        ...(a.kicker !== undefined ? { kicker: a.kicker } : {}), ...(a.side !== undefined ? { side: a.side } : {}), ...(a.style !== undefined ? { style: a.style } : {}) }));
      return { thumbnail_id: meta.id, path: resolveThumbnail(root, meta.id).path, image_url: `/api/editor/thumbnails/${meta.id}/image`, width: meta.width, height: meta.height, bytes: meta.bytes, project_id: f.id, revision: f.revision };
    },
  }, {
    name: 'thumbnail_candidates', title: '썸네일 후보 만들기', readOnly: false, destructive: false,
    description: `Make up to ${CANDIDATE.maxCount} thumbnail candidates from different moments of a project, best first, each with a different concept (scene, split, band; panel/top when no face is known). Moments are ranked without any model from sampled clean source frames: sharpness (Laplacian variance), exposure, colourfulness and a centre-weighted skin-colour share (rough proxy); the best frames then get a local Apple Vision face check (one clear face, open eyes) and are composed as scene/split/band so the title never covers the head, or keep the whole frame visible when the face is unknown; frames within 0.3 s of a timeline cut are skipped and picks are at least 20 s apart when the project is long enough. Deterministic. Returns thumbnail ids, local paths and scores. Never uploads anything.`,
    inputSchema: obj({
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects or create_draft.' },
      title: { type: 'string', minLength: 1, maxLength: 41, description: 'Thumbnail text, 1-40 characters. Use one \\n for two lines.' },
      kicker: { type: 'string', maxLength: 20, description: 'Optional small accent line above the title, up to 20 characters.' },
      count: { type: 'integer', minimum: 1, maximum: CANDIDATE.maxCount, description: `How many candidates. Default ${CANDIDATE.maxCount}.` },
    }, ['project_id', 'title']),
    handler: async (a) => {
      const f = store.read(String(a.project_id));
      const list = await thumbnailCandidates(root, candidatesInput({ project: f.project, title: a.title, ...(a.kicker !== undefined ? { kicker: a.kicker } : {}), ...(a.count !== undefined ? { count: a.count } : {}) }));
      return { project_id: f.id, revision: f.revision, candidates: list.map((c) => ({ thumbnail_id: c.thumbnailId, time_ms: c.timeMs, layout: c.layout, score: c.score, parts: c.parts, face: c.face, why: c.why, path: resolveThumbnail(root, c.thumbnailId).path, image_url: c.imageUrl, width: c.width, height: c.height, bytes: c.bytes })) };
    },
  }];
}
