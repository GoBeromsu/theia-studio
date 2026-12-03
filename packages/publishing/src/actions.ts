// publish_actions (C4, 4.5 rule 6): every YouTube write and Studio action is recorded pending before it runs and
// becomes done only with a readback value. Writes and readbacks are booked to the quota ledger under the action id.
// Exported for WS5b (packages/publishing/studio), which records Studio steps through the same recorder.
import type { CardName, PublishActionKind, PublishActionStatus, VideoId } from "@studio/contracts";
import { isDefinitiveRejection } from "@studio/youtube/google/client";
import { isoNow, newId, row, rows, run, type SqlDb } from "./db.ts";
import type { EventSink } from "./events.ts";
import type { QuotaLedger } from "./ledger.ts";

export interface PublishActionRow {
  id: string;
  video_id: VideoId;
  card: CardName | null;
  kind: PublishActionKind;
  status: PublishActionStatus;
  target_youtube_id: string | null;
  request_json: string;
  readback_json: string | null;
  resumable_uri: string | null;
  idempotency_marker: string | null;
  approval_id: string | null;
  confirmation_id: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface BeginAction {
  videoId: VideoId;
  card: CardName | null;
  kind: PublishActionKind;
  targetYoutubeId: string | null;
  request: unknown;
  /** Give the row an sx-<id> idempotency marker (uploads, C5). */
  marker?: boolean;
  approvalId?: string | null;
  confirmationId?: string | null;
}

export interface Readback<T> {
  /** false: the write did not take effect as requested; the action fails with `detail`. */
  ok: boolean;
  value: T;
  detail?: string;
}

/** Marker tag of a publish action (C5). */
export const markerOf = (actionId: string) => `sx-${actionId}`;

export class PublishActions {
  readonly #db: SqlDb;
  readonly #events: EventSink;
  readonly #ledger: QuotaLedger;
  readonly #now: () => number;

  constructor(db: SqlDb, events: EventSink, ledger: QuotaLedger, now: () => number = Date.now) {
    this.#db = db;
    this.#events = events;
    this.#ledger = ledger;
    this.#now = now;
  }

  begin(a: BeginAction): PublishActionRow {
    const now = this.#now();
    const id = newId("act", now);
    const r: PublishActionRow = {
      id,
      video_id: a.videoId,
      card: a.card,
      kind: a.kind,
      status: "pending",
      target_youtube_id: a.targetYoutubeId,
      request_json: JSON.stringify(a.request),
      readback_json: null,
      resumable_uri: null,
      idempotency_marker: a.marker ? markerOf(id) : null,
      approval_id: a.approvalId ?? null,
      confirmation_id: a.confirmationId ?? null,
      error: null,
      created_at: isoNow(now),
      finished_at: null,
    };
    run(
      this.#db,
      `INSERT INTO publish_actions (id, video_id, card, kind, status, target_youtube_id, request_json, readback_json, resumable_uri,
         idempotency_marker, approval_id, confirmation_id, error, created_at, finished_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, NULL)`,
      r.id,
      r.video_id,
      r.card,
      r.kind,
      r.target_youtube_id,
      r.request_json,
      r.idempotency_marker,
      r.approval_id,
      r.confirmation_id,
      r.created_at,
    );
    this.#emit(r);
    return r;
  }

  get(id: string): PublishActionRow | undefined {
    return row<PublishActionRow>(this.#db, "SELECT * FROM publish_actions WHERE id = ?", id);
  }

  pending(): PublishActionRow[] {
    return rows<PublishActionRow>(this.#db, "SELECT * FROM publish_actions WHERE status = 'pending' ORDER BY created_at, rowid");
  }

  /**
   * Newest done upload of the same request by the same card of the video: same blob (content-addressed path) and
   * same meta, which for a short names its window (title `Short <window_id>`), so two shorts with identical bytes
   * never share a YouTube id. An upload whose YouTube video has any delete_video row (done, pending or failed: a
   * delete that did not reach done may still have taken effect) is never offered. The caller reads the video back
   * before reusing the id.
   */
  uploadedFile(videoId: VideoId, card: CardName | null, request: { file: string; meta: unknown }): PublishActionRow | undefined {
    return row<PublishActionRow>(
      this.#db,
      `SELECT u.* FROM publish_actions u WHERE u.video_id = ? AND u.card IS ? AND u.kind = 'insert_video' AND u.status = 'done'
         AND u.target_youtube_id IS NOT NULL AND u.request_json = ? AND NOT EXISTS (SELECT 1 FROM publish_actions d
           WHERE d.kind = 'delete_video' AND d.target_youtube_id = u.target_youtube_id)
       ORDER BY u.created_at DESC, u.rowid DESC LIMIT 1`,
      videoId,
      card,
      JSON.stringify(request),
    );
  }

  /**
   * Newest done insert_comment of the same video, YouTube video and text (any card): the comment a retry or re-run
   * of publish reuses after reading it back, instead of posting it a second time (AC10c).
   */
  doneComment(videoId: VideoId, youtubeId: string, text: string): PublishActionRow | undefined {
    return row<PublishActionRow>(
      this.#db,
      `SELECT * FROM publish_actions WHERE video_id = ? AND kind = 'insert_comment' AND status = 'done' AND target_youtube_id = ?
         AND request_json = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      videoId,
      youtubeId,
      JSON.stringify({ text }),
    );
  }

  byMarker(marker: string): PublishActionRow | undefined {
    return row<PublishActionRow>(this.#db, "SELECT * FROM publish_actions WHERE idempotency_marker = ?", marker);
  }

  setResumableUri(id: string, uri: string): void {
    run(this.#db, "UPDATE publish_actions SET resumable_uri = ? WHERE id = ?", uri, id);
  }

  setTarget(id: string, youtubeId: string): void {
    run(this.#db, "UPDATE publish_actions SET target_youtube_id = ? WHERE id = ?", youtubeId, id);
  }

  /** Keeps the row pending (outcome unknown, recovery re-checks it) but records what happened. */
  noteError(id: string, error: string): void {
    run(this.#db, "UPDATE publish_actions SET error = ? WHERE id = ?", error, id);
  }

  done(id: string, readback: unknown): void {
    run(
      this.#db,
      "UPDATE publish_actions SET status = 'done', readback_json = ?, error = NULL, finished_at = ? WHERE id = ? AND status = 'pending'",
      JSON.stringify(readback ?? null),
      isoNow(this.#now()),
      id,
    );
    this.#emitId(id);
  }

  fail(id: string, error: string, readback?: unknown): void {
    run(
      this.#db,
      "UPDATE publish_actions SET status = 'failed', error = ?, readback_json = ?, finished_at = ? WHERE id = ? AND status = 'pending'",
      error,
      readback === undefined ? null : JSON.stringify(readback),
      isoNow(this.#now()),
      id,
    );
    this.#emitId(id);
  }

  /** Books fn's API requests to this action (purpose publish). */
  publishing<T>(actionId: string, fn: () => Promise<T>): Promise<T> {
    return this.#ledger.within({ purpose: "publish", publishActionId: actionId }, fn);
  }

  /** Books fn's API requests to this action (purpose readback). */
  readingBack<T>(actionId: string, fn: () => Promise<T>): Promise<T> {
    return this.#ledger.within({ purpose: "readback", publishActionId: actionId }, fn);
  }

  /**
   * Runs one recorded write: the row is already pending; `write` runs, then `readback` decides done or failed. A
   * definitive API rejection marks the row failed; any other error (network, 5xx, crash) leaves it pending so the
   * restart recovery reads YouTube before deciding to run it again (C5).
   */
  async execute<T, R>(action: PublishActionRow, write: () => Promise<T>, readback: (result: T) => Promise<Readback<R>>): Promise<T> {
    let result: T;
    try {
      result = await this.publishing(action.id, write);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isDefinitiveRejection(err) || (err instanceof Error && err.name === "WriteRefusedError")) this.fail(action.id, message);
      else this.noteError(action.id, message);
      throw err;
    }
    await this.finish(action.id, () => readback(result));
    return result;
  }

  /** Reads back and closes a pending row. */
  async finish<R>(actionId: string, readback: () => Promise<Readback<R>>): Promise<Readback<R>> {
    const rb = await this.readingBack(actionId, readback);
    if (rb.ok) this.done(actionId, rb.value);
    else this.fail(actionId, rb.detail ?? "readback does not match the request", rb.value);
    if (!rb.ok) throw new Error(`publish action ${actionId}: ${rb.detail ?? "readback does not match the request"}`);
    return rb;
  }

  #emitId(id: string): void {
    const r = this.get(id);
    if (r) this.#emit(r);
  }

  #emit(r: PublishActionRow): void {
    this.#events.emit({ type: "publish.action", video_id: r.video_id, at: isoNow(this.#now()), action_id: r.id, kind: r.kind, status: r.status });
  }
}
