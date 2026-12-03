// Every YouTube read the meta layer makes goes through `meteredRead`, which records one quota_ledger entry per
// request with its Data API unit cost (contracts/src/youtube.ts: "callers record them in quota_ledger"; AC14:
// the ledger equals the real call count). quota_ledger is a WS5a table (C4), so the ledger is a port the server
// wires to the publishing package's ledger; change 009 permits Insight to book insight/discover rows.
//
// Unit costs: https://developers.google.com/youtube/v3/determine_quota_cost (read 2026-11-14, spike S5).
// channels/playlistItems/videos/channelSections.list cost 1 unit of the shared 10,000/day pool per request
// (videos.list takes up to 50 ids). search.list has its own 100 calls/day bucket and costs 1 of that bucket per
// call and 0 shared units; it is recorded with method "search.list" and units 1 (bucket units).
import type { AnalyticsQuery, AnalyticsRow, Page, YouTubeRead, YtCaptionTrack, YtChannel, YtChannelSection, YtComment, YtPlaylistItem, YtVideo } from "@studio/youtube";
import { chunk } from "./util.ts";

export type QuotaPurpose = "insight" | "discover";

export interface QuotaEntry {
  api: "data" | "analytics";
  /** Data API method name, e.g. "videos.list", "search.list"; "reports.query" for Analytics. */
  method: string;
  units: number;
  purpose: QuotaPurpose;
}

export interface QuotaLedger {
  record(entry: QuotaEntry, at: Date): void;
  /** Sum of units recorded on the Pacific `day` (YYYY-MM-DD), optionally for one method and purpose. */
  unitsOn(day: string, filter?: { method?: string; purpose?: QuotaPurpose }): number;
}

export const SEARCH_METHOD = "search.list";
export const VIDEOS_PER_REQUEST = 50;

/** A YouTubeRead whose every request is recorded in the ledger under `purpose`. */
export function meteredRead(read: YouTubeRead, ledger: QuotaLedger, purpose: QuotaPurpose, now: () => Date): YouTubeRead {
  const data = (method: string) => ledger.record({ api: "data", method, units: 1, purpose }, now());
  return {
    async getVideos(ids: string[]): Promise<YtVideo[]> {
      const out: YtVideo[] = [];
      for (const part of chunk(ids, VIDEOS_PER_REQUEST)) {
        data("videos.list");
        out.push(...(await read.getVideos(part)));
      }
      return out;
    },
    async getChannel(ref): Promise<YtChannel | null> {
      data("channels.list");
      return read.getChannel(ref);
    },
    async listPlaylistItems(playlistId: string, pageToken?: string): Promise<Page<YtPlaylistItem>> {
      data("playlistItems.list");
      return read.listPlaylistItems(playlistId, pageToken);
    },
    async listCaptionTracks(videoId: string): Promise<YtCaptionTrack[]> {
      ledger.record({ api: "data", method: "captions.list", units: 50, purpose }, now());
      return read.listCaptionTracks(videoId);
    },
    async listOwnerComments(videoId: string): Promise<YtComment[]> {
      data("commentThreads.list");
      return read.listOwnerComments(videoId);
    },
    async listChannelSections(channelId: string): Promise<YtChannelSection[]> {
      data("channelSections.list");
      return read.listChannelSections(channelId);
    },
    async searchChannels(query: string, maxResults: number): Promise<YtChannel[]> {
      ledger.record({ api: "data", method: SEARCH_METHOD, units: 1, purpose }, now());
      return read.searchChannels(query, maxResults);
    },
    async analytics(query: AnalyticsQuery): Promise<AnalyticsRow[]> {
      ledger.record({ api: "analytics", method: "reports.query", units: 1, purpose }, now());
      return read.analytics(query);
    },
  };
}
