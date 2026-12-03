// C12 step 4 and C6 ("Studio actions read privacyStatus before and after"): the privacyStatus of every video on
// the owner's channel is read before a Studio task and again after it. A Studio task never changes privacy, so any
// video that left `private` (or changed between public and unlisted) during the task was changed without
// approval and goes back to private through revertToPrivate (no token, private direction only).
import type { PrivacyStatus, YouTubeRead, YouTubeVideoId } from "@studio/contracts";

export type PrivacySnapshot = Map<YouTubeVideoId, PrivacyStatus>;

/** Every upload of the owner's channel (uploads playlist, all pages) with its privacyStatus. */
export async function channelPrivacy(read: YouTubeRead): Promise<PrivacySnapshot> {
  const channel = await read.getChannel({ mine: true });
  if (!channel) throw new Error("channels.list(mine) returned no channel; the privacy re-check cannot run");
  const ids: YouTubeVideoId[] = [];
  let token: string | undefined;
  do {
    const page = await read.listPlaylistItems(channel.uploadsPlaylistId, token);
    ids.push(...page.items.map((i) => i.videoId));
    token = page.nextPageToken ?? undefined;
  } while (token);
  const out: PrivacySnapshot = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    for (const v of await read.getVideos(ids.slice(i, i + 50))) out.set(v.id, v.privacyStatus);
  }
  return out;
}

export interface PrivacyChange {
  id: YouTubeVideoId;
  before: PrivacyStatus | null;
  after: PrivacyStatus;
}

/** Videos that are not private after the task and were private, absent, or in another state before it. */
export function unapprovedChanges(before: PrivacySnapshot, after: PrivacySnapshot): PrivacyChange[] {
  const out: PrivacyChange[] = [];
  for (const [id, now] of after) {
    const was = before.get(id) ?? null;
    if (now !== "private" && now !== was) out.push({ id, before: was, after: now });
  }
  return out;
}
