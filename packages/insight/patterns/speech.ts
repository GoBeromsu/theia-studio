// Numbers read off caption timing (deterministic statistics, no model): hook length, speech rate and caption
// coverage. Auto-caption text only counts as words; its meaning is never acted on (R10).
import type { CaptionSegment } from "./captions.ts";
import { hasQuestion, words } from "./text.ts";

/** A gap of at least this long between two caption segments is a pause. */
export const PAUSE_MS = 1500;
/** The hook is at least this long: a breath right after the first words does not end it. */
export const MIN_HOOK_MS = 3000;
/** "Early" in the hook: the first 15 s. */
export const EARLY_MS = 15_000;

/** Speech intervals: segments merged across gaps shorter than PAUSE_MS. */
export function speechIntervals(segments: CaptionSegment[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const s of [...segments].sort((a, b) => a.start_ms - b.start_ms)) {
    const last = out[out.length - 1];
    if (last && s.start_ms - last.end < PAUSE_MS) last.end = Math.max(last.end, s.end_ms);
    else out.push({ start: s.start_ms, end: s.end_ms });
  }
  return out;
}

/**
 * Hook length: from 0 to the end of the opening speech, i.e. the first pause that starts after MIN_HOOK_MS, within
 * the 60 s hook window. No pause = the whole window that has speech. null without captions.
 */
export function hookLengthMs(hook: CaptionSegment[]): number | null {
  const intervals = speechIntervals(hook);
  if (intervals.length === 0) return null;
  for (const interval of intervals) if (interval.end >= MIN_HOOK_MS) return interval.end;
  return (intervals[intervals.length - 1] as { end: number }).end;
}

/** Words per minute of speech (pauses of PAUSE_MS or more excluded). null without speech. */
export function speechRateWpm(full: CaptionSegment[]): number | null {
  const spoken = speechIntervals(full).reduce((sum, i) => sum + (i.end - i.start), 0);
  const count = full.reduce((sum, s) => sum + words(s.text).length, 0);
  return spoken > 0 && count > 0 ? (count * 60_000) / spoken : null;
}

/** Share of the video's runtime with captions on screen, 0..1. null without a duration or captions. */
export function captionCoverage(full: CaptionSegment[], durationMs: number | null): number | null {
  if (!durationMs || durationMs <= 0 || full.length === 0) return null;
  const covered = speechIntervals(full).reduce((sum, i) => sum + (Math.min(i.end, durationMs) - Math.min(i.start, durationMs)), 0);
  return Math.min(1, covered / durationMs);
}

/** Start of the first segment that says one of `terms` (lower-case words), or null. */
export function firstTermAtMs(hook: CaptionSegment[], terms: string[]): number | null {
  const wanted = new Set(terms);
  for (const s of hook) if (words(s.text).some((w) => wanted.has(w))) return s.start_ms;
  return null;
}

/**
 * Start of the first question in the hook. Rolling ASR captions have one word per segment and no punctuation, so a
 * question word counts as a question.
 */
export function firstQuestionAtMs(hook: CaptionSegment[]): number | null {
  for (const s of hook) if (hasQuestion(s.text)) return s.start_ms;
  return null;
}
