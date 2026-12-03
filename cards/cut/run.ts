// cut (C11, WS4a): transcribes source.recording in the video's language (never auto-detected) with the pinned C9
// transcribe defaults, finds pauses and filler words, lets the worker confirm or keep each candidate and propose
// retakes, applies the owner's edits (restore, re-request; AC25), and writes edl.base (every removed range with a
// reason, segments in source order), transcript.raw and audio.preview.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CardContext, CardRunner, CheckRow, EdlBase, EdlCover, EdlRange, EdlRemoved, EdlSegment, EdlShortsWindow, OwnerEdit, ToolDetectPausesOut, ToolTranscribeOut } from "@studio/contracts";
import { canonicalJson } from "@studio/contracts/canonical";
import { TRANSCRIBE_DEFAULTS } from "@studio/contracts/transcribe-defaults";
import { CardRun, cardMachineChecks, inputJson, inputOf, outputJson, row, sideJson } from "../preflight/ws4a-kit.ts";
import type { PreflightReport } from "../preflight/run.ts";
import { CUT_WORK_SCHEMA, cutPrompt, type CutWork, type PromptEdit } from "./prompt.ts";

/** transcript-raw/1 (role transcript.raw, change 012): the transcribe tool output, source timeline. */
export type TranscriptRaw = Omit<ToolTranscribeOut, "schema"> & { schema: "transcript-raw/1" };

/** A kept range shorter than this between two removals is not kept; the later removal starts where the earlier ends. */
export const MIN_SEGMENT_MS = 300;
/** A padded pause shorter than this is not worth a cut. */
export const MIN_PAUSE_REMOVAL_MS = 200;
/** Worker-proposed removals shorter than this are rejected. */
export const MIN_EXTRA_MS = 100;
/** The cut must keep at least this share of the recording (guards against an over-eager worker). */
export const MIN_KEPT_RATIO = 0.3;
export const COVER_MS = 400;
export const SHORTS_MIN_MS = 12_000;
export const SHORTS_MAX_MS = 59_000;
/** audio.preview is a quick listen of the cut, not the master (the audio card owns the order's target). */
export const PREVIEW_TARGET_LUFS = -16;
export const PREVIEW_TRUE_PEAK_DBTP = -1.5;

/** Filler words per base language tag (detect-pauses matches them case-insensitively without punctuation). */
export const FILLERS: Record<string, string[]> = {
  en: ["um", "uh", "er", "erm", "ah", "hmm"],
  ko: ["음", "어", "아", "으음"],
  ja: ["えー", "えっと", "あのー"],
};

const DECISIONS_FILE = "cut-decisions.json";
const EDL_BASE_FILE = "edl-base.json";

interface Range {
  src_in_ms: number;
  src_out_ms: number;
}

export interface Candidate extends Range {
  id: string;
  kind: "silence" | "filler";
  reason: string;
}

/** cut-decisions.json: what the card decided and why, read by machineChecks and the cut timeline (side file). */
export interface CutDecisions {
  schema: "cut-decisions/1";
  candidates: Candidate[];
  kept: { id: string; reason: string }[];
  restored: { target_id: string; range: Range }[];
  rerequested: { target_id: string; range: Range; note: string | null }[];
  stale_edits: { id: string; kind: OwnerEdit["kind"]; target_id: string; why: string }[];
  rejected: string[];
  summary: string;
}

const overlaps = (a: Range, b: Range) => a.src_in_ms < b.src_out_ms && b.src_in_ms < a.src_out_ms;

/** Removal candidates on the source timeline, non-overlapping, in source order, ids rm_1..rm_K (stable per input). */
export function candidatesFrom(pauses: Omit<ToolDetectPausesOut, "schema">, durationMs: number, padMs: number): Candidate[] {
  const clamp = (v: number) => Math.max(0, Math.min(durationMs, v));
  const raw = [
    ...pauses.silences.map((p) => ({
      a: clamp(p.start_ms <= 0 ? 0 : p.start_ms + padMs),
      b: clamp(p.end_ms >= durationMs ? durationMs : p.end_ms - padMs),
      kind: "silence" as const,
      reason: `pause of ${p.end_ms - p.start_ms} ms`,
      min: MIN_PAUSE_REMOVAL_MS,
    })),
    ...pauses.fillers.map((f) => ({ a: clamp(f.start_ms), b: clamp(f.end_ms), kind: "filler" as const, reason: `filler word "${f.text}"`, min: 1 })),
  ]
    .filter((r) => r.b - r.a >= r.min)
    .sort((x, y) => x.a - y.a || x.b - y.b);
  const out: Candidate[] = [];
  for (const r of raw) {
    const prev = out[out.length - 1];
    let a = r.a;
    if (prev) a = Math.max(a, prev.src_out_ms) - prev.src_out_ms < MIN_SEGMENT_MS ? prev.src_out_ms : a;
    else if (a < MIN_SEGMENT_MS) a = 0;
    const b = durationMs - r.b < MIN_SEGMENT_MS ? durationMs : r.b;
    if (b <= a) continue;
    out.push({ id: `rm_${out.length + 1}`, src_in_ms: a, src_out_ms: b, kind: r.kind, reason: r.reason });
  }
  return out;
}

/** Kept segments between the removed ranges, in source order, ids seg_1..seg_n. */
export function segmentsFrom(removed: Range[], durationMs: number): EdlSegment[] {
  const sorted = [...removed].sort((x, y) => x.src_in_ms - y.src_in_ms || x.src_out_ms - y.src_out_ms);
  const kept: EdlSegment[] = [];
  let at = 0;
  for (const r of sorted) {
    if (r.src_in_ms > at) kept.push({ id: `seg_${kept.length + 1}`, src_in_ms: at, src_out_ms: r.src_in_ms });
    at = Math.max(at, r.src_out_ms);
  }
  if (durationMs > at) kept.push({ id: `seg_${kept.length + 1}`, src_in_ms: at, src_out_ms: durationMs });
  return kept;
}

/** The edl.base the owner looked at (this card's last written output), when it is of the same recording. */
async function previousBase(ctx: CardContext): Promise<EdlBase | null> {
  const path = join(ctx.dataDir, "cards", "cut", EDL_BASE_FILE);
  if (!existsSync(path)) return null;
  try {
    const base = JSON.parse(await readFile(path, "utf8")) as EdlBase;
    return base.schema === "edl-base/1" && base.source.sha256 === inputOf(ctx, "source.recording").sha256 ? base : null;
  } catch {
    return null;
  }
}

interface ResolvedEdits {
  restores: { target_id: string; range: Range }[];
  rerequests: { target_id: string; range: Range; note: string | null }[];
  stale: CutDecisions["stale_edits"];
}

/**
 * Resolves owner edit targets to source ranges. rm_<n> of a detected candidate resolves through the stable
 * candidate numbering (so edits of earlier orders keep their meaning); other rm_<n> and every seg_<n> resolve
 * through the edl.base the owner looked at. Anything else is stale and recorded.
 */
export function resolveEdits(edits: OwnerEdit[], candidates: Candidate[], previous: EdlBase | null): ResolvedEdits {
  const out: ResolvedEdits = { restores: [], rerequests: [], stale: [] };
  const ordered = [...edits].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  for (const e of ordered) {
    const stale = (why: string) => out.stale.push({ id: e.id, kind: e.kind, target_id: e.target_id, why });
    let range: Range | null = null;
    if (e.target_id.startsWith("rm_")) {
      const found = candidates.find((c) => c.id === e.target_id) ?? previous?.removed.find((r) => r.id === e.target_id);
      range = found ? { src_in_ms: found.src_in_ms, src_out_ms: found.src_out_ms } : null;
    } else {
      if (e.kind === "restore") {
        stale("restore targets removed ranges (rm_<n>); a segment is already kept");
        continue;
      }
      const seg = previous?.segments.find((s) => s.id === e.target_id);
      range = seg ? { src_in_ms: seg.src_in_ms, src_out_ms: seg.src_out_ms } : null;
    }
    if (!range) {
      stale(`${e.target_id} is not in the current candidates or the last edl.base`);
      continue;
    }
    if (e.kind === "restore") out.restores.push({ target_id: e.target_id, range });
    else out.rerequests.push({ target_id: e.target_id, range, note: e.note });
  }
  return out;
}

/** Shorts window candidates: consecutive kept segments of SHORTS_MIN_MS..SHORTS_MAX_MS kept time. */
export function shortsWindows(segments: EdlSegment[], sentences: { start_ms: number; end_ms: number; text: string }[], count: number): EdlShortsWindow[] {
  const out: { start: number; end: number; kept: number }[] = [];
  let i = 0;
  while (i < segments.length) {
    const start = segments[i]!.src_in_ms;
    let kept = 0;
    let j = i;
    while (j < segments.length && kept + (segments[j]!.src_out_ms - segments[j]!.src_in_ms) <= SHORTS_MAX_MS) {
      kept += segments[j]!.src_out_ms - segments[j]!.src_in_ms;
      j++;
      if (kept >= SHORTS_MIN_MS) break;
    }
    if (j === i) {
      i++;
      continue;
    }
    if (kept >= SHORTS_MIN_MS) out.push({ start, end: segments[j - 1]!.src_out_ms, kept });
    i = j;
  }
  return out
    .map((w) => ({ ...w, hook: sentences.find((t) => t.end_ms > w.start && t.start_ms < w.end)?.text.trim() ?? "" }))
    .map((w) => ({ ...w, score: Math.max(0, Math.min(100, Math.round(50 + (w.hook.length > 0 ? 20 : 0) + 30 * Math.min(1, w.kept / 30_000)))) }))
    .sort((a, b) => b.score - a.score || a.start - b.start)
    .slice(0, Math.max(0, count))
    .sort((a, b) => a.start - b.start)
    .map((w, n) => ({ id: `sw_${n + 1}`, src_in_ms: w.start, src_out_ms: w.end, hook: w.hook, score: w.score }));
}

function isRange(v: unknown, durationMs: number): v is EdlRange {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return Number.isInteger(r.src_in_ms) && Number.isInteger(r.src_out_ms) && (r.src_in_ms as number) >= 0 && (r.src_in_ms as number) < (r.src_out_ms as number) && (r.src_out_ms as number) <= durationMs;
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const report = await s.inputJson<PreflightReport>("preflight.report");
    const source = s.input("source.recording");
    const duration = report.source.duration_ms;
    const language = ctx.settings.transcribe_language;
    const previous = ctx.ownerEdits.length > 0 ? await previousBase(ctx) : null;

    const transcribed = await s.tool("transcribe", { ...TRANSCRIBE_DEFAULTS, schema: "tool.transcribe.in/1", audio: source.path, language });
    const { schema: _t, ...words } = transcribed;
    const raw = await s.emitJson("transcript.raw", "transcript-raw.json", { ...words, schema: "transcript-raw/1" } satisfies TranscriptRaw);

    const minSilence = s.takeDefault("cut.min_silence_ms", 700, "pauses of 700 ms or more are cut (finish standard pacing)");
    const threshold = s.takeDefault("cut.silence_threshold_db", -50, "-50 dBFS separates room tone from speech on a close mic");
    const pad = s.takeDefault("cut.pause_pad_ms", 150, "150 ms of each pause stays so cuts do not clip breaths and word ends");
    const base = language.split("-")[0]!;
    const fillers = s.takeDefault("cut.fillers", FILLERS[base] ?? [], FILLERS[base] ? `filler words of ${base}` : `no filler list for ${language}; only pauses are cut`);
    const pauses = await s.tool("detect-pauses", { schema: "tool.detect-pauses.in/1", audio: source.path, words: s.abs(raw.path), min_silence_ms: minSilence, silence_threshold_db: threshold, fillers });
    const { schema: _p, ...found } = pauses;
    const candidates = candidatesFrom(found, duration, pad);
    const edits = resolveEdits(ctx.ownerEdits, candidates, previous);

    const promptEdits: PromptEdit[] = [
      ...edits.restores.map((r) => ({ kind: "restore" as const, target_id: r.target_id, range: r.range, note: null })),
      ...edits.rerequests.map((r) => ({ kind: "rerequest" as const, target_id: r.target_id, range: r.range, note: r.note })),
    ];
    const work = await s.work<CutWork>(cutPrompt(ctx, { durationMs: duration, language, sentences: words.segments, candidates, edits: promptEdits }), CUT_WORK_SCHEMA);

    const rejected: string[] = [];
    const decisions = new Map<string, CutWork["decisions"][number]>();
    for (const d of work.decisions) {
      if (candidates.some((c) => c.id === d.id)) decisions.set(d.id, d);
      else rejected.push(`decision for unknown candidate ${d.id}`);
    }
    const restored = (r: Range) => edits.restores.some((x) => overlaps(x.range, r));
    const rerequestOf = (r: Range) => edits.rerequests.find((x) => overlaps(x.range, r));

    const kept: CutDecisions["kept"] = [];
    const removed: Omit<EdlRemoved, "id">[] = [];
    const removedIds: string[] = [];
    for (const c of candidates) {
      const d = decisions.get(c.id);
      if (restored(c)) {
        kept.push({ id: c.id, reason: "restored by the owner" });
        continue;
      }
      if (d && !d.remove) {
        kept.push({ id: c.id, reason: d.reason.trim() || "kept by the cut worker" });
        continue;
      }
      const again = rerequestOf(c);
      const why = [c.reason, d?.reason.trim() ? d.reason.trim() : null, again ? `re-decided after the owner's re-request${again.note ? `: ${again.note}` : ""}` : null].filter(Boolean).join("; ");
      removed.push({ src_in_ms: c.src_in_ms, src_out_ms: c.src_out_ms, kind: c.kind, reason: why });
      removedIds.push(c.id);
    }

    const extras = work.extra_removals
      .filter((x) => {
        const bad =
          x.src_in_ms < 0 || x.src_out_ms > duration || x.src_out_ms - x.src_in_ms < MIN_EXTRA_MS ? `outside 0..${duration} ms or shorter than ${MIN_EXTRA_MS} ms`
          : x.reason.trim().length === 0 ? "no reason"
          : restored(x) ? "overlaps a range the owner restored"
          : removed.some((r) => r.src_in_ms <= x.src_in_ms && x.src_out_ms <= r.src_out_ms) ? "already removed"
          : null;
        if (bad) rejected.push(`extra removal ${x.src_in_ms}-${x.src_out_ms} ${x.kind}: ${bad}`);
        return bad === null;
      })
      .sort((a, b) => a.src_in_ms - b.src_in_ms || a.src_out_ms - b.src_out_ms);
    extras.forEach((x, i) => {
      const again = rerequestOf(x);
      removed.push({ src_in_ms: x.src_in_ms, src_out_ms: x.src_out_ms, kind: x.kind, reason: again ? `${x.reason.trim()}; after the owner's re-request${again.note ? `: ${again.note}` : ""}` : x.reason.trim() });
      removedIds.push(`rm_${candidates.length + i + 1}`);
    });
    const removedList: EdlRemoved[] = removed
      .map((r, i) => ({ id: removedIds[i]!, ...r }))
      .sort((a, b) => a.src_in_ms - b.src_in_ms || a.src_out_ms - b.src_out_ms || a.id.localeCompare(b.id));

    const kept_segments = segmentsFrom(removedList, duration);
    if (kept_segments.length === 0) throw new Error("cut: nothing is left after the removals");
    const segments = kept_segments as [EdlSegment, ...EdlSegment[]];

    const coldOpen = s.takeDefault<unknown>("cut.cold_open", null, "the order sets no cold open; the video starts at the first kept segment");
    const cold_open: EdlRange | null = isRange(coldOpen, duration) ? { src_in_ms: coldOpen.src_in_ms, src_out_ms: coldOpen.src_out_ms } : null;
    const coverKind = s.takeDefault<EdlCover["kind"]>("cut.cover_kind", "punch_in", "a 400 ms punch-in hides each jump cut");
    const covers: EdlCover[] = [];
    let edited = cold_open ? cold_open.src_out_ms - cold_open.src_in_ms : 0;
    if (cold_open) covers.push({ at_ms: edited, duration_ms: COVER_MS, kind: coverKind });
    for (const seg of segments.slice(0, -1)) {
      edited += seg.src_out_ms - seg.src_in_ms;
      covers.push({ at_ms: edited, duration_ms: COVER_MS, kind: coverKind });
    }
    const shorts = shortsWindows(segments, words.segments, ctx.settings.shorts_count);

    const edl: EdlBase = { schema: "edl-base/1", source: { sha256: source.sha256, duration_ms: duration }, segments, removed: removedList, covers, cold_open, shorts };
    const baseOut = await s.emitJson("edl.base", EDL_BASE_FILE, edl);
    const decisionsFile: CutDecisions = { schema: "cut-decisions/1", candidates, kept, restored: edits.restores, rerequested: edits.rerequests, stale_edits: edits.stale, rejected, summary: work.summary };
    await s.writeJson(s.rel(DECISIONS_FILE), decisionsFile);

    const preview = await s.tool("audio-process", {
      schema: "tool.audio-process.in/1",
      source: source.path,
      edl_base: s.abs(baseOut.path),
      target_lufs: PREVIEW_TARGET_LUFS,
      true_peak_dbtp: PREVIEW_TRUE_PEAK_DBTP,
      denoise: "off",
      ducking: [],
      output: "audio-preview.wav",
    });
    await s.emitFile("audio.preview", preview.master.path);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return cardMachineChecks(ctx, out, async () => {
      const base = await outputJson<EdlBase>(ctx, out, "edl.base");
      const raw = await outputJson<TranscriptRaw>(ctx, out, "transcript.raw");
      const decisions = await sideJson<CutDecisions>(ctx, DECISIONS_FILE);
      const report = await inputJson<PreflightReport>(ctx, "preflight.report");
      const recording = inputOf(ctx, "source.recording");
      const duration = base.source.duration_ms;
      const rows: CheckRow[] = [];

      const ordered = base.segments.every((seg, i) => seg.src_in_ms < seg.src_out_ms && seg.src_out_ms <= duration && (i === 0 || base.segments[i - 1]!.src_out_ms <= seg.src_in_ms));
      rows.push(row("cut.segments_ordered", ordered, "blocker", `${base.segments.length} kept segments, each non-empty and in source order (never reordered, AC25)`, "edl-base#/segments"));
      const segIds = base.segments.map((s) => s.id);
      rows.push(row("cut.segment_ids", new Set(segIds).size === segIds.length, "blocker", `segment ids ${segIds.join(", ")}`, "edl-base#/segments"));
      const rmIds = base.removed.map((r) => r.id);
      rows.push(row("cut.removed_ids", new Set(rmIds).size === rmIds.length, "blocker", `${rmIds.length} removed ids, all distinct`, "edl-base#/removed"));
      const noReason = base.removed.filter((r) => r.reason.trim().length === 0).map((r) => r.id);
      rows.push(row("cut.removed_reasons", noReason.length === 0, "blocker", noReason.length === 0 ? `all ${base.removed.length} removed ranges carry a reason (AC25)` : `no reason: ${noReason.join(", ")}`, "edl-base#/removed"));

      // Every second the cut drops must be inside a removed range with its reason.
      const gaps: Range[] = [];
      let at = 0;
      for (const seg of base.segments) {
        if (seg.src_in_ms > at) gaps.push({ src_in_ms: at, src_out_ms: seg.src_in_ms });
        at = Math.max(at, seg.src_out_ms);
      }
      if (duration > at) gaps.push({ src_in_ms: at, src_out_ms: duration });
      const uncovered = gaps.filter((g) => !coveredBy(g, base.removed));
      rows.push(row("cut.removals_explained", uncovered.length === 0, "blocker", uncovered.length === 0 ? `${gaps.length} dropped ranges, each covered by removed[]` : `dropped without a removed entry: ${uncovered.map((g) => `${g.src_in_ms}-${g.src_out_ms}`).join(", ")}`, "edl-base#/removed"));
      const segsCoverRemoved = base.removed.every((r) => !base.segments.some((seg) => overlaps(seg, r)));
      rows.push(row("cut.removed_not_kept", segsCoverRemoved, "blocker", "no removed range overlaps a kept segment", "edl-base#/removed"));

      const restoredBack = decisions.restored.filter((r) => base.removed.some((x) => overlaps(x, r.range)));
      rows.push(row("cut.owner_restores", restoredBack.length === 0, "blocker", restoredBack.length === 0 ? `${decisions.restored.length} owner restores kept` : `removed again: ${restoredBack.map((r) => r.target_id).join(", ")}`, "cut-decisions#/restored"));
      rows.push(row("cut.owner_edits_resolved", decisions.stale_edits.length === 0, "minor", decisions.stale_edits.length === 0 ? `${ctx.ownerEdits.length} owner edits resolved` : decisions.stale_edits.map((e) => `${e.kind} ${e.target_id}: ${e.why}`).join("; "), "cut-decisions#/stale_edits"));
      rows.push(row("cut.worker_answer", decisions.rejected.length === 0, "minor", decisions.rejected.length === 0 ? "every worker decision applied" : decisions.rejected.join("; "), "cut-decisions#/rejected"));

      rows.push(row("cut.source", base.source.sha256 === recording.sha256 && duration === report.source.duration_ms, "blocker", `edl.base source ${base.source.sha256} ${duration} ms vs recording ${recording.sha256} ${report.source.duration_ms} ms`, "edl-base#/source"));
      const keptMs = base.segments.reduce((n, seg) => n + seg.src_out_ms - seg.src_in_ms, 0);
      rows.push(row("cut.kept_ratio", keptMs >= MIN_KEPT_RATIO * duration, "major", `kept ${keptMs} of ${duration} ms (at least ${MIN_KEPT_RATIO * 100}%)`, "edl-base#/segments"));
      const joints = base.segments.length - 1 + (base.cold_open ? 1 : 0);
      rows.push(row("cut.covers", base.covers.length === joints, "major", `${base.covers.length} covers for ${joints} jump cuts`, "edl-base#/covers"));
      rows.push(row("cut.transcript_language", raw.language === ctx.settings.transcribe_language, "blocker", `transcript.raw language ${raw.language}, video language ${ctx.settings.transcribe_language} (never auto-detected)`, "transcript-raw#/language"));
      rows.push(transcriptResplitsRow(raw.resplits));
      rows.push(row("cut.transcript_versions", canonicalJson(raw.versions) === canonicalJson(TRANSCRIBE_DEFAULTS.versions), "blocker", `transcribe model ${raw.versions.model}@${raw.versions.hf_revision} (C9 defaults)`, "transcript-raw#/versions"));
      return rows;
    });
  },
};

/** How many transcribe re-splits a row detail lists; the rest are counted. */
const RESPLITS_SHOWN = 5;

/**
 * The transcribe tool's re-split repetition loops (change 019) for the owner. Minor: a loop too short to split also
 * fails the tool's own compression-ratio check (row tool.transcribe), which carries the weight.
 */
export function transcriptResplitsRow(resplits: TranscriptRaw["resplits"]): CheckRow {
  const stuck = resplits.filter((r) => r.split_ms === null);
  const told = resplits.slice(0, RESPLITS_SHOWN).map((r) =>
    `chunk ${r.chunk_index} ${r.start_ms}-${r.end_ms} ms (ratio ${r.compression_ratio}) ${r.split_ms === null ? "too short to split" : `split at ${r.split_ms} ms`}`,
  );
  if (resplits.length > RESPLITS_SHOWN) told.push(`and ${resplits.length - RESPLITS_SHOWN} more`);
  const detail = resplits.length === 0 ? "no transcribe decode looped" : `${resplits.length} looping transcribe decodes re-split and decoded again: ${told.join("; ")}`;
  return row("cut.transcript_resplits", stuck.length === 0, "minor", detail, "transcript-raw#/resplits");
}

/** True when `gap` lies inside the union of `ranges`. */
function coveredBy(gap: Range, ranges: Range[]): boolean {
  let at = gap.src_in_ms;
  for (const r of [...ranges].sort((a, b) => a.src_in_ms - b.src_in_ms)) {
    if (r.src_in_ms > at) break;
    at = Math.max(at, r.src_out_ms);
    if (at >= gap.src_out_ms) return true;
  }
  return at >= gap.src_out_ms;
}

export default runner;
