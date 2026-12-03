// Common patterns across outlier videos (AC12 pattern part, AC16 absorption row "공통 패턴, 훅"): title shape and
// length from ref_videos, hooks from the first 60 s of automatic captions. Deterministic counts and medians only;
// a pattern is reported when at least MIN_SUPPORT outliers share it, it covers at least half of them, and it is more
// common among outliers than among the other scored videos.
import type { DatabaseSync } from "node:sqlite";
import { readCaptions } from "./captions.ts";
import { scoredReferenceVideos, type ScoredRefVideo } from "./data.ts";
import { link, type EvidenceLink } from "./evidence.ts";
import { EARLY_MS, firstQuestionAtMs, firstTermAtMs, hookLengthMs } from "./speech.ts";
import { median, percent, round, stableId, terms, TITLE_FEATURES, titleLength, type TitleFeature } from "./text.ts";

export const MIN_SUPPORT = 2;
const MIN_SHARE = 0.5;

export interface FoundPattern {
  id: string;
  kind: "title" | "hook";
  key: string;
  summary: string;
  evidence: EvidenceLink[];
}

function pattern(kind: FoundPattern["kind"], key: string, summary: string, evidence: EvidenceLink[]): FoundPattern {
  return { id: stableId("pat", `${kind}:${key}`), kind, key, summary, evidence };
}

function shareOf<T>(items: T[], test: (item: T) => boolean): { hits: T[]; share: number } {
  const hits = items.filter(test);
  return { hits, share: items.length > 0 ? hits.length / items.length : 0 };
}

function versus(restHits: number, restCount: number): string {
  return restCount > 0 ? ` vs ${percent(restHits / restCount)} of ${restCount} other scored videos` : "";
}

function shared(hits: number, share: number, restShare: number | null): boolean {
  return hits >= MIN_SUPPORT && share >= MIN_SHARE && (restShare === null || share > restShare);
}

function seconds(ms: number): number {
  return round(ms / 1000, 1);
}

export function titlePatterns(scored: ScoredRefVideo[]): FoundPattern[] {
  const outliers = scored.filter((v) => v.outlier);
  const rest = scored.filter((v) => !v.outlier);
  if (outliers.length < MIN_SUPPORT) return [];
  const out: FoundPattern[] = [];
  for (const key of Object.keys(TITLE_FEATURES) as TitleFeature[]) {
    const { label, test } = TITLE_FEATURES[key];
    const { hits, share } = shareOf(outliers, (v) => test(v.title));
    const restHits = rest.filter((v) => test(v.title)).length;
    if (!shared(hits.length, share, rest.length > 0 ? restHits / rest.length : null)) continue;
    out.push(
      pattern(
        "title",
        key,
        `${hits.length} of ${outliers.length} outlier videos (${percent(share)}) have ${label}${versus(restHits, rest.length)}.`,
        hits.map((v) => link(v.youtube_video_id, "outlier", "outlier_score", v.score)),
      ),
    );
  }
  const lengths = outliers.map((v) => titleLength(v.title));
  const restPart = rest.length > 0 ? ` vs ${median(rest.map((v) => titleLength(v.title)))} for ${rest.length} other scored videos` : "";
  out.push(
    pattern(
      "title",
      "length",
      `Outlier titles run a median ${median(lengths)} characters (${Math.min(...lengths)}-${Math.max(...lengths)}, ${outliers.length} videos)${restPart}.`,
      outliers.map((v) => link(v.youtube_video_id, "outlier", "title_length", titleLength(v.title))),
    ),
  );
  return out;
}

interface Hooked {
  video: ScoredRefVideo;
  lengthMs: number;
  termAt: number | null;
  questionAt: number | null;
}

export async function hookPatterns(scored: ScoredRefVideo[], dataRoot: string): Promise<FoundPattern[]> {
  const hooked: Hooked[] = [];
  for (const video of scored.filter((v) => v.outlier)) {
    const hook = await readCaptions(dataRoot, video.youtube_video_id, "hook");
    const lengthMs = hook ? hookLengthMs(hook.segments) : null;
    if (!hook || lengthMs === null) continue;
    hooked.push({ video, lengthMs, termAt: firstTermAtMs(hook.segments, terms(video.title)), questionAt: firstQuestionAtMs(hook.segments) });
  }
  if (hooked.length < MIN_SUPPORT) return [];
  const lengths = hooked.map((h) => h.lengthMs);
  const out: FoundPattern[] = [
    pattern(
      "hook",
      "length",
      `Outlier hooks run a median ${seconds(median(lengths))} s before the first pause (${seconds(Math.min(...lengths))}-${seconds(Math.max(...lengths))} s, ${hooked.length} videos with captions).`,
      hooked.map((h) => link(h.video.youtube_video_id, "outlier", "hook_length_s", seconds(h.lengthMs))),
    ),
  ];
  const early = [
    { key: "title_term_early", at: (h: Hooked) => h.termAt, metric: "title_term_at_s" as const, text: "say a word of their title" },
    { key: "question_early", at: (h: Hooked) => h.questionAt, metric: "question_at_s" as const, text: "ask a question" },
  ];
  for (const e of early) {
    const { hits, share } = shareOf(hooked, (h) => {
      const at = e.at(h);
      return at !== null && at < EARLY_MS;
    });
    if (!shared(hits.length, share, null)) continue;
    out.push(
      pattern(
        "hook",
        e.key,
        `${hits.length} of ${hooked.length} outlier hooks (${percent(share)}) ${e.text} within the first ${EARLY_MS / 1000} s.`,
        hits.map((h) => link(h.video.youtube_video_id, "outlier", e.metric, seconds(e.at(h) as number))),
      ),
    );
  }
  return out;
}

/** All patterns: title shape and length, then hooks. */
export async function findPatterns(db: DatabaseSync, dataRoot: string): Promise<FoundPattern[]> {
  const scored = scoredReferenceVideos(db);
  return [...titlePatterns(scored), ...(await hookPatterns(scored, dataRoot))];
}
