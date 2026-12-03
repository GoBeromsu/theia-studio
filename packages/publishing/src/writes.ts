// PublishWrite (C8) over YouTubeWrite: every call is checked by PublishGuard, recorded in publish_actions
// (pending -> done with readback, 4.5 rule 6) and booked in quota_ledger. Also the restart recovery of pending
// actions (C5): a pending row is run again only after a readback shows it has not taken effect, an interrupted
// upload resumes from its resumable_uri, else is adopted by its sx-<publish_action_id> marker tag, else uploads anew.
import type {
  ApprovalToken,
  CaptionTrackUpload,
  CardName,
  ConfirmationToken,
  InsertVideoMeta,
  Listing,
  PrivacyStatus,
  PublishActionKind,
  PublishWrite,
  ResumableUpload,
  VideoId,
  YouTubeRead,
  YouTubeVideoId,
} from "@studio/contracts";
import type { StudioTask } from "@studio/youtube";
import { isDefinitiveRejection } from "@studio/youtube/google/client";
import type { YouTubeWrite } from "@studio/youtube/write";
import { markerOf, type PublishActionRow, type PublishActions, type Readback } from "./actions.ts";
import type { SqlDb } from './db.ts';
import type { EditorPublicGrant, PublicView } from './editor-public.ts';
import type { Logger } from "./events.ts";
import { consumeEditorPublicToken, PublishGuardError, type Guard } from "./guard.ts";

/**
 * Runs a Studio task after approval on the pending publish_actions row `actionId` (no second row) and resolves to the
 * saved state read back from Studio; throws when the task was not done. Wired by the server to WS5b's StudioDriver.
 * Used by recovery only.
 */
export type StudioExecutor = (task: StudioTask, approval: ApprovalToken, actionId: string) => Promise<unknown>;

export interface WriterDeps {
  actions: PublishActions;
  guard: Guard;
  read: YouTubeRead;
  write: YouTubeWrite;
  log: Logger;
  studio?: StudioExecutor;
  /** Editor journals never start a replacement session when an earlier session's outcome is unknown. */
  strictUploadRecovery?: boolean;
  editorAuthority?: object;
}

export interface RecoveryResult {
  actionId: string;
  kind: PublishActionKind;
  /** confirmed: readback showed it had already happened; rerun: executed again; adopted/resumed/reuploaded: uploads. */
  outcome: "confirmed" | "rerun" | "resumed" | "adopted" | "reuploaded" | "failed" | "left_pending";
  detail?: string;
}

/** Tag lists are compared as sets of the same size: YouTube reads them back sorted, not in the order they were sent. */
const sameTags = (a: string[], b: string[]) => {
  const [x, y] = [[...a].sort(), [...b].sort()];
  return x.length === y.length && x.every((t, i) => t === y[i]);
};

const STUDIO_KINDS: Record<StudioTask["kind"], PublishActionKind> = {
  end_screen: "studio_end_screen",
  pin_comment: "studio_pin_comment",
  related_video: "studio_related_video",
  translated_thumbnail: "studio_translated_thumbnail",
  test_compare: "studio_test_compare",
  auto_dub_read: "studio_auto_dub",
  auto_dub_change: "studio_auto_dub",
};

/** A write refused because the Writer was closed (Writer.close); no publish_actions row and no request exist for it. */
export class WritesClosedError extends Error {
  constructor(reason: string) {
    super(`writes are closed: ${reason}`);
    this.name = "WritesClosedError";
  }
}

export interface SettleResult {
  /** Writes (kind and video) that were in flight at the call and settled within the limit. */
  settled: string[];
  /** Writes still in flight when the limit ran out. */
  unsettled: string[];
  waitedMs: number;
}

export class Writer {
  readonly #d: WriterDeps;
  readonly #inFlight = new Map<Promise<unknown>, string>();
  #closed: string | null = null;

  constructor(deps: WriterDeps) {
    this.#d = deps;
  }

  setStudioExecutor(studio: StudioExecutor): void { this.#d.studio = studio; }

  /**
   * Refuses every later write of forVideo and revertToPrivate with WritesClosedError before any row or request;
   * writes already running carry on (settle waits for them). `pnpm ic3` closes writes before its after snapshot.
   */
  close(reason: string): void {
    this.#closed ??= reason;
  }

  get closed(): boolean { return this.#closed !== null; }

  /** Waits until every write in flight now (write and readback) has settled, or `timeoutMs` has passed. */
  async settle(timeoutMs: number, now: () => number = Date.now): Promise<SettleResult> {
    const started = now();
    const running = [...this.#inFlight];
    const done = new Set<Promise<unknown>>();
    const all = Promise.all(running.map(([p]) => p.then(() => void done.add(p), () => void done.add(p))));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
    return {
      settled: running.filter(([p]) => done.has(p)).map(([, label]) => label),
      unsettled: running.filter(([p]) => !done.has(p)).map(([, label]) => label),
      waitedMs: now() - started,
    };
  }

  #track<T>(label: string, fn: () => Promise<T>): Promise<T> {
    if (this.#closed !== null) return Promise.reject(new WritesClosedError(this.#closed));
    const p = fn();
    this.#inFlight.set(p, label);
    const forget = () => void this.#inFlight.delete(p);
    p.then(forget, forget);
    return p;
  }

  /** A private-only upload into an independent journal, still sharing this runtime's IC3 and shutdown gates.
   * The caller owns that journal's recovery; ordinary card recovery never enumerates it. */
  privateExportUploader(deps: Pick<WriterDeps, "actions" | "read" | "write">) {
    const scoped = new Writer({ ...this.#d, ...deps, strictUploadRecovery: true });
    return (videoId: VideoId, file: string, meta: InsertVideoMeta): Promise<YouTubeVideoId> => {
      if (this.#d.guard.ic3) return Promise.reject(new PublishGuardError("blocked", "Editor uploads are disabled in IC3 mode"));
      return this.#track(`insert_video ${videoId}`, () => scoped.#insert(videoId, null, file, meta, "", { resumableUri: null, onSession: async () => {} }));
    };
  }

  /** thumbnails.set into an independent editor journal: same IC3 and shutdown gates as privateExportUploader.
   * A pending row of the same request (a crash between write and readback) is finished instead of duplicated;
   * the upload itself is idempotent on YouTube. The caller decides whether a done row is replayed. */
  editorThumbnailSetter(deps: Pick<WriterDeps, "actions" | "read" | "write">) {
    const scoped = new Writer({ ...this.#d, ...deps, strictUploadRecovery: true });
    return (videoId: VideoId, id: YouTubeVideoId, file: string): Promise<void> => {
      if (this.#d.guard.ic3) return Promise.reject(new PublishGuardError("blocked", "Editor uploads are disabled in IC3 mode"));
      return this.#track(`set_thumbnail ${videoId}`, async () => {
        const a = deps.actions;
        const open = a.pending().find((p) => p.kind === "set_thumbnail" && p.video_id === videoId && p.target_youtube_id === id && (JSON.parse(p.request_json) as { file?: string }).file === file);
        if (!open) return scoped.#writes(videoId, null).setThumbnail(id, file);
        await a.publishing(open.id, () => deps.write.setThumbnail(id, file));
        await a.finish(open.id, () => scoped.#readbackThumbnail(id));
      });
    };
  }

  /** The PublishWrite of one video and card (PublishingPort.write). */
  forVideo(videoId: VideoId, card: CardName | null): PublishWrite {
    const w = this.#writes(videoId, card);
    const t = <A extends unknown[], R>(kind: PublishActionKind, fn: (...a: A) => Promise<R>) => (...a: A) => this.#track(`${kind} ${videoId}`, () => fn(...a));
    return {
      insertComment: t("insert_comment", w.insertComment),
      insertVideoPrivate: t("insert_video", w.insertVideoPrivate),
      updateListing: t("update_listing", w.updateListing),
      setThumbnail: t("set_thumbnail", w.setThumbnail),
      upsertCaptionTrack: t("upsert_caption_track", w.upsertCaptionTrack),
      setPrivacy: t("set_privacy", w.setPrivacy),
      deleteVideo: t("delete_video", w.deleteVideo),
    };
  }

  #writes(videoId: VideoId, card: CardName | null): PublishWrite {
    return {
      insertComment: async (id, text, token) => {
        await this.#d.guard.verifyApproval(token, videoId);
        // A retry or re-run of publish (a Studio step handed to the owner, a failed check) reuses the comment an
        // earlier run posted while commentThreads.list still finds it, so the comment is never posted twice (AC10c).
        const posted = this.#d.actions.doneComment(videoId, id, text);
        if (posted) {
          const postedId = (JSON.parse(posted.readback_json ?? "null") as { id?: string } | null)?.id;
          const still = postedId ? await this.#d.actions.readingBack(posted.id, () => this.#readbackComment(id, text, postedId)) : null;
          if (still?.ok) return postedId!;
          this.#d.log.warn("posted comment no longer read back; inserting it again", { actionId: posted.id, youtubeId: id });
        }
        const act = this.#d.actions.begin({ videoId, card, kind: "insert_comment", targetYoutubeId: id, request: { text }, approvalId: token.approvalId });
        let commentId = "";
        await this.#d.actions.execute(act, async () => { commentId = await this.#d.write.insertComment(id, text, token); }, () => this.#readbackComment(id, text, commentId));
        return commentId;
      },
      insertVideoPrivate: (file, meta, marker, upload) => this.#insert(videoId, card, file, meta, marker, upload),
      updateListing: async (id, listing) => {
        const act = this.#d.actions.begin({ videoId, card, kind: "update_listing", targetYoutubeId: id, request: { listing } });
        await this.#d.actions.execute(act, () => this.#d.write.updateListing(id, listing), () => this.#readbackListing(id, listing));
      },
      setThumbnail: async (id, file) => {
        const act = this.#d.actions.begin({ videoId, card, kind: "set_thumbnail", targetYoutubeId: id, request: { file } });
        await this.#d.actions.execute(act, () => this.#d.write.setThumbnail(id, file), () => this.#readbackThumbnail(id));
      },
      upsertCaptionTrack: async (id, track) => {
        const act = this.#d.actions.begin({ videoId, card, kind: "upsert_caption_track", targetYoutubeId: id, request: { track } });
        await this.#d.actions.execute(act, () => this.#d.write.upsertCaptionTrack(id, track), () => this.#readbackCaption(id, track));
      },
      setPrivacy: async (id, status, token) => {
        // Refused before any publish_actions row or request when the token is not a valid PublishGuard token (AC8).
        if (status !== "private") await this.#d.guard.verifyApproval(token, videoId);
        await this.#recordPrivacy(videoId, card, id, status, token);
      },
      deleteVideo: async (id, confirmation) => {
        this.#d.guard.verifyConfirmation(confirmation, videoId, "delete_reupload");
        const act = this.#d.actions.begin({ videoId, card, kind: "delete_video", targetYoutubeId: id, request: {}, confirmationId: confirmation.confirmationId });
        await this.#d.actions.execute(act, () => this.#d.write.deleteVideo(id, confirmation), () => this.#readbackDeleted(id));
      },
    };
  }

  /** Kept off forVideo()/PublishingPort. Neither target nor visibility is a caller-supplied write argument. */
  promoteEditorExport(db: SqlDb, deps: Pick<WriterDeps, 'actions'|'read'|'write'>, grant: EditorPublicGrant): Promise<void> {
    return this.#track('editor_public', () => {
      const token=consumeEditorPublicToken(this.#d.guard,db,grant,this.#d.editorAuthority);
      const scoped=new Writer({...this.#d,...deps});
      return scoped.#recordPrivacy(grant.internal,null,grant.view.videoId,'public',token,grant.view);
    });
  }

  async #recordPrivacy(videoId: VideoId, card: CardName|null, id: YouTubeVideoId, status: PrivacyStatus, token: ApprovalToken, editorPublic?: PublicView): Promise<void> {
    const act=this.#d.actions.begin({videoId,card,kind:'set_privacy',targetYoutubeId:id,request:editorPublic?{status,editorPublic,reviewId:token.approvalId}:{status},approvalId:editorPublic?null:token?.approvalId??null});
    await this.#d.actions.execute(act,()=>this.#d.write.setPrivacy(id,status,token),()=>this.#readbackPrivacy(id,status,editorPublic));
  }

  /** privacy_watch path (4.5 rule 7): no token, private direction only, recorded like every other write. */
  revertToPrivate(videoId: VideoId, id: YouTubeVideoId, reason: string): Promise<void> {
    return this.#track(`revert_to_private ${videoId}`, () => this.#revertToPrivate(videoId, id, reason));
  }

  async #revertToPrivate(videoId: VideoId, id: YouTubeVideoId, reason: string): Promise<void> {
    const act = this.#d.actions.begin({ videoId, card: null, kind: "revert_to_private", targetYoutubeId: id, request: { reason } });
    await this.#d.actions.execute(act, () => this.#d.write.revertToPrivate(id, reason), () => this.#readbackPrivacy(id, "private"));
  }

  // ---- uploads (C5) ----

  async #insert(videoId: VideoId, card: CardName | null, file: string, meta: InsertVideoMeta, marker: string, upload: ResumableUpload): Promise<YouTubeVideoId> {
    // A pending upload of this video and file (process restarted, card ran again) is finished, never duplicated.
    const byMarker = marker ? this.#d.actions.byMarker(marker) : undefined;
    const unfinished =
      byMarker && byMarker.video_id === videoId && byMarker.status === "pending"
        ? byMarker
        : this.#d.actions
            .pending()
            .find((a) => a.kind === "insert_video" && a.video_id === videoId && (JSON.parse(a.request_json) as { file: string }).file === file);
    if (unfinished) return (await this.#completeUpload(unfinished, upload.onSession)).id;
    // The same card already uploaded the same request (recovery finished it, then the interrupted card ran again):
    // reuse that video only while videos.list still finds it on the channel.
    const finished = this.#d.actions.uploadedFile(videoId, card, { file, meta });
    if (finished?.target_youtube_id) {
      const target = finished.target_youtube_id;
      const [still] = await this.#d.actions.readingBack(finished.id, () => this.#d.read.getVideos([target]));
      if (still) return target;
    }
    const act = this.#d.actions.begin({ videoId, card, kind: "insert_video", targetYoutubeId: null, request: { file, meta }, marker: true });
    return (await this.#completeUpload(act, upload.onSession, true)).id;
  }

  async #completeUpload(act: PublishActionRow, notify?: (uri: string) => Promise<void>, fresh = false): Promise<{ id: YouTubeVideoId; outcome: RecoveryResult["outcome"] }> {
    const { file, meta } = JSON.parse(act.request_json) as { file: string; meta: InsertVideoMeta };
    const marker = act.idempotency_marker ?? markerOf(act.id);
    const onSession = async (uri: string) => {
      this.#d.actions.setResumableUri(act.id, uri);
      await notify?.(uri);
    };
    let id = act.target_youtube_id;
    let outcome: RecoveryResult["outcome"] = fresh ? "rerun" : "confirmed";
    if (!id) {
      try {
        if (act.resumable_uri) {
          try {
            id = await this.#d.actions.publishing(act.id, () => this.#d.write.insertVideoPrivate(file, meta, marker, { resumableUri: act.resumable_uri, onSession }));
            outcome = "resumed";
          } catch (err) {
            // The HTTP implementation and the fixture replayer report an expired session differently.
            const gone = err instanceof Error && (err.name === "ResumableSessionGoneError" ||
              ("reason" in err && err.reason === "uploadSessionNotFound" && "status" in err && err.status === 404));
            if (!gone) throw err;
          }
        }
        if (!id && !fresh) {
          id = await this.#d.actions.readingBack(act.id, () => this.findByMarker(marker));
          if (id) outcome = "adopted";
        }
        if (!id && this.#d.strictUploadRecovery && act.resumable_uri) {
          // A lost session plus an absent marker might mean a completed video is not indexed yet.
          // Leave pending: a later confirmation may adopt it, but it cannot send the bytes twice.
          throw Object.assign(new Error("Cannot confirm the result of the prior upload session"), { name: "UploadUncertainError" });
        }
        if (!id) {
          id = await this.#d.actions.publishing(act.id, () => this.#d.write.insertVideoPrivate(file, meta, marker, { resumableUri: null, onSession }));
          if (!fresh) outcome = "reuploaded";
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const rejected = isDefinitiveRejection(err) || (err instanceof Error && err.name === "WriteRefusedError");
        // A rejected session probe is not a rejection of a previous write. Retain its journal for recovery.
        if (rejected && !(this.#d.strictUploadRecovery && this.#d.actions.get(act.id)?.resumable_uri)) this.#d.actions.fail(act.id, message);
        else this.#d.actions.noteError(act.id, message);
        throw err;
      }
      this.#d.actions.setTarget(act.id, id);
    }
    const target = id;
    await this.#d.actions.finish(act.id, async () => {
      const [v] = await this.#d.read.getVideos([target]);
      const value = { videoId: target, privacyStatus: v?.privacyStatus ?? null, marker: v ? v.tags.includes(marker) : false };
      const matches = !this.#d.strictUploadRecovery || (value.marker && v?.title === meta.title && v.description === meta.description);
      return { ok: v?.privacyStatus === "private" && matches, value, detail: !v ? "uploaded video not found" : v.privacyStatus !== "private" ? `uploaded video is ${v.privacyStatus}, not private` : "uploaded video does not match the approved listing and marker" };
    });
    return { id: target, outcome };
  }

  /** Scans the channel's uploads for a video tagged with the marker (C5 step 2). */
  async findByMarker(marker: string): Promise<YouTubeVideoId | null> {
    const channel = await this.#d.read.getChannel({ mine: true });
    if (!channel) throw new Error("own channel not readable");
    let pageToken: string | undefined;
    do {
      const page = await this.#d.read.listPlaylistItems(channel.uploadsPlaylistId, pageToken);
      const ids = page.items.map((i) => i.videoId);
      if (ids.length > 0) {
        const hit = (await this.#d.read.getVideos(ids)).find((v) => v.tags.includes(marker));
        if (hit) return hit.id;
      }
      pageToken = page.nextPageToken ?? undefined;
    } while (pageToken);
    return null;
  }

  // ---- readbacks ----

  async #readbackComment(id: YouTubeVideoId, text: string, commentId?: string): Promise<Readback<unknown>> {
    const hit = (await this.#d.read.listOwnerComments(id)).find((c) => c.text === text && (!commentId || c.id === commentId));
    return { ok: !!hit, value: hit ?? null, detail: "inserted comment not found" };
  }

  async #readbackListing(id: YouTubeVideoId, listing: Listing): Promise<Readback<unknown>> {
    const [v] = await this.#d.read.getVideos([id]);
    if (!v) return { ok: false, value: null, detail: "video not found" };
    const value = { title: v.title, description: v.description, tags: v.tags, localizations: v.localizations };
    const locOk = Object.entries(listing.localizations).every(([lang, l]) => v.localizations[lang]?.title === l.title && v.localizations[lang]?.description === l.description);
    const ok = v.title === listing.title && v.description === listing.description && sameTags(v.tags, listing.tags) && locOk;
    return { ok, value, detail: "listing readback differs from the request" };
  }

  async #readbackThumbnail(id: YouTubeVideoId): Promise<Readback<unknown>> {
    const [v] = await this.#d.read.getVideos([id]);
    return { ok: !!v, value: v ? { thumbnailUrl: v.thumbnailUrl } : null, detail: "video not found" };
  }

  async #readbackCaption(id: YouTubeVideoId, track: CaptionTrackUpload): Promise<Readback<unknown>> {
    const tracks = await this.#d.read.listCaptionTracks(id);
    const hit = tracks.find((t) => t.language === track.language && t.name === track.name);
    return { ok: !!hit, value: hit ?? null, detail: "caption track not found after upload" };
  }

  async #readbackPrivacy(id: YouTubeVideoId, status: PrivacyStatus, editorPublic?: PublicView): Promise<Readback<unknown>> {
    const videos = await this.#d.read.getVideos([id]); const v=videos[0];
    if (editorPublic) return {ok:videos.length===1 && v?.id===id && v.channelId===editorPublic.channelId && v.title===editorPublic.title && v.privacyStatus==='public',
      value:{videoId:v?.id??null,channelId:v?.channelId??null,title:v?.title??null,privacyStatus:v?.privacyStatus??null},detail:'reviewed public video not verified'};
    return { ok: v?.privacyStatus === status, value: { privacyStatus: v?.privacyStatus ?? null }, detail: `privacyStatus reads ${v?.privacyStatus ?? "missing"}, not ${status}` };
  }

  async #readbackDeleted(id: YouTubeVideoId): Promise<Readback<unknown>> {
    const found = await this.#d.read.getVideos([id]);
    return { ok: found.length === 0, value: { exists: found.length > 0 }, detail: "video still exists" };
  }

  // ---- restart recovery (C5) ----

  async recoverPending(): Promise<RecoveryResult[]> {
    const out: RecoveryResult[] = [];
    for (const act of this.#d.actions.pending()) {
      try {
        out.push({ actionId: act.id, kind: act.kind, ...(await this.#recover(act)) });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.#d.log.error("publish action recovery failed", { actionId: act.id, kind: act.kind, detail });
        const now = this.#d.actions.get(act.id);
        out.push({ actionId: act.id, kind: act.kind, outcome: now?.status === "pending" ? "left_pending" : "failed", detail });
      }
    }
    return out;
  }

  async #recover(act: PublishActionRow): Promise<Omit<RecoveryResult, "actionId" | "kind">> {
    const req = JSON.parse(act.request_json) as Record<string, unknown>;
    const id = act.target_youtube_id ?? "";
    const a = this.#d.actions;
    /** Readback first; run again only when it shows the write has not taken effect. */
    const confirmOrRerun = async (check: () => Promise<Readback<unknown>>, rerun: () => Promise<void>): Promise<Omit<RecoveryResult, "actionId" | "kind">> => {
      const first = await a.readingBack(act.id, check);
      if (first.ok) {
        a.done(act.id, first.value);
        return { outcome: "confirmed" };
      }
      await a.publishing(act.id, rerun);
      await a.finish(act.id, check);
      return { outcome: "rerun" };
    };
    switch (act.kind) {
      case "insert_comment":
        return confirmOrRerun(() => this.#readbackComment(id, String(req.text)), async () => {
          const token = await this.#d.guard.requireApproved(act.video_id, "insert_comment");
          await this.#d.write.insertComment(id, String(req.text), token);
        });
      case "insert_video":
        return { outcome: (await this.#completeUpload(act)).outcome };
      case "update_listing": {
        const listing = req.listing as Listing;
        return confirmOrRerun(() => this.#readbackListing(id, listing), () => this.#d.write.updateListing(id, listing));
      }
      case "set_thumbnail":
        // The API cannot show which image is set, so the idempotent upload runs again.
        await a.publishing(act.id, () => this.#d.write.setThumbnail(id, req.file as string));
        await a.finish(act.id, () => this.#readbackThumbnail(id));
        return { outcome: "rerun" };
      case "upsert_caption_track": {
        // Track content is not readable through captions.list, so the idempotent upsert runs again.
        const track = req.track as CaptionTrackUpload;
        await a.publishing(act.id, () => this.#d.write.upsertCaptionTrack(id, track));
        await a.finish(act.id, () => this.#readbackCaption(id, track));
        return { outcome: "rerun" };
      }
      case "set_privacy": {
        if (req.editorPublic) return { outcome:'left_pending',detail:'editor public effects are never retried' };
        const status = req.status as PrivacyStatus;
        return confirmOrRerun(
          () => this.#readbackPrivacy(id, status),
          async () => {
            const token = await this.#d.guard.requireApproved(act.video_id, "set_privacy");
            await this.#d.write.setPrivacy(id, status, token);
          },
        );
      }
      case "revert_to_private":
        return confirmOrRerun(() => this.#readbackPrivacy(id, "private"), () => this.#d.write.revertToPrivate(id, String(req.reason ?? "recovery")));
      case "delete_video":
        return confirmOrRerun(
          () => this.#readbackDeleted(id),
          async () => {
            if (!act.confirmation_id) throw new PublishGuardError("approval_missing", "delete_video row has no confirmation");
            const token = await this.#d.guard.awaitConfirmation(act.confirmation_id);
            if (token === "declined") throw new PublishGuardError("approval_missing", "delete_reupload was declined");
            await this.#d.write.deleteVideo(id, token);
          },
        );
      default: {
        const task = req.task as StudioTask | undefined;
        if (!task || STUDIO_KINDS[task.kind] !== act.kind) throw new Error(`studio action ${act.id} has no task in request_json`);
        // Data API comment presence cannot prove pinning. The Studio executor owns saved-state readback.
        if (!this.#d.studio) {
          this.#d.log.warn("pending studio action left for the StudioDriver", { actionId: act.id, kind: act.kind });
          return { outcome: "left_pending" };
        }
        const token = await this.#d.guard.requireApproved(act.video_id, act.kind);
        let readback: unknown;
        try {
          readback = await this.#d.studio(task, token, act.id);
        } catch (err) {
          // Recovery has no card run and no agent-browser retry: the task is the owner's now and the row fails.
          a.fail(act.id, err instanceof Error ? err.message : String(err));
          throw err;
        }
        a.done(act.id, { rerun: true, readback: readback ?? null });
        return { outcome: "rerun" };
      }
    }
  }
}
