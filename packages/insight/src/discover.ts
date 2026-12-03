// Channel discovery (plan section 3 "채널 발굴", AC30). Two sources:
//   featured: channelSections.list of registered reference channels (shared units);
//   search:   search.list(type=channel) with queries from outlier titles and tags (search bucket), only after the
//             owner presses "discover" with dry_run=false, after a cost preview, within the daily cap.
// Candidates already registered are dropped; the rest are ranked by subscriber band, recent median views and query
// overlap, and stored with their evidence (one channel_suggestions row per basis) for one-click registration.
import type { ChannelSuggestion, DiscoverRequest } from "@studio/contracts";
import type { YouTubeRead, YtChannel } from "@studio/youtube";
import type { ChannelRow, InsightContext } from "./context.ts";
import { InsightError, readSetting } from "./context.ts";
import { meteredRead } from "./quota.ts";
import { iso, median, newId, pacificDay } from "./util.ts";

/** Changes 009/010: cap all discover-purpose quota units per Pacific day. */
export const DISCOVER_CAP_SETTING = "discover_daily_quota_units";

export interface DiscoverPlan {
  seeds: ChannelRow[];
  /** The query the owner typed, or null to derive queries from outlier titles and tags. */
  query: string | null;
  /** search.list calls this run will make. */
  searchCalls: number;
  estimatedUnits: number;
  remainingToday: number;
}

interface Evidence {
  basis: "featured" | "search";
  basisRef: string;
}

interface Candidate {
  channel: Pick<YtChannel, "id"> & Partial<YtChannel>;
  evidence: Evidence[];
  medianViews: number | null;
}

function referenceChannels(ctx: InsightContext): ChannelRow[] {
  return ctx.db.prepare("SELECT * FROM channels WHERE is_mine = 0 ORDER BY registered_at").all() as unknown as ChannelRow[];
}

function outlierRows(ctx: InsightContext, seeds: ChannelRow[]): { youtube_video_id: string; title: string }[] {
  if (seeds.length === 0) return [];
  const marks = seeds.map(() => "?").join(", ");
  return ctx.db
    .prepare(`SELECT youtube_video_id, title FROM ref_videos WHERE channel_id IN (${marks}) AND is_short = 0 AND score >= ? ORDER BY score DESC`)
    .all(...seeds.map((s) => s.id), ctx.config.outlier.threshold) as { youtube_video_id: string; title: string }[];
}

export function discoverUnitsUsedToday(ctx: InsightContext): number {
  return ctx.ledger.unitsOn(pacificDay(ctx.now()), { purpose: "discover" });
}

/** Upper-bound unit preview, search-call count and remaining daily units. Spends nothing. */
export function planDiscover(ctx: InsightContext, request: DiscoverRequest): DiscoverPlan {
  const all = referenceChannels(ctx);
  let seeds = all;
  if (request.seed_channel_ids && request.seed_channel_ids.length > 0) {
    const byId = new Map(all.map((c) => [c.id, c]));
    seeds = request.seed_channel_ids.map((id) => {
      const seed = byId.get(id);
      if (!seed) throw new InsightError(400, "unknown_seed_channel", `seed channel ${id} is not a registered reference channel`);
      return seed;
    });
  }
  const query = request.query?.trim() || null;
  const searchCalls = query ? 1 : outlierRows(ctx, seeds).length > 0 ? ctx.config.discover.queriesPerRun : 0;
  const cap = readSetting<number>(ctx, DISCOVER_CAP_SETTING);
  const estimatedUnits = seeds.length * 2 + searchCalls + (!query && searchCalls ? Math.ceil(outlierRows(ctx, seeds).length / 50) : 0) + ctx.config.discover.enrichMax * 3;
  return { seeds, query, searchCalls, estimatedUnits, remainingToday: Math.max(0, cap - discoverUnitsUsedToday(ctx)) };
}

const STOPWORDS = new Set(
  "a an and are as at be by for from how i in is it my of on or our that the this to vs we what when why with you your 그 이 저 및 등 더 수 것 왜 어떻게 진짜 정말".split(" "),
);

/** Search queries from outlier titles and tags: the terms shared by the most outlier videos first. */
export function deriveQueries(videos: { title: string; tags: string[] }[], count: number): string[] {
  const support = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  let order = 0;
  for (const video of videos) {
    const terms = new Set<string>();
    for (const tag of video.tags) {
      const t = tag.trim().toLowerCase();
      if (t.length >= 2) terms.add(t);
    }
    for (const word of video.title.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (word.length >= 2 && !/^\p{N}+$/u.test(word) && !STOPWORDS.has(word)) terms.add(word);
    }
    for (const term of terms) {
      support.set(term, (support.get(term) ?? 0) + 1);
      if (!firstSeen.has(term)) firstSeen.set(term, order++);
    }
  }
  return [...support.entries()]
    .sort((a, b) => b[1] - a[1] || (firstSeen.get(a[0]) as number) - (firstSeen.get(b[0]) as number))
    .slice(0, count)
    .map(([term]) => term);
}

function band(subscribers: number | null | undefined): number | null {
  return typeof subscribers === "number" && subscribers > 0 ? Math.floor(Math.log10(subscribers)) : null;
}

async function recentMedianViews(read: YouTubeRead, channel: YtChannel, ctx: InsightContext): Promise<number | null> {
  const page = await read.listPlaylistItems(channel.uploadsPlaylistId);
  const ids = page.items.slice(0, ctx.config.discover.recentVideos * 2).map((i) => i.videoId);
  if (ids.length === 0) return null;
  // Candidates are not probed against /shorts/<id>: duration alone keeps the cost at two requests per candidate.
  const views = (await read.getVideos(ids))
    .filter((v) => v.durationMs > ctx.config.outlier.shortsMaxDurationMs)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, ctx.config.discover.recentVideos)
    .map((v) => v.viewCount);
  return views.length > 0 ? median(views) : null;
}

/** Runs a planned discovery: featured + search, rank, store. Returns the number of candidate channels stored. */
export async function runDiscover(ctx: InsightContext, plan: DiscoverPlan, progress: (fraction: number) => void): Promise<number> {
  // Recheck at each request: concurrent jobs must not exceed the cap after their previews were made.
  const ledger = {
    unitsOn: ctx.ledger.unitsOn.bind(ctx.ledger),
    record: (entry: Parameters<typeof ctx.ledger.record>[0], at: Date) => {
      if (discoverUnitsUsedToday(ctx) + entry.units > readSetting<number>(ctx, DISCOVER_CAP_SETTING)) {
        throw new InsightError(409, "discover_quota_exceeded", "daily discovery quota exhausted");
      }
      ctx.ledger.record(entry, at);
    },
  };
  const read = meteredRead(ctx.youtube, ledger, "discover", ctx.now);
  const registered = new Set((ctx.db.prepare("SELECT youtube_channel_id FROM channels").all() as { youtube_channel_id: string }[]).map((r) => r.youtube_channel_id));
  const candidates = new Map<string, Candidate>();
  const add = (channel: Candidate["channel"], evidence: Evidence) => {
    if (registered.has(channel.id)) return;
    const c = candidates.get(channel.id) ?? { channel, evidence: [], medianViews: null };
    if (!c.channel.uploadsPlaylistId && channel.uploadsPlaylistId) c.channel = channel;
    if (!c.evidence.some((e) => e.basis === evidence.basis && e.basisRef === evidence.basisRef)) c.evidence.push(evidence);
    candidates.set(channel.id, c);
  };

  for (const seed of plan.seeds) {
    for (const section of await read.listChannelSections(seed.youtube_channel_id)) {
      for (const id of section.channelIds) add({ id }, { basis: "featured", basisRef: seed.id });
    }
  }
  progress(0.2);

  if (plan.searchCalls > 0) {
    let queries: string[];
    if (plan.query) queries = [plan.query];
    else {
      const outliers = outlierRows(ctx, plan.seeds);
      const tagged = await read.getVideos(outliers.map((o) => o.youtube_video_id));
      queries = deriveQueries(tagged.map((v) => ({ title: v.title, tags: v.tags })), plan.searchCalls);
    }
    for (const q of queries.slice(0, plan.searchCalls)) {
      for (const channel of await read.searchChannels(q, ctx.config.discover.maxResultsPerQuery)) add(channel, { basis: "search", basisRef: q });
    }
  }
  progress(0.5);

  // Reference profile: subscriber band of the seeds, median recent views of their scored long-form videos.
  const seedBands: number[] = [];
  for (const seed of plan.seeds) {
    const b = band((await read.getChannel({ id: seed.youtube_channel_id }))?.subscriberCount);
    if (b !== null) seedBands.push(b);
  }
  const refBand = seedBands.length > 0 ? median(seedBands) : null;
  const refViewsRows = plan.seeds.length
    ? (ctx.db
        .prepare(
          `SELECT (SELECT s.views FROM ref_video_snapshots s WHERE s.ref_video_id = r.id ORDER BY s.snapshot_at DESC, s.rowid DESC LIMIT 1) AS views
           FROM ref_videos r WHERE r.channel_id IN (${plan.seeds.map(() => "?").join(", ")}) AND r.is_short = 0 AND r.score IS NOT NULL`,
        )
        .all(...plan.seeds.map((s) => s.id)) as { views: number }[])
    : [];
  const refViews = refViewsRows.length > 0 ? median(refViewsRows.map((r) => r.views)) : null;

  const ordered = [...candidates.values()].sort((a, b) => b.evidence.length - a.evidence.length);
  const enrich = ordered.slice(0, ctx.config.discover.enrichMax);
  for (const [i, c] of enrich.entries()) {
    const full = c.channel.uploadsPlaylistId && c.channel.title !== undefined ? (c.channel as YtChannel) : await read.getChannel({ id: c.channel.id });
    if (full) {
      c.channel = full;
      c.medianViews = await recentMedianViews(read, full, ctx);
    }
    progress(0.5 + (0.4 * (i + 1)) / enrich.length);
  }

  const maxOverlap = Math.max(1, ...ordered.map((c) => c.evidence.length));
  const at = iso(ctx.now());
  const find = ctx.db.prepare("SELECT id FROM channel_suggestions WHERE youtube_channel_id = ? AND basis = ? AND basis_ref = ?");
  const insert = ctx.db.prepare(
    "INSERT INTO channel_suggestions (id, youtube_channel_id, title, basis, basis_ref, rank_score, registered, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
  );
  const update = ctx.db.prepare("UPDATE channel_suggestions SET title = ?, rank_score = ? WHERE id = ?");
  ctx.db.exec("BEGIN");
  try {
    for (const c of ordered) {
      const b = band(c.channel.subscriberCount);
      const bandScore = refBand !== null && b !== null ? 1 / (1 + Math.abs(b - refBand)) : 0;
      const viewsScore = refViews !== null && refViews > 0 && c.medianViews !== null && c.medianViews > 0 ? 1 / (1 + Math.abs(Math.log10(c.medianViews / refViews))) : 0;
      const overlapScore = c.evidence.length / maxOverlap;
      const rank = Math.round(((bandScore + viewsScore + overlapScore) / 3) * 1e6) / 1e6;
      const title = c.channel.title ?? c.channel.id;
      for (const e of c.evidence) {
        const existing = find.get(c.channel.id, e.basis, e.basisRef) as { id: string } | undefined;
        if (existing) update.run(title, rank, existing.id);
        else insert.run(newId("sug", ctx.now()), c.channel.id, title, e.basis, e.basisRef, rank, at);
      }
    }
    ctx.db.exec("COMMIT");
  } catch (err) {
    ctx.db.exec("ROLLBACK");
    throw err;
  }
  progress(1);
  return ordered.length;
}

interface SuggestionRow {
  id: string;
  youtube_channel_id: string;
  title: string;
  basis: "featured" | "search";
  basis_ref: string;
  rank_score: number;
  registered: number;
  created_at: string;
}

function toSuggestion(row: SuggestionRow): ChannelSuggestion {
  return {
    id: row.id,
    youtube_channel_id: row.youtube_channel_id,
    title: row.title,
    basis: row.basis,
    basis_ref: row.basis_ref,
    rank_score: row.rank_score,
    registered: row.registered === 1,
    created_at: row.created_at,
  };
}

export function listSuggestions(ctx: InsightContext): ChannelSuggestion[] {
  return (
    ctx.db.prepare("SELECT * FROM channel_suggestions ORDER BY registered ASC, rank_score DESC, youtube_channel_id, basis, basis_ref").all() as unknown as SuggestionRow[]
  ).map(toSuggestion);
}

export function getSuggestion(ctx: InsightContext, id: string): ChannelSuggestion | null {
  const row = ctx.db.prepare("SELECT * FROM channel_suggestions WHERE id = ?").get(id) as unknown as SuggestionRow | undefined;
  return row ? toSuggestion(row) : null;
}

export function markRegistered(ctx: InsightContext, youtubeChannelId: string): void {
  ctx.db.prepare("UPDATE channel_suggestions SET registered = 1 WHERE youtube_channel_id = ?").run(youtubeChannelId);
}
