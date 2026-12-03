// Assembly of the WS5a publishing base. The server (WS1, apps/server) creates one Publishing with the studio.db
// handle, the YouTube implementation factory and its SSE sink, then hands `port(videoId, card)`
// to upload/listing/shorts/publish cards (C8), `{ publishing }` to the routes plugin (C13) and readFor("insight" |
// "discover") to packages/insight, so every YouTube request of the app lands in quota_ledger.
import type { CardName, PublishingPort, PublishingPortFactory, VideoId, YouTubeRead } from "@studio/contracts";
import type { CallMeter } from "@studio/youtube/google/client";
import type { YouTubeWrite } from "@studio/youtube/write";
import { EditorPublicReviews, type PublicView, type PublicTarget, type PublicSnapshot, type PublicReview } from './editor-public.ts';
import { PublishActions } from "./actions.ts";
import { BlockerDecisions } from "./blockers.ts";
import { Bundles, RoleBundleSource, settingsVideoDir, type VideoDir } from "./bundle.ts";
import type { SqlDb } from "./db.ts";
import { silentLogger, type EventSink, type Logger } from "./events.ts";
import { Guard } from "./guard.ts";
import { QuotaLedger, type QuotaPurpose } from "./ledger.ts";
import { PrivacyWatch, type PrivacyAlarm } from "./privacy-watch.ts";
import { Writer, type RecoveryResult, type StudioExecutor } from "./writes.ts";
import { publishingStudioDriver, studioExecutor, type StudioWiring } from "../studio/port.ts";

export interface YouTubeSides {
  read: YouTubeRead;
  write: YouTubeWrite;
}

export interface PublishingOptions {
  db: SqlDb;
  /** Builds the YouTube implementation with the ledger's meter (Google: createGoogleYouTube({ auth, meter })). */
  youtube: (meter: CallMeter) => YouTubeSides;
  events: EventSink;
  log?: Logger;
  /** Data folder of a video; default <settings.data_root>/<video_id>. */
  videoDir?: VideoDir;
  /** Re-runs a pending Studio action on restart (WS5b StudioDriver). */
  studio?: StudioExecutor;
  /** Absent without a configured Studio browser: card steps become owner tasks. */
  studioBrowser?: StudioWiring["browser"];
  onPrivacyAlarm?: (alarm: PrivacyAlarm) => void;
  now?: () => number;
  /** IC3 mode (GuardOptions.ic3); also on when the process runs with STUDIO_IC3=1. */
  ic3?: boolean;
}

export interface Publishing extends PublishingPortFactory {
  readonly guard: Guard;
  readonly blockers: BlockerDecisions;
  readonly bundles: Bundles;
  readonly actions: PublishActions;
  readonly ledger: QuotaLedger;
  readonly writer: Writer;
  readonly privacyWatch: PrivacyWatch;
  /** C8 PublishingPort bound to one video (write rows carry this video and card). */
  port(videoId: VideoId, card: CardName | null): PublishingPort;
  /** Same backend, privacy checks, resumable protocol and runtime write gate as the card port. The
   * independent journal is never scheduled by the engine or scanned by its startup recovery. */
  privateExportUploader(db: SqlDb): ReturnType<Writer["privateExportUploader"]>;
  /** thumbnails.set recorded in the same independent journal as privateExportUploader. */
  editorThumbnailSetter(db: SqlDb): ReturnType<Writer["editorThumbnailSetter"]>;
  /** Only a live, one-use grant minted after fresh ownership + public review can reach this writer. */
  previewEditorPublic(db: SqlDb,target:PublicTarget,snapshot:PublicSnapshot):Promise<PublicReview>;
  claimEditorPublic(view:PublicView,nonce:string,confirmed:boolean):(db:SqlDb,snapshot:PublicSnapshot,checkMode:()=>void)=>Promise<void>;
  /** YouTubeRead whose requests are booked to `purpose` in quota_ledger. */
  readFor(purpose: QuotaPurpose): YouTubeRead;
  /** Owner activity for the draft gate timer (routes.json owner_activity; WS1 listens). */
  onOwnerActivity(cb: (videoId: VideoId) => void): void;
  ownerActivity(videoId: VideoId): void;
  /** C5 restart recovery of pending publish_actions; call once at server start. */
  recoverPending(): Promise<RecoveryResult[]>;
  /** 4.5 rule 7; returns a stop function. */
  startPrivacyWatch(intervalMs?: number): () => void;
}

export function createPublishingPort(opts: PublishingOptions): Publishing {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? silentLogger;
  const ledger = new QuotaLedger(opts.db, now);
  const yt = opts.youtube(ledger.meter);
  const blockers = new BlockerDecisions(opts.db, opts.events, now);
  const videoDir = opts.videoDir ?? settingsVideoDir(opts.db);
  const bundles = new Bundles(opts.db, new RoleBundleSource(opts.db, videoDir), blockers, videoDir);
  const guard = new Guard(opts.db, bundles, blockers, opts.events, now, { ic3: opts.ic3 === true || process.env.STUDIO_IC3 === "1", log });
  const actions = new PublishActions(opts.db, opts.events, ledger, now);
  const readFor = (purpose: QuotaPurpose): YouTubeRead => bookedRead(yt.read, ledger, purpose);
  const editorAuthority={};
  const reviews=new EditorPublicReviews(editorAuthority, now);
  const writer = new Writer({ editorAuthority, actions, guard, read: readFor("readback"), write: yt.write, log, studio: opts.studio });
  const privacyWatch = new PrivacyWatch({
    db: opts.db,
    read: yt.read,
    writer,
    ledger,
    log,
    now,
    onAlarm: opts.onPrivacyAlarm ?? ((a) => log.error("privacy_watch alarm", { ...a })),
  });
  const activity: ((videoId: VideoId) => void)[] = [];

  /** Recorder, metered read and write bound to an isolated editor journal. */
  const editorJournal = (db: SqlDb) => {
    const local = new QuotaLedger(db, now);
    const recorder = new PublishActions(db, { emit() {} }, local, now);
    const sides = opts.youtube((call) => {
      local.meter(call);
      // Keep the app's daily totals accurate too. The action FK is in the isolated editor journal.
      ledger.recordCall(call, { purpose: local.current()!.purpose, publishActionId: null });
    });
    return { actions: recorder, read: bookedRead(sides.read, local, "readback"), write: sides.write };
  };

  const publishing: Publishing = {
    guard,
    blockers,
    bundles,
    actions,
    ledger,
    writer,
    privacyWatch,
    port(videoId, card) {
      return {
        studio: (worker) => opts.studioBrowser ? publishingStudioDriver(publishing, { browser: opts.studioBrowser, card }).withWorker(worker) : null,
        requireApproved: (v, action) => guard.requireApproved(v, action),
        requestConfirmation: async (v, kind, detail, options) => guard.requestConfirmation(v, kind, detail, options),
        awaitConfirmation: (id) => guard.awaitConfirmation(id),
        write: writer.forVideo(videoId, card),
        read: readFor("readback"),
        onApprovalRecorded: (cb) => guard.onApprovalRecorded(cb),
        onConfirmationResolved: (cb) => guard.onConfirmationResolved(cb),
      };
    },
    privateExportUploader(db) {
      return writer.privateExportUploader(editorJournal(db));
    },
    editorThumbnailSetter(db) {
      return writer.editorThumbnailSetter(editorJournal(db));
    },
    previewEditorPublic(db,target,snapshot) {
      if (db===opts.db || guard.ic3 || writer.closed) throw new Error('editor publishing unavailable');
      return reviews.preview(db,readFor('readback'),target,snapshot);
    },
    claimEditorPublic(view,nonce,confirmed) {
      const claim=reviews.claim(view,nonce,confirmed);
      return async (db,snapshot,checkMode) => {
        if (db===opts.db || guard.ic3 || writer.closed) throw new Error('editor publishing unavailable');
        const grant=await claim(db,readFor('readback'),snapshot); checkMode();
        await writer.promoteEditorExport(db,editorJournal(db),grant);
      };
    },
    readFor,
    onApprovalRecorded: (cb) => guard.onApprovalRecorded(cb),
    onConfirmationResolved: (cb) => guard.onConfirmationResolved(cb),
    onOwnerActivity: (cb) => void activity.push(cb),
    ownerActivity: (videoId) => {
      for (const cb of activity) cb(videoId);
    },
    recoverPending: () => writer.recoverPending(),
    startPrivacyWatch: (intervalMs) => privacyWatch.start(intervalMs),
  };
  if (opts.studioBrowser && !opts.studio) writer.setStudioExecutor(studioExecutor(publishing, { browser: opts.studioBrowser }));
  return publishing;
}

/**
 * Wraps every YouTubeRead method in a ledger context. A read already inside an action's context (readback of a
 * write) is booked to that action instead.
 */
function bookedRead(read: YouTubeRead, ledger: QuotaLedger, purpose: QuotaPurpose): YouTubeRead {
  const book = <R>(fn: () => Promise<R>): Promise<R> => (ledger.current() ? fn() : ledger.within({ purpose, publishActionId: null }, fn));
  return {
    getVideos: (ids) => book(() => read.getVideos(ids)),
    getChannel: (ref) => book(() => read.getChannel(ref)),
    listPlaylistItems: (playlistId, pageToken) => book(() => read.listPlaylistItems(playlistId, pageToken)),
    listCaptionTracks: (videoId) => book(() => read.listCaptionTracks(videoId)),
    listOwnerComments: (videoId) => book(() => read.listOwnerComments(videoId)),
    listChannelSections: (channelId) => book(() => read.listChannelSections(channelId)),
    searchChannels: (query, maxResults) => book(() => read.searchChannels(query, maxResults)),
    analytics: (query) => book(() => read.analytics(query)),
  };
}
