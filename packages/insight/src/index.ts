// @studio/insight (WS7a): reference collection and outlier score, folders, channel discovery, my-video analytics and
// diagnosis. Routes: @studio/insight/routes. WS7b adds patterns/ and suggest/.
export { Insight, createInsight } from "./insight.ts";
export type { InsightDeps } from "./insight.ts";
export { InsightError } from "./context.ts";
export type { DiagnosisConfig, DiscoverConfig, InsightConfig, OutlierConfig } from "./config.ts";
export { PENDING_BUCKET, scoreVideos } from "./score.ts";
export type { ScoreInput, ScoredVideo } from "./score.ts";
export { SLOT_MAP, diagnose, retentionAt } from "./diagnose.ts";
export type { DiagnosisInput, DiagnosisOutcome, DiagnosisStage, DiagnosisStatus, StageFinding } from "./diagnose.ts";
export type { DiagnosisReadyEvent, DiagnosisReadyListener } from "@studio/contracts";
export { SEARCH_METHOD, meteredRead } from "./quota.ts";
export type { QuotaEntry, QuotaLedger, QuotaPurpose } from "./quota.ts";
export { httpShortsProbe, isShort } from "./shorts.ts";
export type { ShortsProbe } from "./shorts.ts";
export type { InsightSse } from "./jobs.ts";
export { DISCOVER_CAP_SETTING, deriveQueries } from "./discover.ts";
export { parseChannelRef } from "./channel-ref.ts";

/** Name of the in-process event the engine listens to (Insight.onDiagnosisReady). Not an SSE event. */
export const DIAGNOSIS_READY = "insight.diagnosis_ready";
