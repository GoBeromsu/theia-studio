// In-memory PublishingPort (C8) for engine and server tests until WS5a's packages/publishing is wired. It keeps
// approvals and a replayer-style log of YouTube writes in memory; confirmations use the supplied C4 database.
// Approval follows C6: it holds only while the bundle digest at approval equals the current one.
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import type {
  ApprovalToken,
  ConfirmationDetail,
  ConfirmationKind,
  ConfirmationToken,
  PublishActionKind,
  PublishingPort,
  PublishingPortFactory,
  YouTubeRead,
} from "@studio/contracts";
import type { Db } from "../db.ts";

export interface WriteLogEntry {
  op: "videos.insert" | "videos.update" | "thumbnails.set" | "captions.insert" | "videos.setPrivacy" | "videos.delete" | "commentThreads.insert";
  videoId?: string;
  detail?: unknown;
}

export interface FakeConfirmation {
  id: string;
  videoId: string;
  kind: ConfirmationKind;
  detail: ConfirmationDetail;
  status: "pending" | "accepted" | "declined";
}

export interface FakePublishing extends PublishingPortFactory {
  readonly writes: WriteLogEntry[];
  readonly confirmations: FakeConfirmation[];
  /** Counts of one write op. */
  count(op: WriteLogEntry["op"]): number;
  /** The owner approves the current bundle (POST /videos/:id/approve, WS5a). */
  approve(videoId: string): Promise<string>;
  /** The owner answers a confirmation (POST /confirmations/:id, WS5a). */
  resolve(id: string, result: "accepted" | "declined"): void;
  /** Current bundle digest per C6 (here: over the bundle files the test hands in). */
  digest(videoId: string): string;
}

/** bundleOf returns the files that make up the C6 bundle (role -> sha256) for a video. */
export function fakePublishing(bundleOf: (videoId: string) => Record<string, string>, db?: Db): FakePublishing {
  const writes: WriteLogEntry[] = [];
  const confirmations: FakeConfirmation[] = [];
  const approvals = new Map<string, { id: string; digest: string }>();
  const approvalCbs: ((videoId: string, approvalId: string) => void)[] = [];
  const resolvedCbs: ((id: string, result: "accepted" | "declined") => void)[] = [];
  const waiters = new Map<string, ((r: ConfirmationToken | "declined") => void)[]>();
  let seq = 0;
  let ytSeq = 0;

  const digest = (videoId: string) => sha256Hex(canonicalJson({ schema: "bundle-digest-input/1", video_id: videoId, files: bundleOf(videoId) }));
  const token = (c: FakeConfirmation) => ({ confirmationId: c.id, videoId: c.videoId, kind: c.kind }) as unknown as ConfirmationToken;
  const ytId = () => `yt${String(++ytSeq).padStart(9, "0")}`;

  const read: YouTubeRead = {
    getVideos: async () => [],
    getChannel: async () => null,
    listPlaylistItems: async () => ({ items: [], nextPageToken: null }),
    listCaptionTracks: async () => [],
    listOwnerComments: async () => [],
    listChannelSections: async () => [],
    searchChannels: async () => [],
    analytics: async () => [],
  };

  const port: FakePublishing & PublishingPort = {
    port: () => port,
    writes,
    confirmations,
    count: (op) => writes.filter((w) => w.op === op).length,
    digest,
    async approve(videoId) {
      const id = `apr_${String(++seq).padStart(6, "0")}`;
      approvals.set(videoId, { id, digest: digest(videoId) });
      for (const cb of approvalCbs) cb(videoId, id);
      return id;
    },
    resolve(id, result) {
      const c = confirmations.find((x) => x.id === id);
      if (!c || c.status !== "pending") throw new Error(`confirmation ${id} is not pending`);
      c.status = result;
      db?.prepare("UPDATE confirmations SET status = ?, resolved_at = ? WHERE id = ?").run(result, new Date().toISOString(), id);
      for (const w of waiters.get(id) ?? []) w(result === "declined" ? "declined" : token(c));
      waiters.delete(id);
      for (const cb of resolvedCbs) cb(id, result);
    },
    async requireApproved(videoId: string, action: PublishActionKind): Promise<ApprovalToken> {
      const a = approvals.get(videoId);
      if (!a) throw Object.assign(new Error("approval_missing"), { code: "approval_missing" });
      if (a.digest !== digest(videoId)) throw Object.assign(new Error("digest_mismatch"), { code: "digest_mismatch" });
      return { videoId, approvalId: a.id, action, digest: a.digest } as unknown as ApprovalToken;
    },
    async requestConfirmation(videoId, kind, detail, opts) {
      const id = `cnf_${String(++seq).padStart(6, "0")}`;
      confirmations.push({ id, videoId, kind, detail, status: "pending" });
      db?.prepare("INSERT INTO confirmations (id, video_id, order_id, kind, detail_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)").run(id, videoId, opts?.orderId ?? null, kind, JSON.stringify(detail), new Date().toISOString());
      return id;
    },
    awaitConfirmation(id) {
      const c = confirmations.find((x) => x.id === id);
      if (!c) return Promise.reject(new Error(`confirmation ${id} not found`));
      if (c.status !== "pending") return Promise.resolve(c.status === "declined" ? "declined" : token(c));
      return new Promise((done) => waiters.set(id, [...(waiters.get(id) ?? []), done]));
    },
    write: {
      async insertVideoPrivate(file, meta, marker) {
        const id = ytId();
        writes.push({ op: "videos.insert", videoId: id, detail: { file, title: meta.title, marker } });
        return id;
      },
      async updateListing(id, listing) {
        writes.push({ op: "videos.update", videoId: id, detail: { title: listing.title } });
      },
      async setThumbnail(id, file) {
        writes.push({ op: "thumbnails.set", videoId: id, detail: { file } });
      },
      async upsertCaptionTrack(id, track) {
        writes.push({ op: "captions.insert", videoId: id, detail: { language: track.language } });
      },
      async setPrivacy(id, status) {
        writes.push({ op: "videos.setPrivacy", videoId: id, detail: { status } });
      },
      async deleteVideo(id) {
        writes.push({ op: "videos.delete", videoId: id });
      },
      async insertComment(id, text) {
        writes.push({ op: "commentThreads.insert", videoId: id, detail: { text } });
        return `cmt_${String(++seq).padStart(6, "0")}`;
      },
    },
    read,
    // No StudioDriver in the engine tests: publish lists its Studio steps as owner tasks.
    studio: () => null,
    onApprovalRecorded(cb) {
      approvalCbs.push(cb);
    },
    onConfirmationResolved(cb) {
      resolvedCbs.push(cb);
    },
  };
  return port;
}

/** A fresh fake YouTube video id (11 chars), for cards that need one without a write. */
export function fakeYtId(n: number): string {
  return `yt${String(n).padStart(9, "0")}`;
}
