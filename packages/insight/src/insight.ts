// Insight facade: what the /insight/* routes and the server call. Created once by the server with studio.db, the
// C12 read side (packages/youtube), the quota ledger, the SSE sink and an insight.diagnosis_ready listener.
import type { DatabaseSync } from "node:sqlite";
import type {
  ChannelRegistered,
  ChannelSuggestion,
  DiscoverRequest,
  DiscoverResult,
  Folder,
  FolderItem,
  InsightChannel,
  InsightJob,
  MyVideoStats,
  ManualCtr,
  DiagnosisReadyEvent,
  DiagnosisReadyListener,
  RefVideo,
} from "@studio/contracts";
import type { YouTubeRead } from "@studio/youtube";
import { parseChannelRef } from "./channel-ref.ts";
import { collectChannel } from "./collect.ts";
import { readConfig } from "./config.ts";
import type { ChannelRow, InsightContext } from "./context.ts";
import { getChannelRow, InsightError } from "./context.ts";
import type { DiagnosisOutcome } from "./diagnose.ts";
import { getSuggestion, listSuggestions, markRegistered, planDiscover, runDiscover } from "./discover.ts";
import { addFolderItem, createFolder, listFolders, removeFolderItem } from "./folders.ts";
import type { InsightSse } from "./jobs.ts";
import { JobRunner } from "./jobs.ts";
import { collectMyStats, diagnosisOf, listMyVideos, recordManualStats, writeDiagnosis } from "./my-videos.ts";
import type { QuotaLedger } from "./quota.ts";
import { meteredRead } from "./quota.ts";
import type { ShortsProbe } from "./shorts.ts";
import { httpShortsProbe } from "./shorts.ts";
import { iso, newId } from "./util.ts";

export interface InsightDeps {
  db: DatabaseSync;
  youtube: YouTubeRead;
  ledger: QuotaLedger;
  /** SSE sink for insight.job (the server assigns seq). */
  sse: InsightSse;
  /** Defaults to the HTTPS /shorts/<id> probe (S5). */
  shorts?: ShortsProbe;
  now?: () => Date;
  suggest: { refresh(): Promise<unknown> };
}

export class Insight {
  get config() { return readConfig(this.#ctx); }
  readonly #ctx: InsightContext;
  readonly #jobs: JobRunner;
  readonly #listeners = new Set<DiagnosisReadyListener>();
  readonly #suggest: InsightDeps["suggest"];

  constructor(deps: InsightDeps) {
    this.#suggest = deps.suggest;
    const now = deps.now ?? (() => new Date());
    this.#ctx = { db: deps.db, youtube: deps.youtube, ledger: deps.ledger, shorts: deps.shorts ?? httpShortsProbe(), get config() { return readConfig(this); }, now };
    this.#jobs = new JobRunner(deps.sse, now);
  }

  /** Subscribes to the in-process event insight.diagnosis_ready (the engine writes owner_defaults). */
  onDiagnosisReady(listener: DiagnosisReadyListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  job(id: string): InsightJob {
    const job = this.#jobs.get(id);
    if (!job) throw new InsightError(404, "job_not_found", `job ${id} not found`);
    return job;
  }

  /** Waits for all background jobs (tests and shutdown). */
  idle(): Promise<void> {
    return this.#jobs.idle();
  }

  // Reference channels -------------------------------------------------------------------------------------------

  listChannels(): InsightChannel[] {
    const rows = this.#ctx.db.prepare("SELECT * FROM channels WHERE is_mine = 0 ORDER BY registered_at, rowid").all() as unknown as ChannelRow[];
    return rows.map((row) => this.#toChannel(row));
  }

  /** POST /insight/channels: resolve, register and start collection (first scores within 60 s, AC11). */
  async registerChannel(input: string, source: "owner" | "discovery" = "owner"): Promise<ChannelRegistered> {
    const ref = parseChannelRef(input);
    if (!ref) throw new InsightError(400, "invalid_channel", "expected a channel URL, @handle or UC id");
    if ("id" in ref) this.#assertNotRegistered(ref.id);
    const read = meteredRead(this.#ctx.youtube, this.#ctx.ledger, "insight", this.#ctx.now);
    const yt = await read.getChannel(ref);
    if (!yt) throw new InsightError(404, "channel_not_found", `channel ${input} not found on YouTube`);
    this.#assertNotRegistered(yt.id);
    const id = newId("ch", this.#ctx.now());
    this.#ctx.db
      .prepare(
        "INSERT INTO channels (id, youtube_channel_id, title, handle, uploads_playlist_id, source, is_mine, registered_at, last_collected_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL)",
      )
      .run(id, yt.id, yt.title, yt.handle, yt.uploadsPlaylistId, source, iso(this.#ctx.now()));
    markRegistered(this.#ctx, yt.id);
    const job = this.#jobs.start("collect_channel", async (ctx) => {
      await collectChannel(this.#ctx, id, ctx.progress);
      await this.#refreshSuggestions();
    });
    return { channel: this.#toChannel(getChannelRow(this.#ctx, id) as ChannelRow), job };
  }

  /** Re-collects a registered channel (views and scores move over time). */
  refreshChannel(channelId: string): InsightJob {
    if (!getChannelRow(this.#ctx, channelId)) throw new InsightError(404, "channel_not_found", `channel ${channelId} not found`);
    return this.#jobs.start("collect_channel", async (ctx) => {
      await collectChannel(this.#ctx, channelId, ctx.progress);
      await this.#refreshSuggestions();
    });
  }

  /** GET /insight/channels/:id/outliers: the scored sample, highest score first. */
  outliers(channelId: string): RefVideo[] {
    if (!getChannelRow(this.#ctx, channelId)) throw new InsightError(404, "channel_not_found", `channel ${channelId} not found`);
    const rows = this.#ctx.db
      .prepare(
        `SELECT r.id, r.channel_id, r.youtube_video_id, r.title, r.published_at, r.thumbnail_url, r.age_bucket, r.score, r.is_short,
                s.views, s.snapshot_at
         FROM ref_videos r
         JOIN ref_video_snapshots s ON s.id = (SELECT id FROM ref_video_snapshots WHERE ref_video_id = r.id ORDER BY snapshot_at DESC, rowid DESC LIMIT 1)
         WHERE r.channel_id = ? AND r.score IS NOT NULL
         ORDER BY r.score DESC, r.published_at DESC`,
      )
      .all(channelId) as unknown as (Omit<RefVideo, "is_short"> & { is_short: number })[];
    return rows.map((r) => ({ ...r, is_short: r.is_short === 1 }));
  }

  /** score >= threshold (plan section 3). */
  isOutlier(video: Pick<RefVideo, "score">): boolean {
    return video.score >= this.config.outlier.threshold;
  }

  // Channel discovery --------------------------------------------------------------------------------------------

  /** POST /insight/discover. dry_run: preview only. Otherwise 409 over the daily cap, else a discover job. */
  discover(request: DiscoverRequest): DiscoverResult {
    const plan = planDiscover(this.#ctx, request);
    const quota = { estimated_units: plan.estimatedUnits, estimated_search_calls: plan.searchCalls, remaining_today: plan.remainingToday };
    if (request.dry_run) return { quota, job: null };
    if (plan.estimatedUnits > plan.remainingToday) {
      throw new InsightError(409, "discover_quota_exceeded", `discovery needs up to ${plan.estimatedUnits} quota units; ${plan.remainingToday} left today`);
    }
    const job = this.#jobs.start("discover", async (ctx) => {
      await runDiscover(this.#ctx, plan, ctx.progress);
    });
    return { quota, job };
  }

  channelSuggestions(): ChannelSuggestion[] {
    return listSuggestions(this.#ctx);
  }

  /** POST /insight/channel-suggestions/:id/register: one click registers the candidate as a reference channel. */
  async registerSuggestion(id: string): Promise<ChannelRegistered> {
    const suggestion = getSuggestion(this.#ctx, id);
    if (!suggestion) throw new InsightError(404, "suggestion_not_found", `suggestion ${id} not found`);
    this.#assertNotRegistered(suggestion.youtube_channel_id);
    return this.registerChannel(suggestion.youtube_channel_id, "discovery");
  }

  // My videos and diagnosis --------------------------------------------------------------------------------------

  /** Collects the owner's channel, reads Analytics and diagnoses every video (job kinds analytics, then diagnose). */
  refreshMyVideos(): InsightJob {
    return this.#jobs.start("analytics", async (ctx) => {
      const ids = await collectMyStats(this.#ctx, ctx.progress);
      await this.#diagnoseAll(ids);
      await this.#refreshSuggestions();
    });
  }

  myVideos(): MyVideoStats[] {
    return listMyVideos(this.#ctx);
  }

  refreshSuggestions(): InsightJob {
    return this.#jobs.start("suggest", () => this.#refreshSuggestions());
  }

  async #refreshSuggestions(): Promise<void> {
    try {
      await this.#suggest.refresh();
    } catch (error) {
      throw new Error(`suggestion refresh failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  diagnosis(youtubeVideoId: string): DiagnosisOutcome {
    return diagnosisOf(this.#ctx, youtubeVideoId);
  }

  /** Change 010: manual CTR and optional impressions; persists provenance and re-diagnoses. */
  async recordManualStats(youtubeVideoId: string, input: ManualCtr): Promise<MyVideoStats> {
    recordManualStats(this.#ctx, youtubeVideoId, input);
    await this.#diagnoseAll([youtubeVideoId]);
    return this.myVideos().find((v) => v.youtube_video_id === youtubeVideoId)!;
  }

  async #diagnoseAll(ids: string[]): Promise<void> {
    for (const id of ids) {
      const event = writeDiagnosis(this.#ctx, id);
      if (event) await this.#announce(event);
    }
  }

  async #announce(event: DiagnosisReadyEvent): Promise<void> {
    for (const listener of this.#listeners) await listener(event);
  }

  // Folders ------------------------------------------------------------------------------------------------------

  folders(): Folder[] {
    return listFolders(this.#ctx);
  }

  createFolder(name: string): Folder {
    return createFolder(this.#ctx, name);
  }

  addFolderItem(folderId: string, item: FolderItem): Folder {
    return addFolderItem(this.#ctx, folderId, item);
  }

  removeFolderItem(folderId: string, item: FolderItem): Folder {
    return removeFolderItem(this.#ctx, folderId, item);
  }

  // ---------------------------------------------------------------------------------------------------------------

  #assertNotRegistered(youtubeChannelId: string): void {
    if (this.#ctx.db.prepare("SELECT 1 FROM channels WHERE youtube_channel_id = ?").get(youtubeChannelId) !== undefined) {
      throw new InsightError(409, "channel_already_registered", `channel ${youtubeChannelId} is already registered`);
    }
  }

  #toChannel(row: ChannelRow): InsightChannel {
    const count = this.#ctx.db.prepare("SELECT COUNT(*) AS n FROM ref_videos WHERE channel_id = ?").get(row.id) as { n: number };
    return {
      id: row.id,
      youtube_channel_id: row.youtube_channel_id,
      title: row.title,
      handle: row.handle,
      source: row.source,
      registered_at: row.registered_at,
      last_collected_at: row.last_collected_at,
      video_count: Number(count.n),
    };
  }
}

export function createInsight(deps: InsightDeps): Insight {
  return new Insight(deps);
}
