// A PublishingPort (C8) for stub card tests without packages/publishing: wraps the fake YouTube replayer, issues
// ApprovalTokens only when told the video is approved, and records every write it passes on. The real port
// (PublishGuard, publish_actions, quota_ledger) is WS5a's.
import type { ApprovalToken, ConfirmationDetail, ConfirmationKind, ConfirmationToken, EntityId, PublishActionKind, PublishingPort, PublishWrite, VideoId } from "@studio/contracts";
import type { FakeYouTube } from "@studio/youtube/fake";

export interface FakePublishingOptions {
  /** Whether requireApproved resolves (default false: like PublishGuard with no approval, it rejects). */
  approved?: boolean;
  /** Answer of awaitConfirmation (default "accepted"). */
  confirmation?: "accepted" | "declined";
}

export interface FakePublishingPort extends PublishingPort {
  readonly youtube: FakeYouTube;
  /** Write calls in order: method name and video id. */
  readonly writes: { method: keyof PublishWrite; id: string | null }[];
  readonly confirmations: { id: EntityId; videoId: VideoId; kind: ConfirmationKind; detail: ConfirmationDetail }[];
  approve(approved: boolean): void;
}

const ULID_TAIL = (n: number) => String(n).padStart(26, "0");
const ZERO_SHA = "0".repeat(64);

export class PublishGuardRejection extends Error {
  readonly code = "approval_missing" as const;
  constructor(videoId: VideoId, action: PublishActionKind) {
    super(`no approval for ${videoId} (${action})`);
    this.name = "PublishGuardError";
  }
}

export function fakePublishingPort(youtube: FakeYouTube, opts: FakePublishingOptions = {}): FakePublishingPort {
  let approved = opts.approved ?? false;
  let counter = 0;
  const writes: FakePublishingPort["writes"] = [];
  const confirmations: FakePublishingPort["confirmations"] = [];
  const record = <A extends unknown[]>(method: keyof PublishWrite, fn: (...a: A) => Promise<unknown>) =>
    (async (...a: A) => {
      const result = await fn(...a);
      writes.push({ method, id: typeof a[0] === "string" && method !== "insertVideoPrivate" ? a[0] : typeof result === "string" ? result : null });
      return result;
    }) as never;
  const write: PublishWrite = {
    insertComment: record("insertComment", youtube.insertComment.bind(youtube)),
    insertVideoPrivate: record("insertVideoPrivate", (...args: Parameters<PublishWrite["insertVideoPrivate"]>) => youtube.insertVideoPrivate(args[0], args[1], `sx-pa_${ULID_TAIL(++counter)}`, args[3])),
    updateListing: record("updateListing", youtube.updateListing.bind(youtube)),
    setThumbnail: record("setThumbnail", youtube.setThumbnail.bind(youtube)),
    upsertCaptionTrack: record("upsertCaptionTrack", youtube.upsertCaptionTrack.bind(youtube)),
    setPrivacy: record("setPrivacy", youtube.setPrivacy.bind(youtube)),
    deleteVideo: record("deleteVideo", youtube.deleteVideo.bind(youtube)),
  };
  return {
    studio: () => null,
    youtube,
    writes,
    confirmations,
    approve(v: boolean) {
      approved = v;
    },
    async requireApproved(videoId: VideoId, action: PublishActionKind): Promise<ApprovalToken> {
      if (!approved) throw new PublishGuardRejection(videoId, action);
      return { videoId, approvalId: `ap_${ULID_TAIL(++counter)}`, action, digest: ZERO_SHA } as unknown as ApprovalToken;
    },
    async requestConfirmation(videoId: VideoId, kind: ConfirmationKind, detail: ConfirmationDetail): Promise<EntityId> {
      const id = `cf_${ULID_TAIL(++counter)}`;
      confirmations.push({ id, videoId, kind, detail });
      return id;
    },
    async awaitConfirmation(id: EntityId): Promise<ConfirmationToken | "declined"> {
      const c = confirmations.find((x) => x.id === id);
      if (!c) throw new Error(`unknown confirmation ${id}`);
      if ((opts.confirmation ?? "accepted") === "declined") return "declined";
      return { confirmationId: id, videoId: c.videoId, kind: c.kind } as unknown as ConfirmationToken;
    },
    write,
    read: youtube,
    onApprovalRecorded() {},
    onConfirmationResolved() {},
  };
}
