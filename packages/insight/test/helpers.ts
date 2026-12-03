import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { SseInsightJob } from "@studio/contracts";
import bundle from "@studio/contracts/bundle.schema.json" with { type: "json" };
import type { YtChannel, YtVideo } from "@studio/youtube";
import type { QuotaEntry, QuotaLedger } from "../src/quota.ts";
import { pacificDay } from "../src/util.ts";
import { createInsight, type Insight } from "../src/insight.ts";
import { createSuggest, type Suggest } from "../suggest/suggest.ts";
import { readConfig } from "../src/config.ts";
import type { ShortsProbe } from "../src/shorts.ts";
import { FakeYouTube, type FakeYouTubeState } from "@studio/youtube/fake";
import type { AnalyticsQuery, AnalyticsRow, YtChannelSection } from "@studio/youtube";
interface FakeYouTubeData { channels: YtChannel[]; uploads: Record<string, YtVideo[]>; mineChannelId?: string; sections?: Record<string, YtChannelSection[]>; search?: Record<string, YtChannel[]>; analytics?: (query: AnalyticsQuery) => AnalyticsRow[]; }

const migrations = fileURLToPath(new URL("../../../contracts/db/migrations/", import.meta.url));

/** studio.db in memory with the C4 migrations applied. */
export function openDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).filter((f) => /^[0-9]{4}_.+\.sql$/.test(f)).sort()) db.exec(readFileSync(migrations + file, "utf8"));
  return db;
}

export function setSetting(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare("UPDATE settings SET value_json = ? WHERE key = ?").run(JSON.stringify(value), key);
}

/** quota_ledger port over the test db (stand-in for the WS5a ledger the server wires in). */
export function sqliteLedger(db: DatabaseSync): QuotaLedger {
  let n = 0;
  return {
    record(entry: QuotaEntry, at: Date) {
      db.prepare("INSERT INTO quota_ledger (id, day, api, method, units, purpose, publish_action_id, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)").run(
        `ql_${String(++n).padStart(26, "0")}`,
        pacificDay(at),
        entry.api,
        entry.method,
        entry.units,
        entry.purpose,
        at.toISOString(),
      );
    },
    unitsOn(day, filter = {}) {
      const row = db
        .prepare("SELECT COALESCE(SUM(units), 0) AS u FROM quota_ledger WHERE day = ? AND (? IS NULL OR method = ?) AND (? IS NULL OR purpose = ?)")
        .get(day, filter.method ?? null, filter.method ?? null, filter.purpose ?? null, filter.purpose ?? null) as { u: number };
      return Number(row.u);
    },
  };
}

export function ledgerCounts(db: DatabaseSync, purpose?: string): Record<string, number> {
  const rows = db
    .prepare("SELECT method, COUNT(*) AS n FROM quota_ledger WHERE (? IS NULL OR purpose = ?) GROUP BY method")
    .all(purpose ?? null, purpose ?? null) as { method: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.method, Number(r.n)]));
}

export function logCounts(fake: FakeYouTube, from = 0): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of fake.requests.slice(from)) out[r.endpoint === "youtubeAnalytics.reports.query" ? "reports.query" : r.endpoint] = (out[r.endpoint === "youtubeAnalytics.reports.query" ? "reports.query" : r.endpoint] ?? 0) + 1;
  return out;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function code(seed: string, length: number): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  let out = "";
  while (out.length < length) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    h = Math.imul(h, 3266489909) >>> 0;
    out += ALPHABET[(h >>> 7) % 64];
  }
  return out;
}

export const ytVideoId = (seed: string): string => code(`v${seed}`, 11);
export const ytChannelId = (seed: string): string => `UC${code(`c${seed}`, 22)}`;

export const NOW = new Date("2026-11-14T00:00:00Z");
export const DAY = 86_400_000;

export function channel(seed: string, subscriberCount: number | null = 100_000): YtChannel {
  return { id: ytChannelId(seed), title: `Channel ${seed}`, handle: `@chan${seed}`, uploadsPlaylistId: `UU${seed}`, subscriberCount };
}

export function video(channelId: string, seed: string, ageDays: number, views: number, durationMs = 600_000, extra: Partial<YtVideo> = {}): YtVideo {
  return {
    id: ytVideoId(seed),
    channelId,
    title: `Video ${seed}`,
    description: "",
    tags: [],
    publishedAt: new Date(NOW.getTime() - ageDays * DAY).toISOString(),
    privacyStatus: "public",
    durationMs,
    thumbnailUrl: `https://i.ytimg.com/vi/${ytVideoId(seed)}/hqdefault.jpg`,
    viewCount: views,
    localizations: {},
    ...extra,
  };
}

export function probe(shortIds: Iterable<string>): ShortsProbe & { calls: string[] } {
  const set = new Set(shortIds);
  const calls: string[] = [];
  return {
    calls,
    async isShortsUrl(id) {
      calls.push(id);
      return set.has(id);
    },
  };
}

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
addFormats(ajv);
ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
ajv.addSchema(bundle as object);

/** Asserts `value` matches the contracts bundle type `title` and returns it. */
export function assertSchema<T>(title: string, value: T): T {
  const v = ajv.getSchema(`https://youtube-agent-studio.local/contracts/schemas/bundle.schema.json#/$defs/${title}`);
  if (!v) throw new Error(`no ${title} in the bundle`);
  if (!v(value)) throw new Error(`${title} invalid: ${ajv.errorsText(v.errors)}\n${JSON.stringify(value, null, 2)}`);
  return value;
}

export interface Harness {
  db: DatabaseSync;
  fake: FakeYouTube;
  insight: Insight;
  suggest: Suggest;
  sse: SseInsightJob[];
  shorts: ShortsProbe & { calls: string[] };
}

export function harness(data: FakeYouTubeData, opts: { shortIds?: string[]; now?: () => Date } = {}): Harness {
  const db = openDb();
  const fake = makeFake(data);
  const sse: SseInsightJob[] = [];
  const shorts = probe(opts.shortIds ?? []);
  const suggest = createSuggest({ db, dataRoot: fileURLToPath(new URL("../../../media/insight-test-empty", import.meta.url)), now: opts.now ?? (() => NOW) });
  const insight = createInsight({
    db,
    suggest,
    youtube: fake,
    ledger: sqliteLedger(db),
    sse: (e) => sse.push({ ...e, seq: sse.length + 1 }),
    shorts,
    now: opts.now ?? (() => NOW),
  });
  return { db, fake, insight, suggest, sse, shorts };
}

export function makeFake(data: FakeYouTubeData): FakeYouTube {
  const videos = Object.values(data.uploads).flat();
  const state: FakeYouTubeState = {
    schema: "fake-youtube-state/1", description: "Insight test state", mine: data.mineChannelId ?? data.channels[0]!.id,
    channels: data.channels, videos,
    playlists: Object.fromEntries(Object.entries(data.uploads).map(([id, list]) => [id, list.map(v => ({ videoId: v.id, publishedAt: v.publishedAt }))])),
    captions: {}, comments: {}, sections: data.sections ?? {},
    search: Object.fromEntries(Object.entries(data.search ?? {}).map(([q, channels]) => [q.toLowerCase(), channels.map(c => c.id)])),
    analytics: videos.map(v => {
      const query: AnalyticsQuery = { videoIds: [v.id], metrics: ["views", "impressions", "impressionsClickThroughRate"], dimensions: ["video"], startDate: "2000-01-01", endDate: "2100-01-01" };
      return { videoId: v.id, totals: data.analytics?.(query)[0]?.metrics ?? {}, daily: [],
        retention: (data.analytics?.({ ...query, dimensions: ["elapsedVideoTimeRatio"], metrics: ["audienceWatchRatio"] }) ?? []).map(r => ({ ratio: Number(r.dimensions.elapsedVideoTimeRatio), audienceWatchRatio: r.metrics.audienceWatchRatio! })) };
    }),
  };
  return new FakeYouTube({ state });
}
export function testConfig() {
  const db = openDb();
  try { return readConfig({ db } as Parameters<typeof readConfig>[0]); } finally { db.close(); }
}
