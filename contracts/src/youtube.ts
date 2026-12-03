// C12 shared YouTube shapes and the read interface. They live in contracts because PublishingPort (C8) needs
// them; packages/youtube re-exports them as its public import surface (`@studio/youtube`). The write
// interface (YouTubeWrite) and StudioDriver live only in packages/youtube (C12 import boundary).
import type { LanguageTag, PrivacyStatus, YouTubeChannelId, YouTubeVideoId } from "../gen/ts/index.ts";
import type { ApprovalToken, ConfirmationToken } from "./tokens.ts";

export interface InsertVideoMeta {
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  defaultLanguage: LanguageTag;
  /** Always false: no "made for kids" uploads from this app. */
  madeForKids: false;
}

export interface Listing {
  title: string;
  description: string;
  /** Final tags; listing removes the sx-<publish_action_id> marker tag here (C5). */
  tags: string[];
  localizations: Record<LanguageTag, { title: string; description: string }>;
}

export interface CaptionTrackUpload {
  language: LanguageTag;
  name: string;
  /** Absolute path of an SRT or WebVTT file. */
  file: string;
}

/** Resumable upload bookkeeping (C5 upload restart). */
export interface ResumableUpload {
  /** Upload session URI recorded in publish_actions.resumable_uri, or null to start a new session. */
  resumableUri: string | null;
  /** Called with a new session URI before any bytes are sent, so the caller can persist it first. */
  onSession(uri: string): Promise<void>;
}

export interface YtVideo {
  id: YouTubeVideoId;
  channelId: YouTubeChannelId;
  title: string;
  description: string;
  tags: string[];
  publishedAt: string;
  privacyStatus: PrivacyStatus;
  durationMs: number;
  thumbnailUrl: string;
  viewCount: number;
  localizations: Record<LanguageTag, { title: string; description: string }>;
}

export interface YtChannel {
  id: YouTubeChannelId;
  title: string;
  handle: string | null;
  uploadsPlaylistId: string;
  subscriberCount: number | null;
}

export interface YtPlaylistItem {
  videoId: YouTubeVideoId;
  publishedAt: string;
}

export interface YtCaptionTrack {
  id: string;
  language: LanguageTag;
  name: string;
}

export interface YtComment {
  id: string;
  authorChannelId: YouTubeChannelId;
  text: string;
  publishedAt: string;
}

export interface YtChannelSection {
  id: string;
  type: string;
  channelIds: YouTubeChannelId[];
}

export interface Page<T> {
  items: T[];
  nextPageToken: string | null;
}

export type AnalyticsMetric = "views" | "impressions" | "impressionsClickThroughRate" | "averageViewPercentage" | "audienceWatchRatio";

export interface AnalyticsQuery {
  videoIds: YouTubeVideoId[];
  metrics: AnalyticsMetric[];
  /** YYYY-MM-DD */
  startDate: string;
  /** YYYY-MM-DD */
  endDate: string;
  /** "elapsedVideoTimeRatio" gives the retention curve used for the 30 s drop-off. */
  dimensions?: ("video" | "day" | "elapsedVideoTimeRatio")[];
}

export interface AnalyticsRow {
  dimensions: Record<string, string | number>;
  metrics: Partial<Record<AnalyticsMetric, number>>;
}

/**
 * C12 read side (packages/youtube/read; Google implementation WS5a, fake replayer W0b). Shared by publishing
 * (readback, privacy_watch, upload restart marker search) and insight (collection, analytics, discovery).
 * Unit costs follow the Data API; callers record them in quota_ledger.
 */
export interface YouTubeRead {
  getVideos(ids: YouTubeVideoId[]): Promise<YtVideo[]>;
  getChannel(ref: { id: YouTubeChannelId } | { handle: string } | { mine: true }): Promise<YtChannel | null>;
  listPlaylistItems(playlistId: string, pageToken?: string): Promise<Page<YtPlaylistItem>>;
  listCaptionTracks(videoId: YouTubeVideoId): Promise<YtCaptionTrack[]>;
  listOwnerComments(videoId: YouTubeVideoId): Promise<YtComment[]>;
  listChannelSections(channelId: YouTubeChannelId): Promise<YtChannelSection[]>;
  /** search.list(type=channel). Only after an explicit owner action within the daily cap (channel discovery). */
  searchChannels(query: string, maxResults: number): Promise<YtChannel[]>;
  analytics(query: AnalyticsQuery): Promise<AnalyticsRow[]>;
}

/**
 * C8 PublishingPort.write: the card-facing write API. WS5a implements it by wrapping YouTubeWrite and recording
 * every call in publish_actions (pending -> done with readback) and quota_ledger (4.5 rule 6).
 */
export interface PublishWrite {
  /** commentThreads.insert as the owner (50 units); approval checked before the write. */
  insertComment(id: YouTubeVideoId, text: string, token: ApprovalToken): Promise<string>;
  /**
   * C5 (change 004): WS5a reserves the insert_video publish action and tags the upload `sx-<publish_action_id>`
   * itself, so a card never builds the marker. `marker` is "" for a fresh upload, or the marker of an earlier
   * attempt's pending upload to finish instead of duplicating it.
   */
  insertVideoPrivate(file: string, meta: InsertVideoMeta, marker: string, upload: ResumableUpload): Promise<YouTubeVideoId>;
  updateListing(id: YouTubeVideoId, listing: Listing): Promise<void>;
  setThumbnail(id: YouTubeVideoId, file: string): Promise<void>;
  upsertCaptionTrack(id: YouTubeVideoId, track: CaptionTrackUpload): Promise<void>;
  setPrivacy(id: YouTubeVideoId, status: PrivacyStatus, token: ApprovalToken): Promise<void>;
  deleteVideo(id: YouTubeVideoId, confirmation: ConfirmationToken): Promise<void>;
}

/** Studio-only actions; selectors remain provisional until IC3. */
export type StudioTask =
  | { kind: "end_screen"; videoId: YouTubeVideoId; elements: { kind: "video" | "playlist" | "subscribe" | "best_for_viewer"; target: string | null }[] }
  | { kind: "pin_comment"; videoId: YouTubeVideoId; text: string; commentId: string }
  | { kind: "related_video"; videoId: YouTubeVideoId; relatedVideoId: YouTubeVideoId }
  | { kind: "translated_thumbnail"; videoId: YouTubeVideoId; language: LanguageTag; file: string }
  | { kind: "test_compare"; videoId: YouTubeVideoId; files: string[] }
  | { kind: "auto_dub_read"; videoId: YouTubeVideoId }
  | { kind: "auto_dub_change"; videoId: YouTubeVideoId; enabled: boolean };

export interface StudioResult {
  status: "done" | "fallback_done" | "handed_to_owner" | "refused";
  actions: number;
  revertedVideoIds: YouTubeVideoId[];
  /** Saved state read back from Studio; null when refused or handed to the owner. */
  readback: import("../gen/ts/index.ts").JsonValue | null;
  blockedUrls: string[];
  autoDub?: { enabled: boolean; languages: LanguageTag[] };
  instructions?: string;
}

/** Card-bound driver: fallback uses the card worker, and refuses navigation outside the target Studio page. */
export interface StudioDriver {
  run(task: StudioTask, approval: ApprovalToken, confirmation?: ConfirmationToken): Promise<StudioResult>;
}
