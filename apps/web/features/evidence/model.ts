// Evidence references (AC15): which video and which number backs an insight suggestion, a diagnosis or a card output.
// Pure helpers shared by EvidenceLinks and the /evidence detail screens.
import type { DiagnosisFinding, MyVideoStats, RefVideo } from "@studio/contracts";

export type EvidenceRef =
  /** A reference-channel video (TopicSuggestion, StyleSuggestion, Pattern evidence_video_ids); the number is its outlier score. */
  | { kind: "ref_video"; id: string }
  /** One of the owner's videos with the diagnosis metric that triggered a finding. */
  | { kind: "my_video"; youtube_video_id: string; metric: string; value: number; baseline: number | null };

export interface RefVideoEntry {
  video: RefVideo;
  channelTitle: string;
}

export interface EvidenceIndex {
  refVideos: ReadonlyMap<string, RefVideoEntry>;
  myVideos: ReadonlyMap<string, MyVideoStats>;
}

export const METRIC_LABEL: Record<string, string> = {
  score: "아웃라이어 점수",
  views: "조회수",
  impressions: "노출수",
  ctr: "클릭률",
  impressionsClickThroughRate: "클릭률",
  retention_30s: "30초 유지율",
  averageViewPercentage: "평균 시청 비율",
};

export const metricLabel = (metric: string): string => METRIC_LABEL[metric] ?? metric;

/** Formats a metric value the way the insight screens do: rates in %, scores as a multiple of the channel median. */
export function formatMetric(metric: string, value: number | null): string {
  if (value === null) return "없음";
  switch (metric) {
    case "score":
      return `${Number(value.toFixed(3))}배`;
    case "ctr":
    case "impressionsClickThroughRate":
    case "retention_30s":
      return `${Number((value * 100).toFixed(1))}%`;
    case "averageViewPercentage":
      return `${Number(value.toFixed(1))}%`;
    default:
      return value.toLocaleString("ko-KR");
  }
}

export function findingRef(finding: DiagnosisFinding): EvidenceRef {
  return { kind: "my_video", youtube_video_id: finding.youtube_video_id, metric: finding.evidence.metric, value: finding.evidence.value, baseline: finding.evidence.baseline };
}

export function evidenceHref(ref: EvidenceRef): string {
  return ref.kind === "ref_video"
    ? `/evidence/ref/${encodeURIComponent(ref.id)}?metric=score`
    : `/evidence/my/${encodeURIComponent(ref.youtube_video_id)}?metric=${encodeURIComponent(ref.metric)}`;
}

export interface EvidenceLabel {
  video: string;
  metric: string;
}

/** The link text: the named video and the number it contributes; null when the video is not in the index. */
export function evidenceLabel(ref: EvidenceRef, index: EvidenceIndex): EvidenceLabel | null {
  if (ref.kind === "ref_video") {
    const entry = index.refVideos.get(ref.id);
    if (!entry) return null;
    return { video: `${entry.video.title} (${entry.channelTitle})`, metric: `${metricLabel("score")} ${formatMetric("score", entry.video.score)} · 조회수 ${formatMetric("views", entry.video.views)}` };
  }
  const mine = index.myVideos.get(ref.youtube_video_id);
  if (!mine) return null;
  return { video: mine.title, metric: `${metricLabel(ref.metric)} ${formatMetric(ref.metric, ref.value)}${ref.baseline === null ? "" : ` (기준 ${formatMetric(ref.metric, ref.baseline)})`}` };
}
