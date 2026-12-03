// Read side of WS7a's tables (C4): scored reference videos and the owner's videos with their latest analytics.
// WS7b never writes these tables; ordering is fixed so the same data gives the same suggestions.
import type { DatabaseSync } from "node:sqlite";
import { readConfig, type InsightConfig } from "../src/config.ts";
import type { InsightContext } from "../src/context.ts";

export interface ScoredRefVideo {
  ref_video_id: string;
  youtube_video_id: string;
  channel_id: string;
  title: string;
  published_at: string;
  duration_ms: number | null;
  score: number;
  views: number;
  /** score >= insight.outlier.threshold */
  outlier: boolean;
}

export interface MyVideo {
  ref_video_id: string;
  youtube_video_id: string;
  title: string;
  duration_ms: number | null;
  views: number;
  impressions: number | null;
  /** 0..1, null when Analytics returned none and the owner typed none (S5). */
  ctr: number | null;
  ctr_source: "api" | "manual" | null;
}

/** Insight settings (`settings.insight`, `settings.diagnosis_baselines`) as WS7a reads them. */
export function insightConfig(db: DatabaseSync): InsightConfig {
  return readConfig({ db } as InsightContext);
}

/** Scored long-form videos of the reference channels (is_mine = 0), highest score first. */
export function scoredReferenceVideos(db: DatabaseSync): ScoredRefVideo[] {
  const threshold = insightConfig(db).outlier.threshold;
  const rows = db
    .prepare(
      `SELECT r.id AS ref_video_id, r.youtube_video_id, r.channel_id, r.title, r.published_at, r.duration_ms, r.score,
              (SELECT s.views FROM ref_video_snapshots s WHERE s.ref_video_id = r.id ORDER BY s.snapshot_at DESC, s.rowid DESC LIMIT 1) AS views
       FROM ref_videos r JOIN channels c ON c.id = r.channel_id
       WHERE c.is_mine = 0 AND r.is_short = 0 AND r.score IS NOT NULL
       ORDER BY r.score DESC, r.youtube_video_id`,
    )
    .all() as unknown as Omit<ScoredRefVideo, "outlier">[];
  return rows.map((r) => ({ ...r, views: Number(r.views ?? 0), outlier: r.score >= threshold }));
}

/** The owner's long-form videos with the latest my_video_stats row (if any), newest first. */
export function myVideos(db: DatabaseSync): MyVideo[] {
  return db
    .prepare(
      `SELECT r.id AS ref_video_id, r.youtube_video_id, r.title, r.duration_ms,
              COALESCE(m.views, (SELECT s.views FROM ref_video_snapshots s WHERE s.ref_video_id = r.id ORDER BY s.snapshot_at DESC, s.rowid DESC LIMIT 1), 0) AS views,
              m.impressions, m.ctr, m.ctr_source
       FROM ref_videos r JOIN channels c ON c.id = r.channel_id
       LEFT JOIN my_video_stats m ON m.id = (SELECT id FROM my_video_stats WHERE youtube_video_id = r.youtube_video_id ORDER BY collected_at DESC, rowid DESC LIMIT 1)
       WHERE c.is_mine = 1 AND r.is_short = 0
       ORDER BY r.published_at DESC, r.youtube_video_id`,
    )
    .all() as unknown as MyVideo[];
}

/** ref_videos.id for each YouTube id that is still collected (evidence_video_ids of the C7 responses). */
export function refVideoIds(db: DatabaseSync, youtubeVideoIds: string[]): string[] {
  const find = db.prepare("SELECT id FROM ref_videos WHERE youtube_video_id = ?");
  const out: string[] = [];
  for (const yt of youtubeVideoIds) {
    const row = find.get(yt) as { id: string } | undefined;
    if (row && !out.includes(row.id)) out.push(row.id);
  }
  return out;
}

/** Latest collection time of the reference channels, or null before the first collection. */
export function lastCollectedAt(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT MAX(last_collected_at) AS at FROM channels WHERE is_mine = 0").get() as { at: string | null };
  return row.at ?? null;
}
