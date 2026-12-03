// PublishGuard (C6) and the capability tokens (C12). This module is the only place an ApprovalToken or a
// ConfirmationToken is created: the issuing functions are module-private and every issued token is remembered, so
// a token built anywhere else (a cast object literal) is refused by verifyApproval/verifyConfirmation before any
// YouTube request. Approvals and confirmations (C4 tables, writer WS5a) live here because they are what tokens
// stand for.
import type {
  Approval,
  ApprovalToken,
  Confirmation,
  ConfirmationDetail,
  ConfirmationKind,
  ConfirmationToken,
  EntityId,
  PublishActionKind,
  PublishGuard,
  PublishGuardErrorCode,
  PublishGuardError as PublishGuardErrorShape,
  Sha256,
  VideoId,
} from "@studio/contracts";
import { consumeEditorGrant, type EditorPublicGrant } from './editor-public.ts';
import { BundleError, Bundles, toApproval } from "./bundle.ts";
import type { BlockerDecisions } from "./blockers.ts";
import { isoNow, newId, row, rows, run, type SqlDb } from "./db.ts";
import { silentLogger, type EventSink, type Logger } from "./events.ts";

export class PublishGuardError extends Error implements PublishGuardErrorShape {
  readonly code: PublishGuardErrorCode;
  constructor(code: PublishGuardErrorCode, message: string) {
    super(message);
    this.name = "PublishGuardError";
    this.code = code;
  }
}

/** Approval route refusal: 409 gate waiting/locked or digest changed (routes.json POST /videos/:id/approval). */
export class ApprovalConflictError extends Error {
  readonly reason: "waiting" | "locked" | "digest_changed";
  constructor(reason: ApprovalConflictError["reason"], message: string) {
    super(message);
    this.name = "ApprovalConflictError";
    this.reason = reason;
  }
}

export class ConfirmationError extends Error {
  readonly code: "not_found" | "already_resolved" | "ic3_refused";
  constructor(code: ConfirmationError["code"], message: string) {
    super(message);
    this.name = "ConfirmationError";
    this.code = code;
  }
}

/** Confirmation kinds whose acceptance deletes or replaces a video on YouTube; IC3 mode refuses accepting them. */
export function deletesOrReplacesVideo(kind: string): boolean {
  return kind.startsWith("delete_") || /(^|_)(reupload|replace|remove)(_|$)/.test(kind);
}

const issuedApprovals = new WeakSet<object>();
const issuedConfirmations = new WeakSet<object>();

function issueApprovalToken(fields: { videoId: VideoId; approvalId: EntityId; action: PublishActionKind; digest: Sha256 }): ApprovalToken {
  const token = Object.freeze({ ...fields }) as unknown as ApprovalToken;
  issuedApprovals.add(token);
  return token;
}

function issueConfirmationToken(fields: { confirmationId: EntityId; videoId: VideoId; kind: ConfirmationKind }): ConfirmationToken {
  const token = Object.freeze({ ...fields }) as unknown as ConfirmationToken;
  issuedConfirmations.add(token);
  return token;
}

interface ConfirmationRow {
  id: EntityId;
  video_id: VideoId;
  kind: ConfirmationKind;
  status: Confirmation["status"];
  order_id: EntityId | null;
  detail_json: string;
  created_at: string;
  resolved_at: string | null;
}

const toConfirmation = (r: ConfirmationRow): Confirmation => ({
  id: r.id,
  video_id: r.video_id,
  kind: r.kind,
  status: r.status,
  order_id: r.order_id,
  detail: JSON.parse(r.detail_json) as ConfirmationDetail,
  created_at: r.created_at,
  resolved_at: r.resolved_at,
});

export interface GuardOptions {
  /**
   * IC3 mode (env STUDIO_IC3=1, set by `pnpm ic3`): the run on the owner's real channel stops at the approval screen,
   * so the guard refuses every approval, every approved action (setPrivacy to anything but private, the comment, every
   * Studio step) and every token check, whatever the approval state, refuses accepting a confirmation that deletes or
   * replaces a video (delete_reupload and friends), and logs each refusal. Defence in depth behind the runner never
   * pressing approve.
   */
  ic3?: boolean;
  log?: Logger;
}

export type ApprovalRecordedListener = (videoId: VideoId, approvalId: EntityId) => void;
export type ConfirmationResolvedListener = (id: EntityId, result: "accepted" | "declined") => void;

export class Guard implements PublishGuard {
  readonly #db: SqlDb;
  readonly #bundles: Bundles;
  readonly #blockers: BlockerDecisions;
  readonly #events: EventSink;
  readonly #now: () => number;
  readonly #ic3: boolean;
  readonly #log: Logger;
  readonly #approvalListeners: ApprovalRecordedListener[] = [];
  readonly #confirmationListeners: ConfirmationResolvedListener[] = [];
  readonly #waiters = new Map<EntityId, ((r: "accepted" | "declined") => void)[]>();

  constructor(db: SqlDb, bundles: Bundles, blockers: BlockerDecisions, events: EventSink, now: () => number = Date.now, opts: GuardOptions = {}) {
    this.#db = db;
    this.#bundles = bundles;
    this.#blockers = blockers;
    this.#events = events;
    this.#now = now;
    this.#ic3 = opts.ic3 ?? false;
    this.#log = opts.log ?? silentLogger;
  }

  /** True in IC3 mode: approval and every post-approval action are refused. */
  get ic3(): boolean {
    return this.#ic3;
  }

  /** IC3 mode: logs the refusal of `what` for `videoId` and returns the error to throw. */
  #ic3Refusal(videoId: VideoId, what: string): PublishGuardError {
    const message = `IC3 mode (STUDIO_IC3=1): ${what} for ${videoId} refused; IC3 stops at the approval screen and the video stays private`;
    this.#log.warn("ic3 refusal", { video_id: videoId, refused: what });
    return new PublishGuardError("blocked", message);
  }

  async currentDigest(videoId: VideoId): Promise<Sha256> {
    return (await this.#bundles.current(videoId)).digest;
  }

  /** C6: an approval row whose digest equals the current bundle digest, and no open blocker. */
  async requireApproved(videoId: VideoId, action: PublishActionKind): Promise<ApprovalToken> {
    if (this.#ic3) throw this.#ic3Refusal(videoId, `approved action ${action}`);
    let digest: Sha256;
    try {
      digest = await this.currentDigest(videoId);
    } catch (err) {
      if (err instanceof BundleError) throw new PublishGuardError("approval_missing", err.message);
      throw err;
    }
    const open = this.#blockers.open(videoId);
    if (open.length > 0) throw new PublishGuardError("blocked", `video ${videoId} has ${open.length} open blocker(s)`);
    const approval = this.#bundles.approvalFor(videoId, digest);
    if (!approval) {
      const any = this.#bundles.latestApproval(videoId);
      throw any
        ? new PublishGuardError("digest_mismatch", `the bundle of ${videoId} changed after approval ${any.id}; approve again`)
        : new PublishGuardError("approval_missing", `video ${videoId} is not approved`);
    }
    return issueApprovalToken({ videoId, approvalId: approval.id, action, digest });
  }

  /** Refuses a token PublishGuard did not issue, one for another video, or one whose approval is no longer valid. */
  async verifyApproval(token: ApprovalToken, videoId: VideoId): Promise<void> {
    if (this.#ic3) throw this.#ic3Refusal(videoId, `approval token check${token && typeof token === "object" && typeof token.action === "string" ? ` for ${token.action}` : ""}`);
    if (token === null || typeof token !== "object" || !issuedApprovals.has(token)) throw new PublishGuardError("approval_missing", "not an ApprovalToken issued by PublishGuard");
    if (token.videoId !== videoId) throw new PublishGuardError("approval_missing", `ApprovalToken is for ${token.videoId}, not ${videoId}`);
    const fresh = await this.requireApproved(videoId, token.action);
    if (fresh.digest !== token.digest) throw new PublishGuardError("digest_mismatch", "the bundle changed after this token was issued");
  }

  verifyConfirmation(token: ConfirmationToken, videoId: VideoId, kind: ConfirmationKind): void {
    if (this.#ic3 && deletesOrReplacesVideo(kind)) throw this.#ic3Refusal(videoId, `confirmation token check for ${kind}`);
    if (token === null || typeof token !== "object" || !issuedConfirmations.has(token)) throw new PublishGuardError("approval_missing", "not a ConfirmationToken issued by PublishGuard");
    const r = row<ConfirmationRow>(this.#db, "SELECT * FROM confirmations WHERE id = ?", token.confirmationId);
    if (!r || r.status !== "accepted" || r.video_id !== videoId || r.kind !== kind || token.videoId !== videoId || token.kind !== kind) {
      throw new PublishGuardError("approval_missing", `confirmation ${token.confirmationId} does not accept ${kind} for ${videoId}`);
    }
  }

  // ---- approvals (POST /videos/:id/approval) ----

  async recordApproval(videoId: VideoId, seenDigest: Sha256): Promise<{ approval: Approval; created: boolean }> {
    if (this.#ic3) {
      this.#ic3Refusal(videoId, "approval");
      throw new ApprovalConflictError("locked", `IC3 mode (STUDIO_IC3=1): approval of ${videoId} refused; IC3 stops at the approval screen`);
    }
    const { content, digest } = await this.#bundles.current(videoId);
    if (seenDigest !== digest) throw new ApprovalConflictError("digest_changed", "the bundle changed since it was shown; reload and approve again");
    const gate = this.#bundles.gate(videoId, digest);
    if (gate === "waiting" || gate === "locked") throw new ApprovalConflictError(gate, `approval gate is ${gate}`);
    const existing = this.#bundles.approvalFor(videoId, digest);
    if (existing) return { approval: toApproval(existing, digest), created: false };
    const now = this.#now();
    const id = newId("appr", now);
    const approvedAt = isoNow(now);
    run(
      this.#db,
      "INSERT INTO approvals (id, video_id, digest, digest_input_json, approved_at) VALUES (?, ?, ?, ?, ?)",
      id,
      videoId,
      digest,
      JSON.stringify(content.digestInput),
      approvedAt,
    );
    for (const cb of this.#approvalListeners) cb(videoId, id);
    return { approval: { id, video_id: videoId, digest, approved_at: approvedAt, valid: true }, created: true };
  }

  onApprovalRecorded(cb: ApprovalRecordedListener): void {
    this.#approvalListeners.push(cb);
  }

  // ---- confirmations (PublishingPort.requestConfirmation, /confirmations/:id) ----

  /**
   * A delete_reupload confirmation always names the re-order it belongs to (confirmations.order_id, change 003):
   * declining it restores that order's cards, so one without an order id is refused.
   */
  requestConfirmation(videoId: VideoId, kind: ConfirmationKind, detail: ConfirmationDetail, opts?: { orderId?: EntityId }): EntityId {
    if (!this.#bundles.videoExists(videoId)) throw new Error(`video ${videoId} not found`);
    if (kind === "delete_reupload" && !opts?.orderId) throw new Error(`a delete_reupload confirmation for ${videoId} needs the order id of its re-order`);
    const now = this.#now();
    const id = newId("conf", now);
    const at = isoNow(now);
    run(
      this.#db,
      "INSERT INTO confirmations (id, video_id, kind, status, order_id, detail_json, created_at, resolved_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, NULL)",
      id,
      videoId,
      kind,
      opts?.orderId ?? null,
      JSON.stringify(detail),
      at,
    );
    this.#events.emit({ type: "confirmation.created", video_id: videoId, at, confirmation_id: id, kind });
    return id;
  }

  getConfirmation(id: string): Confirmation {
    const r = row<ConfirmationRow>(this.#db, "SELECT * FROM confirmations WHERE id = ?", id);
    if (!r) throw new ConfirmationError("not_found", `confirmation ${id} not found`);
    return toConfirmation(r);
  }

  listConfirmations(videoId: VideoId, status?: Confirmation["status"]): Confirmation[] {
    return rows<ConfirmationRow>(this.#db,
      `SELECT * FROM confirmations WHERE video_id = ?${status ? " AND status = ?" : ""} ORDER BY created_at DESC, rowid DESC`,
      ...status ? [videoId, status] : [videoId],
    ).map(toConfirmation);
  }

  resolveConfirmation(id: string, result: "accepted" | "declined"): Confirmation {
    const current = this.getConfirmation(id);
    if (current.status !== "pending") throw new ConfirmationError("already_resolved", `confirmation ${id} is already ${current.status}`);
    if (this.#ic3 && result === "accepted" && deletesOrReplacesVideo(current.kind)) {
      this.#ic3Refusal(current.video_id, `accepting confirmation ${id} (${current.kind})`);
      throw new ConfirmationError("ic3_refused", `IC3 mode (STUDIO_IC3=1): accepting ${current.kind} confirmation ${id} refused; IC3 never deletes or replaces a video`);
    }
    const at = isoNow(this.#now());
    run(this.#db, "UPDATE confirmations SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'", result, at, id);
    this.#events.emit({ type: "confirmation.resolved", video_id: current.video_id, at, confirmation_id: id, kind: current.kind, result });
    for (const cb of this.#confirmationListeners) cb(id, result);
    for (const w of this.#waiters.get(id) ?? []) w(result);
    this.#waiters.delete(id);
    return { ...current, status: result, resolved_at: at };
  }

  /** Resolves when the owner answers; survives restarts because a resolved row answers immediately. */
  async awaitConfirmation(id: EntityId): Promise<ConfirmationToken | "declined"> {
    const c = this.getConfirmation(id);
    const result =
      c.status === "pending"
        ? await new Promise<"accepted" | "declined">((resolve) => {
            this.#waiters.set(id, [...(this.#waiters.get(id) ?? []), resolve]);
          })
        : c.status;
    if (result === "declined") return "declined";
    if (this.#ic3 && deletesOrReplacesVideo(c.kind)) throw this.#ic3Refusal(c.video_id, `confirmation token for ${c.kind} (${id})`);
    return issueConfirmationToken({ confirmationId: id, videoId: c.video_id, kind: c.kind });
  }

  onConfirmationResolved(cb: ConfirmationResolvedListener): void {
    this.#confirmationListeners.push(cb);
  }
}

/** One-shot provider token for the isolated editor writer only. Not registered as a card approval:
 * verifyApproval rejects it even for the same video. No editor approval is inserted in the engine. */
export function consumeEditorPublicToken(guard: Guard, db: SqlDb, grant: EditorPublicGrant, authority:object|undefined): ApprovalToken {
  if (guard.ic3 || !consumeEditorGrant(db, grant, authority)) throw new PublishGuardError('approval_missing', 'No matching fresh editor public review');
  return Object.freeze({videoId:grant.internal, approvalId:newId('epub'), action:'set_privacy', digest:grant.view.digest}) as unknown as ApprovalToken;
}
