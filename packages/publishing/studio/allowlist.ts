// C12 agent-browser rule 1 (plan 4.3) and S4 finding 3: the Studio page the app holds may only show documents
// under studio.youtube.com/video/<target id>/; a main-frame landing on accounts.google.com means the dedicated
// Chrome profile has no valid Google session (the task is handed to the owner, never repaired by the app or an LLM).
import type { YouTubeVideoId } from "@studio/contracts";

export const STUDIO_ORIGIN = "https://studio.youtube.com";
export const SESSION_HOST = "accounts.google.com";

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A YouTube video id the driver will build Studio URLs from (no path or query characters). */
export function assertVideoId(id: string): YouTubeVideoId {
  if (!VIDEO_ID_RE.test(id)) throw new Error(`not a YouTube video id: ${JSON.stringify(id)}`);
  return id;
}

/** Studio editor pages of one video. */
export type StudioSection = "edit" | "comments" | "translations";

export function studioUrl(videoId: YouTubeVideoId, section: StudioSection): string {
  return `${STUDIO_ORIGIN}/video/${assertVideoId(videoId)}/${section}`;
}

/** True when `url` is a document the page may load for this task: https://studio.youtube.com/video/<target>/... */
export function isAllowedDocument(url: string, target: YouTubeVideoId): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.host !== "studio.youtube.com" || u.username || u.password) return false;
  return u.pathname.startsWith(`/video/${assertVideoId(target)}/`);
}

/** S4: a main-frame document on accounts.google.com is the sign-in page, i.e. the session expired. */
export function isSessionExpiredUrl(url: string): boolean {
  try {
    return new URL(url).host === SESSION_HOST;
  } catch {
    return false;
  }
}
