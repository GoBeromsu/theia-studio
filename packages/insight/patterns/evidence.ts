// Evidence links (AC15): every pattern and suggestion names the video and the number it rests on. Links carry
// YouTube ids (stable across databases), so evidence_json is the same for the same fixtures; the C7 responses map
// them to ref_videos ids (evidence_video_ids).
import { round } from "./text.ts";

export type EvidenceRole = "outlier" | "reference" | "mine";

export type EvidenceMetric =
  | "outlier_score"
  | "views"
  | "ctr"
  | "title_length"
  | "hook_length_s"
  | "title_term_at_s"
  | "question_at_s"
  | "speech_rate_wpm"
  | "caption_density";

export interface EvidenceLink {
  youtube_video_id: string;
  url: string;
  role: EvidenceRole;
  metric: EvidenceMetric;
  value: number;
  /** What the value is compared with (bucket median views, CTR baseline), when there is one. */
  baseline?: number;
  /** CTR provenance (change 010): Analytics or owner input. */
  source?: "api" | "manual";
}

export function watchUrl(youtubeVideoId: string): string {
  return `https://www.youtube.com/watch?v=${youtubeVideoId}`;
}

export function link(youtubeVideoId: string, role: EvidenceRole, metric: EvidenceMetric, value: number, extra: Pick<EvidenceLink, "baseline" | "source"> = {}): EvidenceLink {
  return { youtube_video_id: youtubeVideoId, url: watchUrl(youtubeVideoId), role, metric, value: round(value, 4), ...extra };
}
