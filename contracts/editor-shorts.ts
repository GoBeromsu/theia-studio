/** Cutroom shorts v1: deterministic short-form candidates and the 9:16 cut-down. Pure: no I/O, no
 * randomness, no Date, no model. The same project and evidence always give the same list.
 *
 * shortCandidates
 *  1. Sentences. Captions in sequence order are grouped into sentences; a sentence ends at a caption
 *     whose text ends in terminal punctuation (. ! ? 。 ！ ？ …, closing quotes allowed after it) or
 *     that is followed by a gap of at least 600 ms (SENTENCE_GAP_MS).
 *  2. Candidates. From every sentence start the range grows sentence by sentence until it is at
 *     least `targetMs` long; if that would pass `maxMs` it stops one sentence earlier. A range
 *     shorter than `minMs` is not a candidate. Edges are always sentence edges.
 *     Without usable captions the windows are bounded by silence instead: they start at 0 or where
 *     a silence (>= 350 ms) ends and stop where a later silence begins, by the same target/max rule;
 *     with no silence evidence either, fixed `targetMs` windows are used.
 *     A sequence shorter than `minMs` gives the whole sequence as the one candidate when it lasts at
 *     least 5 s (WHOLE_MIN_MS), otherwise nothing.
 *  3. Score = the sum of the parts below, never below 0, rounded to 0.1 (SHORT_SCORE_MAX = 60):
 *       hook      0..20  5 for each signal in the captions that start in the first 8 s:
 *                        a question, a number, a contrast word, speaking to the viewer
 *       energy    0..15  (L - M + 3) / 6 x 15, clamped: L = overlap-weighted integrated LUFS of the
 *                        clips under the range, M = median over the measured clips. 0 without loudness
 *       pace      0..10  10 x min(1, words per second / 2) x pause factor; the factor is 1 up to 20 %
 *                        pause time and falls in a line to 0 at 50 %. Pause time is the silence
 *                        evidence inside the range, or the time without captions when there is none.
 *                        Without captions the word part counts as 1
 *       payoff    0..10  5 when the last sentence ends in terminal punctuation, 5 when at least
 *                        300 ms of quiet follows the end (silence evidence within 600 ms after it, a
 *                        caption gap, or the end of the sequence)
 *       cuts      0..5   1 per edit point (clip boundary) inside the range; the evidence carries no
 *                        scene metrics, so the sequence's own cuts stand in for scene changes
 *       greeting  -20    the opening 8 s contain a greeting, a subscribe/like request or a sponsor line
 *       opener    -15    the first sentence starts with a conjunction or a bare pronoun
 *  4. Rank and dedupe. Sorted by score (higher first), ties by earlier start, then earlier end. A
 *     candidate is kept unless it overlaps an already kept one by more than 1/3 of the shorter of
 *     the two. The first `count` kept are returned in rank order.
 * The 15-60 s limits and the 1/3 overlap rule are the constants common to open-source clip finders;
 * only the ideas are used, no code.
 *
 * makeShort keeps only the sequence range [startMs, endMs) using the range cut (so clips, captions,
 * graphics, markers, clip audio and framing follow the usual rules), sets the aspect to 9:16, trims
 * music to the range and moves it with the new start, and titles the result "<title> · 쇼츠". */
import {
  durationOf, sequenceCaptions, sequenceMusic, sequenceOverlays, validateEditorProjectShape, withMusic, withOverlays,
  type EditorMusicClip, type EditorOverlay, type EditorProject,
} from './editor.ts';
import { clampFades } from './editor-audio.ts';
import { FRAMING_MAX_ZOOM, FRAMING_MIN_ZOOM, withFraming } from './editor-framing.ts';
import { cutRange } from './editor-range.ts';

export interface ShortEvidence {
  /** Silent ranges per clip in SEQUENCE ms (apps/server analysis.ts ClipSilence). */
  silence?: readonly { clipId: string; ranges: readonly { startMs: number; endMs: number }[] }[];
  /** Integrated loudness per clip; null = silent or unmeasured (ClipLoudness). */
  loudness?: readonly { clipId: string; integratedLufs: number | null }[];
}
export interface ShortOptions {
  /** How many candidates to return, 1..20. Default 3. */
  count?: number;
  /** Shortest and longest candidate. Defaults 15000 and 60000. */
  minMs?: number;
  maxMs?: number;
  /** Length a candidate grows to. Default 35000. */
  targetMs?: number;
}
export interface ShortCandidate {
  /** Sequence ms, half-open [startMs, endMs). */
  startMs: number;
  endMs: number;
  /** 0..SHORT_SCORE_MAX in steps of 0.1. */
  score: number;
  /** Short Korean phrases saying what earned or cost points. */
  reasons: string[];
}
export const SHORT_DEFAULTS = { count: 3, minMs: 15_000, maxMs: 60_000, targetMs: 35_000 } as const;
export const SHORT_MAX_COUNT = 20;
export const SHORT_SCORE_MAX = 60;
export const SENTENCE_GAP_MS = 600;
export const WHOLE_MIN_MS = 5000;
/** Every number the score uses. */
export const SHORT_WEIGHTS = {
  hookWindowMs: 8000, hookSignal: 5,
  energyMax: 15, energySpanLu: 3,
  paceMax: 10, paceFullWps: 2, pauseFree: 0.2, pauseZero: 0.5,
  payoffTerminal: 5, payoffQuiet: 5, quietMs: 300, quietWindowMs: 600,
  cutPoint: 1, cutMax: 5,
  greetingPenalty: 20, openerPenalty: 15,
  minSilenceMs: 350, overlapShare: 1 / 3,
} as const;

const W = SHORT_WEIGHTS;
const TERMINAL = /[.!?。！？…]["'”’」』)\]]*$/u;
const QUESTION = /[?？]|(?:까요|을까|일까|습니까|인가요|건가요)(?=[\s.!"'”’]|$)/u;
const NUMBER = /\d/;
const CONTRAST = /하지만|그런데|근데|오히려|반대로|절대|실수|사실은|\b(?:but|never|mistake|actually|instead)\b/iu;
const VIEWER = /여러분|당신|너희|\b(?:you|your|you're)\b/iu;
const GREETING = /안녕하세요|반갑습니다|구독|좋아요|알림 ?설정|광고|협찬|스폰서|\b(?:hello|hi everyone|hey guys|welcome back|subscribe|sponsor(?:ed)?)\b/iu;
const OPENER = /^(?:그리고|그래서|그런데|근데|하지만|그러니까|그러면|왜냐하면|그것|이것|그게|이게|그건|이건|(?:and|but|so|because|that|it|this|they|he|she)\b)/iu;

type Span = { startMs: number; endMs: number };
type Sentence = Span & { text: string; terminal: boolean };
const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const int = (v: unknown, fallback: number, lo: number, hi: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;
const overlap = (a: Span, b: Span) => Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

/** Sorted, merged, clamped to [0, total]; malformed entries are ignored. */
function mergeSpans(list: readonly Span[], total: number): Span[] {
  const clean = list
    .filter((r) => r && Number.isFinite(r.startMs) && Number.isFinite(r.endMs))
    .map((r) => ({ startMs: Math.max(0, Math.round(r.startMs)), endMs: Math.min(total, Math.round(r.endMs)) }))
    .filter((r) => r.endMs > r.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out: Span[] = [];
  for (const r of clean) {
    const last = out[out.length - 1];
    if (last && r.startMs <= last.endMs) last.endMs = Math.max(last.endMs, r.endMs);
    else out.push({ ...r });
  }
  return out;
}
const covered = (spans: readonly Span[], range: Span) => spans.reduce((t, s) => t + overlap(s, range), 0);

/** Captions grouped into sentences, in sequence time (rule 1 in the file header). */
export function shortSentences(project: Pick<EditorProject, 'clips' | 'captions'>): Sentence[] {
  const out: Sentence[] = [];
  let open: Sentence | null = null;
  const caps = sequenceCaptions(project);
  caps.forEach((c, i) => {
    const text = c.text.trim();
    open = open ? { ...open, endMs: Math.max(open.endMs, c.seqEndMs), text: `${open.text} ${text}` } : { startMs: c.seqStartMs, endMs: c.seqEndMs, text, terminal: false };
    const next = caps[i + 1];
    const terminal = TERMINAL.test(text);
    if (terminal || !next || next.seqStartMs - open.endMs >= SENTENCE_GAP_MS) {
      out.push({ ...open, terminal });
      open = null;
    }
  });
  return out;
}

/** End index for a window starting at `start`: the first edge that reaches the target, or the last one within max. */
function grow(start: number, ends: readonly number[], target: number, min: number, max: number): number | null {
  let best: number | null = null;
  for (const end of ends) {
    const length = end - start;
    if (length <= 0) continue;
    if (length > max) break;
    best = end;
    if (length >= target) break;
  }
  return best !== null && best - start >= min ? best : null;
}

type Kind = 'speech' | 'silence' | 'fixed' | 'whole';
/** Everything the score needs, computed once per project and evidence. */
function prepare(project: EditorProject, evidence: ShortEvidence | null | undefined) {
  const total = durationOf(project);
  const silenceGiven = Array.isArray(evidence?.silence);
  const silence = mergeSpans(silenceGiven ? evidence.silence!.flatMap((s) => (s && Array.isArray(s.ranges) ? s.ranges : [])) : [], total);
  const captions = sequenceCaptions(project);
  const captionSpans = mergeSpans(captions.map((c) => ({ startMs: c.seqStartMs, endMs: c.seqEndMs })), total);
  const sentences = shortSentences(project);

  // Clip positions, loudness per clip, and the median of the measured clips.
  const lufs = new Map<string, number>();
  for (const l of Array.isArray(evidence?.loudness) ? evidence.loudness : [])
    if (l && typeof l.clipId === 'string' && typeof l.integratedLufs === 'number' && Number.isFinite(l.integratedLufs)) lufs.set(l.clipId, l.integratedLufs);
  let at = 0;
  const clips = project.clips.map((c) => {
    const span = { id: c.id, startMs: at, endMs: at + c.outMs - c.inMs };
    at = span.endMs;
    return span;
  });
  const measured = clips.flatMap((c) => (lufs.has(c.id) ? [lufs.get(c.id)!] : [])).sort((a, b) => a - b);
  const median = measured.length ? (measured.length % 2 ? measured[(measured.length - 1) / 2]! : (measured[measured.length / 2 - 1]! + measured[measured.length / 2]!) / 2) : null;

  const score = (range: Span, kind: Kind): ShortCandidate => {
    const length = range.endMs - range.startMs;
    const reasons: string[] = kind === 'silence' ? ['무음 사이 구간'] : kind === 'fixed' ? ['일정 길이 구간'] : kind === 'whole' ? ['전체 길이'] : [];
    let points = 0;
    const inside = sentences.filter((s) => s.startMs >= range.startMs && s.endMs <= range.endMs);
    const opening = captions.filter((c) => c.seqStartMs >= range.startMs && c.seqStartMs < Math.min(range.endMs, range.startMs + W.hookWindowMs)).map((c) => c.text.trim()).join(' ');
    // hook
    for (const [pattern, reason] of [[QUESTION, '질문으로 시작'], [NUMBER, '숫자 등장'], [CONTRAST, '대비 표현'], [VIEWER, '시청자에게 말함']] as const)
      if (pattern.test(opening)) {
        points += W.hookSignal;
        reasons.push(reason);
      }
    // energy
    if (median !== null) {
      let weight = 0, sum = 0;
      for (const c of clips) {
        const o = overlap(c, range);
        if (o > 0 && lufs.has(c.id)) {
          weight += o;
          sum += o * lufs.get(c.id)!;
        }
      }
      if (weight > 0) {
        const energy = W.energyMax * clamp01((sum / weight - median + W.energySpanLu) / (2 * W.energySpanLu));
        points += energy;
        if (energy >= W.energyMax * (2 / 3)) reasons.push('소리가 큼');
      }
    }
    // pace
    const speech = captions.filter((c) => c.seqStartMs >= range.startMs && c.seqEndMs <= range.endMs);
    const words = speech.reduce((n, c) => n + c.text.trim().split(/\s+/u).filter(Boolean).length, 0);
    const pauseMs = silenceGiven ? covered(silence, range) : captions.length ? length - covered(captionSpans, range) : 0;
    const pauseShare = length > 0 ? pauseMs / length : 0;
    const pauseFactor = clamp01(1 - (pauseShare - W.pauseFree) / (W.pauseZero - W.pauseFree));
    const pace = W.paceMax * (captions.length ? Math.min(1, words / (length / 1000) / W.paceFullWps) : 1) * pauseFactor;
    points += pace;
    if (captions.length && pace >= W.paceMax * 0.8) reasons.push('말이 촘촘함');
    // payoff
    const last = inside[inside.length - 1];
    if (last?.terminal) {
      points += W.payoffTerminal;
      reasons.push('문장으로 맺음');
    }
    const nextCaption = captions.find((c) => c.seqStartMs >= range.endMs);
    const quiet = range.endMs >= total ||
      covered(silence, { startMs: range.endMs, endMs: range.endMs + W.quietWindowMs }) >= W.quietMs ||
      (captions.length > 0 && !captions.some((c) => c.seqStartMs < range.endMs && c.seqEndMs > range.endMs) && (!nextCaption || nextCaption.seqStartMs - range.endMs >= W.quietMs));
    if (quiet) {
      points += W.payoffQuiet;
      reasons.push('끝에 쉼');
    }
    // cuts
    const cuts = clips.filter((c) => c.startMs > range.startMs && c.startMs < range.endMs).length;
    if (cuts) {
      points += Math.min(W.cutMax, cuts * W.cutPoint);
      if (cuts >= W.cutMax) reasons.push('컷이 많음');
    }
    // penalties
    if (GREETING.test(opening)) {
      points -= W.greetingPenalty;
      reasons.push('인사·광고로 시작');
    }
    if (inside[0] && OPENER.test(inside[0].text)) {
      points -= W.openerPenalty;
      reasons.push('접속사로 시작');
    }
    return { startMs: range.startMs, endMs: range.endMs, score: Math.max(0, round1(points)), reasons };
  };
  return { total, sentences, silence, score };
}

/** Score of one sequence range by rule 3 in the file header, e.g. to re-score a candidate whose
 * edges were moved. Returns null when the project or the range is invalid. */
export function shortScore(project: EditorProject, range: { startMs: number; endMs: number }, evidence: ShortEvidence = {}): ShortCandidate | null {
  if (!validateEditorProjectShape(project) || !range || !Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs)) return null;
  const { total, score } = prepare(project, evidence);
  return range.startMs < 0 || range.endMs > total || range.startMs >= range.endMs ? null : score({ startMs: range.startMs, endMs: range.endMs }, 'speech');
}

/** Ranked candidates by rules 1-4 in the file header; [] for an invalid project. */
export function shortCandidates(project: EditorProject, evidence: ShortEvidence = {}, opts: ShortOptions = {}): ShortCandidate[] {
  if (!validateEditorProjectShape(project)) return [];
  const { total, sentences, silence, score } = prepare(project, evidence);
  const count = int(opts?.count, SHORT_DEFAULTS.count, 1, SHORT_MAX_COUNT);
  const minMs = int(opts?.minMs, SHORT_DEFAULTS.minMs, 1000, 86_400_000);
  const maxMs = int(opts?.maxMs, Math.max(minMs, SHORT_DEFAULTS.maxMs), minMs, 86_400_000);
  const targetMs = int(opts?.targetMs, Math.min(maxMs, Math.max(minMs, SHORT_DEFAULTS.targetMs)), minMs, maxMs);

  if (total < minMs) return total >= WHOLE_MIN_MS ? [score({ startMs: 0, endMs: total }, 'whole')] : [];

  const found: ShortCandidate[] = [];
  const ends = sentences.map((s) => s.endMs);
  sentences.forEach((s, i) => {
    const end = grow(s.startMs, ends.slice(i), targetMs, minMs, maxMs);
    if (end !== null) found.push(score({ startMs: s.startMs, endMs: end }, 'speech'));
  });
  if (!found.length) {
    const gaps = silence.filter((r) => r.endMs - r.startMs >= W.minSilenceMs);
    const starts = gaps.length
      ? [...new Set([0, ...gaps.map((r) => r.endMs).filter((t) => t < total)])]
      : Array.from({ length: Math.floor(total / targetMs) + 1 }, (_, k) => k * targetMs);
    const stops = [...new Set([...gaps.map((r) => r.startMs).filter((t) => t > 0), total])].sort((a, b) => a - b);
    for (const start of starts) {
      const end = grow(start, stops.filter((t) => t > start), targetMs, minMs, maxMs) ?? (total - start >= minMs ? Math.min(total, start + targetMs) : null);
      if (end !== null) found.push(score({ startMs: start, endMs: end }, gaps.length ? 'silence' : 'fixed'));
    }
  }

  found.sort((a, b) => b.score - a.score || a.startMs - b.startMs || a.endMs - b.endMs);
  const kept: ShortCandidate[] = [];
  for (const c of found) {
    if (kept.length >= count) break;
    if (kept.every((k) => overlap(c, k) <= W.overlapShare * Math.min(c.endMs - c.startMs, k.endMs - k.startMs))) kept.push(c);
  }
  return kept;
}

const SHORT_SUFFIX = ' · 쇼츠';
/** The 9:16 cut-down of sequence range [startMs, endMs). Returns `project` itself when the project
 * or the range is invalid (not integers, empty, or outside the sequence). `opts.zoom` (1..2.5) sets
 * a centred punch-in on every clip; without it clip framing is left as it is. */
export function makeShort(project: EditorProject, range: { startMs: number; endMs: number }, opts: { title?: string; zoom?: number } = {}): EditorProject {
  if (!validateEditorProjectShape(project) || !range || !Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs)) return project;
  const total = durationOf(project);
  const { startMs, endMs } = range;
  if (startMs < 0 || endMs > total || startMs >= endMs) return project;
  let p = project;
  if (endMs < total) {
    const cut = cutRange(p, endMs, total);
    if (cut === p) return project;
    p = cut;
  }
  if (startMs > 0) {
    const cut = cutRange(p, 0, startMs);
    if (cut === p) return project;
    p = cut;
  }
  // Music was laid out against the full sequence: keep what sounds inside the range, moved to the new zero.
  const music: EditorMusicClip[] = sequenceMusic(project).flatMap((m) => {
    const a = Math.max(m.seqStartMs, startMs), b = Math.min(m.seqEndMs, endMs);
    if (a >= b) return [];
    const { seqStartMs: _s, seqEndMs: _e, fadeInMs, fadeOutMs, ...rest } = m;
    const inMs = m.inMs + a - m.seqStartMs;
    return [{ ...rest, startMs: a - startMs, inMs, outMs: inMs + b - a, ...clampFades(fadeInMs, fadeOutMs, b - a) }];
  });
  p = project.music ? withMusic(p, music) : p;
  // Overlays follow the music rule: keep what shows inside the range, moved to the new zero. Grade,
  // look, fx, video fades, caption style, translations, master and style ride along untouched.
  if (project.overlays) {
    const overlays: EditorOverlay[] = sequenceOverlays(project).flatMap((o) => {
      const a = Math.max(o.seqStartMs, startMs), b = Math.min(o.seqEndMs, endMs);
      if (a >= b) return [];
      const { seqStartMs: _s, seqEndMs: _e, fadeInMs, fadeOutMs, ...rest } = o;
      const inMs = o.inMs + a - o.seqStartMs;
      return [{ ...rest, startMs: a - startMs, inMs, outMs: inMs + b - a, ...clampFades(fadeInMs, fadeOutMs, b - a) }];
    });
    p = withOverlays(p, overlays);
  }
  const zoom = typeof opts?.zoom === 'number' && Number.isFinite(opts.zoom) ? Math.min(FRAMING_MAX_ZOOM, Math.max(FRAMING_MIN_ZOOM, opts.zoom)) : null;
  const base = (typeof opts?.title === 'string' && opts.title.trim() ? opts.title : project.title).replace(/\s+/gu, ' ').trim();
  let head = '';
  for (const ch of base) {
    if (head.length + ch.length > 160 - SHORT_SUFFIX.length) break;
    head += ch;
  }
  const title = `${head}${SHORT_SUFFIX}`;
  const next: EditorProject = {
    ...p, title, aspect: '9:16',
    clips: zoom === null ? p.clips : p.clips.map((c) => withFraming(c, { zoom, x: 0.5, y: 0.5 })),
  };
  return validateEditorProjectShape(next) ? next : project;
}
