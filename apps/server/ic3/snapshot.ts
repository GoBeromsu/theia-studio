// IC3 channel snapshot (docs/briefs/ic3-prep.md step 4): read-only, before and after the order. Channel statistics
// and status, the uploads playlist (id, title, privacy, publish time) and videos.list status of the new video ids.
// The channel id is never stored. Every request is booked in quota_ledger through the caller's meter or ledger
// context, so the snapshot's own reads count in AC14 like any other request.
import type { YouTubeRead } from "@studio/contracts";
import type { GoogleClient } from "@studio/youtube/google/client";
import { DATA_BASE } from "@studio/youtube/google/client";

export interface UploadEntry {
  video_id: string;
  title: string;
  privacy: string | null;
  published_at: string | null;
}

export interface VideoStatus {
  video_id: string;
  privacy: string | null;
  upload_status: string | null;
  publish_at: string | null;
}

export interface ChannelSnapshot {
  schema: "ic3-channel-snapshot/1";
  taken_at: string;
  source: "fake" | "google";
  channel: {
    title: string;
    statistics: Record<string, string | number | boolean | null>;
    status: Record<string, string | number | boolean | null> | null;
  };
  uploads: UploadEntry[];
  /** videos.list status of the ids asked for (the new uploads in the after snapshot). */
  videos: VideoStatus[];
}

export interface SnapshotReader {
  source: ChannelSnapshot["source"];
  read(videoIds: string[]): Promise<Omit<ChannelSnapshot, "schema" | "taken_at" | "source">>;
}

const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * The fake replayer through YouTubeRead: it has no channel status, and its statistics are the subscriber count and
 * videoCount as the public uploads (YouTube's channel videoCount counts public videos only). YouTubeRead has no
 * scheduled publish time, so publish_at is null.
 */
export function readSnapshotReader(read: YouTubeRead): SnapshotReader {
  return {
    source: "fake",
    async read(videoIds) {
      const ch = await read.getChannel({ mine: true });
      if (!ch) throw new Error("channels.list mine=true found no channel");
      const items: { videoId: string; publishedAt: string }[] = [];
      let token: string | undefined;
      do {
        const page = await read.listPlaylistItems(ch.uploadsPlaylistId, token);
        items.push(...page.items);
        token = page.nextPageToken ?? undefined;
      } while (token);
      const details = new Map<string, Awaited<ReturnType<YouTubeRead["getVideos"]>>[number]>();
      for (const c of chunks(items.map((i) => i.videoId), 50)) for (const v of await read.getVideos(c)) details.set(v.id, v);
      const asked: VideoStatus[] = [];
      for (const c of chunks(videoIds, 50)) for (const v of await read.getVideos(c)) asked.push({ video_id: v.id, privacy: v.privacyStatus, upload_status: null, publish_at: null });
      const publicCount = items.filter((i) => details.get(i.videoId)?.privacyStatus === "public").length;
      return {
        channel: { title: ch.title, statistics: { subscriberCount: ch.subscriberCount, videoCount: publicCount }, status: null },
        uploads: items.map((i) => ({ video_id: i.videoId, title: details.get(i.videoId)?.title ?? "", privacy: details.get(i.videoId)?.privacyStatus ?? null, published_at: i.publishedAt ?? null })),
        videos: asked,
      };
    },
  };
}

interface GChannel {
  items?: { snippet?: { title?: string }; statistics?: Record<string, string | boolean>; status?: Record<string, string | boolean>; contentDetails?: { relatedPlaylists?: { uploads?: string } } }[];
}
interface GPlaylistItems {
  nextPageToken?: string;
  items?: { snippet?: { title?: string; resourceId?: { videoId?: string } }; status?: { privacyStatus?: string }; contentDetails?: { videoId?: string; videoPublishedAt?: string } }[];
}
interface GVideos {
  items?: { id: string; status?: { privacyStatus?: string; uploadStatus?: string; publishAt?: string } }[];
}

/** The Google Data API, read-only: channels.list, playlistItems.list and videos.list with the parts the snapshot needs. */
export function googleSnapshotReader(client: GoogleClient): SnapshotReader {
  const get = <T>(method: "channels.list" | "playlistItems.list" | "videos.list", path: string, query: Record<string, string>) => client.json<T>(method, { httpMethod: "GET", url: `${DATA_BASE}/${path}`, query });
  return {
    source: "google",
    async read(videoIds) {
      const ch = (await get<GChannel>("channels.list", "channels", { part: "snippet,statistics,status,contentDetails", mine: "true" })).items?.[0];
      const uploadsId = ch?.contentDetails?.relatedPlaylists?.uploads;
      if (!ch || !uploadsId) throw new Error("channels.list mine=true found no channel with an uploads playlist");
      const uploads: UploadEntry[] = [];
      let pageToken: string | undefined;
      do {
        const page = await get<GPlaylistItems>("playlistItems.list", "playlistItems", { part: "snippet,status,contentDetails", playlistId: uploadsId, maxResults: "50", ...(pageToken ? { pageToken } : {}) });
        for (const it of page.items ?? []) {
          const id = it.contentDetails?.videoId ?? it.snippet?.resourceId?.videoId;
          if (id) uploads.push({ video_id: id, title: it.snippet?.title ?? "", privacy: it.status?.privacyStatus ?? null, published_at: it.contentDetails?.videoPublishedAt ?? null });
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      const videos: VideoStatus[] = [];
      for (const c of chunks(videoIds, 50)) {
        for (const v of (await get<GVideos>("videos.list", "videos", { part: "status", id: c.join(","), maxResults: "50" })).items ?? []) {
          videos.push({ video_id: v.id, privacy: v.status?.privacyStatus ?? null, upload_status: v.status?.uploadStatus ?? null, publish_at: v.status?.publishAt ?? null });
        }
      }
      return { channel: { title: ch.snippet?.title ?? "", statistics: { ...(ch.statistics ?? {}) }, status: { ...(ch.status ?? {}) } }, uploads, videos };
    },
  };
}

export async function takeSnapshot(reader: SnapshotReader, videoIds: string[], now = () => new Date()): Promise<ChannelSnapshot> {
  return { schema: "ic3-channel-snapshot/1", taken_at: now().toISOString(), source: reader.source, ...(await reader.read(videoIds)) };
}

export interface AfterSnapshot {
  snapshot: ChannelSnapshot;
  /** Snapshots taken (1 when every expected id was there the first time). */
  attempts: number;
  /** Expected ids still missing from `uploads` after the last attempt. */
  missing: string[];
}

/**
 * The after snapshot. The uploads playlist lags behind videos.insert, so while an `expected` id (a done insert_video)
 * is missing from `uploads` it is taken again, up to `retries` more times `delayMs` apart. `videoIds` are read with
 * videos.list status each time, plus every upload the snapshot shows as new against `before`.
 */
export async function takeAfterSnapshot(
  reader: SnapshotReader,
  o: { before: ChannelSnapshot; videoIds: string[]; expected: string[]; retries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (missing: string[], attempt: number) => void; now?: () => Date },
): Promise<AfterSnapshot> {
  const retries = o.retries ?? 6;
  const delayMs = o.delayMs ?? 30_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    let snapshot = await takeSnapshot(reader, o.videoIds, o.now);
    const added = snapshot.uploads.filter((u) => !o.before.uploads.some((x) => x.video_id === u.video_id)).map((u) => u.video_id);
    const unread = added.filter((id) => !o.videoIds.includes(id));
    if (unread.length > 0) snapshot = { ...snapshot, videos: [...snapshot.videos, ...(await takeSnapshot(reader, unread, o.now)).videos] };
    const missing = o.expected.filter((id) => !snapshot.uploads.some((u) => u.video_id === id));
    if (missing.length === 0 || attempt > retries) return { snapshot, attempts: attempt, missing };
    o.onRetry?.(missing, attempt);
    await sleep(delayMs);
  }
}

export type SnapshotDiff =
  | { kind: "upload_added"; video_id: string; after: UploadEntry }
  | { kind: "upload_removed"; video_id: string; before: UploadEntry }
  | { kind: "upload_changed"; video_id: string; field: "title" | "privacy" | "published_at"; before: string | null; after: string | null }
  | { kind: "channel_statistics" | "channel_status" | "channel_title"; field: string; before: unknown; after: unknown };

/** Every difference between two snapshots (uploads by video id, channel fields by key). */
export function diffSnapshots(before: ChannelSnapshot, after: ChannelSnapshot): SnapshotDiff[] {
  const out: SnapshotDiff[] = [];
  if (before.channel.title !== after.channel.title) out.push({ kind: "channel_title", field: "title", before: before.channel.title, after: after.channel.title });
  const fields = (kind: "channel_statistics" | "channel_status", a: Record<string, unknown> | null, b: Record<string, unknown> | null) => {
    for (const k of [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort()) {
      const x = a?.[k] ?? null;
      const y = b?.[k] ?? null;
      if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ kind, field: k, before: x, after: y });
    }
  };
  fields("channel_statistics", before.channel.statistics, after.channel.statistics);
  fields("channel_status", before.channel.status, after.channel.status);
  const b = new Map(before.uploads.map((u) => [u.video_id, u]));
  const a = new Map(after.uploads.map((u) => [u.video_id, u]));
  for (const [id, u] of a) {
    const old = b.get(id);
    if (!old) {
      out.push({ kind: "upload_added", video_id: id, after: u });
      continue;
    }
    for (const f of ["title", "privacy", "published_at"] as const) if (old[f] !== u[f]) out.push({ kind: "upload_changed", video_id: id, field: f, before: old[f], after: u[f] });
  }
  for (const [id, u] of b) if (!a.has(id)) out.push({ kind: "upload_removed", video_id: id, before: u });
  return out;
}
