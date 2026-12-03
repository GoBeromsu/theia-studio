// C12 fake replayer (W0b): YouTubeWrite + YouTubeRead over an in-memory channel state loaded from
// contracts/fixtures/youtube/state.json. Every request is recorded (in memory and, with logFile, as one JSON
// line per request) with its Data API endpoint and quota units. It never touches the network.
//
// Modelled: private-only resumable insert with an sx-<id> marker tag in the uploads playlist (C5, AC10c),
// privacyStatus readback, setPrivacy only with an ApprovalToken, revertToPrivate, deleteVideo only with a
// delete_reupload ConfirmationToken, pinned-comment readback, channels/playlistItems/videos/captions reads,
// YouTube Analytics reports, channelSections.list and search.list(type=channel) for discovery (AC30).
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@studio/contracts/canonical";
import type {
  AnalyticsMetric,
  AnalyticsQuery,
  AnalyticsRow,
  ApprovalToken,
  CaptionTrackUpload,
  ConfirmationToken,
  InsertVideoMeta,
  Listing,
  Page,
  PrivacyStatus,
  ResumableUpload,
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
import type { YouTubeWrite } from "@studio/youtube/write";

export const FAKE_YOUTUBE_STATE = fileURLToPath(new URL("../../../contracts/fixtures/youtube/state.json", import.meta.url));

/** Data API quota units per endpoint (YouTube Data API v3 cost table); Analytics has its own quota (0 here). */
export const QUOTA_UNITS = {
  "videos.insert": 1600,
  "videos.insert.resume": 0,
  "videos.update": 50,
  "videos.delete": 50,
  "videos.list": 1,
  "thumbnails.set": 50,
  "captions.insert": 400,
  "captions.update": 450,
  "captions.list": 50,
  "channels.list": 1,
  "playlistItems.list": 1,
  "commentThreads.list": 1,
  "commentThreads.insert": 50,
  "channelSections.list": 1,
  "search.list": 100,
  "youtubeAnalytics.reports.query": 0,
} as const;

export type FakeEndpoint = keyof typeof QUOTA_UNITS;

export interface FakeRequest {
  seq: number;
  endpoint: FakeEndpoint;
  units: number;
  args: Record<string, unknown>;
}

export interface FakeAnalyticsVideo {
  videoId: YouTubeVideoId;
  totals: Partial<Record<AnalyticsMetric, number>>;
  daily: { day: string; metrics: Partial<Record<AnalyticsMetric, number>> }[];
  /** Retention curve: elapsedVideoTimeRatio -> audienceWatchRatio. */
  retention: { ratio: number; audienceWatchRatio: number }[];
}

/** fake-youtube-state/1: contracts/fixtures/youtube/state.json. */
export interface FakeYouTubeState {
  schema: "fake-youtube-state/1";
  description: string;
  /** The owner's channel (getChannel({mine: true}), uploads go here). */
  mine: YouTubeChannelId;
  channels: YtChannel[];
  videos: YtVideo[];
  /** playlistId -> items, newest first. */
  playlists: Record<string, YtPlaylistItem[]>;
  captions: Record<YouTubeVideoId, YtCaptionTrack[]>;
  comments: Record<YouTubeVideoId, YtComment[]>;
  sections: Record<YouTubeChannelId, YtChannelSection[]>;
  /** Lower-case search query -> channel ids returned by search.list(type=channel). */
  search: Record<string, YouTubeChannelId[]>;
  analytics: FakeAnalyticsVideo[];
}

export interface FakeYouTubeOptions {
  /** A state object or a path to a fake-youtube-state/1 file. Default: the fixture state. */
  state?: FakeYouTubeState | string;
  /** Appends one JSON line per request. */
  logFile?: string;
  /** Page size of playlistItems.list. Default 50 (Data API maximum). */
  pageSize?: number;
  /** Timestamp used for publishedAt of new uploads. */
  now?: string;
}

export class FakeYouTubeError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string, message: string) {
    super(message);
    this.name = "FakeYouTubeError";
    this.status = status;
    this.reason = reason;
  }
}

interface UploadSession {
  uri: string;
  file: string;
  meta: InsertVideoMeta;
  marker: string;
  status: "open" | "done" | "expired";
  videoId: YouTubeVideoId | null;
}

const clone = <T>(v: T): T => structuredClone(v);

export class FakeYouTube implements YouTubeWrite, YouTubeRead {
  readonly requests: FakeRequest[] = [];
  /** Write calls refused before any request (missing or wrong token). */
  readonly refused: { method: string; id: YouTubeVideoId; reason: string }[] = [];
  /** Fault injection for upload restart tests (C5, AC10c). Each counter applies to the next N new uploads. */
  readonly faults = { interruptUpload: 0, crashAfterUpload: 0 };
  private readonly state: FakeYouTubeState;
  private readonly sessions = new Map<string, UploadSession>();
  private readonly thumbnails = new Map<YouTubeVideoId, string>();
  private idCounter = 0;
  private sessionCounter = 0;
  private readonly opts: FakeYouTubeOptions;

  constructor(opts: FakeYouTubeOptions = {}) {
    this.opts = opts;
    const state = opts.state ?? FAKE_YOUTUBE_STATE;
    this.state = typeof state === "string" ? (JSON.parse(readFileSync(state, "utf8")) as FakeYouTubeState) : clone(state);
    if (this.state.schema !== "fake-youtube-state/1") throw new Error("FakeYouTube: state must be fake-youtube-state/1");
  }

  // ---- write side (YouTubeWrite) ----

  async insertVideoPrivate(file: string, meta: InsertVideoMeta, marker: string, upload: ResumableUpload): Promise<YouTubeVideoId> {
    if (!/^sx-[A-Za-z0-9_-]+$/.test(marker)) throw new FakeYouTubeError(400, "invalidMarker", `marker ${marker} is not sx-<id>`);
    if (meta.madeForKids !== false) throw new FakeYouTubeError(400, "invalidMadeForKids", "madeForKids must be false");
    if (upload.resumableUri !== null) {
      const session = this.sessions.get(upload.resumableUri);
      this.log("videos.insert.resume", { uri: upload.resumableUri });
      if (!session || session.status === "expired") throw new FakeYouTubeError(404, "uploadSessionNotFound", `resumable session ${upload.resumableUri} is gone`);
      if (session.status === "done") return session.videoId!;
      return this.complete(session);
    }
    const uri = `https://fake.youtube.local/upload/session-${++this.sessionCounter}`;
    const session: UploadSession = { uri, file, meta: clone(meta), marker, status: "open", videoId: null };
    this.sessions.set(uri, session);
    this.log("videos.insert", { file, title: meta.title, marker, privacyStatus: "private", uri });
    await upload.onSession(uri);
    if (this.faults.interruptUpload > 0) {
      this.faults.interruptUpload--;
      throw new FakeYouTubeError(503, "uploadInterrupted", `upload ${uri} interrupted after the session opened`);
    }
    return this.complete(session);
  }

  async updateListing(id: YouTubeVideoId, listing: Listing): Promise<void> {
    const video = this.mustVideo(id);
    this.log("videos.update", { id, part: "snippet,localizations", title: listing.title, tags: listing.tags });
    video.title = listing.title;
    video.description = listing.description;
    video.tags = [...listing.tags];
    video.localizations = clone(listing.localizations);
  }

  async setThumbnail(id: YouTubeVideoId, file: string): Promise<void> {
    const video = this.mustVideo(id);
    const sha = sha256Hex(readFileSync(file));
    this.log("thumbnails.set", { id, file, sha256: sha });
    this.thumbnails.set(id, sha);
    video.thumbnailUrl = `https://fake.youtube.local/thumb/${id}/${sha.slice(0, 12)}.jpg`;
  }

  async upsertCaptionTrack(id: YouTubeVideoId, track: CaptionTrackUpload): Promise<void> {
    this.mustVideo(id);
    readFileSync(track.file);
    const tracks = (this.state.captions[id] ??= []);
    const existing = tracks.find((t) => t.language === track.language);
    this.log(existing ? "captions.update" : "captions.insert", { id, language: track.language, name: track.name, file: track.file });
    if (existing) existing.name = track.name;
    else tracks.push({ id: `cap_${id}_${track.language}`, language: track.language, name: track.name });
  }

  async setPrivacy(id: YouTubeVideoId, status: PrivacyStatus, token: ApprovalToken): Promise<void> {
    const t = token as Partial<ApprovalToken> | null | undefined;
    if (!t || typeof t !== "object" || typeof t.approvalId !== "string" || typeof t.digest !== "string" || t.action !== "set_privacy") {
      this.refused.push({ method: "setPrivacy", id, reason: "approval_required" });
      throw new FakeYouTubeError(403, "approvalRequired", `setPrivacy(${id}, ${status}) needs an ApprovalToken for set_privacy`);
    }
    const video = this.mustVideo(id);
    this.log("videos.update", { id, part: "status", privacyStatus: status, approval: true });
    video.privacyStatus = status;
  }

  async revertToPrivate(id: YouTubeVideoId, reason: string): Promise<void> {
    const video = this.mustVideo(id);
    this.log("videos.update", { id, part: "status", privacyStatus: "private", revert: reason });
    video.privacyStatus = "private";
  }

  async deleteVideo(id: YouTubeVideoId, confirmation: ConfirmationToken): Promise<void> {
    const c = confirmation as Partial<ConfirmationToken> | null | undefined;
    if (!c || typeof c !== "object" || typeof c.confirmationId !== "string" || c.kind !== "delete_reupload") {
      this.refused.push({ method: "deleteVideo", id, reason: "confirmation_required" });
      throw new FakeYouTubeError(403, "confirmationRequired", `deleteVideo(${id}) needs a delete_reupload ConfirmationToken`);
    }
    const video = this.mustVideo(id);
    this.log("videos.delete", { id });
    this.state.videos = this.state.videos.filter((v) => v.id !== id);
    const uploads = this.channel(video.channelId)?.uploadsPlaylistId;
    if (uploads) this.state.playlists[uploads] = (this.state.playlists[uploads] ?? []).filter((p) => p.videoId !== id);
  }

  // ---- read side (YouTubeRead) ----

  async getVideos(ids: YouTubeVideoId[]): Promise<YtVideo[]> {
    if (ids.length > 50) throw new FakeYouTubeError(400, "tooManyIds", "videos.list takes at most 50 ids");
    this.log("videos.list", { ids });
    return ids.flatMap((id) => {
      const v = this.state.videos.find((x) => x.id === id);
      return v ? [clone(v)] : [];
    });
  }

  async getChannel(ref: { id: YouTubeChannelId } | { handle: string } | { mine: true }): Promise<YtChannel | null> {
    this.log("channels.list", { ...ref });
    const found =
      "mine" in ref
        ? this.channel(this.state.mine)
        : "id" in ref
          ? this.channel(ref.id)
          : this.state.channels.find((c) => c.handle !== null && c.handle.toLowerCase() === ref.handle.replace(/^@?/, "@").toLowerCase());
    return found ? clone(found) : null;
  }

  async listPlaylistItems(playlistId: string, pageToken?: string): Promise<Page<YtPlaylistItem>> {
    this.log("playlistItems.list", { playlistId, pageToken: pageToken ?? null });
    const items = this.state.playlists[playlistId];
    if (!items) throw new FakeYouTubeError(404, "playlistNotFound", `playlist ${playlistId} not found`);
    const size = this.opts.pageSize ?? 50;
    const start = pageToken ? Number(/^p([0-9]+)$/.exec(pageToken)?.[1] ?? Number.NaN) : 0;
    if (!Number.isInteger(start)) throw new FakeYouTubeError(400, "invalidPageToken", `bad page token ${pageToken}`);
    const end = start + size;
    return { items: clone(items.slice(start, end)), nextPageToken: end < items.length ? `p${end}` : null };
  }

  async listCaptionTracks(videoId: YouTubeVideoId): Promise<YtCaptionTrack[]> {
    this.log("captions.list", { videoId });
    return clone(this.state.captions[videoId] ?? []);
  }

  /** commentThreads.list filtered to the video owner's own comments (pinned-comment readback). */
  async listOwnerComments(videoId: YouTubeVideoId): Promise<YtComment[]> {
    this.log("commentThreads.list", { videoId });
    const owner = this.state.videos.find((v) => v.id === videoId)?.channelId;
    return clone((this.state.comments[videoId] ?? []).filter((c) => c.authorChannelId === owner));
  }

  async insertComment(id: YouTubeVideoId, text: string, token: ApprovalToken): Promise<string> {
    if (!token || typeof token.approvalId !== "string") throw new FakeYouTubeError(403, "forbidden", "insertComment needs approval");
    const video = this.mustVideo(id);
    this.log("commentThreads.insert", { videoId: id, text });
    const list = (this.state.comments[id] ??= []);
    const commentId = `cm_${id}_${list.length + 1}`;
    list.unshift({ id: commentId, authorChannelId: video.channelId, text, publishedAt: this.opts.now ?? "2026-11-14T00:00:00Z" });
    return commentId;
  }

  async listChannelSections(channelId: YouTubeChannelId): Promise<YtChannelSection[]> {
    this.log("channelSections.list", { channelId });
    return clone(this.state.sections[channelId] ?? []);
  }

  async searchChannels(query: string, maxResults: number): Promise<YtChannel[]> {
    this.log("search.list", { q: query, type: "channel", maxResults });
    const ids = this.state.search[query.trim().toLowerCase()] ?? [];
    return ids.slice(0, maxResults).flatMap((id) => {
      const c = this.channel(id);
      return c ? [clone(c)] : [];
    });
  }

  async analytics(query: AnalyticsQuery): Promise<AnalyticsRow[]> {
    this.log("youtubeAnalytics.reports.query", { ...query });
    const dims = query.dimensions ?? [];
    const pick = (m: Partial<Record<AnalyticsMetric, number>>) => Object.fromEntries(query.metrics.flatMap((k) => (m[k] === undefined ? [] : [[k, m[k]]]))) as AnalyticsRow["metrics"];
    const rows: AnalyticsRow[] = [];
    for (const v of this.state.analytics.filter((a) => query.videoIds.includes(a.videoId))) {
      const video: Record<string, string> = dims.includes("video") ? { video: v.videoId } : {};
      if (dims.includes("elapsedVideoTimeRatio")) {
        for (const p of v.retention) rows.push({ dimensions: { ...video, elapsedVideoTimeRatio: p.ratio }, metrics: pick({ audienceWatchRatio: p.audienceWatchRatio }) });
      } else if (dims.includes("day")) {
        for (const d of v.daily.filter((x) => x.day >= query.startDate && x.day <= query.endDate)) rows.push({ dimensions: { ...video, day: d.day }, metrics: pick(d.metrics) });
      } else {
        rows.push({ dimensions: video, metrics: pick(v.totals) });
      }
    }
    return rows;
  }

  // ---- test helpers (not part of C12) ----

  /** The current stored video (no request recorded). */
  video(id: YouTubeVideoId): YtVideo | undefined {
    const v = this.state.videos.find((x) => x.id === id);
    return v ? clone(v) : undefined;
  }

  /** sha256 of the thumbnail file last set for a video. */
  thumbnailSha(id: YouTubeVideoId): string | undefined {
    return this.thumbnails.get(id);
  }

  requestsOf(endpoint: FakeEndpoint): FakeRequest[] {
    return this.requests.filter((r) => r.endpoint === endpoint);
  }

  get quotaUsed(): number {
    return this.requests.reduce((sum, r) => sum + r.units, 0);
  }

  /** Adds a video to a channel's uploads (e.g. one uploaded by an earlier run). Default: the owner's channel, private. */
  seedVideo(video: Partial<YtVideo> & { id: YouTubeVideoId }): void {
    if (this.state.videos.some((v) => v.id === video.id)) throw new Error(`seedVideo: ${video.id} already exists`);
    const v: YtVideo = {
      channelId: this.state.mine,
      title: "",
      description: "",
      tags: [],
      publishedAt: this.opts.now ?? "2026-11-14T00:00:00Z",
      privacyStatus: "private",
      durationMs: 0,
      thumbnailUrl: "",
      viewCount: 0,
      localizations: {},
      ...video,
    };
    this.state.videos.push(v);
    const uploads = this.channel(v.channelId)?.uploadsPlaylistId;
    if (uploads) (this.state.playlists[uploads] ??= []).unshift({ videoId: v.id, publishedAt: v.publishedAt });
  }

  /** What a Studio pin_comment (StudioDriver, WS5b) leaves behind: an owner comment on the video. */
  pinComment(videoId: YouTubeVideoId, text: string): void {
    const video = this.mustVideo(videoId);
    const list = (this.state.comments[videoId] ??= []);
    list.unshift({ id: `cm_${videoId}_${list.length + 1}`, authorChannelId: video.channelId, text, publishedAt: this.opts.now ?? "2026-11-14T00:00:00Z" });
  }

  /** A privacy change made outside the app (Studio by hand, a rogue agent): what privacy_watch must catch. */
  setPrivacyExternally(id: YouTubeVideoId, status: PrivacyStatus): void {
    this.mustVideo(id).privacyStatus = status;
  }

  /** Marks an open resumable session as expired (the restart then has to search the marker). */
  expireSession(uri: string): void {
    const s = this.sessions.get(uri);
    if (!s) throw new Error(`expireSession: unknown session ${uri}`);
    s.status = "expired";
  }

  // ---- internals ----

  private complete(session: UploadSession): YouTubeVideoId {
    const id = this.nextId();
    const mine = this.channel(this.state.mine)!;
    const publishedAt = this.opts.now ?? "2026-11-14T00:00:00Z";
    this.state.videos.push({
      id,
      channelId: mine.id,
      title: session.meta.title,
      description: session.meta.description,
      tags: [...session.meta.tags, session.marker],
      publishedAt,
      privacyStatus: "private",
      durationMs: 0,
      thumbnailUrl: "",
      viewCount: 0,
      localizations: {},
    });
    (this.state.playlists[mine.uploadsPlaylistId] ??= []).unshift({ videoId: id, publishedAt });
    session.status = "done";
    session.videoId = id;
    if (this.faults.crashAfterUpload > 0) {
      this.faults.crashAfterUpload--;
      throw new FakeYouTubeError(500, "crashAfterUpload", `upload ${session.uri} finished on YouTube but the caller crashed before recording ${id}`);
    }
    return id;
  }

  private nextId(): YouTubeVideoId {
    let id: string;
    do id = `fk${String(++this.idCounter).padStart(9, "0")}`;
    while (this.state.videos.some((v) => v.id === id));
    return id;
  }

  private channel(id: YouTubeChannelId): YtChannel | undefined {
    return this.state.channels.find((c) => c.id === id);
  }

  private mustVideo(id: YouTubeVideoId): YtVideo {
    const v = this.state.videos.find((x) => x.id === id);
    if (!v) throw new FakeYouTubeError(404, "videoNotFound", `video ${id} not found`);
    return v;
  }

  private log(endpoint: FakeEndpoint, args: Record<string, unknown>): void {
    const req: FakeRequest = { seq: this.requests.length + 1, endpoint, units: QUOTA_UNITS[endpoint], args };
    this.requests.push(req);
    if (this.opts.logFile) appendFileSync(this.opts.logFile, `${JSON.stringify(req)}\n`);
  }
}

