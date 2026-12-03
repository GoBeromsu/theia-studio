// Fixture world for the WS7b tests: two reference channels with two outliers each, the owner's channel, and
// automatic-caption fixtures (WebVTT) for the outliers and one of the owner's videos. Everything runs on WS7a's
// harness (W0b FakeYouTube) and fixture captions; no network.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnalyticsQuery, AnalyticsRow } from "@studio/youtube";
import { channel, harness, video, ytVideoId, type Harness } from "../../test/helpers.ts";
import { createCaptionFetcher, fixtureSource } from "../../patterns/captions.ts";
import { createSuggest, type Suggest } from "../suggest.ts";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const DURATION_MS = 600_000;

/** A scratch data root under the repository's git-ignored media/ folder. */
export async function scratchRoot(): Promise<{ root: string; dispose: () => Promise<void> }> {
  await mkdir(join(REPO, "media"), { recursive: true });
  const root = await mkdtemp(join(REPO, "media", "ws7b-test-"));
  return { root, dispose: () => rm(root, { recursive: true, force: true }) };
}

function stamp(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = (ms % 60_000) / 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
}

export interface CaptionSpec {
  /** Opening speech run, ms (multiple of 2000). */
  hookMs: number;
  /** Words per 2 s cue (speech rate = 30 x this). */
  wordsPerCue: number;
  /** Total speech, ms (multiple of 2000; coverage = speechMs / DURATION_MS). */
  speechMs: number;
  /** First words of the opening cue. */
  opening: string;
  /** Replaces the text of cue `index` (same word count expected). */
  override?: Record<number, string>;
}

/** WebVTT with 2 s cues: the hook run, a 2 s pause, then the body run. */
export function vtt(spec: CaptionSpec): string {
  const cues: string[] = ["WEBVTT", "Kind: captions", "Language: en", ""];
  const filler = (n: number, i: number) => Array.from({ length: n }, (_, j) => `w${i}x${j}`).join(" ");
  let index = 0;
  const run = (from: number, to: number) => {
    for (let t = from; t < to; t += 2000) {
      let text = index === 0 ? spec.opening.split(" ").concat(filler(spec.wordsPerCue, 0).split(" ")).slice(0, spec.wordsPerCue).join(" ") : filler(spec.wordsPerCue, index);
      text = spec.override?.[index] ?? text;
      cues.push(`${stamp(t)} --> ${stamp(t + 2000)}`, text, "");
      index++;
    }
  };
  run(0, spec.hookMs);
  run(spec.hookMs + 2000, spec.hookMs + 2000 + (spec.speechMs - spec.hookMs));
  return cues.join("\n");
}

export const a = channel("a");
export const b = channel("b");
export const me = channel("me");

interface Upload {
  seed: string;
  title: string;
  views: number;
  captions?: CaptionSpec;
}

const normal = (prefix: string, titles: string[]): Upload[] => titles.map((title, i) => ({ seed: `${prefix}n${i}`, title, views: 1000 }));

export const UPLOADS: Record<string, Upload[]> = {
  [a.uploadsPlaylistId]: [
    {
      seed: "a1",
      title: "7 iPhone camera tricks nobody uses?",
      views: 6000,
      captions: { hookMs: 6000, wordsPerCue: 5, speechMs: 480_000, opening: "what if your iphone" },
    },
    {
      seed: "a2",
      title: "iPhone camera settings: 5 mistakes [2026]",
      views: 6000,
      captions: { hookMs: 8000, wordsPerCue: 6, speechMs: 420_000, opening: "today we fix iphone camera settings" },
    },
    ...normal("a", ["Vlog day 3 at the office", "Unboxing a desk lamp", "Morning routine", "Coffee grinder test", "Packing for Busan", "Studio tour", "Reading list", "Rainy walk"]),
  ],
  [b.uploadsPlaylistId]: [
    {
      seed: "b1",
      title: "Why your iPhone camera looks bad (fix it)",
      views: 9000,
      captions: { hookMs: 10_000, wordsPerCue: 5, speechMs: 540_000, opening: "why does your iphone" },
    },
    { seed: "b2", title: "10 budget camera lenses that beat pro gear!", views: 9000 },
    ...normal("b", ["Editing timeline cleanup", "Weekly update", "Mailbag answers", "Backyard garden", "Keyboard sounds", "Night market food", "Bike repair", "Old photos"]),
  ],
  [me.uploadsPlaylistId]: [
    { seed: "m1", title: "My iPhone camera review", views: 800, captions: { hookMs: 20_000, wordsPerCue: 4, speechMs: 300_000, opening: "hello and welcome back" } },
    { seed: "m2", title: "Desk setup tour", views: 1200 },
  ],
};

export const AGE_DAYS = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

/** Analytics for the owner's videos: CTR only when `withCtr` (S5: reports.query may return none). */
export function analytics(withCtr: boolean) {
  const stats: Record<string, { impressions: number; ctr: number; views: number }> = {
    [ytVideoId("m1")]: { impressions: 4000, ctr: 0.042, views: 800 },
    [ytVideoId("m2")]: { impressions: 5000, ctr: 0.061, views: 1200 },
  };
  return (q: AnalyticsQuery): AnalyticsRow[] => {
    if (q.dimensions?.includes("elapsedVideoTimeRatio")) return [];
    return q.videoIds
      .filter((id) => stats[id])
      .map((id) => {
        const s = stats[id]!;
        return { dimensions: { video: id }, metrics: { views: s.views, ...(withCtr ? { impressions: s.impressions, impressionsClickThroughRate: s.ctr } : {}) } };
      });
  };
}

export interface World {
  h: Harness;
  suggest: Suggest;
  root: string;
  fixtures: string;
  dispose: () => Promise<void>;
}

/**
 * Collects both reference channels and the owner's videos through WS7a's Insight on the fake, writes the caption
 * fixtures (with `captionOverrides` per seed) and returns a Suggest over the same database.
 */
export async function world(opts: { withCtr?: boolean; captionOverrides?: Record<string, Record<number, string>> } = {}): Promise<World> {
  const uploads = Object.fromEntries(
    Object.entries(UPLOADS).map(([playlist, list]) => {
      const owner = [a, b, me].find((c) => c.uploadsPlaylistId === playlist)!;
      return [playlist, list.map((u, i) => video(owner.id, u.seed, AGE_DAYS[i] as number, u.views, DURATION_MS, { title: u.title }))];
    }),
  );
  const h = harness({ channels: [a, b, me], uploads, mineChannelId: me.id, analytics: analytics(opts.withCtr ?? true) });
  await h.insight.registerChannel(a.id);
  await h.insight.registerChannel(b.id);
  await h.insight.idle();
  h.insight.refreshMyVideos();
  await h.insight.idle();

  const scratch = await scratchRoot();
  const fixtures = join(scratch.root, "fixtures");
  const root = join(scratch.root, "data");
  await mkdir(fixtures, { recursive: true });
  for (const list of Object.values(UPLOADS)) {
    for (const u of list) {
      if (!u.captions) continue;
      const override = opts.captionOverrides?.[u.seed];
      await writeFile(join(fixtures, `${ytVideoId(u.seed)}.en.vtt`), vtt(override ? { ...u.captions, override } : u.captions));
    }
  }
  const fetcher = createCaptionFetcher({ dataRoot: root, source: fixtureSource(fixtures), minIntervalMs: 0 });
  const suggest = createSuggest({ db: h.db, dataRoot: root, captions: fetcher, now: () => new Date("2026-11-14T00:00:00Z") });
  return {
    h,
    suggest,
    root,
    fixtures,
    dispose: async () => {
      h.db.close();
      await scratch.dispose();
    },
  };
}
