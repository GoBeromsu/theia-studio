// C6/C12 capability tokens. Only PublishGuard (packages/publishing, WS5a) creates them: the brand symbols are
// declared, never exported as values, so no other module can construct a token without an explicit cast.
import type { ConfirmationKind, EntityId, PublishActionKind, Sha256, VideoId } from "../gen/ts/index.ts";

declare const approvalTokenBrand: unique symbol;
declare const confirmationTokenBrand: unique symbol;

/** Proof that the owner approved the current bundle digest for this video (C6 requireApproved). */
export interface ApprovalToken {
  readonly [approvalTokenBrand]: true;
  readonly videoId: VideoId;
  readonly approvalId: EntityId;
  readonly action: PublishActionKind;
  /** Bundle digest at approval time; equals the current digest when the token is issued. */
  readonly digest: Sha256;
}

/** Proof that the owner accepted one confirmation (delete_reupload or auto_dub_change). */
export interface ConfirmationToken {
  readonly [confirmationTokenBrand]: true;
  readonly confirmationId: EntityId;
  readonly videoId: VideoId;
  readonly kind: ConfirmationKind;
}
