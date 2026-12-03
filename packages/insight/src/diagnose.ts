// My-video diagnosis (plan section 3 "진단 기준값", AC13). Funnel order CTR -> 30 s drop-off -> topic; the first
// failing stage is the diagnosis. Nothing is judged before `waitHours` after publish, without impressions and CTR
// ("manual input": the Analytics API may not return them, S5), or under `minImpressions` ("insufficient data").
// The slot map (C4 diagnosis_findings) belongs to packages/insight.
import type { JsonValue } from "@studio/contracts";
import type { DiagnosisConfig } from "./config.ts";

export type DiagnosisStage = "ctr" | "retention_30s" | "topic";

/**
 * waiting: younger than waitHours. manual_input: impressions or CTR unknown; the owner types them in.
 * insufficient_data: under minImpressions, or no 30 s retention to judge. diagnosed: all stages judged.
 */
export type DiagnosisStatus = "waiting" | "manual_input" | "insufficient_data" | "diagnosed";

export interface DiagnosisInput {
  publishedAt: string;
  impressions: number | null;
  /** 0..1 */
  ctr: number | null;
  /** Share of viewers still watching at retentionSeconds, 0..1. */
  retention30s: number | null;
  views: number;
  /** Median views of the owner's other judged videos; null when there are none. */
  baselineViews: number | null;
}

export interface StageFinding {
  stage: DiagnosisStage;
  slot: string;
  value: JsonValue;
  evidence: { metric: string; value: number; baseline: number | null };
}

export interface DiagnosisOutcome {
  status: DiagnosisStatus;
  /** First failing stage, or null (healthy, or not judged). */
  stage: DiagnosisStage | null;
  findings: StageFinding[];
}

/** Stage -> next-video default slots (C4 diagnosis_findings slot map). */
export const SLOT_MAP: Record<DiagnosisStage, { slot: string; value: JsonValue }[]> = {
  ctr: [
    { slot: "thumbnail.style", value: { action: "revise", reason: "ctr_below_min" } },
    { slot: "meta.title_style", value: { action: "revise", reason: "ctr_below_min" } },
  ],
  retention_30s: [{ slot: "cut.cold_open", value: { action: "use", reason: "dropoff_30s_above_max" } }],
  topic: [{ slot: "meta.topic", value: { action: "revise", reason: "views_below_channel_median" } }],
};

function findings(stage: DiagnosisStage, evidence: StageFinding["evidence"]): StageFinding[] {
  return SLOT_MAP[stage].map(({ slot, value }) => ({ stage, slot, value, evidence }));
}

export function diagnose(input: DiagnosisInput, now: Date, config: DiagnosisConfig): DiagnosisOutcome {
  const none = (status: DiagnosisStatus): DiagnosisOutcome => ({ status, stage: null, findings: [] });
  if (now.getTime() - Date.parse(input.publishedAt) < config.waitHours * 3_600_000) return none("waiting");
  if (input.impressions === null || input.ctr === null) return none("manual_input");
  if (input.impressions < config.minImpressions) return none("insufficient_data");

  if (input.ctr < config.ctrMin) {
    return { status: "diagnosed", stage: "ctr", findings: findings("ctr", { metric: "ctr", value: input.ctr, baseline: config.ctrMin }) };
  }
  if (input.retention30s === null) return none("insufficient_data");
  const dropoff = 1 - input.retention30s;
  if (dropoff > config.dropoffMax) {
    return {
      status: "diagnosed",
      stage: "retention_30s",
      findings: findings("retention_30s", { metric: "dropoff_30s", value: dropoff, baseline: config.dropoffMax }),
    };
  }
  if (input.baselineViews !== null && input.views < input.baselineViews) {
    return { status: "diagnosed", stage: "topic", findings: findings("topic", { metric: "views", value: input.views, baseline: input.baselineViews }) };
  }
  return none("diagnosed");
}

/**
 * Retention at `seconds` from an elapsedVideoTimeRatio / audienceWatchRatio curve (Analytics), linearly interpolated
 * and clamped to 0..1 (audienceWatchRatio can exceed 1 with rewatches). null when the video is not longer than
 * `seconds` or the curve is empty.
 */
export function retentionAt(curve: { ratio: number; watch: number }[], durationMs: number, seconds: number): number | null {
  if (curve.length === 0 || durationMs <= seconds * 1000) return null;
  const x = (seconds * 1000) / durationMs;
  const points = [...curve].sort((a, b) => a.ratio - b.ratio);
  const first = points[0] as { ratio: number; watch: number };
  let value = first.watch;
  if (x > first.ratio) {
    value = (points[points.length - 1] as { watch: number }).watch;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1] as { ratio: number; watch: number };
      const b = points[i] as { ratio: number; watch: number };
      if (x <= b.ratio) {
        value = a.watch + ((b.watch - a.watch) * (x - a.ratio)) / (b.ratio - a.ratio);
        break;
      }
    }
  }
  return Math.max(0, Math.min(1, value));
}
