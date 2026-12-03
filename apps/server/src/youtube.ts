// The YouTube side the server hands publishing and insight (no real call in tests or IC1):
//   STUDIO_YOUTUBE=fake (always in STUDIO_RUNTIME=fake): the W0b FakeYouTube replayer over STUDIO_YOUTUBE_STATE
//     (default contracts/fixtures/youtube/state.json), every request appended to STUDIO_YOUTUBE_LOG when set.
//   otherwise: the Google implementation with the keychain OAuth credential (read lazily, on the first request).
// Publishing books every request it causes through its ledger meter (METHOD_PRICES); insight books its own
// requests through the same quota_ledger with its record port, so each request has exactly one ledger row (AC14).
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { YouTubeRead } from "@studio/contracts";
import type { ShortsProbe } from "@studio/insight";
import { googleYouTubeSides, type YouTubeSides } from "@studio/publishing";
import { KeychainOAuth } from "@studio/youtube/google/auth";
import { GoogleClient, METHOD_PRICES, type ApiMethod, type CallMeter } from "@studio/youtube/google/client";
import { GoogleYouTubeRead } from "@studio/youtube/google/read";
import { FakeYouTube, type FakeEndpoint } from "@studio/youtube/fake";

export interface YouTubeWiring {
  /** For createPublishingPort: builds the sides with the publishing ledger's meter. */
  publishing: (meter: CallMeter) => YouTubeSides;
  /** Unmetered read for insight (insight books its requests itself). */
  insightRead: YouTubeRead;
  /** Shorts probe for insight; undefined = the HTTPS probe (S5). */
  shorts?: ShortsProbe;
  /** The fake replayer when STUDIO_YOUTUBE=fake. */
  fake: FakeYouTube | null;
}

/** Fake endpoint -> Google method, for the price of each recorded fake request. */
export const FAKE_METHOD: Record<FakeEndpoint, ApiMethod> = {
  "videos.insert": "videos.insert",
  "videos.insert.resume": "videos.insert.status",
  "videos.update": "videos.update",
  "videos.delete": "videos.delete",
  "videos.list": "videos.list",
  "thumbnails.set": "thumbnails.set",
  "captions.insert": "captions.insert",
  "captions.update": "captions.update",
  "captions.list": "captions.list",
  "channels.list": "channels.list",
  "playlistItems.list": "playlistItems.list",
  "commentThreads.list": "commentThreads.list",
  "commentThreads.insert": "commentThreads.insert",
  "channelSections.list": "channelSections.list",
  "search.list": "search.list",
  "youtubeAnalytics.reports.query": "youtubeAnalytics.reports.query",
};

/**
 * The fake with every request it records passed to `meter` (one ledger row per request, priced like Google). The
 * meter runs right after the fake recorded the request; a meter that throws (no ledger context) fails the call.
 */
function meteredFake(fake: FakeYouTube, meter: CallMeter): FakeYouTube {
  return new Proxy(fake, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function" || typeof prop !== "string" || prop === "constructor") return value;
      return async (...args: unknown[]) => {
        const before = target.requests.length;
        const meterNew = () => {
          for (const r of target.requests.slice(before)) {
            const method = FAKE_METHOD[r.endpoint as FakeEndpoint];
            meter({ method, ...METHOD_PRICES[method] });
          }
        };
        try {
          const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          meterNew();
          return out;
        } catch (err) {
          meterNew();
          throw err;
        }
      };
    },
  });
}

export function youtubeFromEnv(env: NodeJS.ProcessEnv, forceFake: boolean, existing?: FakeYouTube): YouTubeWiring {
  if (existing || forceFake || env.STUDIO_YOUTUBE === "fake") {
    const logFile = env.STUDIO_YOUTUBE_LOG;
    if (logFile && !existing) mkdirSync(dirname(logFile), { recursive: true });
    const fake = existing ?? new FakeYouTube({ state: env.STUDIO_YOUTUBE_STATE, logFile });
    return {
      publishing: (meter) => {
        const sides = meteredFake(fake, meter);
        return { read: sides, write: sides };
      },
      insightRead: fake,
      // The fake has no /shorts/<id> page: a video of 3 minutes or less replays as a Short (S5 rule).
      shorts: { isShortsUrl: async (id) => (fake.video(id)?.durationMs ?? Number.POSITIVE_INFINITY) <= 180_000 },
      fake,
    };
  }
  const auth = new KeychainOAuth();
  return {
    publishing: googleYouTubeSides(auth),
    insightRead: new GoogleYouTubeRead(new GoogleClient({ auth, meter: () => {} })),
    fake: null,
  };
}
