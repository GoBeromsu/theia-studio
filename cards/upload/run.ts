// upload (C11, WS5b; no worker call). Uploads video.final private and resumable through ctx.publishing only (C8):
// WS5a's PublishWrite reserves the insert_video publish action, tags the upload sx-<publish_action_id> (C5) and
// finishes a pending upload of the same file instead of duplicating it. The engine holds this card while a
// privacy, credential or policy blocker waits for the owner (WS1), so no videos.insert happens before that decision.
//
// Re-runs: the same video.final bytes keep the earlier YouTube video (no second videos.insert). Changed bytes
// replace it only with an accepted delete_reupload ConfirmationToken in ctx.confirmation; without one the card
// fails before any write. Machine checks read the video back: private, tagged with the marker, same id.
import type { CardRunner, ConfirmationToken, YouTubeVideoId, YtVideoIdFile } from "@studio/contracts";
import { CardRun, machineChecks, outputJson, publishingOf, row } from "./kit.ts";

export type { YtVideoIdFile } from "@studio/contracts";

const ID_FILE = "yt-video-id.json";
const READBACK_FILE = "upload-readback.json";

/** cards/upload/upload-readback.json: what YouTube reported right after the upload (or the kept video). */
export interface UploadReadback {
  schema: "upload-readback/1";
  youtube_video_id: YouTubeVideoId;
  outcome: "uploaded" | "kept" | "replaced";
  privacy: string | null;
  marker: string | null;
}

function deleteConfirmation(token: ConfirmationToken | undefined, videoId: string): ConfirmationToken {
  if (!token) throw new Error("upload: video.final changed since the earlier upload; replacing it needs an accepted delete_reupload confirmation");
  if (token.kind !== "delete_reupload" || token.videoId !== videoId) throw new Error(`upload: confirmation ${token.confirmationId} is ${token.kind} for ${token.videoId}, not delete_reupload for ${videoId}`);
  return token;
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const publishing = publishingOf(ctx);
    const video = s.input("video.final");
    const probe = await s.tool("probe", { schema: "tool.probe.in/1", source: video.path });

    const prior = await s.previous<YtVideoIdFile>(ID_FILE);
    const [existing] = prior ? await publishing.read.getVideos([prior.youtube_video_id]) : [];
    let id: YouTubeVideoId;
    let outcome: UploadReadback["outcome"];
    if (prior && existing && prior.final_video.sha256 === video.sha256) {
      id = prior.youtube_video_id;
      outcome = "kept";
    } else {
      if (prior && existing) await publishing.write.deleteVideo(prior.youtube_video_id, deleteConfirmation(ctx.confirmation, ctx.videoId));
      // The listing card sets the real title, description and tags while the video is still private.
      const title = `Draft ${ctx.videoId}`;
      s.defaults.push({ key: "upload.draft_title", value: title, reason: "placeholder title until listing applies meta.title" });
      id = await publishing.write.insertVideoPrivate(
        video.path,
        { title, description: "", tags: [], categoryId: s.takeDefault("upload.category_id", "22", "YouTube category 22 (People & Blogs)"), defaultLanguage: ctx.settings.transcribe_language, madeForKids: false },
        "",
        { resumableUri: null, onSession: async () => {} },
      );
      outcome = prior && existing ? "replaced" : "uploaded";
    }

    const [read] = await publishing.read.getVideos([id]);
    const readback: UploadReadback = { schema: "upload-readback/1", youtube_video_id: id, outcome, privacy: read?.privacyStatus ?? null, marker: read?.tags.find((t) => t.startsWith("sx-")) ?? null };
    await s.writeJson(READBACK_FILE, readback);
    if (readback.privacy !== "private") throw new Error(`upload: ${id} reads back ${String(readback.privacy)}, not private`);

    const file: YtVideoIdFile = { schema: "yt-video-id/1", youtube_video_id: id, final_video: { path: s.relOf(video.path), sha256: video.sha256, duration_ms: probe.duration_ms } };
    await s.emitJson("yt.video_id", ID_FILE, file);
    return s.finish();
  },
  async machineChecks(ctx, out) {
    return machineChecks(ctx, out, async () => {
      const file = await outputJson<YtVideoIdFile>(ctx, out, "yt.video_id");
      const [video] = await publishingOf(ctx).read.getVideos([file.youtube_video_id]);
      return [
        row("upload.exists", video?.id === file.youtube_video_id, "blocker", video ? `readback found ${video.id}` : `${file.youtube_video_id} not found on the channel`, "yt-video-id#/youtube_video_id"),
        row("upload.private", video?.privacyStatus === "private", "blocker", `readback privacyStatus ${video?.privacyStatus ?? "missing"}`, "yt-video-id#/youtube_video_id"),
        row("upload.marker", (video?.tags ?? []).some((t) => /^sx-/.test(t)), "major", "the sx-<publish_action_id> marker tag is on the upload (C5)", null),
      ];
    });
  },
};

export default runner;
