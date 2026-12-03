// `@studio/youtube`: C12 read interface, shared YouTube shapes and the (provisional) StudioDriver.
// The write interface is the separate, import-restricted `@studio/youtube/write`.
export type {
  AnalyticsMetric,
  AnalyticsQuery,
  AnalyticsRow,
  ApprovalToken,
  CaptionTrackUpload,
  ConfirmationToken,
  InsertVideoMeta,
  Listing,
  Page,
  ResumableUpload,
  YouTubeRead,
  YtCaptionTrack,
  YtChannel,
  YtChannelSection,
  YtComment,
  YtPlaylistItem,
  YtVideo,
} from "@studio/contracts";
export type { StudioDriver, StudioResult, StudioTask } from "./studio.ts";
