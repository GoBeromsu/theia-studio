// Google implementation of YouTubeRead (C12, WS5a). Read-only Data API and Analytics API calls; every request is
// priced through GoogleClient's meter.
import type {
  AnalyticsMetric,
  AnalyticsQuery,
  AnalyticsRow,
  LanguageTag,
  Page,
  PrivacyStatus,
  YouTubeChannelId,
  YouTubeRead,
  YouTubeVideoId,
  YtCaptionTrack,
  YtChannel,
  YtChannelSection,
  YtComment,
  YtPlaylistItem,
  YtVideo,
} from "@studio/contracts";
import { ANALYTICS_BASE, DATA_BASE, GoogleClient } from "./client.ts";

/** Data API list pages hold at most 50 items. */
export const MAX_IDS_PER_CALL = 50;

interface Thumb {
  url?: string;
}

/** The subset of the videos resource this implementation reads. */
export interface VideoResource {
  id: string;
  snippet?: {
    channelId?: string;
    title?: string;
    description?: string;
    tags?: string[];
    publishedAt?: string;
    categoryId?: string;
    defaultLanguage?: string;
    thumbnails?: Record<string, Thumb>;
  };
  status?: Record<string, unknown> & { privacyStatus?: PrivacyStatus };
  contentDetails?: { duration?: string };
  statistics?: { viewCount?: string };
  localizations?: Record<string, { title?: string; description?: string }>;
}

interface ChannelResource {
  id: string;
  snippet?: { title?: string; customUrl?: string };
  contentDetails?: { relatedPlaylists?: { uploads?: string } };
  statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean };
}

interface ListAnswer<T> {
  items?: T[];
  nextPageToken?: string;
}

/** ISO 8601 duration (PT#H#M#S, P#DT...) to integer ms. */
export function isoDurationMs(iso: string | undefined): number {
  if (!iso) return 0;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso);
  if (!m) return 0;
  const [, d, h, min, s] = m;
  return Math.round(((Number(d ?? 0) * 24 + Number(h ?? 0)) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0)) * 1000);
}

function bestThumbnail(thumbs: Record<string, Thumb> | undefined): string {
  for (const k of ["maxres", "standard", "high", "medium", "default"]) {
    const url = thumbs?.[k]?.url;
    if (url) return url;
  }
  return "";
}

export function toYtVideo(v: VideoResource): YtVideo {
  const localizations: YtVideo["localizations"] = {};
  for (const [lang, l] of Object.entries(v.localizations ?? {})) {
    localizations[lang as LanguageTag] = { title: l.title ?? "", description: l.description ?? "" };
  }
  return {
    id: v.id,
    channelId: v.snippet?.channelId ?? "",
    title: v.snippet?.title ?? "",
    description: v.snippet?.description ?? "",
    tags: v.snippet?.tags ?? [],
    publishedAt: v.snippet?.publishedAt ?? "",
    privacyStatus: v.status?.privacyStatus ?? "private",
    durationMs: isoDurationMs(v.contentDetails?.duration),
    thumbnailUrl: bestThumbnail(v.snippet?.thumbnails),
    viewCount: Number(v.statistics?.viewCount ?? 0),
    localizations,
  };
}

function toYtChannel(c: ChannelResource): YtChannel {
  return {
    id: c.id,
    title: c.snippet?.title ?? "",
    handle: c.snippet?.customUrl ?? null,
    uploadsPlaylistId: c.contentDetails?.relatedPlaylists?.uploads ?? "",
    subscriberCount: c.statistics?.hiddenSubscriberCount || c.statistics?.subscriberCount === undefined ? null : Number(c.statistics.subscriberCount),
  };
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export class GoogleYouTubeRead implements YouTubeRead {
  readonly #client: GoogleClient;

  constructor(client: GoogleClient) {
    this.#client = client;
  }

  /** Raw videos resources (used by the write side to keep fields an update would otherwise clear). */
  async videoResources(ids: YouTubeVideoId[], part: string): Promise<VideoResource[]> {
    const out: VideoResource[] = [];
    for (const batch of chunks([...new Set(ids)], MAX_IDS_PER_CALL)) {
      const page = await this.#client.json<ListAnswer<VideoResource>>("videos.list", {
        httpMethod: "GET",
        url: `${DATA_BASE}/videos`,
        query: { part, id: batch.join(","), maxResults: MAX_IDS_PER_CALL },
      });
      out.push(...(page.items ?? []));
    }
    return out;
  }

  async getVideos(ids: YouTubeVideoId[]): Promise<YtVideo[]> {
    const items = await this.videoResources(ids, "snippet,status,contentDetails,statistics,localizations");
    return items.map(toYtVideo);
  }

  async getChannel(ref: { id: YouTubeChannelId } | { handle: string } | { mine: true }): Promise<YtChannel | null> {
    const query: Record<string, string | boolean> = { part: "snippet,contentDetails,statistics" };
    if ("id" in ref) query.id = ref.id;
    else if ("handle" in ref) query.forHandle = ref.handle;
    else query.mine = true;
    const page = await this.#client.json<ListAnswer<ChannelResource>>("channels.list", { httpMethod: "GET", url: `${DATA_BASE}/channels`, query });
    const first = page.items?.[0];
    return first ? toYtChannel(first) : null;
  }

  async listPlaylistItems(playlistId: string, pageToken?: string): Promise<Page<YtPlaylistItem>> {
    const page = await this.#client.json<ListAnswer<{ contentDetails?: { videoId?: string; videoPublishedAt?: string } }>>("playlistItems.list", {
      httpMethod: "GET",
      url: `${DATA_BASE}/playlistItems`,
      query: { part: "contentDetails", playlistId, maxResults: MAX_IDS_PER_CALL, pageToken },
    });
    return {
      items: (page.items ?? [])
        .filter((i) => i.contentDetails?.videoId)
        .map((i) => ({ videoId: i.contentDetails?.videoId ?? "", publishedAt: i.contentDetails?.videoPublishedAt ?? "" })),
      nextPageToken: page.nextPageToken ?? null,
    };
  }

  async listCaptionTracks(videoId: YouTubeVideoId): Promise<YtCaptionTrack[]> {
    const page = await this.#client.json<ListAnswer<{ id: string; snippet?: { language?: string; name?: string } }>>("captions.list", {
      httpMethod: "GET",
      url: `${DATA_BASE}/captions`,
      query: { part: "snippet", videoId },
    });
    return (page.items ?? []).map((c) => ({ id: c.id, language: c.snippet?.language ?? "", name: c.snippet?.name ?? "" }));
  }

  async listOwnerComments(videoId: YouTubeVideoId): Promise<YtComment[]> {
    type Thread = {
      snippet?: {
        channelId?: string;
        topLevelComment?: { id?: string; snippet?: { authorChannelId?: { value?: string }; textOriginal?: string; publishedAt?: string } };
      };
    };
    const out: YtComment[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.#client.json<ListAnswer<Thread>>("commentThreads.list", {
        httpMethod: "GET",
        url: `${DATA_BASE}/commentThreads`,
        query: { part: "snippet", videoId, maxResults: 100, pageToken, textFormat: "plainText" },
      });
      for (const t of page.items ?? []) {
        const top = t.snippet?.topLevelComment;
        const author = top?.snippet?.authorChannelId?.value;
        if (!top?.id || !author || author !== t.snippet?.channelId) continue;
        out.push({ id: top.id, authorChannelId: author, text: top.snippet?.textOriginal ?? "", publishedAt: top.snippet?.publishedAt ?? "" });
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  async listChannelSections(channelId: YouTubeChannelId): Promise<YtChannelSection[]> {
    const page = await this.#client.json<ListAnswer<{ id: string; snippet?: { type?: string }; contentDetails?: { channels?: string[] } }>>(
      "channelSections.list",
      { httpMethod: "GET", url: `${DATA_BASE}/channelSections`, query: { part: "snippet,contentDetails", channelId } },
    );
    return (page.items ?? []).map((s) => ({ id: s.id, type: s.snippet?.type ?? "", channelIds: s.contentDetails?.channels ?? [] }));
  }

  async searchChannels(query: string, maxResults: number): Promise<YtChannel[]> {
    const page = await this.#client.json<ListAnswer<{ id?: { channelId?: string }; snippet?: { channelId?: string } }>>("search.list", {
      httpMethod: "GET",
      url: `${DATA_BASE}/search`,
      query: { part: "snippet", type: "channel", q: query, maxResults: Math.min(Math.max(1, maxResults), MAX_IDS_PER_CALL) },
    });
    const ids = (page.items ?? []).map((i) => i.id?.channelId ?? i.snippet?.channelId).filter((id): id is string => !!id);
    if (ids.length === 0) return [];
    const channels = await this.#client.json<ListAnswer<ChannelResource>>("channels.list", {
      httpMethod: "GET",
      url: `${DATA_BASE}/channels`,
      query: { part: "snippet,contentDetails,statistics", id: ids.join(","), maxResults: MAX_IDS_PER_CALL },
    });
    const byId = new Map((channels.items ?? []).map((c) => [c.id, toYtChannel(c)]));
    return ids.map((id) => byId.get(id)).filter((c): c is YtChannel => !!c);
  }

  async analytics(query: AnalyticsQuery): Promise<AnalyticsRow[]> {
    const dims = query.dimensions ?? [];
    const answer = await this.#client.json<{ columnHeaders?: { name: string; columnType: string }[]; rows?: (string | number)[][] }>(
      "youtubeAnalytics.reports.query",
      {
        httpMethod: "GET",
        url: `${ANALYTICS_BASE}/reports`,
        query: {
          ids: "channel==MINE",
          startDate: query.startDate,
          endDate: query.endDate,
          metrics: query.metrics.join(","),
          dimensions: dims.length > 0 ? dims.join(",") : undefined,
          filters: query.videoIds.length > 0 ? `video==${query.videoIds.join(",")}` : undefined,
        },
      },
    );
    const headers = answer.columnHeaders ?? [];
    return (answer.rows ?? []).map((row) => {
      const out: AnalyticsRow = { dimensions: {}, metrics: {} };
      headers.forEach((h, i) => {
        const v = row[i];
        if (v === undefined) return;
        if (h.columnType === "DIMENSION") out.dimensions[h.name] = v;
        else out.metrics[h.name as AnalyticsMetric] = Number(v);
      });
      return out;
    });
  }
}
