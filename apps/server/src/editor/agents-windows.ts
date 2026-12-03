/** Long-form support for role agents: how a timeline is split into windows, and how one window's commands
 * are addressed on a draft that earlier windows already changed. Pure: no I/O, no clock, no randomness.
 *
 * Planning reads the PROJECT only (clip lengths, caption counts and text lengths), never a measurement, so the
 * number of provider calls is known before anything runs and POST /editor/crew/plan costs nothing.
 *
 * Addressing rule. Every window is shown the timeline as it was when the role started (the BASE timeline) and
 * answers in base sequence ms. Windows are applied in timeline order and a window may only change material
 * inside its own span, so everything a later window refers to has moved by exactly the amount the timeline grew
 * or shrank so far: delta = durationOf(current draft) - durationOf(base). Each time field is shifted by that
 * delta before applyCommands runs. Inside one window the usual rule holds: commands run in order and each sees
 * the result of the ones before it. A cut that reaches over a window edge is clamped to the edge and reported;
 * a window whose result changed anything outside its span is refused as a whole. */
import { applyCommands, type CommandContext } from '../../../../contracts/editor-commands.ts';
import { clipAt, durationOf, sequenceCaptions, type EditorProject } from '../../../../contracts/editor.ts';

/** Role jobs accept this much. The no-role director keeps its own 32 clips / 30 minutes. */
export const LONG_FORM = { clips: 500, minutes: 60, sampledClips: 64 } as const;
/** One provider call carries at most about `chars` characters of evidence JSON, is expected to ANSWER with at most
 * about `outputChars` characters of commands, and covers at most `maxMs` of timeline, `captionsPerCall` captions for
 * a role that answers per caption (translate) and `clipsPerCall` clips for a role that answers per clip (colour).
 * A timeline that fits all of them is ONE call whatever its length.
 * The output cap matters as much as the input: a subscription CLI streams its reply as growing snapshots, so the
 * bytes on its stdout grow with the SQUARE of the reply, and a long reply is also what makes a call slow. */
export const WINDOW_BUDGET = { chars: 60_000, outputChars: 12_000, maxMs: 12 * 60_000, captionsPerCall: 60, clipsPerCall: 40, silenceRanges: 240, captionChars: 200 } as const;
/** Expected reply characters, by what the role answers about. Deliberately high. */
export const OUTPUT_COST = {
  /** translate: one entry per caption per language = wrapper + the translated line. */
  translationEntry: 45, translationText: 1.3,
  /** caption: about four lines in ten are retimed or reworded. */
  captionEdit: 70, captionShare: 0.4,
  /** audio: set_audio plus set_audio_fx per clip (before grouping, which only lowers it). colour: one set_grade per clip. */
  audioClip: 150, colorClip: 110,
  /** cut and motion answer with a few commands per minute, whatever the clip count. */
  cutPerMinute: 500, motionPerMinute: 200,
} as const;
/** Estimated JSON characters per evidence row. Deliberately a little high: a window should never overflow. */
export const EVIDENCE_COST = {
  clip: 150, scene: 230, loudness: 130, spectrum: 120, color: 190, framing: 60,
  silencePerSecond: 8, caption: 78, captionNoText: 20, sentence: 40, sentenceNoText: 0, graphic: 120,
  /** Output cost of one translated line relative to its source line, per language. */
  translation: 1.3,
} as const;
export type RoleWindow = { index: number; of: number; startMs: number; endMs: number };
export type WindowKinds = 'silence' | 'loudness' | 'scene' | 'captions' | 'graphics' | 'frames' | 'spectrum' | 'color';
export interface PlanInput {
  kinds: readonly WindowKinds[];
  /** Every command of the role addresses a whole clip (audio, colour): windows end on clip boundaries only. */
  clipAtomic: boolean;
  /** The role addresses captions by id (caption, translate). Other roles get merged sentences in long form. */
  captionIds: boolean;
  /** Translate: no clip rows, and each caption costs its translations too. */
  languages?: number;
  shareText: boolean;
  /** What the role answers about: sizes the expected reply and picks the per-call count limit. */
  answers?: 'cut' | 'audio' | 'caption' | 'motion' | 'translate' | 'color';
}

export type Sentence = { clipId: string; startMs: number; endMs: number; text: string; lines: number };
const SENTENCE_END = /[.!?。？！…]["')\]」』]?\s*$/;
export const SENTENCE_LIMITS = { gapMs: 700, chars: 160 } as const;
/** Caption lines merged per sentence: consecutive lines of ONE clip are joined until a line ends a sentence, the
 * next line starts more than 700 ms later, or the sentence would pass 160 characters. Sequence ms. */
export function sentences(project: Pick<EditorProject, 'clips' | 'captions'>): Sentence[] {
  const out: Sentence[] = []; let open: Sentence | null = null;
  for (const c of sequenceCaptions(project)) {
    const text = c.text.replace(/\s+/g, ' ').trim();
    if (open && (open.clipId !== c.clipId || c.seqStartMs - open.endMs > SENTENCE_LIMITS.gapMs || open.text.length + 1 + text.length > SENTENCE_LIMITS.chars || SENTENCE_END.test(open.text))) { out.push(open); open = null; }
    if (!open) open = { clipId: c.clipId, startMs: c.seqStartMs, endMs: c.seqEndMs, text, lines: 1 };
    else { open.endMs = Math.max(open.endMs, c.seqEndMs); open.text = `${open.text} ${text}`.trim(); open.lines++; }
  }
  if (open) out.push(open);
  return out;
}

const textCost = (text: string) => Math.min(WINDOW_BUDGET.captionChars, text.length) + 2;
function clipCost(i: PlanInput): number {
  if (i.languages) return 0;
  const has = (k: WindowKinds) => i.kinds.includes(k);
  return EVIDENCE_COST.clip + (has('scene') ? EVIDENCE_COST.scene : 0) + (has('loudness') ? EVIDENCE_COST.loudness : 0) + (has('spectrum') ? EVIDENCE_COST.spectrum : 0)
    + (has('color') ? EVIDENCE_COST.color : 0) + (has('graphics') ? EVIDENCE_COST.framing : 0);
}
type Atom = { startMs: number; endMs: number; cost: number; out: number; captions: number; clips: number };
/** The timeline as atoms between allowed window edges, each with its estimated evidence cost. `compact` = long form. */
function atoms(project: EditorProject, i: PlanInput, compact: boolean): Atom[] {
  const total = durationOf(project), edges = new Set<number>([0]);
  let at = 0; const clipStarts: number[] = [];
  for (const c of project.clips) { clipStarts.push(at); edges.add(at); at += c.outMs - c.inMs; }
  const said = sentences(project), cues = sequenceCaptions(project);
  if (!i.clipAtomic) for (const s of said) if (s.startMs > 0 && s.startMs < total) edges.add(s.startMs);
  // No clip or sentence edge inside 12 minutes (one long take without captions): cut at the 12-minute marks.
  const sorted = [...edges].sort((a, b) => a - b), all: number[] = [];
  for (const [k, e] of sorted.entries()) {
    all.push(e);
    const next = sorted[k + 1] ?? total;
    if (!i.clipAtomic) for (let t = e + WINDOW_BUDGET.maxMs; t < next; t += WINDOW_BUDGET.maxMs) all.push(t);
  }
  const out: Atom[] = all.map((e, k) => ({ startMs: e, endMs: all[k + 1] ?? total, cost: 0, out: 0, captions: 0, clips: 0 })).filter((a) => a.endMs > a.startMs);
  const find = (t: number) => { let lo = 0, hi = out.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (out[mid]!.startMs <= t) lo = mid; else hi = mid - 1; } return out[lo]; };
  const row = clipCost(i), has = (k: WindowKinds) => i.kinds.includes(k);
  for (const s of clipStarts) { const a = find(s); if (a) { a.cost += row; a.clips++; a.out += i.answers === 'audio' ? OUTPUT_COST.audioClip : i.answers === 'color' ? OUTPUT_COST.colorClip : 0; } }
  const perMinute = i.answers === 'cut' ? OUTPUT_COST.cutPerMinute : i.answers === 'motion' ? OUTPUT_COST.motionPerMinute : 0;
  if (perMinute) for (const a of out) a.out += Math.ceil((a.endMs - a.startMs) / 60_000 * perMinute);
  for (const c of cues) {
    const a = find(c.seqStartMs); if (!a) continue;
    a.captions++;
    if (i.answers === 'translate') a.out += Math.ceil((OUTPUT_COST.translationEntry + Math.min(WINDOW_BUDGET.captionChars, c.text.length) * OUTPUT_COST.translationText) * Math.max(1, i.languages ?? 1));
    else if (i.answers === 'caption') a.out += Math.ceil((OUTPUT_COST.captionEdit + (i.shareText ? Math.min(WINDOW_BUDGET.captionChars, c.text.length) : 0)) * OUTPUT_COST.captionShare);
  }
  if (has('silence')) for (const a of out) a.cost += Math.ceil((a.endMs - a.startMs) / 1000) * EVIDENCE_COST.silencePerSecond;
  if (has('captions')) {
    if (i.captionIds || !compact) {
      const per = 1 + (i.languages ?? 0) * EVIDENCE_COST.translation;
      for (const c of cues) { const a = find(c.seqStartMs); if (a) a.cost += Math.ceil((EVIDENCE_COST.caption + (i.shareText ? textCost(c.text) : EVIDENCE_COST.captionNoText)) * per); }
    } else for (const s of said) { const a = find(s.startMs); if (a) a.cost += EVIDENCE_COST.sentence + (i.shareText ? s.text.length + 2 : EVIDENCE_COST.sentenceNoText); }
  }
  if (has('graphics')) {
    const starts = new Map(project.clips.map((c, k) => [c.id, clipStarts[k]! - c.inMs] as const));
    for (const g of project.graphics ?? []) { const s = starts.get(g.clipId); const a = s === undefined ? undefined : find(Math.max(0, s + g.startMs)); if (a) a.cost += EVIDENCE_COST.graphic + (i.shareText ? g.text.length : 0); }
  }
  return out;
}
/** Estimated evidence characters of the whole timeline in the full (short-form) shape. */
export const evidenceEstimate = (project: EditorProject, i: PlanInput) => atoms(project, i, false).reduce((n, a) => n + a.cost, 0);
/** Estimated reply characters for the whole timeline. */
export const outputEstimate = (project: EditorProject, i: PlanInput) => atoms(project, i, false).reduce((n, a) => n + a.out, 0);
const countLimits = (i: PlanInput) => ({ captions: i.answers === 'translate' ? WINDOW_BUDGET.captionsPerCall : Infinity, clips: i.answers === 'color' ? WINDOW_BUDGET.clipsPerCall : Infinity });
/** Contiguous windows covering the whole timeline. One window when everything fits; otherwise windows that end on
 * a clip or sentence edge, each within the evidence budget, the expected-reply budget, the per-call caption or clip
 * count of the role and 12 minutes (a single atom that is larger than a budget on its own stays one window).
 * Deterministic for a given project. */
export function planWindows(project: EditorProject, i: PlanInput): RoleWindow[] {
  const total = durationOf(project), limit = countLimits(i);
  const whole = atoms(project, i, false).reduce((n, a) => ({ cost: n.cost + a.cost, out: n.out + a.out, captions: n.captions + a.captions, clips: n.clips + a.clips }), { cost: 0, out: 0, captions: 0, clips: 0 });
  if (whole.cost <= WINDOW_BUDGET.chars && whole.out <= WINDOW_BUDGET.outputChars && whole.captions <= limit.captions && whole.clips <= limit.clips) return [{ index: 1, of: 1, startMs: 0, endMs: total }];
  const spans: { startMs: number; endMs: number }[] = []; let open: Atom | null = null;
  for (const a of atoms(project, i, true)) {
    if (open && (open.cost + a.cost > WINDOW_BUDGET.chars || open.out + a.out > WINDOW_BUDGET.outputChars || open.captions + a.captions > limit.captions || open.clips + a.clips > limit.clips || a.endMs - open.startMs > WINDOW_BUDGET.maxMs)) { spans.push({ startMs: open.startMs, endMs: open.endMs }); open = null; }
    if (!open) open = { ...a }; else { open.endMs = a.endMs; open.cost += a.cost; open.out += a.out; open.captions += a.captions; open.clips += a.clips; }
  }
  if (open) spans.push({ startMs: open.startMs, endMs: open.endMs });
  return spans.map((s, k) => ({ index: k + 1, of: spans.length, ...s }));
}
/** Split one window in two at the allowed edge that best balances the expected reply (then the evidence). Used once
 * when a provider's reply overflowed. null when the window has no edge inside it. Both halves keep the window's
 * number and count as part of a windowed run. */
export function halveWindow(project: EditorProject, i: PlanInput, w: RoleWindow): [RoleWindow, RoleWindow] | null {
  const inside = atoms(project, i, true).filter((a) => a.startMs >= w.startMs && a.endMs <= w.endMs);
  if (inside.length < 2) return null;
  const weight = (a: Atom) => a.out * 4 + a.cost + 1, all = inside.reduce((n, a) => n + weight(a), 0);
  let best = 1, gap = Infinity, left = 0;
  for (let k = 1; k < inside.length; k++) { left += weight(inside[k - 1]!); const g = Math.abs(all - 2 * left); if (g < gap) { gap = g; best = k; } }
  const at = inside[best]!.startMs, of = Math.max(2, w.of);
  return [{ index: w.index, of, startMs: w.startMs, endMs: at }, { index: w.index, of, startMs: at, endMs: w.endMs }];
}

// ---------------------------------------------------------------------------------------------
// Addressing: base sequence ms -> the current draft, clamps, and the window invariant.
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** Time fields that are sequence ms, by op. Music and overlay positions are sequence ms too, but no windowed role changes durations and moves them. */
const SEQUENCE_FIELDS: Record<string, readonly string[]> = {
  split_clip: ['at_ms'], ripple_delete: ['start_ms', 'end_ms'], ripple_trim: ['at_ms'],
  add_caption: ['start_ms', 'end_ms'], edit_caption: ['start_ms', 'end_ms'], add_graphic: ['start_ms', 'end_ms'], set_marker: ['at_ms'],
};
/** Not available in a windowed run: their index or their new clip would have to be addressed across windows. */
export const WINDOW_BLOCKED_OPS = ['move_clip', 'duplicate_clip', 'add_clip'] as const;
export const MIN_CLAMPED_GRAPHIC_MS = 600;
export type AddressNote = { index: number; op: string; kind: 'clamped' | 'dropped'; detail: string };
export type AddressFail = { index: number; op: string; code: string; hint: string };
export interface AddressOptions {
  /** The window in BASE sequence ms, or null for a single-call run (no shift, no window clamps). */
  window: RoleWindow | null;
  /** durationOf(base): with the draft's duration it gives the shift. */
  baseDurationMs: number;
  /** Clamp add_graphic to the clip it mostly sits in (motion role). */
  clampGraphics: boolean;
  /** Real clip ids -> base [startMs, endMs): id-addressed cut commands must lie inside the window. */
  baseClipSpans?: Map<string, { startMs: number; endMs: number }>;
  ctx: CommandContext;
}
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}초`;
/** Convert one window's commands (real ids, base sequence ms) to commands for `draft`. Returns the converted
 * list, what was clamped or dropped, and a failure when a command may not run in this window at all. */
export function addressCommands(draft: EditorProject, commands: readonly unknown[], o: AddressOptions): { commands: unknown[]; notes: AddressNote[]; fail?: AddressFail } {
  const delta = o.window ? durationOf(draft) - o.baseDurationMs : 0;
  let lo = o.window ? o.window.startMs + delta : 0, hi = o.window ? o.window.endMs + delta : Number.MAX_SAFE_INTEGER;
  const out: unknown[] = [], notes: AddressNote[] = [];
  // `sim` follows the draft command by command so clamps see the window edge where it is NOW.
  let sim: EditorProject | null = draft;
  const step = (cmd: unknown) => {
    if (!sim) return;
    const before = durationOf(sim), r = applyCommands(sim, [cmd], o.ctx);
    if (!r.ok) { sim = null; return; } // the real batch run reports this error with its index
    sim = r.project; if (o.window) hi += durationOf(sim) - before;
  };
  for (const [index, raw] of commands.entries()) {
    if (!plain(raw) || typeof raw.op !== 'string') { out.push(raw); continue; }
    const op = raw.op, cmd: Record<string, unknown> = { ...raw };
    const note = (kind: AddressNote['kind'], detail: string) => notes.push({ index, op, kind, detail });
    if (o.window) {
      if ((WINDOW_BLOCKED_OPS as readonly string[]).includes(op)) return { commands: out, notes, fail: { index, op, code: 'not_in_window', hint: `${op} is not available when a long timeline is processed in windows` } };
      for (const key of SEQUENCE_FIELDS[op] ?? []) if (int(cmd[key])) cmd[key] = (cmd[key] as number) + delta;
      const ids = typeof cmd.clip_id === 'string' && ['trim_clip', 'delete_clips'].includes(op) ? [cmd.clip_id] : op === 'delete_clips' && Array.isArray(cmd.clip_ids) ? cmd.clip_ids : [];
      for (const id of ids) {
        const span = typeof id === 'string' ? o.baseClipSpans?.get(id) : undefined;
        if (span && (span.startMs < o.window.startMs || span.endMs > o.window.endMs)) return { commands: out, notes, fail: { index, op, code: 'outside_window', hint: 'a clip marked partial continues outside this window; change it by time with ripple_delete or split_clip, not by clip_id' } };
      }
      if (op === 'ripple_trim' && int(cmd.at_ms) && sim) {
        // Start..at or at..end of the clip under at, but never past the window edge: becomes a ripple_delete.
        const here = clipAt(sim, cmd.at_ms as number);
        if (here) {
          const start = cmd.edge === 'end' ? (cmd.at_ms as number) : Math.max(here.offsetMs, lo), end = cmd.edge === 'end' ? Math.min(here.offsetMs + here.clip.outMs - here.clip.inMs, hi) : (cmd.at_ms as number);
          if (end <= start) { note('dropped', `${sec(cmd.at_ms as number)}의 앞뒤 잘라내기는 이 구간에서 지울 부분이 없어 뺐습니다`); continue; }
          const edge = cmd.edge === 'end' ? end < here.offsetMs + here.clip.outMs - here.clip.inMs : start > here.offsetMs;
          if (edge) note('clamped', `${sec(cmd.at_ms as number)}의 앞뒤 잘라내기를 구간 경계에 맞췄습니다`);
          const converted = { op: 'ripple_delete', start_ms: start, end_ms: end }; out.push(converted); step(converted); continue;
        }
      }
      if (op === 'ripple_delete' && int(cmd.start_ms) && int(cmd.end_ms)) {
        const a = Math.max(cmd.start_ms as number, lo), b = Math.min(cmd.end_ms as number, hi);
        if (a !== cmd.start_ms || b !== cmd.end_ms) {
          if (b <= a) { note('dropped', `${sec(cmd.start_ms as number)}~${sec(cmd.end_ms as number)} 삭제는 이 구간 밖이라 뺐습니다`); continue; }
          note('clamped', `${sec(cmd.start_ms as number)}~${sec(cmd.end_ms as number)} 삭제를 구간 경계(${sec(a)}~${sec(b)})에 맞췄습니다`);
          cmd.start_ms = a; cmd.end_ms = b;
        }
      }
      if (op === 'split_clip' && int(cmd.at_ms) && ((cmd.at_ms as number) < lo || (cmd.at_ms as number) > hi)) { note('dropped', `${sec(cmd.at_ms as number)} 분할은 이 구간 밖이라 뺐습니다`); continue; }
    }
    if (o.clampGraphics && op === 'add_graphic' && int(cmd.start_ms) && int(cmd.end_ms) && (cmd.end_ms as number) > (cmd.start_ms as number) && sim) {
      const s = cmd.start_ms as number, e = cmd.end_ms as number; let best: { a: number; b: number } | null = null, at = 0;
      for (const c of sim.clips) {
        const end = at + c.outMs - c.inMs, a = Math.max(s, at), b = Math.min(e, end);
        if (b > a && (!best || b - a > best.b - best.a)) best = { a, b };
        at = end;
      }
      if (best && (best.a !== s || best.b !== e)) {
        if (best.b - best.a < MIN_CLAMPED_GRAPHIC_MS) { note('dropped', `${sec(s)}~${sec(e)} 그래픽은 한 클립 안에 ${MIN_CLAMPED_GRAPHIC_MS}ms 이상 둘 수 없어 뺐습니다`); continue; }
        note('clamped', `${sec(s)}~${sec(e)} 그래픽을 한 클립 안(${sec(best.a)}~${sec(best.b)})으로 줄였습니다`);
        cmd.start_ms = best.a; cmd.end_ms = best.b;
      }
    }
    out.push(cmd); step(cmd);
  }
  return { commands: out, notes };
}

/** The footage a span of the timeline plays, as [assetId, sourceIn, sourceOut] runs (a split inside a run does not show). */
export function footage(project: Pick<EditorProject, 'clips'>, fromMs: number, toMs: number): string {
  const runs: [string, number, number][] = []; let at = 0;
  for (const c of project.clips) {
    const end = at + c.outMs - c.inMs, a = Math.max(fromMs, at), b = Math.min(toMs, end);
    if (b > a) {
      const inMs = c.inMs + a - at, outMs = c.inMs + b - at, last = runs[runs.length - 1];
      if (last && last[0] === c.assetId && last[2] === inMs) last[2] = outMs; else runs.push([c.assetId, inMs, outMs]);
    }
    at = end;
  }
  return JSON.stringify(runs);
}
/** True when `after` plays exactly the same footage as `before` ahead of the window and behind it. `window` is
 * in BASE ms; `before` is the draft the window was applied to. */
export function onlyInsideWindow(before: EditorProject, after: EditorProject, window: RoleWindow, baseDurationMs: number): boolean {
  const delta = durationOf(before) - baseDurationMs, lo = window.startMs + delta, hi = window.endMs + delta;
  const grown = durationOf(after) - durationOf(before);
  return footage(before, 0, lo) === footage(after, 0, lo) && footage(before, hi, durationOf(before)) === footage(after, hi + grown, durationOf(after));
}
