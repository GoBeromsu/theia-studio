/** Theia recommendations (pure): the score of a recommended shorts segment split into named parts, and the text each
 * thumbnail concept would use. No I/O, no randomness, no Date, no model: the same project and terms always give the
 * same answer, so the web can re-score a nudged range itself and the server can cache by project content.
 *
 * Shorts segment score, 0..100 (RECOMMEND_SHORT_WEIGHTS):
 *   hook       0..30  signals in the captions that START in the first 8 s of the range ("hook line" = the first one):
 *                     question 10, number 6, contrast word 6, speaking to the viewer 4, a first sentence of at most
 *                     12 words 4. A greeting / subscribe / sponsor opening sets the part to 0.
 *   boundary   0..30  10 when the range starts exactly at a sentence start, +5 when that sentence does not open with a
 *                     conjunction or bare pronoun; 15 when the range ends exactly at the end of a sentence that ends in
 *                     terminal punctuation, 7 when it ends at a sentence end without it.
 *   density    0..20  20 x min(1, words per second / 2) x coverage factor; coverage = caption time / range length,
 *                     factor 1 at >= 0.8, falling in a line to 0 at 0.3.
 *   terms      0..20  8 per distinct glossary term spoken inside the range (max 16), +4 when one is in the hook line.
 * Without captions every part is 0: the range is still listed (it came from the silence/loudness candidates) and
 * warned "no captions".
 * Warnings: mid_sentence_start, mid_sentence_end, over_60s, under_15s, overlaps (another listed row), greeting,
 * no_captions. */
import { durationOf, sequenceCaptions, type EditorProject } from './editor.ts';
import { shortSentences } from './editor-shorts.ts';

export interface RecommendTerm { term: string; aliases: readonly string[] }
export interface ShortParts { hook: number; boundary: number; density: number; terms: number }
export const RECOMMEND_SHORT_MAX = { hook: 30, boundary: 30, density: 20, terms: 20 } as const satisfies ShortParts;
export const RECOMMEND_SHORT_WEIGHTS = {
  hookWindowMs: 8000, question: 10, number: 6, contrast: 6, viewer: 4, shortFirst: 4, shortFirstWords: 12,
  startEdge: 10, cleanOpener: 5, endTerminal: 15, endEdge: 7,
  fullWps: 2, coverFull: 0.8, coverZero: 0.3,
  perTerm: 8, termsMax: 16, hookTerm: 4,
  maxMs: 60_000, minMs: 15_000,
} as const;
export type ShortWarning = 'mid_sentence_start' | 'mid_sentence_end' | 'over_60s' | 'under_15s' | 'overlaps' | 'greeting' | 'no_captions';
export interface ShortRecommendation {
  startMs: number; endMs: number; score: number; parts: ShortParts;
  hookLine: string; excerpt: string; termsFound: string[];
  why: { ko: string; en: string }; warnings: ShortWarning[]; overlapsWith: number[];
}

const W = RECOMMEND_SHORT_WEIGHTS;
const QUESTION = /[?？]|(?:까요|을까|일까|습니까|인가요|건가요|나요|ㄹ까)(?=[\s.!"'”’]|$)/u;
const NUMBER = /\d/;
const CONTRAST = /하지만|그런데|근데|오히려|반대로|절대|실수|사실은|\b(?:but|never|mistake|actually|instead)\b/iu;
const VIEWER = /여러분|당신|너희|\b(?:you|your|you're)\b/iu;
const GREETING = /안녕하세요|반갑습니다|구독|좋아요|알림 ?설정|광고|협찬|스폰서|\b(?:hello|hi everyone|hey guys|welcome back|subscribe|sponsor(?:ed)?)\b/iu;
const OPENER = /^(?:그리고|그래서|그런데|근데|하지만|그러니까|그러면|왜냐하면|그것|이것|그게|이게|그건|이건|(?:and|but|so|because|that|it|this|they|he|she)\b)/iu;
const TERMINAL = /[.!?。！？…]["'”’」』)\]]*$/u;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const r1 = (n: number) => Math.round(n * 10) / 10;
const words = (s: string) => s.trim().split(/\s+/u).filter(Boolean);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const cut = (s: string, n: number) => { const g = [...oneLine(s)]; return g.length > n ? `${g.slice(0, n - 1).join('')}…` : g.join(''); };

/** Distinct terms (by `term`) whose term or alias appears in the text, in catalog order. Case-insensitive; latin
 * aliases must stand alone (not inside a longer latin word). */
export function termsIn(text: string, terms: readonly RecommendTerm[]): string[] {
  const low = text.toLowerCase();
  return terms.filter((t) => [t.term, ...t.aliases].some((a) => {
    const n = a.toLowerCase().trim();
    if (!n) return false;
    if (/^[a-z0-9 ._-]+$/.test(n)) return new RegExp(`(?<![a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(low);
    return low.includes(n);
  })).map((t) => t.term);
}

/** Score of one range by the header rules. */
export function scoreShortRange(project: EditorProject, range: { startMs: number; endMs: number }, terms: readonly RecommendTerm[] = []): Omit<ShortRecommendation, 'overlapsWith'> {
  const caps = sequenceCaptions(project);
  const sentences = shortSentences(project);
  const length = Math.max(1, range.endMs - range.startMs);
  const parts: ShortParts = { hook: 0, boundary: 0, density: 0, terms: 0 };
  const warnings: ShortWarning[] = [];
  const inside = caps.filter((c) => c.seqStartMs >= range.startMs && c.seqStartMs < range.endMs);
  const opening = inside.filter((c) => c.seqStartMs < range.startMs + W.hookWindowMs).map((c) => c.text.trim()).join(' ');
  const hookLine = inside[0]?.text.trim() ?? '';
  const firstSentence = sentences.find((s) => s.startMs >= range.startMs && s.startMs < range.endMs);
  const greeting = GREETING.test(opening);
  if (!caps.length) warnings.push('no_captions');
  else {
    if (!greeting) {
      let h = 0;
      if (QUESTION.test(opening)) h += W.question;
      if (NUMBER.test(opening)) h += W.number;
      if (CONTRAST.test(opening)) h += W.contrast;
      if (VIEWER.test(opening)) h += W.viewer;
      if (firstSentence && words(firstSentence.text).length <= W.shortFirstWords) h += W.shortFirst;
      parts.hook = Math.min(RECOMMEND_SHORT_MAX.hook, h);
    } else warnings.push('greeting');
    const startS = sentences.find((s) => s.startMs === range.startMs);
    if (startS) { parts.boundary += W.startEdge; if (!OPENER.test(startS.text.trim())) parts.boundary += W.cleanOpener; }
    else warnings.push('mid_sentence_start');
    const endS = sentences.find((s) => s.endMs === range.endMs);
    if (endS && endS.terminal) parts.boundary += W.endTerminal;
    else if (endS) parts.boundary += W.endEdge;
    if (!endS || !endS.terminal) warnings.push('mid_sentence_end');
    const spoken = caps.filter((c) => c.seqStartMs >= range.startMs && c.seqEndMs <= range.endMs);
    const n = spoken.reduce((k, c) => k + words(c.text).length, 0);
    const covered = spoken.reduce((k, c) => k + (c.seqEndMs - c.seqStartMs), 0);
    const cover = clamp01((covered / length - W.coverZero) / (W.coverFull - W.coverZero));
    parts.density = r1(RECOMMEND_SHORT_MAX.density * Math.min(1, n / (length / 1000) / W.fullWps) * cover);
  }
  const text = inside.map((c) => c.text.trim()).join(' ');
  const termsFound = termsIn(text, terms);
  if (termsFound.length) parts.terms = Math.min(W.termsMax, termsFound.length * W.perTerm) + (termsIn(hookLine, terms).length ? W.hookTerm : 0);
  if (length > W.maxMs) warnings.push('over_60s');
  if (length < W.minMs) warnings.push('under_15s');
  const score = r1(parts.hook + parts.boundary + parts.density + parts.terms);
  return { startMs: range.startMs, endMs: range.endMs, score, parts, hookLine: cut(hookLine, 80), excerpt: cut(text, 160), termsFound, why: whyOf(parts, termsFound, warnings), warnings };
}

/** One sentence naming the strongest parts (share of each part's maximum), in both languages. */
export function whyOf(parts: ShortParts, termsFound: readonly string[], warnings: readonly ShortWarning[]): { ko: string; en: string } {
  if (warnings.includes('no_captions')) return { ko: '자막이 없어 소리 구간으로만 골랐습니다.', en: 'No captions: picked from the sound alone.' };
  const ranked = (Object.keys(parts) as (keyof ShortParts)[]).map((k) => [k, parts[k] / RECOMMEND_SHORT_MAX[k]] as const).filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]);
  const ko: Record<keyof ShortParts, string> = { hook: '강한 첫 문장', boundary: '깔끔한 문장 경계', density: '촘촘한 말', terms: `「${termsFound[0] ?? ''}」 언급` };
  const en: Record<keyof ShortParts, string> = { hook: 'opens with a strong hook', boundary: 'starts and ends on sentence boundaries', density: 'is dense with speech', terms: `mentions "${termsFound[0] ?? ''}"` };
  if (!ranked.length) return { ko: '뚜렷한 장점은 없지만 다른 후보보다 낫습니다.', en: 'No strong signal, but better than the other ranges.' };
  const top = ranked.slice(0, 2).map(([k]) => k);
  return { ko: `${top.map((k) => ko[k]).join(', ')} 덕분에 골랐습니다.`, en: `It ${top.map((k) => en[k]).join(' and ')}.` };
}

/** Rank candidate ranges by the 100-point score (ties: earlier start), keep `count`, and mark overlaps between them. */
export function recommendShorts(project: EditorProject, ranges: readonly { startMs: number; endMs: number }[], terms: readonly RecommendTerm[] = [], count = 5): ShortRecommendation[] {
  const total = durationOf(project);
  const seen = new Set<string>();
  const scored = ranges.filter((r) => r.endMs > r.startMs && r.startMs >= 0 && r.endMs <= total && !seen.has(`${r.startMs}-${r.endMs}`) && seen.add(`${r.startMs}-${r.endMs}`))
    .map((r) => scoreShortRange(project, r, terms))
    .sort((a, b) => b.score - a.score || a.startMs - b.startMs || a.endMs - b.endMs)
    .slice(0, Math.max(1, count));
  return markOverlaps(scored);
}
/** overlapsWith = 0-based indexes of other rows sharing time; 'overlaps' added to their warnings. */
export function markOverlaps<T extends { startMs: number; endMs: number; warnings: ShortWarning[] }>(rows: readonly T[]): (T & { overlapsWith: number[] })[] {
  return rows.map((r, i) => {
    const overlapsWith = rows.flatMap((o, j) => (j !== i && o.startMs < r.endMs && r.startMs < o.endMs ? [j] : []));
    const warnings = r.warnings.filter((w) => w !== 'overlaps');
    return { ...r, warnings: overlapsWith.length ? [...warnings, 'overlaps' as const] : warnings, overlapsWith };
  });
}

/** The sentence edge next to `ms` in direction `dir` (edge = 'start' or 'end' of sentences); null when none. */
export function nudgeEdge(project: EditorProject, ms: number, edge: 'start' | 'end', dir: -1 | 1): number | null {
  const list = [...new Set(shortSentences(project).map((s) => (edge === 'start' ? s.startMs : s.endMs)))].sort((a, b) => a - b);
  return dir < 0 ? [...list].reverse().find((t) => t < ms) ?? null : list.find((t) => t > ms) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Thumbnail concept text
export type ThumbConcept = 'face' | 'question' | 'keyword';
export const THUMB_CONCEPTS: readonly ThumbConcept[] = ['face', 'question', 'keyword'];
export interface ConceptText { text: string; atMs: number | null; spanMs: [number, number] | null; source: 'title' | 'caption' | 'glossary' | 'word' | 'fallback'; note?: 'no_question' | 'no_term' }
const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'in', 'on', 'for', 'is', 'with', '그리고', '그래서', '이', '그', '저', '것', '수', '등', '및']);
/** At most `n` words, first ones that are not stop words. */
export function firstWords(text: string, n: number): string {
  const w = words(oneLine(text).replace(/[|·:–—-]+/g, ' ')).filter((x) => !STOP.has(x.toLowerCase()));
  return w.slice(0, n).join(' ');
}
/** 얼굴 + 3단어: three words of the title. When those three words ARE the whole title (the thumbnail would repeat it,
 * which review_edit warns about) or the title is empty, three words of the first caption that is not a greeting. */
export function faceText(project: EditorProject): ConceptText {
  const t = firstWords(project.title, 3);
  const c = sequenceCaptions(project).find((x) => !GREETING.test(x.text) && firstWords(x.text, 3));
  const whole = !!t && oneLine(t).toLowerCase() === oneLine(project.title).toLowerCase();
  if (t && !(whole && c)) return { text: [...t].slice(0, 40).join(''), atMs: null, spanMs: null, source: 'title' };
  return c ? { text: [...firstWords(c.text, 3).replace(/[.!?…]+$/u, '')].slice(0, 40).join(''), atMs: c.seqStartMs, spanMs: [c.seqStartMs, c.seqEndMs], source: 'caption' } : { text: 'Watch this', atMs: null, spanMs: null, source: 'fallback' };
}
/** 질문형: the strongest question sentence in the captions: fewest words (min 2), earlier on ties, cut to 6 words. */
export function questionText(project: EditorProject): ConceptText {
  const qs = shortSentences(project).filter((s) => QUESTION.test(s.text) && words(s.text).length >= 2 && !GREETING.test(s.text));
  qs.sort((a, b) => Math.min(8, words(a.text).length) - Math.min(8, words(b.text).length) || a.startMs - b.startMs);
  const q = qs[0];
  if (q) {
    let t = words(q.text).slice(0, 6).join(' ').replace(/[.!…]+$/u, '');
    if (!/[?？]$/.test(t)) t = `${t.replace(/[?？]/g, '')}?`;
    return { text: [...t].slice(0, 40).join(''), atMs: q.startMs, spanMs: [q.startMs, q.endMs], source: 'caption' };
  }
  const base = firstWords(project.title, 3) || 'Why';
  return { text: `${[...base].slice(0, 38).join('')}?`, atMs: null, spanMs: null, source: 'fallback', note: 'no_question' };
}
/** 대비 / 키워드: the glossary term spoken most often (earlier first mention on ties); otherwise the most repeated word
 * of 2+ characters that is spoken at least twice. */
export function keywordText(project: EditorProject, terms: readonly RecommendTerm[]): ConceptText {
  const caps = sequenceCaptions(project);
  let best: { term: string; n: number; at: number; end: number } | null = null;
  for (const t of terms) {
    const hits = caps.filter((c) => termsIn(c.text, [t]).length);
    if (hits.length && (!best || hits.length > best.n || (hits.length === best.n && hits[0]!.seqStartMs < best.at))) best = { term: t.term, n: hits.length, at: hits[0]!.seqStartMs, end: hits[0]!.seqEndMs };
  }
  if (best) return { text: best.term, atMs: best.at, spanMs: [best.at, best.end], source: 'glossary' };
  const count = new Map<string, { n: number; at: number; end: number }>();
  for (const c of caps) for (const w of words(c.text.replace(/[^\p{L}\p{N}\s]/gu, ' '))) {
    if ([...w].length < 2 || STOP.has(w.toLowerCase())) continue;
    const k = count.get(w);
    count.set(w, k ? { ...k, n: k.n + 1 } : { n: 1, at: c.seqStartMs, end: c.seqEndMs });
  }
  const top = [...count].filter(([, v]) => v.n >= 2).sort((a, b) => b[1].n - a[1].n || a[1].at - b[1].at)[0];
  if (top) return { text: [...top[0]].slice(0, 40).join(''), atMs: top[1].at, spanMs: [top[1].at, top[1].end], source: 'word', note: 'no_term' };
  return { text: firstWords(project.title, 2) || 'Key idea', atMs: null, spanMs: null, source: 'fallback', note: 'no_term' };
}
export const conceptText = (concept: ThumbConcept, project: EditorProject, terms: readonly RecommendTerm[]): ConceptText =>
  concept === 'face' ? faceText(project) : concept === 'question' ? questionText(project) : keywordText(project, terms);
export const CONCEPT_LABEL: Record<ThumbConcept, { ko: string; en: string }> = {
  face: { ko: '얼굴 클로즈업 + 3단어', en: 'Face close-up + 3 words' },
  question: { ko: '질문형', en: 'Question hook' },
  keyword: { ko: '대비 · 키워드 카드', en: 'Keyword card' },
};

/** WCAG contrast ratio of white text on a background of mean 8-bit luma `luma` (sRGB, approximated as grey). */
export function whiteContrast(luma: number): number {
  const c = Math.max(0, Math.min(255, luma)) / 255;
  const lin = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return Math.round((1.05 / (lin + 0.05)) * 10) / 10;
}
