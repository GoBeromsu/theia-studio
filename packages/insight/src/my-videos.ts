// My videos (AC13): the owner's channel (channels.is_mine=1) is collected like a reference channel, then YouTube
// Analytics fills my_video_stats (views, impressions, CTR, 30 s retention) and each video is diagnosed. Findings go
// to diagnosis_findings and are announced with the in-process event insight.diagnosis_ready (not SSE); the engine
// copies them into owner_defaults (source=diagnosis). Insight never writes owner_defaults.
import type { DiagnosisFinding, MyVideoStats, DiagnosisReadyEvent, ManualCtr } from "@studio/contracts";
import type { AnalyticsRow } from "@studio/youtube";
import { collectChannel, STALE_BUCKET } from "./collect.ts";
import type { ChannelRow, InsightContext } from "./context.ts";
import { InsightError } from "./context.ts";
import type { DiagnosisOutcome } from "./diagnose.ts";
import { diagnose, retentionAt } from "./diagnose.ts";
import { meteredRead } from "./quota.ts";
import { iso, median, newId, utcDay } from "./util.ts";

interface MyRefVideo {
  youtube_video_id: string;
  title: string;
  published_at: string;
  duration_ms: number | null;
  views: number;
}

interface StatsRow {
  youtube_video_id: string;
  video_id: string | null;
  impressions: number | null;
  ctr: number | null;
  ctr_source: "api" | "manual" | null;
  views: number;
  retention_30s: number | null;
  period_start: string;
  period_end: string;
  collected_at: string;
}

interface FindingRow {
  id: string;
  youtube_video_id: string;
  stage: "ctr" | "retention_30s" | "topic";
  slot: string;
  value_json: string;
  evidence_json: string;
  created_at: string;
}

export function myChannel(ctx: InsightContext): ChannelRow | null {
  return (ctx.db.prepare("SELECT * FROM channels WHERE is_mine = 1").get() as unknown as ChannelRow | undefined) ?? null;
}

/** Registers the owner's channel (channels.list mine=true) on first use. */
export async function ensureMyChannel(ctx: InsightContext): Promise<ChannelRow> {
  const existing = myChannel(ctx);
  if (existing) return existing;
  const read = meteredRead(ctx.youtube, ctx.ledger, "insight", ctx.now);
  const yt = await read.getChannel({ mine: true });
  if (!yt) throw new InsightError(404, "channel_not_found", "the authorised account has no YouTube channel");
  const id = newId("ch", ctx.now());
  ctx.db
    .prepare(
      "INSERT INTO channels (id, youtube_channel_id, title, handle, uploads_playlist_id, source, is_mine, registered_at, last_collected_at) VALUES (?, ?, ?, ?, ?, 'owner', 1, ?, NULL)",
    )
    .run(id, yt.id, yt.title, yt.handle, yt.uploadsPlaylistId, iso(ctx.now()));
  return myChannel(ctx) as ChannelRow;
}

/** The owner's long-form videos of the latest sample (Shorts are not diagnosed: no thumbnail CTR in the feed). */
function myRefVideos(ctx: InsightContext, channelId: string): MyRefVideo[] {
  return ctx.db
    .prepare(
      `SELECT r.youtube_video_id, r.title, r.published_at, r.duration_ms,
              (SELECT s.views FROM ref_video_snapshots s WHERE s.ref_video_id = r.id ORDER BY s.snapshot_at DESC, s.rowid DESC LIMIT 1) AS views
       FROM ref_videos r WHERE r.channel_id = ? AND r.is_short = 0 AND r.age_bucket != '${STALE_BUCKET}'
       ORDER BY r.published_at DESC`,
    )
    .all(channelId) as unknown as MyRefVideo[];
}

function studioVideoId(ctx: InsightContext, youtubeVideoId: string): string | null {
  const row = ctx.db
    .prepare("SELECT video_id FROM publish_actions WHERE kind = 'insert_video' AND status = 'done' AND target_youtube_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(youtubeVideoId) as { video_id: string } | undefined;
  return row?.video_id ?? null;
}

function latestStats(ctx: InsightContext, youtubeVideoId: string): StatsRow | null {
  return (
    (ctx.db
      .prepare("SELECT * FROM my_video_stats WHERE youtube_video_id = ? ORDER BY collected_at DESC, rowid DESC LIMIT 1")
      .get(youtubeVideoId) as unknown as StatsRow | undefined) ?? null
  );
}

function insertStats(ctx: InsightContext, row: Omit<StatsRow, "collected_at">): void {
  ctx.db
    .prepare(
      "INSERT INTO my_video_stats (id, youtube_video_id, video_id, impressions, ctr, views, retention_30s, period_start, period_end, collected_at, ctr_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(newId("mvs", ctx.now()), row.youtube_video_id, row.video_id, row.impressions, row.ctr, row.views, row.retention_30s, row.period_start, row.period_end, iso(ctx.now()), row.ctr_source);
}

function metricOf(rows: AnalyticsRow[], videoId: string, metric: "views" | "impressions" | "impressionsClickThroughRate"): number | null {
  const row = rows.find((r) => r.dimensions["video"] === videoId);
  const value = row?.metrics[metric];
  return typeof value === "number" ? value : null;
}

/** Reads Analytics for the owner's videos and writes one my_video_stats row per video. */
export async function collectMyStats(ctx: InsightContext, progress: (fraction: number) => void): Promise<string[]> {
  const channel = await ensureMyChannel(ctx);
  await collectChannel(ctx, channel.id, (f) => progress(f * 0.4));
  const videos = myRefVideos(ctx, channel.id);
  if (videos.length === 0) return [];
  const read = meteredRead(ctx.youtube, ctx.ledger, "insight", ctx.now);
  const endDate = utcDay(ctx.now());
  const startDate = utcDay(new Date(Math.min(...videos.map((v) => Date.parse(v.published_at)))));
  const totals = await read.analytics({
    videoIds: videos.map((v) => v.youtube_video_id),
    metrics: ["views", "impressions", "impressionsClickThroughRate"],
    startDate,
    endDate,
    dimensions: ["video"],
  });
  for (const [i, video] of videos.entries()) {
    const curveRows = await read.analytics({
      videoIds: [video.youtube_video_id],
      metrics: ["audienceWatchRatio"],
      startDate: utcDay(new Date(Date.parse(video.published_at))),
      endDate,
      dimensions: ["elapsedVideoTimeRatio"],
    });
    const curve = curveRows.flatMap((r) => {
      const ratio = Number(r.dimensions["elapsedVideoTimeRatio"]);
      const watch = r.metrics.audienceWatchRatio;
      return Number.isFinite(ratio) && typeof watch === "number" ? [{ ratio, watch }] : [];
    });
    const impressions = metricOf(totals, video.youtube_video_id, "impressions");
    const ctr = metricOf(totals, video.youtube_video_id, "impressionsClickThroughRate");
    const previous = latestStats(ctx, video.youtube_video_id);
    insertStats(ctx, {
      youtube_video_id: video.youtube_video_id,
      video_id: studioVideoId(ctx, video.youtube_video_id),
      impressions: previous?.ctr_source === "manual" ? previous.impressions : impressions === null ? null : Math.round(impressions),
      ctr: previous?.ctr_source === "manual" ? previous.ctr : ctr,
      ctr_source: previous?.ctr_source === "manual" ? "manual" : ctr === null ? null : "api",
      views: Math.round(metricOf(totals, video.youtube_video_id, "views") ?? video.views ?? 0),
      retention_30s: video.duration_ms === null ? null : retentionAt(curve, video.duration_ms, ctx.config.diagnosis.retentionSeconds),
      period_start: startDate,
      period_end: endDate,
    });
    progress(0.4 + (0.5 * (i + 1)) / videos.length);
  }
  return videos.map((v) => v.youtube_video_id);
}

/** Change 010: owner-entered CTR, optionally accompanied by impressions from Studio. */
export function recordManualStats(ctx: InsightContext, youtubeVideoId: string, input: ManualCtr): void {
  if (input.impressions !== undefined && (!Number.isInteger(input.impressions) || input.impressions < 0)) throw new InsightError(400, "invalid_impressions", "impressions must be a non-negative integer");
  if (!(input.ctr >= 0 && input.ctr <= 1)) throw new InsightError(400, "invalid_ctr", "ctr must be between 0 and 1");
  const previous = latestStats(ctx, youtubeVideoId);
  if (!previous) throw new InsightError(404, "video_not_found", `no stats for ${youtubeVideoId}`);
  insertStats(ctx, { ...previous, impressions: input.impressions ?? previous.impressions, ctr: input.ctr, ctr_source: "manual" });
}

function publishedAt(ctx: InsightContext, youtubeVideoId: string): { title: string; published_at: string } | null {
  return (
    (ctx.db.prepare("SELECT title, published_at FROM ref_videos WHERE youtube_video_id = ?").get(youtubeVideoId) as
      | { title: string; published_at: string }
      | undefined) ?? null
  );
}

/** Median views of the owner's other videos that are past the wait time (topic stage baseline). */
function baselineViews(ctx: InsightContext, youtubeVideoId: string): number | null {
  const channel = myChannel(ctx);
  if (!channel) return null;
  const cutoff = ctx.now().getTime() - ctx.config.diagnosis.waitHours * 3_600_000;
  const views = myRefVideos(ctx, channel.id)
    .filter((v) => v.youtube_video_id !== youtubeVideoId && Date.parse(v.published_at) <= cutoff)
    .map((v) => latestStats(ctx, v.youtube_video_id)?.views)
    .filter((v): v is number => typeof v === "number");
  return views.length > 0 ? median(views) : null;
}

export function diagnosisOf(ctx: InsightContext, youtubeVideoId: string): DiagnosisOutcome {
  const stats = latestStats(ctx, youtubeVideoId);
  const video = publishedAt(ctx, youtubeVideoId);
  if (!stats || !video) throw new InsightError(404, "video_not_found", `no stats for ${youtubeVideoId}`);
  return diagnose(
    {
      publishedAt: video.published_at,
      impressions: stats.impressions,
      ctr: stats.ctr,
      retention30s: stats.retention_30s,
      views: stats.views,
      baselineViews: baselineViews(ctx, youtubeVideoId),
    },
    ctx.now(),
    ctx.config.diagnosis,
  );
}

function toFinding(row: FindingRow): DiagnosisFinding {
  return {
    id: row.id,
    youtube_video_id: row.youtube_video_id,
    stage: row.stage,
    slot: row.slot,
    value: JSON.parse(row.value_json) as unknown,
    evidence: JSON.parse(row.evidence_json) as DiagnosisFinding["evidence"],
    created_at: row.created_at,
  };
}

export function findingsOf(ctx: InsightContext, youtubeVideoId: string): DiagnosisFinding[] {
  return (ctx.db.prepare("SELECT * FROM diagnosis_findings WHERE youtube_video_id = ? ORDER BY rowid").all(youtubeVideoId) as unknown as FindingRow[]).map(toFinding);
}

/**
 * Diagnoses one video and replaces its diagnosis_findings. Returns the event to announce, or null when the
 * findings did not change (no repeated insight.diagnosis_ready for the same proposals).
 */
export function writeDiagnosis(ctx: InsightContext, youtubeVideoId: string): DiagnosisReadyEvent | null {
  const outcome = diagnosisOf(ctx, youtubeVideoId);
  const key = (f: { stage: string; slot: string; value: unknown; evidence: unknown }) => JSON.stringify([f.stage, f.slot, f.value, f.evidence]);
  const before = findingsOf(ctx, youtubeVideoId);
  if (before.map(key).join("\n") === outcome.findings.map(key).join("\n")) return null;
  const at = iso(ctx.now());
  const videoId = latestStats(ctx, youtubeVideoId)?.video_id ?? null;
  ctx.db.exec("BEGIN");
  try {
    ctx.db.prepare("DELETE FROM diagnosis_findings WHERE youtube_video_id = ?").run(youtubeVideoId);
    const insert = ctx.db.prepare(
      "INSERT INTO diagnosis_findings (id, youtube_video_id, video_id, stage, slot, value_json, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const f of outcome.findings) insert.run(newId("diag", ctx.now()), youtubeVideoId, videoId, f.stage, f.slot, JSON.stringify(f.value), JSON.stringify(f.evidence), at);
    ctx.db.exec("COMMIT");
  } catch (err) {
    ctx.db.exec("ROLLBACK");
    throw err;
  }
  const findings = findingsOf(ctx, youtubeVideoId);
  return findings.length > 0 ? { youtube_video_id: youtubeVideoId, video_id: videoId, findings } : null;
}

export function listMyVideos(ctx: InsightContext): MyVideoStats[] {
  const ids = ctx.db.prepare("SELECT DISTINCT youtube_video_id FROM my_video_stats").all() as { youtube_video_id: string }[];
  const out: MyVideoStats[] = [];
  for (const { youtube_video_id } of ids) {
    const stats = latestStats(ctx, youtube_video_id) as StatsRow;
    const video = publishedAt(ctx, youtube_video_id);
    if (!video) continue;
    out.push({
      video_id: stats.video_id,
      youtube_video_id,
      title: video.title,
      published_at: video.published_at,
      impressions: stats.impressions,
      ctr: stats.ctr,
      ctr_source: stats.ctr_source,
      diagnosis_status: diagnosisOf(ctx, youtube_video_id).status,
      diagnosis_stage: diagnosisOf(ctx, youtube_video_id).stage,
      views: stats.views,
      retention_30s: stats.retention_30s,
      collected_at: stats.collected_at,
      findings: findingsOf(ctx, youtube_video_id),
    });
  }
  return out.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
}
