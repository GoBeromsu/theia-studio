// Reference collection (plan section 3 "다른 채널 목록 수집", AC11, AC14): channels.list -> uploads playlist ->
// playlistItems.list (50 per page) + videos.list (50 ids per call). Never search.list. Shorts are kept as rows
// (is_short=1, no score); the latest `sampleSize` non-Shorts uploads are scored by age bucket.
import type { YtVideo } from "@studio/youtube";
import type { InsightContext } from "./context.ts";
import { getChannelRow } from "./context.ts";
import { meteredRead } from "./quota.ts";
import { scoreVideos } from "./score.ts";
import { isShort } from "./shorts.ts";
import { iso, newId } from "./util.ts";

export const SHORT_BUCKET = "short";
/** Long-form videos older than the latest sample. */
export const STALE_BUCKET = "stale";

export interface CollectResult {
  /** Non-Shorts sample, newest first. */
  sample: number;
  shorts: number;
  outliers: number;
}

export async function collectChannel(ctx: InsightContext, channelId: string, progress: (fraction: number) => void = () => {}): Promise<CollectResult> {
  const channel = getChannelRow(ctx, channelId);
  if (!channel) throw new Error(`channel ${channelId} not found`);
  const { outlier } = ctx.config;
  const read = meteredRead(ctx.youtube, ctx.ledger, "insight", ctx.now);

  const sample: YtVideo[] = [];
  const shorts: YtVideo[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < outlier.maxPlaylistPages && sample.length < outlier.sampleSize; page++) {
    const items = await read.listPlaylistItems(channel.uploads_playlist_id, pageToken);
    const videos = items.items.length > 0 ? await read.getVideos(items.items.map((i) => i.videoId)) : [];
    videos.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
    const flags = await Promise.all(videos.map((v) => isShort(v, ctx.shorts, outlier.shortsMaxDurationMs)));
    videos.forEach((video, i) => {
      if (flags[i]) shorts.push(video);
      else if (sample.length < outlier.sampleSize) sample.push(video);
    });
    progress(Math.min(0.9, sample.length / outlier.sampleSize));
    if (!items.nextPageToken) break;
    pageToken = items.nextPageToken;
  }

  const now = ctx.now();
  const scored = scoreVideos(
    sample.map((v) => ({ id: v.id, publishedAt: v.publishedAt, views: v.viewCount })),
    now,
    outlier,
  );
  const at = iso(now);
  const upsert = ctx.db.prepare(
    `INSERT INTO ref_videos (id, channel_id, youtube_video_id, title, published_at, duration_ms, is_short, thumbnail_url, age_bucket, score, captions_path, first_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT (youtube_video_id) DO UPDATE SET
       title = excluded.title, published_at = excluded.published_at, duration_ms = excluded.duration_ms,
       is_short = excluded.is_short, thumbnail_url = excluded.thumbnail_url, age_bucket = excluded.age_bucket, score = excluded.score`,
  );
  const findId = ctx.db.prepare("SELECT id FROM ref_videos WHERE youtube_video_id = ?");
  const snapshot = ctx.db.prepare("INSERT INTO ref_video_snapshots (id, ref_video_id, views, likes, comments, snapshot_at) VALUES (?, ?, ?, NULL, NULL, ?)");

  ctx.db.exec("BEGIN");
  try {
    // Long-form rows that fell out of the latest sample keep their history but leave the scored set.
    ctx.db.prepare(`UPDATE ref_videos SET score = NULL, age_bucket = '${STALE_BUCKET}' WHERE channel_id = ? AND is_short = 0`).run(channel.id);
    const write = (video: YtVideo, short: boolean, bucket: string, score: number | null) => {
      upsert.run(newId("rv", now), channel.id, video.id, video.title, video.publishedAt, video.durationMs, short ? 1 : 0, video.thumbnailUrl, bucket, score, at);
      const row = findId.get(video.id) as { id: string };
      snapshot.run(newId("snap", now), row.id, video.viewCount, at);
    };
    sample.forEach((video, i) => {
      const s = scored[i];
      if (!s) throw new Error("score list out of step with the sample");
      write(video, false, s.bucket, s.score);
    });
    for (const video of shorts) write(video, true, SHORT_BUCKET, null);
    ctx.db.prepare("UPDATE channels SET last_collected_at = ? WHERE id = ?").run(at, channel.id);
    ctx.db.exec("COMMIT");
  } catch (err) {
    ctx.db.exec("ROLLBACK");
    throw err;
  }
  progress(1);
  return { sample: sample.length, shorts: shorts.length, outliers: scored.filter((s) => s.outlier).length };
}
