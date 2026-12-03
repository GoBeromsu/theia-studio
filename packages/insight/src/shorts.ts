// Shorts detection (plan section 3, spike S5): duration <= shortsMaxDurationMs AND youtube.com/shorts/<id> answers
// 200 without a redirect. S5 measured: a Short answers 200; a regular video (including a 61 s one) answers 303 to
// /watch?v=<id>. The probe is only meaningful for ids that exist (an unknown id also answers 200), so it runs only
// on ids returned by videos.list. It is a plain HTTPS page request, not a Data API call: no quota, no credentials.
import type { YtVideo } from "@studio/youtube";

export interface ShortsProbe {
  /** True when https://www.youtube.com/shorts/<id> serves the Shorts player (no redirect to /watch). */
  isShortsUrl(videoId: string): Promise<boolean>;
}

export type FetchLike = (
  url: string,
  init: { method: string; redirect: "manual"; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

export function httpShortsProbe(fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 10_000): ShortsProbe {
  return {
    async isShortsUrl(videoId) {
      const res = await fetchImpl(`https://www.youtube.com/shorts/${encodeURIComponent(videoId)}`, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 200) return true;
      const location = res.headers.get("location") ?? "";
      // Only a redirect to the watch page means "regular video"; a consent or login redirect decides nothing.
      if (res.status >= 300 && res.status < 400 && /^https:\/\/www\.youtube\.com\/watch\?v=/.test(location)) return false;
      throw new Error(`shorts probe for ${videoId}: unexpected HTTP ${res.status}${location ? ` to ${location}` : ""}`);
    },
  };
}

export async function isShort(video: Pick<YtVideo, "id" | "durationMs">, probe: ShortsProbe, maxDurationMs: number): Promise<boolean> {
  if (video.durationMs > maxDurationMs) return false;
  return probe.isShortsUrl(video.id);
}
