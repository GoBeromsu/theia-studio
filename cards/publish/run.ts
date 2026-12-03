// publish (C11, WS5b; no work call, one agent-browser fallback call). After the approval gate:
//   1. PublishingPort.requireApproved (C6) for every step; a changed bundle refuses before any write.
//   2. While the video is still private, the Studio-only steps of the approved studio_plan through the
//      StudioDriver (C12): end screen, related video (the approved plan's, and on every short the long video, so a
//      viewer of a short reaches the full video), Studio test and compare of thumbnails A/B/C, pinned comment.
//      Each has a readback; a failed script gets one agent-browser retry, then the task goes to the owner.
//   3. The long video public, then the shorts public, each read back.
// Any failure leaves every video private: a Studio step that is not done stops before step 3, and a failure in
// step 3 sets the videos it already made public back to private. Writes go through ctx.publishing only (C8).
//
// Without a Studio browser, Studio steps are owner tasks and only the Data API steps run.
import { join } from "node:path";
import type { ApprovalToken, CardContext, CardRunner, PublishActionKind, PublishingPort, StudioPlan, YouTubeVideoId, YtListingFile, YtPublishedFile } from "@studio/contracts";
import type { StudioTask, StudioDriver } from "@studio/youtube";
import { CardRun, machineChecks, outputJson, publishingOf, row } from "../upload/kit.ts";
export type { YtPublishedFile } from "@studio/contracts";

const STEP_KINDS: Record<StudioTask["kind"], PublishActionKind> = {
  end_screen: "studio_end_screen",
  pin_comment: "studio_pin_comment",
  related_video: "studio_related_video",
  translated_thumbnail: "studio_translated_thumbnail",
  test_compare: "studio_test_compare",
  auto_dub_read: "studio_auto_dub",
  auto_dub_change: "studio_auto_dub",
};

type PublishedStudioStep = YtPublishedFile["studio"][number];

/** The Studio tasks of an approved listing, in the order they run (all while the video is private). */
export function studioTasks(ctx: CardContext, listing: YtListingFile, pinnedText: string | null, commentId: string | null, shortIds: YouTubeVideoId[] = []): StudioTask[] {
  const id = listing.youtube_video_id;
  const plan: StudioPlan = listing.digest_input.studio_plan;
  const tasks: StudioTask[] = [];
  if (plan.end_screen.length > 0) tasks.push({ kind: "end_screen", videoId: id, elements: plan.end_screen });
  if (plan.related_video) tasks.push({ kind: "related_video", videoId: id, relatedVideoId: plan.related_video });
  for (const short of shortIds) tasks.push({ kind: "related_video", videoId: short, relatedVideoId: id });
  if (listing.thumbnails.length > 1) tasks.push({ kind: "test_compare", videoId: id, files: listing.thumbnails.map((t) => join(ctx.dataDir, t.path)) });
  if (pinnedText && commentId) tasks.push({ kind: "pin_comment", videoId: id, text: pinnedText, commentId });
  return tasks;
}

function ownerText(task: StudioTask): string {
  const at = `https://studio.youtube.com/video/${task.videoId}/`;
  switch (task.kind) {
    case "end_screen":
      return `In ${at}edit set the end screen to ${task.elements.map((e) => (e.target ? `${e.kind} ${e.target}` : e.kind)).join(", ")}.`;
    case "related_video":
      return `In ${at}edit set the related video to ${task.relatedVideoId}.`;
    case "test_compare":
      return `In ${at}edit start Test & compare with the ${task.files.length} approved thumbnails.`;
    case "pin_comment":
      return `In ${at}comments pin your comment "${task.text}".`;
    case "translated_thumbnail":
      return `In ${at}translations set the ${task.language} thumbnail.`;
    case "auto_dub_read":
    case "auto_dub_change":
      return `In ${at}translations review automatic dubbing.`;
  }
}

async function runStudio(ctx: CardContext, port: PublishingPort, studio: StudioDriver | null, tasks: StudioTask[]): Promise<PublishedStudioStep[]> {
  const steps: PublishedStudioStep[] = [];
  for (const task of tasks) {
    if (!studio) {
      steps.push({ kind: task.kind, status: "owner", readback: null, instructions: `No StudioDriver is wired. ${ownerText(task)}`, reverted_video_ids: [] });
      continue;
    }
    const token: ApprovalToken = await port.requireApproved(ctx.videoId, STEP_KINDS[task.kind]);
    const r = await studio.run(task, token);
    steps.push({ kind: task.kind, status: r.status, readback: r.readback ?? null, instructions: r.instructions ?? null, reverted_video_ids: r.revertedVideoIds });
    if (r.status !== "done" && r.status !== "fallback_done") break;
  }
  return steps;
}

const ok = (s: PublishedStudioStep) => s.status === "done" || s.status === "fallback_done";

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const port = publishingOf(ctx);
    const listing = await s.inputJson<YtListingFile>("yt.listing");
    const shorts = await s.inputJson<{ shorts: { youtube_video_id: YouTubeVideoId }[] }>("yt.shorts_ids");
    const pinned = await s.inputJson<{ text: string }>("meta.pinned_comment");
    // The approved plan wins over the metadata file: the digest covers studio_plan (change 006).
    const pinnedText = listing.digest_input.studio_plan.pinned_comment ?? (pinned.text || null);
    const longId = listing.youtube_video_id;
    const ids = [longId, ...shorts.shorts.map((x) => x.youtube_video_id)];

    const token = await port.requireApproved(ctx.videoId, "set_privacy");
    const commentId = pinnedText ? await port.write.insertComment(longId, pinnedText, await port.requireApproved(ctx.videoId, "insert_comment")) : null;
    const steps = await runStudio(ctx, port, port.studio(ctx.callWorker), studioTasks(ctx, listing, pinnedText, commentId, shorts.shorts.map((x) => x.youtube_video_id)));
    const failed = steps.find((x) => x.status !== "owner" && !ok(x));
    let stopped: string | null = failed ? `Studio ${failed.kind} ${failed.status}; every video stays private. ${failed.instructions ?? ""}`.trim() : null;

    if (!stopped) {
      const madePublic: YouTubeVideoId[] = [];
      try {
        for (const id of ids) {
          await port.write.setPrivacy(id, "public", token);
          madePublic.push(id);
        }
      } catch (err) {
        for (const id of madePublic.reverse()) await port.write.setPrivacy(id, "private", token);
        stopped = `setting ${ids[madePublic.length] ?? "a video"} public failed (${err instanceof Error ? err.message : String(err)}); ${madePublic.length} video(s) set back to private`;
      }
    }

    const videos = await port.read.getVideos(ids);
    const privacy = (id: YouTubeVideoId) => videos.find((v) => v.id === id)?.privacyStatus ?? null;
    const comments = await port.read.listOwnerComments(longId);
    const pin = steps.find((x) => x.kind === "pin_comment");
    const file: YtPublishedFile = {
      schema: "yt-published/1",
      video: { youtube_video_id: longId, privacy: privacy(longId) },
      shorts: shorts.shorts.map((x) => ({ youtube_video_id: x.youtube_video_id, privacy: privacy(x.youtube_video_id) })),
      pinned_comment: {
        text: pinnedText,
        present: pinnedText !== null && comments.some((c) => c.text === pinnedText),
        pinned: pin && ok(pin) ? (pin.readback as { pinned?: boolean } | null)?.pinned === true : null,
      },
      studio: steps,
      stopped,
    };
    await s.emitJson("yt.published", "yt-published.json", file);
    return s.finish();
  },
  async machineChecks(ctx, out) {
    return machineChecks(ctx, out, async () => {
      const file = await outputJson<YtPublishedFile>(ctx, out, "yt.published");
      const read = publishingOf(ctx).read;
      const ids = [file.video.youtube_video_id, ...file.shorts.map((x) => x.youtube_video_id)];
      const videos = await read.getVideos(ids);
      const now = (id: YouTubeVideoId) => videos.find((v) => v.id === id)?.privacyStatus ?? null;
      const rows = [
        row("publish.completed", file.stopped === null, "blocker", file.stopped ?? "every step ran", "yt-published#/stopped"),
        row("publish.video_public", now(file.video.youtube_video_id) === "public", "blocker", `long video readback ${String(now(file.video.youtube_video_id))}`, "yt-published#/video"),
        row("publish.shorts_public", file.shorts.every((x) => now(x.youtube_video_id) === "public"), "major", `${file.shorts.filter((x) => now(x.youtube_video_id) === "public").length} of ${file.shorts.length} shorts read back public`, "yt-published#/shorts"),
      ];
      if (file.stopped !== null) rows.push(row("publish.left_private", ids.every((id) => now(id) === "private"), "blocker", "after a failed step every video reads back private", "yt-published#/video"));
      // Owner steps (no StudioDriver wired) are not this card's work: yt-published/1 lists them for the owner.
      for (const [i, step] of file.studio.entries()) {
        if (step.status === "owner") continue;
        rows.push(row(`publish.studio.${step.kind}`, ok(step), "blocker", step.instructions ?? `${step.kind} ${step.status} with readback ${JSON.stringify(step.readback)}`, `yt-published#/studio/${i}`));
      }
      if (file.pinned_comment.text !== null) {
        rows.push(row("publish.pinned_comment", file.pinned_comment.present && file.pinned_comment.pinned !== false, file.pinned_comment.pinned === null ? "minor" : "major", file.pinned_comment.pinned ? "pinned comment read back pinned" : file.pinned_comment.present ? "comment present, pin not confirmed by Studio" : "pinned comment not found", "yt-published#/pinned_comment"));
      }
      return rows;
    });
  },
};

export default runner;
