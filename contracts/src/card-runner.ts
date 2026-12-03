// C8 CardRunner, CardContext and PublishingPort; C6 PublishGuard.
// Cards implement only run() and machineChecks(). LLM verification, the 3-attempt cap and state changes belong
// to the engine (WS1). Engine and cards see publishing only through PublishingPort and never import the
// packages/publishing implementation.
// Card module shape (change 003): `cards/<card>/run.ts` default-exports its CardRunner (a named `runner` export is
// also accepted). PublishingPort factory (change 003): `@studio/publishing` exports
// `createPublishingPort(options): PublishingPortFactory`; the server builds it once and the engine asks it for one
// port per card run.
import type {
  CardName,
  DiagnosisFinding,
  CardOutput,
  CheckRow,
  ConfirmationDetail,
  ConfirmationKind,
  DefaultKey,
  EntityId,
  HardBlocker,
  HardBlockerScope,
  LanguageTag,
  Milliseconds,
  OrderSettings,
  OwnerDefault,
  OwnerEdit,
  PublishActionKind,
  RelPath,
  Role,
  Selection,
  Sha256,
  Timestamp,
  VerifyVerdict,
  VideoId,
  WorkerRunRequest,
  WorkerRunResult,
  YouTubeVideoId,
} from "../gen/ts/index.ts";
import type { MediaTools } from "./media-tools.ts";
import type { ApprovalToken, ConfirmationToken } from "./tokens.ts";
import type { PublishWrite, YouTubeRead } from "./youtube.ts";

/** C8 CheckResult: one machine check row (machine-checks/1 rows). */
export type CheckResult = CheckRow;
/** C8 Verdict: verify-verdict/1 (C10). */
export type Verdict = VerifyVerdict;
/** Winning owner default per slot (C4 owner_defaults, most recent row wins). */
export type OwnerDefaults = Partial<Record<DefaultKey, OwnerDefault>>;

export interface RoleInput {
  /** Absolute path of the role file (the engine resolves it from the blob store root; change 004). */
  path: string;
  sha256: Sha256;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/**
 * What a card passes to callWorker. The engine adds briefPath, cwd, sandbox (C3) and the default timeout, picks
 * the work adapter (default claude-cli) and counts the call against the order budget (C11).
 */
export interface CardWorkerRequest {
  prompt: WorkerRunRequest["prompt"];
  outputSchema: WorkerRunRequest["outputSchema"];
  timeoutMs?: number;
}

export interface CardContext {
  videoId: VideoId;
  card: CardName;
  /** Attempt number within the current order (1..3). */
  attempt: number;
  /** Absolute path of the video's data folder; card outputs go under cards/<card>/ inside it. */
  dataDir: string;
  /** Exactly the roles listed in this card's C11 inputs.roles. */
  inputs: Partial<Record<Role, RoleInput>>;
  /** Selection slots this card receives (C11 inputs.selection_slots); empty for other cards. */
  selections: Selection[];
  orderSettings: OrderSettings;
  /**
   * Per-video settings (change 004). transcribe_language is the video's language, set when its first order was
   * created (OrderCreate.transcribe_language, default Settings.transcribe_language) and never auto-detected;
   * shorts_count is Settings.shorts_count; wrapup_note_path is Settings.wrapup_note_path (change 014).
   */
  settings: { transcribe_language: LanguageTag; shorts_count: number; wrapup_note_path: RelPath | null };
  /** Present for wrapup only (change 014): every order of the video and every blocker decision. */
  history?: CardHistory;
  ownerDefaults: OwnerDefaults;
  /** owner_edits rows (restore / rerequest); non-empty for cut only (C11 inputs.owner_edits). */
  ownerEdits: OwnerEdit[];
  /** The re-order that started this run, if any; segments only for motion (C2, C7). */
  reorder: { note: string | null; segments: number[] | null } | null;
  /** Read-only video-brief.md written by the engine (about 8k tokens or less). */
  briefPath: string;
  /** Verdicts and fix lists of earlier attempts in this order. */
  priorFailures: Verdict[];
  /**
   * The owner's latest decision on each hard blocker of this video (change 021), one per blocker id and target
   * sha256, oldest first. A blocker reported again with the same id (card, scope, rule, target sha256) and a latest
   * decision yes is accepted: it no longer blocks. A new finding gets a new id and still blocks.
   */
  decisions: OwnerDecision[];
  tools: MediaTools;
  callWorker: (req: CardWorkerRequest) => Promise<WorkerRunResult>;
  /** Present only for upload, listing, publish and shorts. */
  publishing?: PublishingPort;
  /**
   * Present for upload and shorts when this run follows an accepted delete_reupload confirmation (change 003);
   * the card passes it to PublishWrite.deleteVideo before uploading again.
   */
  confirmation?: ConfirmationToken;
  signal: AbortSignal;
  log: Logger;
}

/** CardContext.decisions (change 021): one owner decision with the blocker it answers. */
export interface OwnerDecision {
  card: CardName;
  blocker: HardBlocker;
  decision: "yes" | "no";
  note: string | null;
  created_at: Timestamp;
}

/** CardContext.history (change 014, wrapup only), filled by the engine from orders, attempts and blocker_decisions. */
export interface CardHistory {
  /** Every order of the video, oldest first: the initial order and each re-order, selection and owner-edit order. */
  orders: {
    order_id: EntityId;
    kind: "order" | "reorder";
    /** The re-ordered card; null for the initial order and for selection and owner-edit orders. */
    card: CardName | null;
    note: string | null;
    started_at: Timestamp;
    finished_at: Timestamp | null;
    /** Worker calls of the order (orders.calls). */
    calls: number;
    /** Rate-limit waits inside the order's attempts (attempts.usage_json wait_ms). */
    wait_ms: Milliseconds;
  }[];
  decisions: { blocker_id: string; card: CardName; scope: HardBlockerScope; rule: string; decision: "yes" | "no"; note: string | null; created_at: Timestamp }[];
}

export interface CardRunner {
  run(ctx: CardContext): Promise<CardOutput>;
  machineChecks(ctx: CardContext, out: CardOutput): Promise<CheckResult[]>;
}

/**
 * C6 PublishGuard (packages/publishing, WS5a). requireApproved resolves only when an approval exists and its
 * digest equals the current bundle digest (bundle-digest-input/1); otherwise it rejects with a
 * PublishGuardError. The guard is the only issuer of ApprovalToken and ConfirmationToken.
 */
export interface PublishGuard {
  requireApproved(videoId: VideoId, action: PublishActionKind): Promise<ApprovalToken>;
  currentDigest(videoId: VideoId): Promise<Sha256>;
}

export type PublishGuardErrorCode = "approval_missing" | "digest_mismatch" | "blocked";

export interface PublishGuardError extends Error {
  code: PublishGuardErrorCode;
}

/**
 * C8 PublishingPort: the engine (WS1) <-> publishing (WS5a) boundary. Interface here (W0a), implementation in
 * packages/publishing (WS5a), wiring in apps/server (WS1).
 */
export interface PublishingPort {
  /** Driver bound to this card's worker; null without a Studio browser, so steps become owner tasks. */
  studio(worker: (req: CardWorkerRequest) => Promise<WorkerRunResult>): import("./youtube.ts").StudioDriver | null;
  /** C6. */
  requireApproved(videoId: VideoId, action: PublishActionKind): Promise<ApprovalToken>;
  /** Creates a confirmations row with its order (C4 confirmations.order_id, change 003); only WS5a writes it. */
  requestConfirmation(videoId: VideoId, kind: ConfirmationKind, detail: ConfirmationDetail, opts?: { orderId?: EntityId }): Promise<EntityId>;
  awaitConfirmation(id: EntityId): Promise<ConfirmationToken | "declined">;
  /** Wraps YouTubeWrite; records publish_actions (pending -> done) and quota_ledger together. */
  write: PublishWrite;
  read: YouTubeRead;
  /** The engine copies the video's selections into owner_defaults (source=selection). */
  onApprovalRecorded(cb: (videoId: VideoId, approvalId: EntityId) => void): void;
  /** declined -> the engine restores the last done attempts (C5). */
  onConfirmationResolved(cb: (id: EntityId, result: "accepted" | "declined") => void): void;
}

/**
 * Change 003: what `createPublishingPort()` of `@studio/publishing` returns. `port(videoId, card)` is the
 * PublishingPort of one card run (its writes are recorded against that video and card); `card` is null for
 * engine-side calls (confirmations, the set_privacy guard).
 */
export interface PublishingPortFactory {
  port(videoId: VideoId, card: CardName | null): PublishingPort;
  /** Same as PublishingPort.onApprovalRecorded, registered once by the engine for every video. */
  onApprovalRecorded(cb: (videoId: VideoId, approvalId: EntityId) => void): void;
  /** Same as PublishingPort.onConfirmationResolved, registered once by the engine for every video. */
  onConfirmationResolved(cb: (id: EntityId, result: "accepted" | "declined") => void): void;
}

/** Change 009: payload of the in-process event insight.diagnosis_ready (WS7a notifies, the engine writes). */
export interface DiagnosisReadyEvent {
  youtube_video_id: YouTubeVideoId;
  /** Studio video when the upload came from this app, else null. */
  video_id: VideoId | null;
  findings: DiagnosisFinding[];
}

export type DiagnosisReadyListener = (event: DiagnosisReadyEvent) => void | Promise<void>;
