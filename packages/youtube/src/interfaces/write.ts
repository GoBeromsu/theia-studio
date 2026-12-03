// C12 YouTubeWrite (`@studio/youtube/write`). Import allowed only from packages/publishing (and packages/youtube
// itself); tools/ownership rejects any other importer. Google implementation: src/google/write.ts (WS5a).
// Fake replayer: fake/ (W0b), which records every request.
import type { ApprovalToken, CaptionTrackUpload, ConfirmationToken, InsertVideoMeta, Listing, PrivacyStatus, ResumableUpload, YouTubeVideoId } from "@studio/contracts";

export interface YouTubeWrite {
  insertComment(id: YouTubeVideoId, text: string, token: ApprovalToken): Promise<string>;
  /**
   * videos.insert as a resumable upload. privacyStatus is always private. `marker` (sx-<publish_action_id>) is
   * added to the tags so a restart can find an upload that finished but was never recorded (C5).
   */
  insertVideoPrivate(file: string, meta: InsertVideoMeta, marker: string, upload: ResumableUpload): Promise<YouTubeVideoId>;
  updateListing(id: YouTubeVideoId, listing: Listing): Promise<void>;
  setThumbnail(id: YouTubeVideoId, file: string): Promise<void>;
  upsertCaptionTrack(id: YouTubeVideoId, track: CaptionTrackUpload): Promise<void>;
  /** Any privacy change away from private requires an ApprovalToken (C6). */
  setPrivacy(id: YouTubeVideoId, status: PrivacyStatus, token: ApprovalToken): Promise<void>;
  /** No token: can only move a video to private. Used by privacy_watch (4.5 rule 7). */
  revertToPrivate(id: YouTubeVideoId, reason: string): Promise<void>;
  deleteVideo(id: YouTubeVideoId, confirmation: ConfirmationToken): Promise<void>;
}
