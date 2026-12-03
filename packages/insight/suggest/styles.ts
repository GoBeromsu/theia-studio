// Edit-style candidates (AC16 "편집 스타일 후보"): speech rate, hook length and caption density measured on the
// automatic captions of outlier videos (median over at least MIN_SUPPORT videos), with the owner's own median when
// the owner's captions are stored. Values: speech_rate in words per minute of speech, hook_length in seconds,
// caption_density as the share of runtime with captions on screen (0..1).
import { readCaptions } from "../patterns/captions.ts";
import type { MyVideo, ScoredRefVideo } from "../patterns/data.ts";
import { link, type EvidenceLink, type EvidenceMetric } from "../patterns/evidence.ts";
import { MIN_SUPPORT } from "../patterns/patterns.ts";
import { captionCoverage, hookLengthMs, speechRateWpm } from "../patterns/speech.ts";
import { median, round, stableId } from "../patterns/text.ts";

export type StyleKind = "speech_rate" | "hook_length" | "caption_density";
export const STYLE_KINDS: StyleKind[] = ["speech_rate", "hook_length", "caption_density"];

export interface StyleEvidence {
  rank: number;
  basis: "outlier_captions";
  unit: "words_per_minute" | "seconds" | "share_of_runtime";
  links: EvidenceLink[];
  /** The owner's median for the same measure, or null without stored captions of the owner's videos. */
  mine_median: number | null;
}

export interface StyleCandidate {
  id: string;
  kind: StyleKind;
  value: number;
  rationale: string;
  evidence: StyleEvidence;
}

interface Measures {
  speech_rate: number | null;
  hook_length: number | null;
  caption_density: number | null;
}

const SPEC: Record<StyleKind, { metric: EvidenceMetric; unit: StyleEvidence["unit"]; digits: number; text: (v: number) => string; what: string }> = {
  speech_rate: { metric: "speech_rate_wpm", unit: "words_per_minute", digits: 1, text: (v) => `${v.toFixed(1)} words per minute`, what: "Speak at about" },
  hook_length: { metric: "hook_length_s", unit: "seconds", digits: 1, text: (v) => `${v.toFixed(1)} s`, what: "Keep the hook to about" },
  caption_density: { metric: "caption_density", unit: "share_of_runtime", digits: 3, text: (v) => `${Math.round(v * 100)}% of the runtime`, what: "Have captions on screen for about" },
};

async function measure(youtubeVideoId: string, durationMs: number | null, dataRoot: string): Promise<Measures | null> {
  const full = await readCaptions(dataRoot, youtubeVideoId, "full");
  const hook = await readCaptions(dataRoot, youtubeVideoId, "hook");
  if (!full || !hook) return null;
  const hookMs = hookLengthMs(hook.segments);
  return {
    speech_rate: speechRateWpm(full.segments),
    hook_length: hookMs === null ? null : hookMs / 1000,
    caption_density: captionCoverage(full.segments, durationMs),
  };
}

export async function styleCandidates(scored: ScoredRefVideo[], mine: MyVideo[], dataRoot: string): Promise<StyleCandidate[]> {
  const outliers: { video: ScoredRefVideo; m: Measures }[] = [];
  for (const video of scored.filter((v) => v.outlier)) {
    const m = await measure(video.youtube_video_id, video.duration_ms, dataRoot);
    if (m) outliers.push({ video, m });
  }
  const own: { video: MyVideo; m: Measures }[] = [];
  for (const video of mine) {
    const m = await measure(video.youtube_video_id, video.duration_ms, dataRoot);
    if (m) own.push({ video, m });
  }

  const out: StyleCandidate[] = [];
  for (const kind of STYLE_KINDS) {
    const spec = SPEC[kind];
    const values = outliers.filter((o) => o.m[kind] !== null).map((o) => ({ video: o.video, value: round(o.m[kind] as number, spec.digits) }));
    if (values.length < MIN_SUPPORT) continue;
    const value = round(median(values.map((v) => v.value)), spec.digits);
    const mineValues = own.filter((o) => o.m[kind] !== null).map((o) => ({ video: o.video, value: round(o.m[kind] as number, spec.digits) }));
    const mineMedian = mineValues.length > 0 ? round(median(mineValues.map((v) => v.value)), spec.digits) : null;
    const links = [
      ...values.map((v) => link(v.video.youtube_video_id, "outlier", spec.metric, v.value)),
      ...mineValues.map((v) => link(v.video.youtube_video_id, "mine", spec.metric, v.value, { baseline: value })),
    ];
    const lo = Math.min(...values.map((v) => v.value));
    const hi = Math.max(...values.map((v) => v.value));
    const minePart = mineMedian === null ? " No captions of your videos stored yet to compare." : ` Your videos: ${spec.text(mineMedian)} (${mineValues.length} video(s)).`;
    out.push({
      id: stableId("style", kind),
      kind,
      value,
      rationale: `${spec.what} ${spec.text(value)}: the median of ${values.length} outlier videos with captions (${spec.text(lo)} to ${spec.text(hi)}).${minePart}`,
      evidence: { rank: out.length + 1, basis: "outlier_captions", unit: spec.unit, links, mine_median: mineMedian },
    });
  }
  return out;
}
