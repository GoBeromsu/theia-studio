// In-memory HTTP double of the YouTube Data API and Analytics API for tests of the Google implementation and of
// packages/publishing (WS5a). It answers the requests GoogleClient sends through an injected fetch and records
// every request, so tests can count real HTTP calls (AC8 zero requests, AC14 ledger = request count, AC10c).
// It is not the W0b fake replayer (packages/youtube/fake), which implements the interfaces directly.
import type { PrivacyStatus } from "@studio/contracts";
import type { ApiMethod, FetchLike } from "../client.ts";
import type { VideoResource } from "../read.ts";

export interface LoggedRequest {
  method: ApiMethod;
  httpMethod: string;
  url: string;
}

interface Session {
  snippet: NonNullable<VideoResource["snippet"]>;
  status: Record<string, unknown>;
  size: number;
  received: number;
  videoId: string | null;
  gone: boolean;
}

interface Caption {
  id: string;
  language: string;
  name: string;
  bytes: number;
}

interface Comment {
  id: string;
  author: string;
  text: string;
}

export interface FakeChannel {
  id: string;
  title: string;
  handle: string;
  uploadsPlaylistId: string;
}

const CHANNEL: FakeChannel = { id: "UCfakechannel0000000000a", title: "Owner", handle: "@owner", uploadsPlaylistId: "UUfakechannel0000000000a" };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const error = (status: number, reason: string) => json(status, { error: { code: status, message: reason, errors: [{ reason }] } });


async function bodyBytes(init: RequestInit | undefined): Promise<Uint8Array> {
  const b = init?.body;
  if (b === undefined || b === null) return new Uint8Array();
  if (typeof b === "string") return new TextEncoder().encode(b);
  if (b instanceof Uint8Array) return b;
  return new Uint8Array(await new Response(b).arrayBuffer());
}

function header(init: RequestInit | undefined, name: string): string | null {
  const h = new Headers(init?.headers);
  return h.get(name);
}

export class FakeYouTubeApi {
  readonly channel: FakeChannel = CHANNEL;
  readonly log: LoggedRequest[] = [];
  readonly videos = new Map<string, VideoResource>();
  /** Upload order, newest first (the uploads playlist). */
  readonly uploads: string[] = [];
  readonly sessions = new Map<string, Session>();
  readonly captions = new Map<string, Caption[]>();
  readonly comments = new Map<string, Comment[]>();
  readonly thumbnailSets = new Map<string, number>();
  /** Chunk PUT number (1-based, counted across sessions) at which the "server" stops answering. */
  hangOnChunk: number | null = null;
  /** When set, the request that completes an upload creates the video but its answer never arrives. */
  hangAfterComplete = false;
  #chunks = 0;
  #seq = 0;
  #stallWaiters: (() => void)[] = [];

  /** Resolves once a request has stalled (hangOnChunk or hangAfterComplete): the "server was killed" moment. */
  whenStalled(): Promise<void> {
    return new Promise((resolve) => this.#stallWaiters.push(resolve));
  }

  /** A response that never arrives. */
  #stall(): Promise<Response> {
    for (const w of this.#stallWaiters.splice(0)) w();
    return new Promise<Response>(() => {});
  }

  /** The fetch to inject into GoogleClient. */
  readonly fetch: FetchLike = (input, init) => this.#handle(input, init);

  /** Seed a video that already exists on the channel. */
  addVideo(v: { id?: string; title?: string; tags?: string[]; privacyStatus?: PrivacyStatus }): string {
    const id = v.id ?? this.#newVideoId();
    this.videos.set(id, {
      id,
      snippet: { channelId: CHANNEL.id, title: v.title ?? id, description: "", tags: v.tags ?? [], publishedAt: "2026-11-01T00:00:00Z", categoryId: "22", defaultLanguage: "ko", thumbnails: { default: { url: `https://i.ytimg.com/vi/${id}/default.jpg` } } },
      status: { privacyStatus: v.privacyStatus ?? "private", embeddable: true, license: "youtube", publicStatsViewable: true, selfDeclaredMadeForKids: false, uploadStatus: "processed" },
      contentDetails: { duration: "PT1M" },
      statistics: { viewCount: "0" },
      localizations: {},
    });
    this.uploads.unshift(id);
    return id;
  }

  /** Simulate an outside change (e.g. someone flipping a video public in Studio). */
  setPrivacyOutOfBand(id: string, privacyStatus: PrivacyStatus): void {
    const v = this.videos.get(id);
    if (!v?.status) throw new Error(`no video ${id}`);
    v.status.privacyStatus = privacyStatus;
  }

  /** What a Studio pin-comment step leaves behind: an owner comment on the video. */
  postOwnerComment(videoId: string, text: string): void {
    const list = this.comments.get(videoId) ?? [];
    list.push({ id: `cmt${++this.#seq}`, author: CHANNEL.id, text });
    this.comments.set(videoId, list);
  }

  expireSessions(): void {
    for (const s of this.sessions.values()) s.gone = true;
  }

  count(method?: ApiMethod): number {
    return method ? this.log.filter((r) => r.method === method).length : this.log.length;
  }

  #newVideoId(): string {
    return `vid${String(++this.#seq).padStart(8, "0")}`;
  }

  #record(method: ApiMethod, init: RequestInit | undefined, url: URL): void {
    this.log.push({ method, httpMethod: init?.method ?? "GET", url: url.toString() });
  }

  async #handle(input: string, init?: RequestInit): Promise<Response> {
    const url = new URL(input);
    const http = init?.method ?? "GET";
    const q = url.searchParams;
    const route = this.#route(http, url, init);
    if (!route) return error(404, "notFound");
    this.#record(route, init, url);
    if (!header(init, "authorization")?.startsWith("Bearer ")) return error(401, "authError");

    switch (route) {
      case "videos.insert": {
        const meta = JSON.parse(new TextDecoder().decode(await bodyBytes(init))) as { snippet: Session["snippet"]; status: Record<string, unknown> };
        const uploadId = `up${++this.#seq}`;
        this.sessions.set(uploadId, { snippet: meta.snippet, status: meta.status, size: Number(header(init, "x-upload-content-length")), received: 0, videoId: null, gone: false });
        return new Response(null, { status: 200, headers: { location: `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${uploadId}` } });
      }
      case "videos.insert.status":
      case "videos.insert.chunk": {
        const s = this.sessions.get(q.get("upload_id") ?? "");
        if (!s || s.gone) return error(404, "uploadNotFound");
        if (route === "videos.insert.chunk") {
          this.#chunks += 1;
          if (this.hangOnChunk === this.#chunks) return this.#stall();
          const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(header(init, "content-range") ?? "");
          if (range) {
            const start = Number(range[1]);
            const bytes = (await bodyBytes(init)).byteLength;
            if (start !== s.received) return error(400, "badContentRange");
            s.received += bytes;
          }
        }
        if (s.received < s.size) {
          return new Response(null, { status: 308, headers: s.received > 0 ? { range: `bytes=0-${s.received - 1}` } : {} });
        }
        if (!s.videoId) {
          s.videoId = this.addVideo({ title: s.snippet.title, tags: s.snippet.tags, privacyStatus: (s.status.privacyStatus as PrivacyStatus) ?? "public" });
          const v = this.videos.get(s.videoId);
          if (v?.snippet) Object.assign(v.snippet, { description: s.snippet.description, categoryId: s.snippet.categoryId, defaultLanguage: s.snippet.defaultLanguage });
          if (this.hangAfterComplete) return this.#stall();
        }
        return json(200, this.videos.get(s.videoId));
      }
      case "videos.list": {
        const ids = (q.get("id") ?? "").split(",").filter(Boolean);
        return json(200, { items: ids.map((id) => this.videos.get(id)).filter(Boolean) });
      }
      case "videos.update": {
        const body = JSON.parse(new TextDecoder().decode(await bodyBytes(init))) as VideoResource;
        const v = this.videos.get(body.id);
        if (!v) return error(404, "videoNotFound");
        const parts = (q.get("part") ?? "").split(",");
        if (parts.includes("snippet")) v.snippet = { ...v.snippet, ...body.snippet };
        if (parts.includes("localizations")) v.localizations = body.localizations ?? {};
        if (parts.includes("status")) v.status = { uploadStatus: v.status?.uploadStatus, ...body.status };
        return json(200, v);
      }
      case "videos.delete": {
        const id = q.get("id") ?? "";
        if (!this.videos.delete(id)) return error(404, "videoNotFound");
        this.uploads.splice(this.uploads.indexOf(id), 1);
        return new Response(null, { status: 204 });
      }
      case "thumbnails.set": {
        const id = q.get("videoId") ?? "";
        const v = this.videos.get(id);
        if (!v?.snippet) return error(404, "videoNotFound");
        const n = (this.thumbnailSets.get(id) ?? 0) + 1;
        this.thumbnailSets.set(id, n);
        v.snippet.thumbnails = { default: { url: `https://i.ytimg.com/vi/${id}/custom-${n}.jpg` } };
        return json(200, { items: [] });
      }
      case "captions.list":
        return json(200, { items: (this.captions.get(q.get("videoId") ?? "") ?? []).map((c) => ({ id: c.id, snippet: { language: c.language, name: c.name } })) });
      case "captions.insert":
      case "captions.update": {
        const raw = new TextDecoder().decode(await bodyBytes(init));
        const metaJson = /\r\n\r\n(\{.*?\})\r\n--/s.exec(raw)?.[1] ?? "{}";
        const meta = JSON.parse(metaJson) as { id?: string; snippet: { videoId: string; language: string; name: string } };
        const list = this.captions.get(meta.snippet.videoId) ?? [];
        if (route === "captions.update") {
          const c = list.find((x) => x.id === meta.id);
          if (!c) return error(404, "captionNotFound");
          c.bytes = raw.length;
        } else {
          list.push({ id: `cap${++this.#seq}`, language: meta.snippet.language, name: meta.snippet.name, bytes: raw.length });
        }
        this.captions.set(meta.snippet.videoId, list);
        return json(200, {});
      }
      case "commentThreads.list": {
        const items = (this.comments.get(q.get("videoId") ?? "") ?? []).map((c) => ({
          snippet: { channelId: CHANNEL.id, topLevelComment: { id: c.id, snippet: { authorChannelId: { value: c.author }, textOriginal: c.text, publishedAt: "2026-11-14T00:00:00Z" } } },
        }));
        return json(200, { items });
      }
      case "commentThreads.insert": {
        const body = JSON.parse(String(init?.body)) as { snippet: { videoId: string; topLevelComment: { snippet: { textOriginal: string } } } };
        this.postOwnerComment(body.snippet.videoId, body.snippet.topLevelComment.snippet.textOriginal);
        const comment = this.comments.get(body.snippet.videoId)!.at(-1)!;
        return json(200, { snippet: { topLevelComment: { id: comment.id } } });
      }
      case "channels.list": {
        if (q.get("mine") === "true" || q.get("id")?.split(",").includes(CHANNEL.id) || q.get("forHandle") === CHANNEL.handle) {
          return json(200, {
            items: [{ id: CHANNEL.id, snippet: { title: CHANNEL.title, customUrl: CHANNEL.handle }, contentDetails: { relatedPlaylists: { uploads: CHANNEL.uploadsPlaylistId } }, statistics: { subscriberCount: "10", videoCount: String(this.uploads.length) } }],
          });
        }
        return json(200, { items: [] });
      }
      case "playlistItems.list": {
        if (q.get("playlistId") !== CHANNEL.uploadsPlaylistId) return error(404, "playlistNotFound");
        const start = Number(q.get("pageToken") ?? 0);
        const size = Number(q.get("maxResults") ?? 5);
        const page = this.uploads.slice(start, start + size);
        const next = start + size < this.uploads.length ? String(start + size) : undefined;
        return json(200, { items: page.map((id) => ({ contentDetails: { videoId: id, videoPublishedAt: "2026-11-01T00:00:00Z" } })), nextPageToken: next });
      }
      case "channelSections.list":
        return json(200, { items: [{ id: "sec1", snippet: { type: "multipleChannels" }, contentDetails: { channels: ["UCother00000000000000000"] } }] });
      case "search.list":
        return json(200, { items: [{ id: { kind: "youtube#channel", channelId: CHANNEL.id } }] });
      case "youtubeAnalytics.reports.query":
        return json(200, {
          columnHeaders: [
            { name: "video", columnType: "DIMENSION" },
            { name: "views", columnType: "METRIC" },
          ],
          rows: (q.get("filters") ?? "").replace(/^video==/, "").split(",").filter(Boolean).map((id) => [id, 7]),
        });
      default:
        return error(400, "unsupported");
    }
  }

  #route(http: string, url: URL, init: RequestInit | undefined): ApiMethod | null {
    const p = url.pathname;
    if (url.host === "youtubeanalytics.googleapis.com" && p === "/v2/reports") return "youtubeAnalytics.reports.query";
    if (url.host !== "www.googleapis.com") return null;
    if (p === "/upload/youtube/v3/videos") {
      if (http === "POST") return "videos.insert";
      if (http === "PUT") return /^bytes \*\//.test(header(init, "content-range") ?? "") ? "videos.insert.status" : "videos.insert.chunk";
    }
    if (p === "/upload/youtube/v3/thumbnails/set" && http === "POST") return "thumbnails.set";
    if (p === "/upload/youtube/v3/captions") return http === "PUT" ? "captions.update" : "captions.insert";
    const base = "/youtube/v3/";
    if (!p.startsWith(base)) return null;
    const res = p.slice(base.length);
    if (res === "commentThreads" && http === "POST") return "commentThreads.insert";
    if (res === "videos") return http === "PUT" ? "videos.update" : http === "DELETE" ? "videos.delete" : "videos.list";
    const lists: Record<string, ApiMethod> = {
      captions: "captions.list",
      commentThreads: "commentThreads.list",
      channels: "channels.list",
      playlistItems: "playlistItems.list",
      channelSections: "channelSections.list",
      search: "search.list",
    };
    return http === "GET" ? (lists[res] ?? null) : null;
  }
}
