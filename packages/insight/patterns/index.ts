// WS7b patterns: caption fetching (yt-dlp automatic captions), caption timing metrics, and common patterns across
// outlier videos with evidence links.
export {
  CAPTION_SCHEMA,
  HOOK_WINDOW_MS,
  captionPaths,
  captionsDir,
  createCaptionFetcher,
  fixtureSource,
  hookSegments,
  parseVtt,
  readCaptions,
  storeCaptions,
  ytDlpArgs,
  ytDlpSource,
} from "./captions.ts";
export type { CaptionFetcher, CaptionFetcherOptions, CaptionFiles, CaptionSegment, CaptionSource, CaptionTrack, CommandRunner, DownloadedCaptions } from "./captions.ts";
export { insightConfig, lastCollectedAt, myVideos, refVideoIds, scoredReferenceVideos } from "./data.ts";
export type { MyVideo, ScoredRefVideo } from "./data.ts";
export { link, watchUrl } from "./evidence.ts";
export type { EvidenceLink, EvidenceMetric, EvidenceRole } from "./evidence.ts";
export { MIN_SUPPORT, findPatterns, hookPatterns, titlePatterns } from "./patterns.ts";
export type { FoundPattern } from "./patterns.ts";
export { EARLY_MS, MIN_HOOK_MS, PAUSE_MS, captionCoverage, firstQuestionAtMs, firstTermAtMs, hookLengthMs, speechIntervals, speechRateWpm } from "./speech.ts";
export { stableId, terms, words } from "./text.ts";
