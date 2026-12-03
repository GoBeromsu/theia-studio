// Outlier score (plan section 3 "터진 영상 점수", AC12 score part):
//   score = views / median views of the same age bucket among the channel's latest `sampleSize` non-Shorts uploads.
// Buckets come from `bucketBoundsDays` ([7,30), [30,90), [90,365), 365+ by default). A bucket with fewer than
// `minBucketSize` videos merges into the next (older) bucket; a short tail left after the oldest bucket merges into
// the previous group; empty buckets only widen a merge already in progress. Videos younger than the first bound are "pending" (no score). score >= threshold = outlier.
import type { OutlierConfig } from "./config.ts";
import { median } from "./util.ts";

export const PENDING_BUCKET = "pending";
const DAY_MS = 86_400_000;

export interface ScoreInput {
  id: string;
  publishedAt: string;
  views: number;
}

export interface ScoredVideo {
  id: string;
  ageDays: number;
  /** Merged bucket label `d<lo>_<hi>` or `d<lo>_plus` (matches RefVideo.age_bucket ^[a-z0-9_]+$), or "pending". */
  bucket: string;
  /** null when pending or when the bucket median is 0. */
  score: number | null;
  /** The bucket median the score divides by. */
  baseline: number | null;
  outlier: boolean;
}

interface Group {
  lo: number;
  hi: number | null;
  members: { input: ScoreInput; ageDays: number }[];
}

function label(group: Group): string {
  return `d${group.lo}_${group.hi === null ? "plus" : group.hi}`;
}

function merge(a: Group, b: Group): Group {
  return { lo: Math.min(a.lo, b.lo), hi: a.hi === null || b.hi === null ? null : Math.max(a.hi, b.hi), members: [...a.members, ...b.members] };
}

/** Scores `videos` (already limited to the latest non-Shorts sample) as of `now`. Order of the result = input order. */
export function scoreVideos(videos: ScoreInput[], now: Date, config: OutlierConfig): ScoredVideo[] {
  const bounds = config.bucketBoundsDays;
  const first = bounds[0] as number;
  const base: Group[] = bounds.map((lo, i) => ({ lo, hi: bounds[i + 1] ?? null, members: [] }));
  const ages = new Map<string, number>();
  for (const input of videos) {
    const ageDays = (now.getTime() - Date.parse(input.publishedAt)) / DAY_MS;
    ages.set(input.id, ageDays);
    if (ageDays < first) continue;
    let index = 0;
    for (let i = 0; i < bounds.length; i++) if (ageDays >= (bounds[i] as number)) index = i;
    (base[index] as Group).members.push({ input, ageDays });
  }

  const groups: Group[] = [];
  let pending: Group | null = null;
  for (const bucket of base) {
    if (!pending && bucket.members.length === 0) continue; // nothing to place, nothing to merge
    pending = pending ? merge(pending, bucket) : bucket;
    if (pending.members.length >= config.minBucketSize) {
      groups.push(pending);
      pending = null;
    }
  }
  if (pending) {
    const last = groups.pop();
    groups.push(last ? merge(last, pending) : pending);
  }

  const byId = new Map<string, ScoredVideo>();
  for (const group of groups) {
    if (group.members.length === 0) continue;
    const baseline = median(group.members.map((m) => m.input.views));
    for (const { input, ageDays } of group.members) {
      const score = baseline > 0 ? input.views / baseline : null;
      byId.set(input.id, { id: input.id, ageDays, bucket: label(group), score, baseline, outlier: score !== null && score >= config.threshold });
    }
  }
  return videos.map(
    (v) => byId.get(v.id) ?? { id: v.id, ageDays: ages.get(v.id) as number, bucket: PENDING_BUCKET, score: null, baseline: null, outlier: false },
  );
}
