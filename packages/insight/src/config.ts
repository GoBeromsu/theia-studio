import type { InsightSettings, DiagnosisBaselines } from "@studio/contracts";
import type { InsightContext } from "./context.ts";
import { readSetting } from "./context.ts";

export interface OutlierConfig {
  sampleSize: number;
  bucketBoundsDays: number[];
  minBucketSize: number;
  threshold: number;
  shortsMaxDurationMs: number;
  maxPlaylistPages: number;
}
export interface DiagnosisConfig {
  ctrMin: number;
  dropoffMax: number;
  minImpressions: number;
  waitHours: number;
  retentionSeconds: number;
}
export interface DiscoverConfig {
  queriesPerRun: number;
  maxResultsPerQuery: number;
  enrichMax: number;
  recentVideos: number;
}
export interface InsightConfig {
  outlier: OutlierConfig;
  diagnosis: DiagnosisConfig;
  discover: DiscoverConfig;
}

/** Age-bucket lower bounds must be a non-empty, strictly ascending list (scoreVideos builds [lo, next lo) buckets). */
export function checkBucketBounds(bounds: number[]): number[] {
  if (bounds.length === 0 || bounds.some((b, i) => i > 0 && b <= (bounds[i - 1] as number))) {
    throw new Error(`insight.outlier.bucket_bounds_days must be a non-empty ascending list, got [${bounds.join(", ")}]`);
  }
  return bounds;
}

/**
 * Changes 009/010: tuning and diagnosis baselines are read on every use, including after PUT /settings. The engine's
 * PUT /settings refuses non-ascending bucket bounds; a stored row that still has them fails here, not in scoring.
 */
export function readConfig(ctx: InsightContext): InsightConfig {
  const settings = readSetting<InsightSettings>(ctx, "insight");
  const baselines = readSetting<DiagnosisBaselines>(ctx, "diagnosis_baselines");
  return {
    outlier: { sampleSize: settings.outlier.sample_size, bucketBoundsDays: checkBucketBounds(settings.outlier.bucket_bounds_days),
      minBucketSize: settings.outlier.min_bucket_size, threshold: settings.outlier.threshold,
      shortsMaxDurationMs: settings.outlier.shorts_max_duration_ms, maxPlaylistPages: 10 },
    diagnosis: { ctrMin: baselines.ctr, dropoffMax: baselines.retention_30s,
      minImpressions: settings.diagnosis.min_impressions, waitHours: settings.diagnosis.wait_hours, retentionSeconds: 30 },
    discover: { queriesPerRun: settings.discover.queries_per_run, enrichMax: settings.discover.enrich_max,
      maxResultsPerQuery: 10, recentVideos: 10 },
  };
}
