import type { DatabaseSync } from "node:sqlite";
import type { YouTubeRead } from "@studio/youtube";
import type { InsightConfig } from "./config.ts";
import type { QuotaLedger } from "./quota.ts";
import type { ShortsProbe } from "./shorts.ts";

/** Shared state of one Insight instance, passed to the collection, discovery and diagnosis modules. */
export interface InsightContext {
  /** studio.db (C4, migrations 0001+). Insight writes only its own tables (channels ... diagnosis_findings). */
  db: DatabaseSync;
  /** Unmetered C12 read side; modules wrap it with meteredRead for the purpose at hand. */
  youtube: YouTubeRead;
  ledger: QuotaLedger;
  shorts: ShortsProbe;
  config: InsightConfig;
  now: () => Date;
}

/** C7 error with the HTTP status the route answers (routes.json errors). */
export class InsightError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;

  constructor(status: 400 | 404 | 409, code: string, message: string) {
    super(message);
    this.name = "InsightError";
    this.status = status;
    this.code = code;
  }
}

export interface ChannelRow {
  id: string;
  youtube_channel_id: string;
  title: string;
  handle: string | null;
  uploads_playlist_id: string;
  source: "owner" | "discovery";
  is_mine: number;
  registered_at: string;
  last_collected_at: string | null;
}

export function getChannelRow(ctx: InsightContext, id: string): ChannelRow | null {
  return (ctx.db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as unknown as ChannelRow | undefined) ?? null;
}

export function readSetting<T>(ctx: InsightContext, key: string): T {
  const row = ctx.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as { value_json: string } | undefined;
  if (!row) throw new Error(`setting ${key} is missing (migration 0001 seeds it)`);
  return JSON.parse(row.value_json) as T;
}
