/** Glossary / explainer cards: plan a short icon + definition card for each unfamiliar term, once, where it is first said.
 * Pure and deterministic (no model, no network, no IO): the planner reads captions (what is said) and the graphics already on the
 * timeline, and returns `add_graphic` commands for the existing apply_commands path. Everything it draws comes from
 * contracts/editor-motion.ts (termLayout), so the monitor preview and the FFmpeg export show the same card.
 *
 * Rules, in order, for each term (first mention only, never every occurrence):
 *  1. The mention is the first caption (in sequence time) that contains the term or an alias.
 *  2. The card starts at the spoken moment (estimated from the position in the caption) or up to `slipMs` later, whichever is the first
 *     visually free window: inside ONE clip, not in the intro, `gapMs` away from every graphic already there (the originals are never
 *     moved or removed) and from other planned cards. Silence is NOT required: dense monologue is the normal case; `pausesMs` only
 *     breaks ties toward a pause when the caller knows one.
 *  3. The position is the first place of the aspect's rotation whose card rectangle clears the speaker (subject box), the caption lane
 *     and the frame; sides alternate. No clear place = the term is skipped with a reason, not forced on top of the face.
 * A term that cannot be placed is reported in `skipped`; graphics that already explain a term are listed in `retained`. */
import { sequenceCaptions, type EditorProject } from '../../../../contracts/editor.ts';
import {
  CAPTION_BANDS, EXPLAINER_ICON_IDS, MAX_GRAPHICS, MAX_TERM_DEF, MAX_TERM_KO, OUTPUT_SIZE, cardOverlaps, defaultSubject, frameAt, sequenceGraphics, termLayout, validCardLine,
  type ExplainerIcon, type ExplainerPlace, type EditorGraphicStyle,
} from '../../../../contracts/editor-motion.ts';

export interface ExplainerTerm { id: string; term: string; aliases: string[]; def: string; ko?: string; icon: ExplainerIcon; defaultOn: boolean }
export type ExplainerTermInput = Partial<Omit<ExplainerTerm, 'defaultOn'>> & { term: string; def: string };
/** Built-in glossary: short, general definitions (not claims about this video). */
export const EXPLAINER_CATALOG: readonly ExplainerTerm[] = [
  { id: 'agent-skill', term: 'Agent Skill', aliases: ['agent skill', 'agent skills', 'agentskill', '에이전트 스킬', '에이전트스킬'], def: 'A reusable instruction pack an AI agent loads to do one job well.', ko: '에이전트가 불러 쓰는 작업 지침 묶음', icon: 'skill', defaultOn: true },
  { id: 'obsidian', term: 'Obsidian', aliases: ['obsidian', '옵시디언', '옵시디안'], def: 'A note app that keeps plain Markdown files on your own computer.', ko: '내 컴퓨터에 마크다운으로 쌓는 노트 앱', icon: 'note', defaultOn: true },
  { id: 'embedding', term: 'Embedding', aliases: ['embedding', 'embeddings', '임베딩'], def: 'Text turned into numbers so similar meanings sit close together.', ko: '뜻이 비슷한 글을 가깝게 두는 숫자 표현', icon: 'vector', defaultOn: true },
  { id: 'qmd', term: 'QMD', aliases: ['qmd', '큐엠디'], def: 'A local search tool for Markdown notes that mixes keyword and meaning search.', ko: '노트를 키워드와 의미로 함께 찾는 로컬 검색', icon: 'search', defaultOn: true },
  { id: 'rag', term: 'RAG', aliases: ['rag', '라그'], def: 'Retrieval-augmented generation: look things up first, then let the model answer.', ko: '먼저 검색하고 그 자료로 답하게 하는 방식', icon: 'database', defaultOn: true },
  { id: 'mcp', term: 'MCP', aliases: ['mcp', 'model context protocol', '엠씨피'], def: 'Model Context Protocol: a standard way to plug tools into an AI app.', ko: 'AI 앱에 도구를 꽂는 표준 규격', icon: 'chip', defaultOn: true },
  { id: 'llm', term: 'LLM', aliases: ['llm', 'large language model', '엘엘엠'], def: 'Large language model: an AI trained on huge amounts of text to write text.', ko: '많은 글로 학습해 글을 쓰는 AI 모델', icon: 'chip', defaultOn: false },
  { id: 'agent', term: 'Agent', aliases: ['ai agent', 'ai agents'], def: 'An AI that plans steps and uses tools to finish a task for you.', ko: '도구를 써서 일을 대신 끝내는 AI', icon: 'agent', defaultOn: false },
];

export interface ExplainerOptions {
  /** Extra or replacing terms. A term with the id of a catalogue entry replaces it; others are added. */
  terms?: ExplainerTermInput[];
  /** Restrict to these term ids/names (case-insensitive). Default: every `defaultOn` catalogue term plus `terms`. */
  only?: string[];
  /** Cards to add at most (default 6). */
  max?: number;
  /** Speaker box (fractions of the frame) cards must clear. Default: a typical selfie for the aspect. */
  subject?: { x: number; y: number; w: number; h: number };
  /** Sequence ms before which nothing is added (default 6000: the intro and its cards). */
  introMs?: number;
  /** Minimum clear time to any other graphic (default 700); between two cards 1500 or this, whichever is larger. */
  gapMs?: number;
  /** How long after the spoken moment a card may start when the moment itself is busy (default 6000). */
  slipMs?: number;
  /** Known pauses (sequence ms). Optional tie-breaker only. */
  pausesMs?: { startMs: number; endMs: number }[];
  /** Look of the cards (default clean). */
  style?: EditorGraphicStyle;
  /** Font id for the cards; default = the font most existing graphics use. */
  font?: string;
}
export interface AddTermCommand { op: 'add_graphic'; kind: 'term'; start_ms: number; end_ms: number; text: string; def: string; ko?: string; icon: ExplainerIcon; place: ExplainerPlace; style?: string; font?: string; display?: 'card' | 'full' }
export interface ExplainerMention { termId: string; term: string; captionId: string; seqMs: number; startMs: number; endMs: number; place: ExplainerPlace; slippedMs: number }
export interface ExplainerSkip { termId: string; term: string; reason: 'not_mentioned' | 'intro' | 'no_free_window' | 'no_clear_space' | 'graphic_limit' | 'max_cards' | 'invalid_term' | 'not_selected'; detail: string; seqMs?: number }
export interface ExplainerRetained { graphicId: string; kind: string; text: string; startMs: number; endMs: number; relatesTo?: string }
export interface ExplainerPlan { commands: AddTermCommand[]; mentions: ExplainerMention[]; skipped: ExplainerSkip[]; retained: ExplainerRetained[]; retainedCount: number }

const MIN_MS = 2400, MAX_MS = 5200;
const norm = (s: string) => s.normalize('NFKC').toLowerCase();
const compact = (s: string) => norm(s).replace(/[^\p{L}\p{N}]/gu, '');
const ascii = (s: string) => /^[\x20-\x7e]+$/.test(s);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Fraction (0..1) into `text` where the term is said, or null. ASCII aliases match whole words (plural -s/-es allowed); Korean aliases ignore spacing. */
export function findMention(text: string, aliases: readonly string[]): number | null {
  const t = norm(text), c = compact(text);
  let best: number | null = null;
  for (const raw of aliases) {
    const a = norm(raw).trim(); if (!a) continue;
    let at: number | null = null;
    if (ascii(a)) {
      const m = new RegExp(`(^|[^a-z0-9])${esc(a).replace(/\s+/g, '\\s+')}(?:s|es)?(?![a-z0-9])`, 'i').exec(t);
      if (m) at = (m.index + m[1]!.length) / Math.max(1, t.length);
    } else {
      const i = c.indexOf(compact(a));
      if (i >= 0) at = i / Math.max(1, c.length);
    }
    if (at !== null && (best === null || at < best)) best = at;
  }
  return best;
}
const tidy = (t: ExplainerTermInput): ExplainerTerm | null => {
  const id = (t.id ?? t.term).toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-').replace(/^-|-$/g, '') || 'term';
  if (!validCardLine(t.term, 24) || !validCardLine(t.def, MAX_TERM_DEF) || (t.ko !== undefined && !validCardLine(t.ko, MAX_TERM_KO))) return null;
  const icon = (EXPLAINER_ICON_IDS as readonly string[]).includes(t.icon ?? '') ? (t.icon as ExplainerIcon) : 'info';
  return { id, term: t.term, aliases: [...new Set([t.term, ...(t.aliases ?? [])].filter((a) => typeof a === 'string' && a.trim()))], def: t.def, ...(t.ko ? { ko: t.ko } : {}), icon, defaultOn: true };
};
const durationFor = (t: ExplainerTerm) => Math.min(MAX_MS, Math.max(3000, 3000 + (t.def.length + (t.ko?.length ?? 0)) * 12));

export function planExplainers(project: EditorProject, options: ExplainerOptions = {}): ExplainerPlan {
  const skipped: ExplainerSkip[] = [], mentions: ExplainerMention[] = [], commands: AddTermCommand[] = [];
  const max = Math.max(0, Math.min(MAX_GRAPHICS, options.max ?? 6)), introMs = options.introMs ?? 6000, gapMs = options.gapMs ?? 700, slipMs = options.slipMs ?? 6000;
  const [W, H] = OUTPUT_SIZE[project.aspect], subject = options.subject ?? defaultSubject(project.aspect);
  const style = options.style && options.style !== 'clean' ? options.style : undefined;

  // Terms: catalogue (defaults on), overridden/extended by `terms`, optionally narrowed by `only`.
  const table = new Map(EXPLAINER_CATALOG.filter((t) => t.defaultOn || options.only?.some((o) => [t.id, t.term.toLowerCase()].includes(o.toLowerCase()))).map((t) => [t.id, t] as const));
  for (const input of options.terms ?? []) {
    const t = tidy(input);
    if (!t) { skipped.push({ termId: String(input.id ?? input.term).slice(0, 40), term: String(input.term).slice(0, 40), reason: 'invalid_term', detail: `term ≤ 24, def ≤ ${MAX_TERM_DEF}, ko ≤ ${MAX_TERM_KO} characters, one plain line each` }); continue; }
    table.set(t.id, t);
  }
  const only = options.only?.map((o) => o.toLowerCase());
  const terms = [...table.values()].filter((t) => !only || only.includes(t.id) || only.includes(t.term.toLowerCase()));

  // Timeline facts.
  const spans: { id: string; from: number; to: number }[] = [];
  let at = 0;
  for (const c of project.clips) { spans.push({ id: c.id, from: at, to: at + c.outMs - c.inMs }); at += c.outMs - c.inMs; }
  const graphics = sequenceGraphics(project), existing = project.graphics?.length ?? 0;
  const busy: { from: number; to: number }[] = graphics.map((g) => ({ from: g.seqStartMs - gapMs, to: g.seqEndMs + gapMs }));
  const font = options.font ?? (() => {
    const n = new Map<string, number>(); for (const g of project.graphics ?? []) if (g.font) n.set(g.font, (n.get(g.font) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  })();
  const captionBand = CAPTION_BANDS[project.captionStyle?.position ?? 'bottom'];
  const captions = sequenceCaptions(project);
  const rotation: ExplainerPlace[] = project.aspect === '16:9' ? ['left', 'right', 'upper-left', 'upper-right'] : project.aspect === '9:16' ? ['top', 'lower'] : ['top', 'lower', 'left', 'right'];
  const free = (from: number, to: number) => !busy.some((b) => from < b.to && to > b.from);
  let capacity = Math.max(0, MAX_GRAPHICS - existing), lastSide: ExplainerPlace | null = null;

  const found = terms.map((t) => {
    for (const c of captions) {
      const frac = findMention(c.text, t.aliases);
      if (frac !== null) return { t, c, seqMs: Math.round(c.seqStartMs + frac * (c.seqEndMs - c.seqStartMs)) };
    }
    return { t, c: null, seqMs: -1 };
  });
  for (const f of found.filter((x) => !x.c)) skipped.push({ termId: f.t.id, term: f.t.term, reason: 'not_mentioned', detail: 'no caption says it; captions are the only evidence used' });
  const hits = found.filter((x): x is { t: ExplainerTerm; c: NonNullable<(typeof x)['c']>; seqMs: number } => !!x.c).sort((a, b) => a.seqMs - b.seqMs);

  for (const { t, c, seqMs } of hits) {
    const skip = (reason: ExplainerSkip['reason'], detail: string) => skipped.push({ termId: t.id, term: t.term, reason, detail, seqMs });
    if (mentions.length >= max) { skip('max_cards', `max ${max} cards reached; later first mentions are left out`); continue; }
    if (capacity <= 0) { skip('graphic_limit', `a project holds at most ${MAX_GRAPHICS} graphics and ${existing} are there; delete one or raise the limit`); continue; }
    const span = spans.find((s) => seqMs >= s.from && seqMs < s.to);
    if (!span) { skip('no_free_window', 'the moment lies outside every clip'); continue; }
    if (seqMs + slipMs <= introMs) { skip('intro', `first mention is inside the intro (< ${introMs} ms) and no later free window is within ${slipMs} ms`); continue; }
    const want = durationFor(t), pauses = options.pausesMs ?? [];
    const candidates: { start: number; end: number }[] = [];
    for (let start = Math.max(seqMs - 200, introMs, span.from + 100); start <= seqMs + slipMs; start += 100) {
      for (let len = want; len >= MIN_MS; len -= 400) {
        const end = start + len;
        if (end > span.to - 100) continue;
        if (free(start, end)) { candidates.push({ start, end }); break; }
      }
    }
    if (!candidates.length) { skip('no_free_window', `no ${MIN_MS} ms window inside the clip, ${gapMs} ms clear of other graphics, within ${slipMs} ms of the mention`); continue; }
    const inPause = (s: number) => pauses.some((p) => s >= p.startMs && s < p.endMs);
    const slot = (pauses.length ? candidates.find((x) => inPause(x.start) && x.start - candidates[0]!.start <= 2000) : undefined) ?? candidates[0]!;

    // Position: rotation starting after the last side used, first rectangle that clears subject, caption lane and frame.
    const left = (p: ExplainerPlace) => p.endsWith('left'), flip = lastSide !== null && rotation.some(left) && left(lastSide);
    const order = [...rotation].sort((a, b) => (rotation.indexOf(a) < 2 ? 0 : 2) + (left(a) === flip ? 1 : 0) - ((rotation.indexOf(b) < 2 ? 0 : 2) + (left(b) === flip ? 1 : 0)) || rotation.indexOf(a) - rotation.indexOf(b));
    const place = order.find((p) => {
      const r = termLayout({ kind: 'term', text: t.term, def: t.def, ...(t.ko ? { ko: t.ko } : {}), icon: t.icon, place: p, ...(style ? { style } : {}) }, project.aspect).card!.rect;
      const inFrame = r.x >= 0 && r.y >= 0 && r.x + r.w <= W && r.y + r.h <= H;
      const laneHit = r.y < captionBand[1] * H && r.y + r.h > captionBand[0] * H;
      return inFrame && !laneHit && !cardOverlaps(r, W, H, subject);
    });
    if (!place) { skip('no_clear_space', 'every card position would cover the speaker or the caption lane; pass a smaller `subject` box if the speaker is off-centre'); continue; }
    lastSide = place;
    const startMs = frameToMs(slot.start), endMs = frameToMs(slot.end);
    commands.push({ op: 'add_graphic', kind: 'term', start_ms: startMs, end_ms: endMs, text: t.term, def: t.def, ...(t.ko ? { ko: t.ko } : {}), icon: t.icon, place, ...(style ? { style } : {}), ...(font ? { font } : {}) });
    mentions.push({ termId: t.id, term: t.term, captionId: c.id, seqMs, startMs, endMs, place, slippedMs: startMs - seqMs });
    busy.push({ from: startMs - Math.max(1500, gapMs), to: endMs + Math.max(1500, gapMs) });
    capacity--;
  }
  const retained = graphics.map((g) => {
    const rel = terms.find((t) => findMention(g.text, t.aliases) !== null);
    return { graphicId: g.id, kind: g.kind, text: g.text, startMs: g.seqStartMs, endMs: g.seqEndMs, ...(rel ? { relatesTo: rel.id } : {}) };
  });
  return { commands, mentions, skipped, retained: retained.filter((r) => r.relatesTo), retainedCount: retained.length };
}
/** Ms of the first output frame at or after `ms` on the shared 30 fps clock, so the card starts on a frame boundary. */
const frameToMs = (ms: number) => Math.ceil((frameAt(ms) * 100) / 3);
