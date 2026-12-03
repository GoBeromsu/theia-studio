// The Google YouTube implementation as a PublishingOptions.youtube factory. It lives here because the YouTube
// write side may be imported only from packages/publishing (plan 4.4, C12); apps/server passes it the credential.
import type { AccessTokenProvider, CallMeter } from "@studio/youtube/google/client";
import { createGoogleYouTube } from "@studio/youtube/google/write";
import type { YouTubeSides } from "./service.ts";

export function googleYouTubeSides(auth: AccessTokenProvider): (meter: CallMeter) => YouTubeSides {
  return (meter) => createGoogleYouTube({ auth, meter });
}
