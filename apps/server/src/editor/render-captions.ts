import { copyFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sequenceCaptions, type EditorClip, type EditorProject } from '../../../../contracts/editor.ts';
import { frameAt } from '../../../../contracts/editor-clock.ts';
import { CAPTION_SPEECH_INK, captionBaseline, captionParts, captionSpokenTiming, captionWords, speechAccent, fontRuns, layoutCaption, type CaptionLayout, type Rect } from '../../../../contracts/editor-captions.ts';
import { chainMeasure, resolveFonts, type ResolvedFont } from './fonts.ts';

const normalized = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
const stamp = (ms: number) => `${String(Math.floor(ms / 3600000)).padStart(2,'0')}:${String(Math.floor(ms / 60000) % 60).padStart(2,'0')}:${String(Math.floor(ms / 1000) % 60).padStart(2,'0')},${String(ms % 1000).padStart(3,'0')}`;
/** SubRip text. `lang` picks a translation (captions without one keep their original text); absent = the original. */
export function projectSrt(project: EditorProject, lang?: string | null) {
  return sequenceCaptions(project, lang).map((c,i) => `${i+1}\n${stamp(c.seqStartMs)} --> ${stamp(c.seqEndMs)}\n${normalized(c.text).replace(/\n\s*\n/g, '\n')}\n\n`).join('');
}
/** WebVTT text for the same cues. `-->` cannot appear in a cue, so it is written with a non-ASCII arrow. */
export function projectVtt(project: EditorProject, lang?: string | null) {
  return 'WEBVTT\n\n' + sequenceCaptions(project, lang).map((c,i) => `${i+1}\n${stamp(c.seqStartMs).replace(',','.')} --> ${stamp(c.seqEndMs).replace(',','.')}\n${normalized(c.text).replace(/\n\s*\n/g, '\n').replaceAll('-->','\u2192')}\n\n`).join('');
}
export const captionLanguages = (project: EditorProject) => Object.keys(project.translations ?? {}).sort();
/** Everything the captions route can serve for one render: captions.srt (the original, as always),
 * captions.vtt, and captions.<lang>.srt / .vtt for every language the project has translations for. */
export async function writeCaptionFiles(dir: string, project: EditorProject) {
  await writeFile(join(dir,'captions.srt'), projectSrt(project));
  await writeFile(join(dir,'captions.vtt'), projectVtt(project));
  for (const lang of captionLanguages(project)) {
    await writeFile(join(dir,`captions.${lang}.srt`), projectSrt(project,lang));
    await writeFile(join(dir,`captions.${lang}.vtt`), projectVtt(project,lang));
  }
}
/** The file for GET /editor/renders/:id/captions?lang=&format=. No query = captions.srt, unchanged. null = not available. */
export function captionFile(srtPath: string, query: { lang?: unknown; format?: unknown }): { path: string; type: string; name: string } | null {
  const format = query.format === undefined ? 'srt' : query.format, lang = query.lang === undefined || query.lang === '' || query.lang === 'original' ? '' : query.lang;
  if ((format !== 'srt' && format !== 'vtt') || typeof lang !== 'string' || !/^[a-z]{0,3}$/.test(lang)) return null;
  const name = `captions${lang ? '.' + lang : ''}.${format}`, path = srtPath.replace(/captions\.srt$/, name);
  return existsSync(path) ? { path, type: format === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8', name } : null;
}
const graphemes = new Intl.Segmenter('ko', { granularity: 'grapheme' });
const widthEm = (g: string) => /^\s$/.test(g) ? .33 : /^[\x21-\x7e]$/.test(g) ? /[MW@%]/.test(g) ? .94 : .64 : 1;
function wrap(text: string, width: number) {
  const lines: string[] = [];
  for (const paragraph of normalized(text).split('\n')) {
    let words: string[] = []; let used = 0;
    for (const {segment} of graphemes.segment(paragraph)) {
      if (used + widthEm(segment) > width && words.length) {
        const split = words.findLastIndex(v => /\s/.test(v));
        const before = split > words.length / 2 ? words.splice(0, split + 1) : words.splice(0);
        lines.push(before.join('').trimEnd()); used = words.reduce((n,g) => n + widthEm(g), 0);
      }
      words.push(segment); used += widthEm(segment);
    }
    lines.push(words.join('').trimEnd());
  }
  return lines.join('\n');
}
/** First output frame whose canonical integer stamp ceil(k*100/3) is >= ms (shared edit clock). */
export const firstFrame = frameAt;
/** Text is ONLY ever written to data files. It cannot become a shell command, a filter,
 * a drawtext expansion, an ASS positioning tag, or an injected subtitle packet. */
export async function captionFilters(project: EditorProject, clip: EditorClip, offset: number, width: number, dir: string, index: number, root?: string) {
  if (project.captionStyle) return styledCaptionFilters(project, clip, offset, width, dir, index, root);
  // Legacy look (no captionStyle): this drawtext text must stay byte-identical for old projects.
  const cues = translated(project).filter(c => c.clipId === clip.id);
  const edges = [...new Set(cues.flatMap(c => [c.startMs,c.endMs]))].sort((a,b) => a-b);
  const filters: string[] = [];
  const font = process.platform === 'darwin' ? 'Apple SD Gothic Neo' : 'Noto Sans CJK KR';
  for (let i=0; i < edges.length-1; i++) {
    const a = edges[i]!, b = edges[i+1]!;
    const lo = firstFrame(offset + a - clip.inMs) - firstFrame(offset);
    const hi = firstFrame(offset + b - clip.inMs) - firstFrame(offset) - 1;
    const text = cues.filter(c => c.startMs <= a && a < c.endMs).map(c => c.text).join('\n');
    if (!text || lo > hi) continue;
    const name = `caption-${index}-${i}.txt`; const fontSize = 52;
    await writeFile(join(dir, name), wrap(text, width * .86 / fontSize));
    filters.push(`drawtext=font='${font}':textfile=${name}:expansion=none:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=12:line_spacing=8:text_align=C:x=(w-tw)/2:y=h-th-h*0.07:enable='between(n,${lo},${hi})'`);
  }
  return filters;
}

/** The project's captions in the burn-in language (project.captionLang); `original` is set on translated ones. */
function translated(project: EditorProject): (EditorProject['captions'][number] & { original?: string })[] {
  const words = project.captionLang ? project.translations?.[project.captionLang] : undefined;
  if (!words) return project.captions;
  return project.captions.map(c => { const t = Object.hasOwn(words, c.id) ? words[c.id] : undefined; return typeof t === 'string' && t.trim() ? { ...c, text: t, original: c.text } : c; });
}

// ---------------------------------------------------------------------------------------------
// Styled captions: ONE libass script per clip (FFmpeg `ass` filter) drawn from the contract layout.
//
// Why libass and not drawtext. A styled caption is up to 4 text lines plus one box per word window;
// as drawtext/drawbox each is a filter instance that every frame of the clip passes through.
// Measured (FFmpeg 9.1, 1080p x264 veryfast, 2 filter threads, CPU seconds, 500 word-pop captions
// = 3000 draw operations in total):
//   spread over 60 clips of 2 s (48 per clip): no captions 2.62 s, libass 2.81 s, drawtext 2.83 s per clip
//     -> no difference at this size (+7 % either way);
//   all in ONE 67 s clip: no captions 79.9 s, libass 88.2 s (+10 %), drawtext not finished after
//     169 CPU s / 7 min wall (stopped) -> drawtext cost grows with captions per clip, libass does not.
// Speed alone would not decide it for many short clips; libass is the single renderer because it
// stays flat on long clips AND draws what drawtext cannot: rounded boxes (vector drawings), letter
// spacing, one outline under the whole line's fill, and per-glyph font fallback.
//
// What is exact and what is approximated:
//   - positions, sizes, line breaks, box rectangles and radii: the contract's numbers, placed with
//     \an7\pos on a script whose resolution is the output frame (1 unit = 1 output pixel);
//   - font size: libass sizes a font by ascent + descent, so \fs = px * (ascent + descent) / unitsPerEm;
//   - corners: cubic Béziers (kappa 0.5523) at 1/4-pixel precision, i.e. a true rounded rectangle;
//   - 'frost': a flat semi-transparent dark box. There is NO backdrop blur (the reference blurs the
//     picture behind the pill; FFmpeg cannot do that per box without a second pass over the picture);
//   - event times: ASS counts centiseconds, so each window starts/ends on the centisecond that lies
//     strictly between two 30 fps frame stamps: frame-exact.
// Text never becomes markup: `{`, `}` are escaped, a backslash that would start \N \n \h gets a
// zero-width space after it, and the script is a data file read by name.
const assTime = (frame: number) => {
  const cs = Math.max(0, Math.floor((frame * 1000 / 30 - 2) / 10));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2,'0')}:${String(Math.floor(cs / 100) % 60).padStart(2,'0')}.${String(cs % 100).padStart(2,'0')}`;
};
const assColor = (hex: string) => `&H${hex.slice(5,7)}${hex.slice(3,5)}${hex.slice(1,3)}&`.toUpperCase();
const assAlpha = (opacity: number) => `&H${Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255).toString(16).padStart(2,'0').toUpperCase()}&`;
const num = (v: number) => String(Number(v.toFixed(2)));
export const assEscape = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\\(?=[Nnh{}])/g, '\\\u200b').replace(/[{}]/g, m => '\\' + m);
/** A rounded rectangle as an ASS drawing at 1/4-pixel precision (\p3), origin at its top-left. */
function roundedRect(w: number, h: number, radius: number) {
  const q = (v: number) => Math.round(v * 4), r = Math.max(0, Math.min(radius, w / 2, h / 2)), k = r * 0.5523;
  if (r <= 0) return `m 0 0 l ${q(w)} 0 ${q(w)} ${q(h)} 0 ${q(h)}`;
  return `m ${q(r)} 0 l ${q(w - r)} 0 b ${q(w - r + k)} 0 ${q(w)} ${q(r - k)} ${q(w)} ${q(r)} l ${q(w)} ${q(h - r)} b ${q(w)} ${q(h - r + k)} ${q(w - r + k)} ${q(h)} ${q(w - r)} ${q(h)} ` +
    `l ${q(r)} ${q(h)} b ${q(r - k)} ${q(h)} 0 ${q(h - r + k)} 0 ${q(h - r)} l 0 ${q(r)} b 0 ${q(r - k)} ${q(r - k)} 0 ${q(r)} 0`;
}
const em = (f: ResolvedFont) => ({ ascent: f.metrics.ascent / f.metrics.unitsPerEm, descent: f.metrics.descent / f.metrics.unitsPerEm });
/** ASS events for one laid-out caption shown on clip-local frames lo..hi; `wordFrames[i]` = [from, to] of word i. */
export function captionEvents(layout: CaptionLayout, chain: readonly ResolvedFont[], lo: number, hi: number, words: readonly (Rect & { radius: number;line?:number })[] = [], wordFrames: readonly (readonly [number, number])[] = [], strong=false) {
  const s = layout.style, out: string[] = [], primary = chain[0]!;
  const shape = (layer: number, from: number, to: number, r: Rect & { radius: number }, color: string, opacity: number) =>
    out.push(`Dialogue: ${layer},${assTime(from)},${assTime(to + 1)},T,,0,0,0,,{\\an7\\pos(${num(r.x)},${num(r.y)})\\bord0\\shad0\\1c${assColor(color)}\\1a${assAlpha(opacity)}\\p3}${roundedRect(r.width, r.height, r.radius)}{\\p0}`);
  for (const box of layout.boxes) shape(0, lo, hi, box, s.backgroundColor, s.backgroundOpacity);
  words.forEach((w, i) => { const f = wordFrames[i]; if (f && f[0] <= f[1]) shape(strong?3:1, f[0], f[1], w, strong?speechAccent(s.accent):s.accent, 1); });
  const tables = chain.map(f => f.metrics);
  for (const line of layout.lines) {
    const runs = fontRuns(line.text, tables);
    // libass hangs the line from its tallest ascent: aim the shared baseline where the contract puts it.
    const top = captionBaseline(line, em(primary)) - Math.max(...runs.map(r => em(chain[Math.max(0, r.font)]!).ascent)) * line.fontPx;
    const text = runs.map(r => { const f = chain[Math.max(0, r.font)]!; return `{\\fn${f.psName}\\fs${num(line.fontPx * (f.metrics.ascent + f.metrics.descent) / f.metrics.unitsPerEm)}}${assEscape(r.text)}`; }).join('');
    const place=`\\an7\\pos(${num(line.x)},${num(top)})\\fsp${num(s.tracking * line.fontPx)}`;
    out.push(`Dialogue: 2,${assTime(lo)},${assTime(hi + 1)},T,,0,0,0,,{${place}\\bord${num(layout.strokePx)}\\shad0\\1c${assColor(s.color)}\\3c${assColor(s.strokeColor)}}${text}`);
    // Repaint the active glyphs above their solid badge: the heavy black line outline must not
    // consume the entire crimson area of a short Korean word. The original baseline never moves.
    if(strong)words.forEach((w,i)=>{const f=wordFrames[i];if(w.line!==layout.lines.indexOf(line)||!f||f[0]>f[1])return;
      out.push(`Dialogue: 4,${assTime(f[0])},${assTime(f[1]+1)},T,,0,0,0,,{${place}\\clip(${w.x},${w.y},${w.x+w.width},${w.y+w.height})\\bord0\\shad0\\1c${assColor(CAPTION_SPEECH_INK)}}${text}`);});
  }
  return out;
}
export function assScript(w: number, h: number, chain: readonly ResolvedFont[], events: readonly string[]) {
  return [
    '[Script Info]', ...chain.map(f => `; font ${f.id} ${f.sha256.slice(0, 16)}`), 'ScriptType: v4.00+', `PlayResX: ${w}`, `PlayResY: ${h}`, 'ScaledBorderAndShadow: yes', 'WrapStyle: 2', 'Kerning: no', '',
    '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: T,${chain[0]!.psName},40,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`, '',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', ...events, '',
  ].join('\n');
}
const FRAME_HEIGHT: Record<EditorProject['aspect'], (w: number) => number> = { '16:9': w => Math.round(w * 9 / 16), '9:16': w => Math.round(w * 16 / 9), '1:1': w => w };
/** Link (or copy) the fonts a segment draws with into `<dir>/<name>` and return the relative names. */
export async function linkFonts(dir: string, sub: string, fonts: readonly ResolvedFont[]) {
  await mkdir(join(dir, sub), { recursive: true });
  for (const f of fonts) {
    const to = join(dir, sub, `${f.id}-${f.sha256.slice(0, 8)}.${f.format}`);
    if (!existsSync(to)) await symlink(f.path, to).catch(() => copyFile(f.path, to));
  }
}
async function styledCaptionFilters(project: EditorProject, clip: EditorClip, offset: number, width: number, dir: string, index: number, root?: string) {
  const style = project.captionStyle!, frame = { w: width, h: FRAME_HEIGHT[project.aspect](width) };
  const cues = translated(project).filter(c => c.clipId === clip.id);
  if (!cues.length) return [];
  const probe = layoutCaption('', style, frame, () => 0).style;
  const chain = resolveFonts(root ?? '', probe.font, probe.weight), measure = chainMeasure(chain);
  const at = (ms: number) => firstFrame(offset + ms - clip.inMs) - firstFrame(offset);
  const edges = [...new Set(cues.flatMap(c => [c.startMs,c.endMs]))].sort((a,b) => a-b), events: string[] = [];
  for (let i=0; i < edges.length-1; i++) {
    const a = edges[i]!, b = edges[i+1]!, lo = Math.max(0, at(a)), hi = at(b) - 1;
    const active = cues.filter(c => c.startMs <= a && a < c.endMs && normalized(c.text));
    if (!active.length || lo > hi) continue;
    if (active.length === 1) {
      const cue = active[0]!, parts = captionParts({ text: normalized(cue.text), ...(cue.original === undefined ? {} : { original: normalized(cue.original) }) }, style);
      const layout = layoutCaption(parts.primary, style, frame, measure, parts.secondary);
      const words = captionWords(layout, measure), { windows } = captionSpokenTiming(words, cue);
      events.push(...captionEvents(layout, chain, lo, hi, windows.map(t=>words[t.index]!), windows.map(t=>[Math.max(lo,at(t.startMs)),Math.min(hi,at(t.endMs)-1)] as const),!!cue.words?.length));
    } else events.push(...captionEvents(layoutCaption(active.map(c => normalized(c.text)).join('\n'), style, frame, measure), chain, lo, hi));
  }
  if (!events.length) return [];
  const name = `caption-${index}.ass.txt`;
  await writeFile(join(dir, name), assScript(frame.w, frame.h, chain, events));
  await linkFonts(dir, 'cfonts', chain);
  return [`ass=f=${name}:fontsdir=cfonts`];
}
