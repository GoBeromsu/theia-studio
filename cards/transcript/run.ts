// transcript (C11, WS4a): turns transcript.raw into transcript.final, one cue per spoken transcript.raw segment on
// the source timeline, with the worker's corrections applied. The owner's re-order note and earlier fix lists go
// to the worker. Machine checks: cue count and timing unchanged, language kept, every correction bounded.
import type { CaptionCue, CardRunner, CheckRow, LanguageTag } from "@studio/contracts";
import { CardRun, cardMachineChecks, inputJson, outputJson, row, sideJson } from "../preflight/ws4a-kit.ts";
import type { TranscriptRaw } from "../cut/run.ts";
import { TRANSCRIPT_WORK_SCHEMA, transcriptPrompt, type TranscriptWork } from "./prompt.ts";

/** A correction may change at most this share of a cue (edit distance over the longer text). */
export const MAX_EDIT_RATIO = 0.5;

/** transcript-final/1 (role transcript.final, change 012). */
export interface TranscriptFinal {
  schema: "transcript-final/1";
  language: LanguageTag;
  /** Source-timeline cues, one per transcript.raw segment with text, ids cue_1..cue_n. */
  cues: CaptionCue[];
  /** Applied corrections, in cue order. */
  corrections: { cue_id: string; before: string; after: string; reason: string }[];
}

interface TranscriptReview {
  schema: "transcript-review/1";
  summary: string;
  rejected: string[];
}

const REVIEW_FILE = "transcript-review.json";

/** The uncorrected cues of a transcript.raw. */
export function baseCues(raw: Pick<TranscriptRaw, "segments">): CaptionCue[] {
  return raw.segments
    .map((seg) => ({ start_ms: seg.start_ms, end_ms: seg.end_ms, text: seg.text.trim() }))
    .filter((seg) => seg.text.length > 0)
    .map((seg, i) => ({ id: `cue_${i + 1}`, ...seg }));
}

/** Levenshtein distance over code points divided by the longer length (0 = same, 1 = all different). */
export function editRatio(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  if (x.length === 0 && y.length === 0) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[y.length]! / Math.max(x.length, y.length);
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const raw = await s.inputJson<TranscriptRaw>("transcript.raw");
    const cues = baseCues(raw);
    const flagged = raw.words.filter((w) => w.flags.length > 0).map((w) => `[${w.start_ms}-${w.end_ms}] ${w.text} (${w.flags.join(", ")})`);
    const work = await s.work<TranscriptWork>(transcriptPrompt(ctx, raw.language, cues, flagged, MAX_EDIT_RATIO), TRANSCRIPT_WORK_SCHEMA);

    const rejected: string[] = [];
    const applied = new Map<string, { after: string; reason: string }>();
    for (const c of work.corrections) {
      const cue = cues.find((q) => q.id === c.cue_id);
      const after = c.text.trim();
      const bad =
        !cue ? "no such cue"
        : applied.has(c.cue_id) ? "corrected twice"
        : after.length === 0 ? "empty text"
        : after === cue.text ? "no change"
        : editRatio(cue.text, after) > MAX_EDIT_RATIO ? `changes more than ${MAX_EDIT_RATIO * 100}% of the cue`
        : null;
      if (bad) rejected.push(`${c.cue_id}: ${bad}`);
      else applied.set(c.cue_id, { after, reason: c.reason.trim() || "worker correction" });
    }
    const final: TranscriptFinal = {
      schema: "transcript-final/1",
      language: raw.language,
      cues: cues.map((c) => ({ ...c, text: applied.get(c.id)?.after ?? c.text })),
      corrections: cues.filter((c) => applied.has(c.id)).map((c) => ({ cue_id: c.id, before: c.text, after: applied.get(c.id)!.after, reason: applied.get(c.id)!.reason })),
    };
    await s.emitJson("transcript.final", "transcript-final.json", final);
    await s.writeJson(s.rel(REVIEW_FILE), { schema: "transcript-review/1", summary: work.summary, rejected } satisfies TranscriptReview);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return cardMachineChecks(ctx, out, async () => {
      const raw = await inputJson<TranscriptRaw>(ctx, "transcript.raw");
      const final = await outputJson<TranscriptFinal>(ctx, out, "transcript.final");
      const review = await sideJson<TranscriptReview>(ctx, REVIEW_FILE);
      const want = baseCues(raw);
      const rows: CheckRow[] = [];
      rows.push(row("transcript.schema", final.schema === "transcript-final/1", "blocker", `schema ${final.schema}`));
      rows.push(row("transcript.language", final.language === raw.language, "blocker", `language ${final.language}, transcript.raw ${raw.language}`, "transcript-final#/language"));
      const sameTiming = final.cues.length === want.length && final.cues.every((c, i) => c.id === want[i]!.id && c.start_ms === want[i]!.start_ms && c.end_ms === want[i]!.end_ms);
      rows.push(row("transcript.timing_unchanged", sameTiming, "blocker", `${final.cues.length} cues vs ${want.length} spoken transcript.raw segments, same ids and timing`, "transcript-final#/cues"));
      rows.push(row("transcript.text_present", final.cues.every((c) => c.text.trim().length > 0), "blocker", "every cue has text", "transcript-final#/cues"));
      const unexplained = final.cues.filter((c, i) => {
        const fix = final.corrections.find((x) => x.cue_id === c.id);
        const before = want[i]?.text;
        return fix ? fix.before !== before || fix.after !== c.text || editRatio(fix.before, fix.after) > MAX_EDIT_RATIO : c.text !== before;
      });
      rows.push(row("transcript.corrections_bounded", unexplained.length === 0, "major", unexplained.length === 0 ? `${final.corrections.length} corrections, each recorded and within ${MAX_EDIT_RATIO * 100}% of its cue` : `unrecorded or too large changes: ${unexplained.map((c) => c.id).join(", ")}`, "transcript-final#/corrections"));
      rows.push(row("transcript.worker_answer", review.rejected.length === 0, "minor", review.rejected.length === 0 ? "every worker correction applied" : `rejected: ${review.rejected.join("; ")}`, null));
      return rows;
    });
  },
};

export default runner;
