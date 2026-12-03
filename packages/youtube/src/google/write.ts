// Google implementation of YouTubeWrite (C12, WS5a). Import allowed only from packages/publishing (tools/ownership
// rule youtube-write-outside-publishing). Uploads are always private; privacy can move away from private only with
// an ApprovalToken; deletes need a delete_reupload ConfirmationToken. Token genuineness (issued by PublishGuard for
// the current digest) is checked by packages/publishing before it calls this class; here a missing or wrong-kind
// token is refused before any request is sent.
import { open, readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type {
  ApprovalToken,
  CaptionTrackUpload,
  ConfirmationToken,
  InsertVideoMeta,
  Listing,
  PrivacyStatus,
  ResumableUpload,
  YouTubeVideoId,
} from "@studio/contracts";
import type { YouTubeWrite } from "../interfaces/write.ts";
import { DATA_BASE, GoogleClient, UPLOAD_BASE, YouTubeApiError, type GoogleClientOptions } from "./client.ts";
import { GoogleYouTubeRead } from "./read.ts";

/** Resumable chunks must be multiples of 256 KiB (Google resumable upload protocol). */
export const CHUNK_QUANTUM = 256 * 1024;
export const DEFAULT_CHUNK_SIZE = 32 * CHUNK_QUANTUM; // 8 MiB

/** The recorded resumable session no longer exists (404/410): the caller falls back to the marker search (C5). */
export class ResumableSessionGoneError extends Error {
  constructor() {
    super("resumable upload session is gone");
    this.name = "ResumableSessionGoneError";
  }
}

/** A write was refused before any request because a required token was missing or of the wrong kind. */
export class WriteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteRefusedError";
  }
}

/** status fields videos.update accepts; everything else (uploadStatus, failureReason, ...) is read-only. */
const WRITABLE_STATUS_FIELDS = ["privacyStatus", "embeddable", "license", "publicStatsViewable", "publishAt", "selfDeclaredMadeForKids", "containsSyntheticMedia"];

const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska" };
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

export interface GoogleYouTubeWriteOptions {
  /** Bytes per resumable PUT; a multiple of 256 KiB. */
  chunkSize?: number;
}

/** Received byte count from a 308 answer's Range header ("bytes=0-N"); 0 when absent. */
function receivedBytes(res: Response): number {
  const range = res.headers.get("range");
  const m = range ? /bytes=0-(\d+)/.exec(range) : null;
  return m ? Number(m[1]) + 1 : 0;
}

/** One chunk of the file; the handle is closed before the request goes out. */
async function readChunk(file: string, offset: number, len: number): Promise<Buffer<ArrayBuffer>> {
  const buf = Buffer.alloc(len);
  if (len === 0) return buf;
  const fh = await open(file, "r");
  try {
    await fh.read(buf, 0, len, offset);
  } finally {
    await fh.close();
  }
  return buf;
}

function multipartRelated(meta: unknown, media: Uint8Array, mediaType: string) {
  const boundary = `studio-${crypto.randomUUID()}`;
  const head = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: ${mediaType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const enc = new TextEncoder();
  return { body: Buffer.concat([enc.encode(head), media, enc.encode(tail)]), contentType: `multipart/related; boundary=${boundary}` };
}

export class GoogleYouTubeWrite implements YouTubeWrite {
  readonly #client: GoogleClient;
  readonly #read: GoogleYouTubeRead;
  readonly #chunkSize: number;

  constructor(client: GoogleClient, opts: GoogleYouTubeWriteOptions = {}) {
    this.#client = client;
    this.#read = new GoogleYouTubeRead(client);
    this.#chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
    if (this.#chunkSize <= 0 || this.#chunkSize % CHUNK_QUANTUM !== 0) throw new RangeError(`chunkSize must be a positive multiple of ${CHUNK_QUANTUM}`);
  }

  async insertVideoPrivate(file: string, meta: InsertVideoMeta, marker: string, upload: ResumableUpload): Promise<YouTubeVideoId> {
    if (!/^sx-\S+$/.test(marker)) throw new WriteRefusedError(`marker must be sx-<publish_action_id>, got ${JSON.stringify(marker)}`);
    const size = (await stat(file)).size;
    const contentType = VIDEO_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    let uri = upload.resumableUri;
    let offset = 0;
    if (uri) {
      const res = await this.#client.call("videos.insert.status", {
        httpMethod: "PUT",
        url: uri,
        headers: { "content-range": `bytes */${size}`, "content-length": "0" },
        passStatuses: [308, 404, 410],
      });
      if (res.status === 404 || res.status === 410) throw new ResumableSessionGoneError();
      if (res.status !== 308) return ((await res.json()) as { id: string }).id;
      offset = receivedBytes(res);
    } else {
      const tags = meta.tags.includes(marker) ? meta.tags : [...meta.tags, marker];
      const res = await this.#client.call("videos.insert", {
        httpMethod: "POST",
        url: `${UPLOAD_BASE}/videos`,
        query: { uploadType: "resumable", part: "snippet,status" },
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-length": String(size),
          "x-upload-content-type": contentType,
        },
        body: JSON.stringify({
          snippet: { title: meta.title, description: meta.description, tags, categoryId: meta.categoryId, defaultLanguage: meta.defaultLanguage },
          // Always private (C12). Never a parameter.
          status: { privacyStatus: "private", selfDeclaredMadeForKids: false },
        }),
      });
      const location = res.headers.get("location");
      if (!location) throw new Error("videos.insert answered without a resumable session URI");
      uri = location;
      // Persist the session before any byte is sent (C5).
      await upload.onSession(uri);
    }
    for (;;) {
      const len = Math.min(this.#chunkSize, size - offset);
      const buf = await readChunk(file, offset, len);
      const res = await this.#client.call(len > 0 ? "videos.insert.chunk" : "videos.insert.status", {
        httpMethod: "PUT",
        url: uri,
        headers: {
          "content-type": contentType,
          "content-length": String(len),
          "content-range": len > 0 ? `bytes ${offset}-${offset + len - 1}/${size}` : `bytes */${size}`,
        },
        body: buf,
        passStatuses: [308, 404, 410],
      });
      if (res.status === 404 || res.status === 410) throw new ResumableSessionGoneError();
      if (res.status !== 308) return ((await res.json()) as { id: string }).id;
      const next = receivedBytes(res);
      if (next <= offset && len > 0) throw new Error(`resumable upload made no progress at byte ${offset}`);
      offset = next;
    }
  }

  async updateListing(id: YouTubeVideoId, listing: Listing): Promise<void> {
    const [current] = await this.#read.videoResources([id], "snippet");
    if (!current) throw new YouTubeApiError("videos.list", 404, "videoNotFound", `video ${id} not found`);
    await this.#client.call("videos.update", {
      httpMethod: "PUT",
      url: `${DATA_BASE}/videos`,
      query: { part: "snippet,localizations" },
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        id,
        snippet: {
          title: listing.title,
          description: listing.description,
          tags: listing.tags,
          categoryId: current.snippet?.categoryId,
          defaultLanguage: current.snippet?.defaultLanguage,
        },
        localizations: listing.localizations,
      }),
    });
  }

  async setThumbnail(id: YouTubeVideoId, file: string): Promise<void> {
    const type = IMAGE_TYPES[extname(file).toLowerCase()];
    if (!type) throw new WriteRefusedError(`thumbnail must be png or jpeg: ${file}`);
    await this.#client.call("thumbnails.set", {
      httpMethod: "POST",
      url: `${UPLOAD_BASE}/thumbnails/set`,
      query: { videoId: id, uploadType: "media" },
      headers: { "content-type": type },
      body: await readFile(file),
    });
  }

  async upsertCaptionTrack(id: YouTubeVideoId, track: CaptionTrackUpload): Promise<void> {
    const media = await readFile(track.file);
    const existing = (await this.#read.listCaptionTracks(id)).find((t) => t.language === track.language && t.name === track.name);
    const snippet = { videoId: id, language: track.language, name: track.name, isDraft: false };
    const { body, contentType } = multipartRelated(existing ? { id: existing.id, snippet } : { snippet }, media, "application/octet-stream");
    await this.#client.call(existing ? "captions.update" : "captions.insert", {
      httpMethod: existing ? "PUT" : "POST",
      url: `${UPLOAD_BASE}/captions`,
      query: { part: "snippet", uploadType: "multipart" },
      headers: { "content-type": contentType },
      body,
    });
  }

  async setPrivacy(id: YouTubeVideoId, status: PrivacyStatus, token: ApprovalToken): Promise<void> {
    if (status !== "private" && (token === null || typeof token !== "object" || typeof token.approvalId !== "string")) {
      throw new WriteRefusedError(`setPrivacy(${status}) needs an ApprovalToken`);
    }
    await this.#updatePrivacy(id, status);
  }

  async insertComment(id: YouTubeVideoId, text: string, token: ApprovalToken): Promise<string> {
    if (!token || typeof token.approvalId !== "string") throw new WriteRefusedError("insertComment needs an ApprovalToken");
    const response = await this.#client.call("commentThreads.insert", {
      httpMethod: "POST", url: `${DATA_BASE}/commentThreads`, query: { part: "snippet" },
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ snippet: { videoId: id, topLevelComment: { snippet: { textOriginal: text } } } }),
    });
    const result = await response.json() as { snippet: { topLevelComment: { id: string } } };
    return result.snippet.topLevelComment.id;
  }

  async revertToPrivate(id: YouTubeVideoId, _reason: string): Promise<void> {
    await this.#updatePrivacy(id, "private");
  }

  async deleteVideo(id: YouTubeVideoId, confirmation: ConfirmationToken): Promise<void> {
    if (confirmation === null || typeof confirmation !== "object" || confirmation.kind !== "delete_reupload") {
      throw new WriteRefusedError("deleteVideo needs a delete_reupload ConfirmationToken");
    }
    await this.#client.call("videos.delete", { httpMethod: "DELETE", url: `${DATA_BASE}/videos`, query: { id } });
  }

  /** videos.update(part=status) clears status fields it is not given, so the writable ones (except publishAt) are read first. */
  async #updatePrivacy(id: YouTubeVideoId, privacyStatus: PrivacyStatus): Promise<void> {
    const [current] = await this.#read.videoResources([id], "status");
    if (!current) throw new YouTubeApiError("videos.list", 404, "videoNotFound", `video ${id} not found`);
    const status: Record<string, unknown> = {};
    for (const k of WRITABLE_STATUS_FIELDS) if (current.status?.[k] !== undefined) status[k] = current.status[k];
    status.privacyStatus = privacyStatus;
    // Never carry a schedule over: a private (reverted) video must not go public at publishAt, and publishAt is only
    // valid on a private video anyway. Leaving it out of status clears it.
    delete status.publishAt;
    await this.#client.call("videos.update", {
      httpMethod: "PUT",
      url: `${DATA_BASE}/videos`,
      query: { part: "status" },
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ id, status }),
    });
  }
}

/** Read and write sides sharing one client (one meter, one token cache). */
export function createGoogleYouTube(opts: GoogleClientOptions & GoogleYouTubeWriteOptions): { read: GoogleYouTubeRead; write: GoogleYouTubeWrite } {
  const client = new GoogleClient(opts);
  return { read: new GoogleYouTubeRead(client), write: new GoogleYouTubeWrite(client, opts) };
}
