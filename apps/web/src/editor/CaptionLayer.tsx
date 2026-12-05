import { useEffect, useId, useMemo, useState } from 'react';
import { sequenceCaptions } from '../../../../contracts/editor.ts';
import { CAPTION_SPEECH_INK, speechAccent, wordTimingLabels, type CaptionFontMetrics } from '../../../../contracts/editor-captions.ts';
import { CAPTION_FRAMES, EMPTY_BOOK, captionDrawAt, cssFamily, styleFont, styleMeasure, type CaptionFrame, type CaptionProject, type FontBook, type WebFont } from './captionStyle.ts';
import './caption-layer.css';

/** Burned-in captions on the program monitor, drawn like the export: same contract layout, same line
 * breaks (the font's own advance table), same fonts (@font-face from /api/editor/fonts), same word
 * highlight frames. Without `project.captionStyle` it renders the legacy look Cutroom always had. */
export type CaptionLayerProps = {
  project: CaptionProject;
  /** Language to show; undefined = project.captionLang, null = the original. */
  lang?: string | null;
  /** Sequence time of the frame on screen. */
  timeMs: number;
  /** Output frame in pixels; default = the project's aspect (1920x1080, 1080x1920, 1080x1080). */
  frame?: CaptionFrame;
  /** Fonts when the caller already has them (tests, a font picker); default = the shared library. */
  book?: FontBook;
};

// ---- the shared font library: one list request, one @font-face rule and one table request per file ----
type Library = { fonts: WebFont[]; metrics: Map<string, CaptionFontMetrics> };
const library: Library = { fonts: [], metrics: new Map() };
const listeners = new Set<() => void>();
let listed: Promise<void> | null = null;
const wanted = new Set<string>(), faces = new Set<string>();
const changed = () => { for (const l of listeners) l(); };
const getJson = async (url: string) => { const r = await fetch(url); if (!r.ok) throw Error(String(r.status)); return r.json() as Promise<unknown>; };
function loadList() {
  // A server without the font route (older API) just leaves the list empty: captions use the system font.
  listed ??= getJson('/api/editor/fonts').then((v) => {
    const fonts = (v as { fonts?: unknown[] } | null)?.fonts;
    library.fonts = Array.isArray(fonts) ? fonts.flatMap((f): WebFont[] => {
      const o = f as Partial<WebFont> | null;
      return o && typeof o.id === 'string' && typeof o.familyId === 'string' && typeof o.weight === 'number' ? [{ id: o.id, familyId: o.familyId, family: String(o.family ?? o.id), weight: o.weight, url: o.url, metricsUrl: o.metricsUrl }] : [];
    }) : [];
    changed();
  }).catch(() => { listed = null; });
  return listed;
}
/** Forget the cached list (after an upload or delete) and read it again. */
export function reloadCaptionFonts() { listed = null; return loadList(); }
function addFace(font: WebFont) {
  if (!font.url || faces.has(font.id) || typeof document === 'undefined') return;
  faces.add(font.id);
  let sheet = document.getElementById('cutroom-fonts');
  if (!sheet) { sheet = document.createElement('style'); sheet.id = 'cutroom-fonts'; document.head.appendChild(sheet); }
  // font-display: block = never flash a fallback face with other metrics.
  sheet.appendChild(document.createTextNode(`@font-face{font-family:"${cssFamily(font.id)}";src:url("${font.url.replace(/["\\\n]/g, '')}");font-display:block;font-weight:100 900}\n`));
  void document.fonts?.load(`16px "${cssFamily(font.id)}"`).then(changed, () => {});
}
function want(font: WebFont) {
  addFace(font);
  if (!font.metricsUrl || wanted.has(font.id)) return;
  wanted.add(font.id);
  getJson(font.metricsUrl).then((m) => {
    const t = m as CaptionFontMetrics | null;
    if (t && typeof t.unitsPerEm === 'number' && Array.isArray(t.advances)) { library.metrics.set(font.id, t); changed(); }
  }).catch(() => { wanted.delete(font.id); });
}
/** The shared font library; re-renders the caller when the list, a font file or a table arrives. */
export function useCaptionFonts(enabled = true): FontBook {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const l = () => bump((n) => n + 1);
    listeners.add(l); void loadList();
    return () => { listeners.delete(l); };
  }, [enabled]);
  return enabled ? library : EMPTY_BOOK;
}
/** CSS font-family list for a font id from the library (graphics use it too). */
export function fontFamilyFor(book: FontBook, fontId: string, weight: number): string | undefined {
  const chain = styleMeasure(book, fontId, weight).chain;
  for (const f of chain) if (book === library) want(f);
  return chain.length ? [...chain.map((f) => `"${cssFamily(f.id)}"`), 'sans-serif'].join(',') : undefined;
}

const SYSTEM = '"Apple SD Gothic Neo","Noto Sans CJK KR",sans-serif';
export function CaptionLayer({ project, lang, timeMs, frame, book }: CaptionLayerProps) {
  const clipId=useId().replace(/[^a-zA-Z0-9_-]/g,'');
  const shown = lang === undefined ? project.captionLang : lang;
  const styled = !!project.captionStyle;
  const shared = useCaptionFonts(styled && !book), fonts = book ?? shared;
  const { font, weight } = styleFont(project);
  const m = styleMeasure(fonts, font, weight);
  // Load the active style's files and tables as soon as the style is known (not when a caption appears).
  useEffect(() => { if (styled && !book) for (const f of m.chain) want(f); }, [styled, book, m.chain.map((f) => f.id).join(' ')]);
  const legacy = useMemo(() => (styled ? [] : sequenceCaptions(project, shown)), [styled, project.clips, project.captions, project.translations, shown]);
  if (!styled) {
    const text = legacy.filter((c) => c.seqStartMs <= timeMs && c.seqEndMs > timeMs).map((c) => c.text).join('\n');
    return text ? <div className="ed-mon-captions" data-caption-lang={shown || undefined}><span>{text}</span></div> : null;
  }
  const size = frame ?? CAPTION_FRAMES[project.aspect];
  const draw = captionDrawAt(project, shown, timeMs, size, m.measure, m.em);
  if (!draw) return null;
  const { layout, words, activeWord } = draw, s = layout.style, word = words[activeWord];
  const strong=draw.sourceTimed && word ? layout.lines[word.line] : undefined;
  const family = m.chain.length ? [...m.chain.map((f) => `"${cssFamily(f.id)}"`), 'sans-serif'].join(',') : SYSTEM;
  return <><svg className="ed-cap-layer" data-word-timing={draw.timing} viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none" aria-hidden="true" data-preset={s.preset} data-caption-lang={shown || undefined} data-metrics={m.exact ? 'font' : 'estimate'}>
    {layout.boxes.map((b, i) => <rect key={`b${i}`} data-part="box" x={b.x} y={b.y} width={b.width} height={b.height} rx={Math.min(b.radius, b.width / 2, b.height / 2)} fill={s.backgroundColor} fillOpacity={s.backgroundOpacity}/>)}
    {word && !strong && <rect data-part="word" data-word={activeWord} x={word.x} y={word.y} width={word.width} height={word.height} rx={word.radius} fill={s.accent}/>}
    {layout.lines.map((l, i) => <text key={`t${i}`} data-part="line" data-role={l.role} x={l.x} y={Number(draw.baselines[i]!.toFixed(2))} fontSize={l.fontPx} fontFamily={family} fontWeight={m.chain.length ? 'normal' : s.weight}
      letterSpacing={s.tracking ? Number((s.tracking * l.fontPx).toFixed(2)) : undefined} fill={s.color} stroke={layout.strokePx ? s.strokeColor : undefined} strokeWidth={layout.strokePx ? layout.strokePx * 2 : undefined}>{l.text}</text>)}
    {strong && word && <><defs><clipPath id={`cap-ink-${clipId}`}><rect x={word.x} y={word.y} width={word.width} height={word.height}/></clipPath></defs>
      <rect data-part="word" data-word={activeWord} x={word.x} y={word.y} width={word.width} height={word.height} rx={word.radius} fill={speechAccent(s.accent)}/>
      <text clipPath={`url(#cap-ink-${clipId})`} x={strong.x} y={Number(draw.baselines[word.line]!.toFixed(2))} fontSize={strong.fontPx} fontFamily={family} fontWeight={m.chain.length?'normal':s.weight} letterSpacing={s.tracking*strong.fontPx} fill={CAPTION_SPEECH_INK}>{strong.text}</text></>}
  </svg>{draw.timing && <span className="ed-cap-timing" data-timing={draw.timing} title="원본 음성 인식 시점과 추정 시점을 구분합니다.">{wordTimingLabels[draw.timing]}</span>}</>;
}
