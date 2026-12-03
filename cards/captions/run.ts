// captions (C11, WS4b). Puts transcript.final onto the edited timeline of edl.base, offers burned-in style candidates
// (selection slot captions.style, AC22) and writes:
//   edl.captions        edl-captions/1: cues split to a readable length, each on screen for its reading floor
//                       (captions.min_cue_ms, captions.ms_per_char), the style candidates, default_style
//   captions.tracks     captions-tracks/1 (contracts bundle): the SRT upload track (caption-file)
//   captions.candidates candidates/1: one candidate per style, its preview a frame of the owner's video with that
//                       style burned in (render proxy of one cue + extract-frames)
// One work call: the worker ranks house style presets for this video and returns caption edits by caption cue id (it
// follows the owner's re-order note and earlier fix lists). Caption ids are numbered once, from the uncorrected
// transcript, and kept: an edit keeps its cue's id and a removed cue leaves a gap, so "cue 104" means the same caption
// to the owner, the verifier and every later attempt. Choosing a style re-runs assemble onward, never this card (C1, 4.5 rule 3).
// The previews use the source.recording C11 input.
import type { CaptionCue, CaptionStyle, CardRunner, EdlBase, EdlCaptions, FileRef, LanguageTag } from "@studio/contracts";
import type { CandidatesFile, EdlResolved } from "@studio/contracts";
import type { CaptionTracksFile as CaptionTracks } from "@studio/contracts";
import { CardRun, dataBlock, editedDuration, fileMatches, inputJson, machineChecks, outputJson, row, toEdited, type JsonSchema } from "./kit.ts";

/** transcript.final as the transcript card writes it (stub shape transcript-final/stub-1; only these fields are read). */
export interface TranscriptFinal {
  language: LanguageTag;
  cues: { id: string; start_ms: number; end_ms: number; text: string }[];
}

/** House style presets the worker ranks (fonts present on macOS: Apple SD Gothic Neo ships with it, Noto Sans KR is common). */
export const STYLE_PRESETS: readonly Omit<CaptionStyle, "label">[] = [
  { id: "cs_clean", font: "Apple SD Gothic Neo", size_px: 52, color: "#FFFFFF", outline_color: "#000000", position: "bottom" },
  { id: "cs_bold", font: "Noto Sans KR", size_px: 60, color: "#FFE600", outline_color: "#000000", position: "bottom" },
  { id: "cs_middle", font: "Apple SD Gothic Neo", size_px: 56, color: "#FFFFFF", outline_color: "#202020", position: "middle" },
  { id: "cs_top", font: "Noto Sans KR", size_px: 48, color: "#FFFFFF", outline_color: "#1A1A1A", position: "top" },
  { id: "cs_soft", font: "Apple SD Gothic Neo", size_px: 46, color: "#F2F2F2", outline_color: "#3A3A3A", position: "bottom" },
  { id: "cs_cool", font: "Noto Sans KR", size_px: 56, color: "#7FE3FF", outline_color: "#002B3A", position: "bottom" },
];
const PRESET_IDS = STYLE_PRESETS.map((p) => p.id);
const DEFAULT_LABELS: Record<string, string> = {
  cs_clean: "Clean white",
  cs_bold: "Bold yellow",
  cs_middle: "Centered emphasis",
  cs_top: "Top line",
  cs_soft: "Soft and small",
  cs_cool: "Cool accent",
};

export const MIN_STYLES = 3;
const MAX_STYLES = 4;
const PREVIEW_MAX_MS = 4000;
const PREVIEW_WIDTH = 960;
const TRACK_NAMES: Record<string, string> = { ko: "한국어", en: "English", ja: "日本語" };

/** Output schema of the work call (OpenAI strict mode, C3). */
export const CAPTIONS_WORK_SCHEMA: JsonSchema = {
  title: "CaptionsWork",
  type: "object",
  additionalProperties: false,
  required: ["styles", "corrections"],
  properties: {
    styles: {
      description: `Exactly ${MIN_STYLES} style presets, best first.`,
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["preset", "label", "rationale"],
        properties: {
          preset: { type: "string", enum: PRESET_IDS },
          label: { type: "string", description: "Short name shown to the owner, in the video's language." },
          rationale: { type: "string" },
        },
      },
    },
    corrections: {
      description: "Caption edits by caption cue id (misheard words, filler words, the owner's note, earlier fix lists). An empty text removes that caption. Empty when none.",
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["cue_id", "text"],
        properties: { cue_id: { type: "string" }, text: { type: "string" } },
      },
    },
  },
};

export interface CaptionsWork {
  styles: { preset: string; label: string; rationale: string }[];
  corrections: { cue_id: string; text: string }[];
}

/** A caption piece with its source range (for the preview render) and its edited-timeline range. */
export interface Piece {
  src_start_ms: number;
  src_end_ms: number;
  start_ms: number;
  end_ms: number;
  text: string;
}

/**
 * Splits text into the fewest pieces of at most `max` characters at spaces (a longer single word stays whole),
 * balanced so the longest piece is as short as possible: "We find a strange animal among us." at 32 becomes
 * "We find a strange" + "animal among us.", not a 3-character tail that is too short to show (it was dropped).
 */
export function splitText(text: string, max: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const len = (i: number, j: number) => [...words.slice(i, j).join(" ")].length;
  const n = words.length;
  // best[i] = [pieces, longest] for words[i..]: fewest pieces first, then the shortest longest piece.
  const best: { pieces: number; longest: number; next: number }[] = new Array(n + 1);
  best[n] = { pieces: 0, longest: 0, next: n };
  for (let i = n - 1; i >= 0; i--) {
    let pick: { pieces: number; longest: number; next: number } | null = null;
    for (let j = i + 1; j <= n; j++) {
      const l = len(i, j);
      if (l > max && j > i + 1) break;
      const cand = { pieces: best[j]!.pieces + 1, longest: Math.max(l, best[j]!.longest), next: j };
      if (!pick || cand.pieces < pick.pieces || (cand.pieces === pick.pieces && cand.longest < pick.longest)) pick = cand;
      if (l > max) break;
    }
    best[i] = pick!;
  }
  const out: string[] = [];
  for (let i = 0; i < n; i = best[i]!.next) out.push(words.slice(i, best[i]!.next).join(" "));
  return out;
}

/** Source-timed pieces of one cue: characters share the cue's time in proportion to their length. */
function sourcePieces(cue: { start_ms: number; end_ms: number }, text: string, maxChars: number): { start: number; end: number; text: string }[] {
  const parts = splitText(text, maxChars);
  const total = parts.reduce((s, p) => s + [...p].length, 0) || 1;
  const span = cue.end_ms - cue.start_ms;
  let at = cue.start_ms;
  let used = 0;
  return parts.map((p, i) => {
    used += [...p].length;
    const end = i === parts.length - 1 ? cue.end_ms : cue.start_ms + Math.round((span * used) / total);
    const piece = { start: at, end, text: p };
    at = end;
    return piece;
  });
}

/** Reading floor of a cue: it stays on screen at least max(minMs, characters x perChar) ms. */
export interface ReadingFloor {
  minMs: number;
  perChar: number;
}

export const floorMs = (text: string, r: ReadingFloor): number => Math.max(r.minMs, [...text].length * r.perChar);

const dur = (p: { start_ms: number; end_ms: number }) => p.end_ms - p.start_ms;

/**
 * Grows cues[i] towards `need` ms, in this order: into the silence after it (up to the next cue or the end of the
 * edited timeline), into the silence before it (down to the previous cue or 0), then by borrowing from the touching
 * next and previous cue as far as their own floor still holds. Mutates `cues`; true when `need` is reached.
 */
function grow(cues: Piece[], i: number, need: number, total: number, r: ReadingFloor): boolean {
  const c = cues[i]!;
  const prev = cues[i - 1];
  const next = cues[i + 1];
  const take = (room: number) => Math.max(0, Math.min(need - dur(c), room));
  const after = take((next ? next.start_ms : total) - c.end_ms);
  c.end_ms += after;
  const before = take(c.start_ms - (prev ? prev.end_ms : 0));
  c.start_ms -= before;
  if (next && next.start_ms === c.end_ms) {
    const t = take(dur(next) - floorMs(next.text, r));
    next.start_ms += t;
    c.end_ms += t;
  }
  if (prev && prev.end_ms === c.start_ms) {
    const t = take(dur(prev) - floorMs(prev.text, r));
    prev.end_ms -= t;
    c.start_ms -= t;
  }
  return dur(c) >= need;
}

/**
 * Joins cues[k] and cues[k + 1] (a copy of `cues`), splits the joined text again at maxChars and grows the joined
 * span to the sum of the pieces' floors; the pieces share the span, each its floor plus a share of the rest in
 * proportion to its characters. The new cue list, or null when the pieces cannot all hold their floor.
 */
function joinPair(cues: Piece[], k: number, maxChars: number, total: number, r: ReadingFloor): { cues: Piece[]; parts: number } | null {
  const a = cues[k]!;
  const b = cues[k + 1]!;
  if (a.end_ms !== b.start_ms) return null;
  const parts = splitText(`${a.text} ${b.text}`, maxChars);
  const floors = parts.map((p) => floorMs(p, r));
  const need = floors.reduce((s, f) => s + f, 0);
  const trial = cues.map((c) => ({ ...c }));
  const m: Piece = { src_start_ms: Math.min(a.src_start_ms, b.src_start_ms), src_end_ms: Math.max(a.src_end_ms, b.src_end_ms), start_ms: a.start_ms, end_ms: b.end_ms, text: parts.join(" ") };
  trial.splice(k, 2, m);
  if (!grow(trial, k, need, total, r)) return null;
  const chars = parts.map((p) => [...p].length);
  const allChars = chars.reduce((s, n) => s + n, 0);
  const extra = dur(m) - need;
  const srcSpan = m.src_end_ms - m.src_start_ms;
  const out: Piece[] = [];
  let at = m.start_ms;
  let used = 0;
  parts.forEach((text, j) => {
    const last = j === parts.length - 1;
    const end = last ? m.end_ms : at + floors[j]! + Math.floor((extra * chars[j]!) / allChars);
    const srcStart = m.src_start_ms + Math.round((srcSpan * used) / allChars);
    used += chars[j]!;
    const srcEnd = last ? m.src_end_ms : m.src_start_ms + Math.round((srcSpan * used) / allChars);
    out.push({ src_start_ms: srcStart, src_end_ms: srcEnd, start_ms: at, end_ms: end, text });
    at = end;
  });
  trial.splice(k, 1, ...out);
  return { cues: trial, parts: out.length };
}

/**
 * Gives every cue its reading floor without dropping a word (IC3 run 2: 12 characters for 470 ms failed
 * captions.readability on every attempt). A short cue first grows (see grow); when that is not enough it joins the
 * neighbour it touches, previous first, and the joined text is split again at maxChars with the time shared so each
 * piece holds its floor. A cue that still cannot reach its floor (no room on the timeline) is kept as grown;
 * the captions.readability machine check lists it. Deterministic: integer arithmetic only, fixed order.
 */
export function holdFloor(pieces: Piece[], maxChars: number, total: number, r: ReadingFloor): Piece[] {
  let cues = pieces.map((p) => ({ ...p }));
  let i = 0;
  while (i < cues.length) {
    const c = cues[i]!;
    if (dur(c) >= floorMs(c.text, r) || grow(cues, i, floorMs(c.text, r), total, r)) {
      i++;
      continue;
    }
    const withPrev = i > 0 ? joinPair(cues, i - 1, maxChars, total, r) : null;
    const withNext = withPrev || i + 1 >= cues.length ? null : joinPair(cues, i, maxChars, total, r);
    const joined = withPrev ?? withNext;
    if (!joined && dur(c) === 0 && cues.length > 1) {
      // No time at all: its words go into the neighbour (the previous one, else the next), whatever the length.
      const to = i > 0 ? cues[i - 1]! : cues[i + 1]!;
      to.text = i > 0 ? `${to.text} ${c.text}` : `${c.text} ${to.text}`;
      to.src_start_ms = Math.min(to.src_start_ms, c.src_start_ms);
      to.src_end_ms = Math.max(to.src_end_ms, c.src_end_ms);
      cues.splice(i, 1);
      continue;
    }
    if (!joined) {
      i++;
      continue;
    }
    // The joined pieces hold their floor: continue after them.
    i = (withPrev ? i - 1 : i) + joined.parts;
    cues = joined.cues;
  }
  return cues;
}

/** Edited-timeline pieces: the cold open (played first) and the kept segments, ordered and non-overlapping, each
 * holding its reading floor where the timeline has room (holdFloor). */
export function editedPieces(transcript: TranscriptFinal, base: EdlBase, texts: Map<string, string>, maxChars: number, floor: ReadingFloor): Piece[] {
  const pieces: Piece[] = [];
  const cold = base.cold_open;
  for (const cue of transcript.cues) {
    const text = (texts.get(cue.id) ?? cue.text).trim();
    if (!text) continue;
    for (const p of sourcePieces(cue, text, maxChars)) {
      if (cold) {
        const a = Math.max(p.start, cold.src_in_ms);
        const b = Math.min(p.end, cold.src_out_ms);
        if (b > a) pieces.push({ src_start_ms: a, src_end_ms: b, start_ms: a - cold.src_in_ms, end_ms: b - cold.src_in_ms, text: p.text });
      }
      const at = toEdited(base, p.start, p.end);
      if (at && at.end_ms > at.start_ms) pieces.push({ src_start_ms: p.start, src_end_ms: p.end, ...at, text: p.text });
    }
  }
  pieces.sort((x, y) => x.start_ms - y.start_ms || x.end_ms - y.end_ms);
  // Overlapping source cues: a piece starts where the previous one ends. Every piece stays, even an empty one;
  // holdFloor gives it time or joins it to a neighbour, so no word is dropped.
  const ordered: Piece[] = [];
  for (const p of pieces) {
    const prev = ordered[ordered.length - 1];
    const start = prev ? Math.max(p.start_ms, prev.end_ms) : p.start_ms;
    ordered.push({ ...p, start_ms: start, end_ms: Math.max(p.end_ms, start) });
  }
  return holdFloor(ordered, maxChars, editedDuration(base), floor);
}

/** Caption pieces numbered once, in edited-timeline order: cue_1, cue_2, ... */
export function numberPieces(pieces: Piece[]): (Piece & { id: string })[] {
  return pieces.map((p, i) => ({ ...p, id: `cue_${i + 1}` }));
}

/**
 * Applies the worker's caption edits by id: an empty text removes the caption, any other text replaces it. Ids are
 * kept (a removal leaves a gap). A rewritten caption first grows (see grow) to the sum of its parts' reading floors,
 * then a rewrite longer than maxChars is split over that time, each part its floor plus a share of the rest; the
 * extra parts get new ids after the highest one.
 */
export function applyEdits(numbered: (Piece & { id: string })[], edits: CaptionsWork["corrections"], maxChars: number, total: number, floor: ReadingFloor): { cues: CaptionCue[]; pieces: Piece[] } {
  const byId = new Map(edits.map((e) => [e.cue_id, e.text.trim()]));
  let next = numbered.reduce((m, p) => Math.max(m, Number(p.id.slice(4))), 0);
  const kept = numbered.filter((p) => byId.get(p.id) !== "").map((p) => ({ ...p, text: byId.get(p.id) ?? p.text }));
  const out: (Piece & { id: string })[] = [];
  kept.forEach((p, i) => {
    if (!byId.has(p.id)) return void out.push(p);
    const parts = splitText(p.text, maxChars);
    const floors = parts.map((t) => floorMs(t, floor));
    const need = floors.reduce((s, f) => s + f, 0);
    grow(kept, i, need, total, floor);
    const chars = parts.map((t) => [...t].length);
    const allChars = chars.reduce((s, n) => s + n, 0);
    const extra = Math.max(0, dur(p) - need);
    let at = p.start_ms;
    parts.forEach((t, k) => {
      const end = k === parts.length - 1 ? p.end_ms : Math.min(p.end_ms, at + floors[k]! + Math.floor((extra * chars[k]!) / allChars));
      out.push({ ...p, id: k === 0 ? p.id : `cue_${++next}`, start_ms: at, end_ms: end, text: t });
      at = end;
    });
  });
  return { cues: out.map(({ id, start_ms, end_ms, text }) => ({ id, start_ms, end_ms, text })), pieces: out.map(({ id: _id, ...p }) => p) };
}

/** The style ids offered: the worker's ranking (valid, distinct, at most MAX_STYLES), the owner's default style first. */
export function pickStyles(work: CaptionsWork, ownerStyle: string | null): { styles: CaptionStyle[]; filled: string[] } {
  const ids: string[] = [];
  const labels = new Map<string, string>();
  if (ownerStyle && PRESET_IDS.includes(ownerStyle)) ids.push(ownerStyle);
  for (const s of work.styles) {
    if (!PRESET_IDS.includes(s.preset)) continue;
    if (!labels.has(s.preset) && s.label.trim()) labels.set(s.preset, s.label.trim());
    if (!ids.includes(s.preset) && ids.length < MAX_STYLES) ids.push(s.preset);
  }
  const filled: string[] = [];
  for (const id of PRESET_IDS) {
    if (ids.length >= MIN_STYLES) break;
    if (!ids.includes(id)) {
      ids.push(id);
      filled.push(id);
    }
  }
  const styles = ids.map((id) => ({ ...STYLE_PRESETS.find((p) => p.id === id)!, label: labels.get(id) ?? DEFAULT_LABELS[id]! }));
  return { styles, filled };
}

const isPreset = (v: unknown): v is string => typeof v === "string" && PRESET_IDS.includes(v);
const isPositiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 8;
const isReadingMs = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10_000;

/** Reading floor defaults (captions.min_cue_ms, captions.ms_per_char): max(1000 ms, characters x 60 ms). */
export const MIN_CUE_MS = 1000;
export const MS_PER_CHAR = 60;

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const transcript = await s.inputJson<TranscriptFinal>("transcript.final");
    const base = await s.inputJson<EdlBase>("edl.base");
    const source = ctx.inputs["source.recording"];
    if (!source) throw new Error("captions: the style previews are rendered over the owner's video and need input source.recording (contracts/changes/013-ws4b-motion-tool-and-card-inputs.md)");

    const maxChars = s.takeDefault("captions.max_chars", 32, "no owner default; 32 characters per caption keeps one burned-in line readable on a phone", isPositiveInt);
    const floor: ReadingFloor = {
      minMs: s.takeDefault("captions.min_cue_ms", MIN_CUE_MS, `no owner default; every cue stays on screen at least ${MIN_CUE_MS} ms, even a single word (IC3 run 2: cues of 310-670 ms failed captions.readability)`, isReadingMs),
      perChar: s.takeDefault("captions.ms_per_char", MS_PER_CHAR, `no owner default; a cue stays on screen at least ${MS_PER_CHAR} ms per character (spaces count), so a 23-character Korean cue gets ${23 * MS_PER_CHAR} ms`, isReadingMs),
    };
    const ownerStyle = ctx.ownerDefaults["captions.style"]?.value;
    const numbered = numberPieces(editedPieces(transcript, base, new Map(), maxChars, floor));
    const work = await s.work<CaptionsWork>(
      [
        `Rank burned-in caption styles for this ${transcript.language} video. Return exactly ${MIN_STYLES} presets from: ${STYLE_PRESETS.map((p) => `${p.id} (${p.font} ${p.size_px}px ${p.color} on ${p.outline_color}, ${p.position})`).join("; ")}.`,
        "Give each a short label in the video's language. Also return caption edits by caption cue id from the edl.captions cues below: misheard words, filler words, names. Keep the speaker's wording otherwise.",
        `These caption ids are the numbering the owner and the verifier use ("cue 104" is cue_104). To remove a caption, return its id with an empty text. A rewritten caption must fit ${maxChars} characters; it keeps its time.`,
        dataBlock("edl.captions cues", numbered.map((c) => ({ id: c.id, text: c.text }))),
      ].join("\n"),
      CAPTIONS_WORK_SCHEMA,
    );

    const { cues, pieces } = applyEdits(numbered, work.corrections, maxChars, editedDuration(base), floor);

    const { styles, filled } = pickStyles(work, isPreset(ownerStyle) ? ownerStyle : null);
    if (filled.length > 0) s.noteDefault("captions.styles", filled, `the worker offered ${styles.length - filled.length} usable presets; filled to ${MIN_STYLES} from the house catalog order`);
    const defaultStyle = s.takeDefault("captions.style", styles[0]!.id, "no owner default for captions.style; the worker's first-ranked style", (v): v is string => isPreset(v) && styles.some((st) => st.id === v));

    const edl: EdlCaptions = { schema: "edl-captions/1", language: transcript.language, cues, styles: styles as EdlCaptions["styles"], default_style: defaultStyle };
    const edlOut = await s.emitJson("edl.captions", "edl-captions.json", edl);

    const format = s.takeDefault("captions.track_format", "srt" as const, "no owner default; SRT is the YouTube caption upload format used", (v): v is "srt" => v === "srt" || v === "vtt");
    const trackFile = await s.tool("caption-file", "caption-file", { schema: "tool.caption-file.in/1", cues: s.abs(edlOut.path), format, language: edl.language, output: `captions.${edl.language}.${format}` });
    const tracks: CaptionTracks = {
      schema: "captions-tracks/1",
      tracks: [{ language: edl.language, name: TRACK_NAMES[edl.language.split("-")[0]!] ?? edl.language, format, cue_count: trackFile.cue_count, file: s.refOf(trackFile.file) }],
    };
    await s.emitJson("captions.tracks", "captions-tracks.json", tracks);

    // One preview cue: the longest text among the first five cues that lie inside one kept segment.
    const inOne = pieces.filter((p) => base.segments.some((g) => p.src_start_ms >= g.src_in_ms && p.src_end_ms <= g.src_out_ms)).slice(0, 5);
    const sample = [...inOne].sort((a, b) => [...b.text].length - [...a.text].length || a.start_ms - b.start_ms)[0];
    if (!sample) throw new Error("captions: no caption cue lies inside a kept segment, nothing to preview");
    const previewMs = Math.min(PREVIEW_MAX_MS, sample.src_end_ms - sample.src_start_ms);
    const candidates: CandidatesFile = { schema: "candidates/1", card: "captions", slots: [{ slot: "captions.style", candidates: [] }], payload: null };
    for (const st of styles) {
      const previewEdl: EdlResolved = {
        schema: "edl-resolved/1",
        fragments: { edl_base: s.input("edl.base").sha256, edl_audio: source.sha256, audio_master: source.sha256, edl_captions: edlOut.sha256, edl_overlays: source.sha256 },
        selections: [{ slot: "captions.style", value: st.id }],
        duration_ms: previewMs,
        segments: [{ id: "seg_1", src_in_ms: sample.src_start_ms, src_out_ms: sample.src_start_ms + previewMs }],
        cold_open: null,
        audio: { master: { path: source.path, sha256: source.sha256 }, ducking: [], bgm: null },
        captions: { style: st, cues: [{ id: "cue_1", start_ms: 0, end_ms: previewMs, text: sample.text }] },
        overlays: [],
      };
      const edlRef = await s.writeJson(s.rel(`previews/${st.id}/edl-resolved.json`), previewEdl);
      const clip = await s.tool("render", `previews/${st.id}/render`, { schema: "tool.render.in/1", source: source.path, edl_resolved: s.abs(edlRef.path), mode: "proxy", output: `preview-${st.id}.mp4` });
      const frames = await s.tool("extract-frames", `previews/${st.id}/frame`, { schema: "tool.extract-frames.in/1", video: clip.video.path, at_ms: [Math.floor(previewMs / 2)], width: PREVIEW_WIDTH });
      const frame = frames.frames[0];
      if (!frame) throw new Error(`captions: extract-frames returned no frame for ${st.id}`);
      candidates.slots[0]!.candidates.push({ candidate_id: st.id, label: st.label, preview: s.refOf(frame.file) });
    }
    await s.emitJson("captions.candidates", "captions-candidates.json", candidates);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return machineChecks(ctx, out, async () => {
      const edl = await outputJson<EdlCaptions>(ctx, out, "edl.captions");
      const tracks = await outputJson<CaptionTracks>(ctx, out, "captions.tracks");
      const cands = await outputJson<CandidatesFile>(ctx, out, "captions.candidates");
      const base = await inputJson<EdlBase>(ctx, "edl.base");
      const total = editedDuration(base);
      const ids = edl.styles.map((st) => st.id);
      const ordered = edl.cues.every((c, i) => c.start_ms < c.end_ms && c.end_ms <= total && (i === 0 || edl.cues[i - 1]!.end_ms <= c.start_ms));
      const maxChars = out.defaults_taken.find((d) => d.key === "captions.max_chars")?.value as number | undefined;
      const long = maxChars === undefined ? [] : edl.cues.filter((c) => [...c.text].length > maxChars && c.text.includes(" "));
      const taken = (key: string, fallback: number) => {
        const v = out.defaults_taken.find((d) => d.key === key)?.value;
        return typeof v === "number" ? v : fallback;
      };
      const floor: ReadingFloor = { minMs: taken("captions.min_cue_ms", MIN_CUE_MS), perChar: taken("captions.ms_per_char", MS_PER_CHAR) };
      const short = edl.cues.filter((c) => dur(c) < floorMs(c.text, floor));
      const floorText = `the reading floor max(${floor.minMs} ms, characters x ${floor.perChar} ms)`;
      const shortList = short.slice(0, 5).map((c) => `${c.id} (${[...c.text].length} characters, ${dur(c)} ms < ${floorMs(c.text, floor)} ms)`).join(", ");
      const slot = cands.slots.find((x) => x.slot === "captions.style");
      const previewsOk = slot !== undefined && slot.candidates.length === ids.length && slot.candidates.every((c, i) => c.candidate_id === ids[i]);
      const previewFiles = slot ? await Promise.all(slot.candidates.map((c) => fileMatches(ctx, c.preview))) : [];
      const track = tracks.tracks[0];
      return [
        row("captions.styles", new Set(ids).size === ids.length && ids.length >= MIN_STYLES && ids.includes(edl.default_style), "blocker", `${ids.length} distinct styles (${ids.join(", ")}), default ${edl.default_style}`, "edl-captions#/styles"),
        row("captions.timing", edl.cues.length > 0 && ordered, "blocker", `${edl.cues.length} cues on the ${total} ms edited timeline, ordered and non-overlapping`, "edl-captions#/cues"),
        row("captions.length", long.length === 0, "major", long.length === 0 ? `every cue fits ${maxChars ?? "?"} characters` : `${long.length} cues longer than ${maxChars} characters: ${long.map((c) => c.id).join(", ")}`, "edl-captions#/cues"),
        row("captions.readability", short.length === 0, "major", short.length === 0 ? `every cue holds ${floorText}` : `${short.length} cues under ${floorText}: ${shortList}${short.length > 5 ? ` and ${short.length - 5} more` : ""}`, "edl-captions#/cues"),
        row("captions.previews", previewsOk && previewFiles.every(Boolean), "blocker", `${slot?.candidates.length ?? 0} candidates in slot captions.style with preview frames on the owner's video`, "captions-candidates#/slots/0"),
        row("captions.track", track !== undefined && track.language === edl.language && track.cue_count === edl.cues.length && (await fileMatches(ctx, track.file)), "major", track ? `${track.format} track ${track.language} with ${track.cue_count} of ${edl.cues.length} cues` : "no caption track", "captions-tracks#/tracks/0"),
      ];
    });
  },
};

export default runner;
