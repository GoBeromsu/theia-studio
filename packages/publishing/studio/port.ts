// Wiring of the StudioDriver into WS5a's publishing service and the card-facing PublishingPort.
import type { ApprovalToken, CardName, ConfirmationToken, PublishActionKind, YouTubeRead } from "@studio/contracts";
import type { StudioTask } from "@studio/youtube";
import type { Publishing } from "../src/index.ts";
import type { StudioExecutor } from "../src/writes.ts";
import { createStudioDriver, type BoundStudioDriver, type StudioBrowser, type StudioLog, type StudioRecorder } from "./driver.ts";

/** Same mapping as WS5a's restart recovery (packages/publishing/src/writes.ts STUDIO_KINDS). */
export const STUDIO_ACTION_KINDS: Record<StudioTask["kind"], PublishActionKind> = {
  end_screen: "studio_end_screen",
  pin_comment: "studio_pin_comment",
  related_video: "studio_related_video",
  translated_thumbnail: "studio_translated_thumbnail",
  test_compare: "studio_test_compare",
  auto_dub_read: "studio_auto_dub",
  auto_dub_change: "studio_auto_dub",
};

/** StudioRecorder over WS5a's PublishActions: request_json = { task, via } as S4 section 4 asks. */
export function publishActionsRecorder(actions: Publishing["actions"], card: CardName | null): StudioRecorder {
  return {
    begin(task: StudioTask, approval: ApprovalToken, confirmation: ConfirmationToken | undefined, request: Record<string, unknown>) {
      return actions.begin({
        videoId: approval.videoId,
        card,
        kind: STUDIO_ACTION_KINDS[task.kind],
        targetYoutubeId: task.videoId,
        request,
        approvalId: approval.approvalId,
        confirmationId: confirmation?.confirmationId ?? null,
      }).id;
    },
    done: (id, readback) => actions.done(id, readback),
    fail: (id, error, readback) => actions.fail(id, error, readback),
  };
}

export interface StudioWiring {
  browser: StudioBrowser;
  /** Card recorded on the publish_actions rows. Default "publish". */
  card?: CardName | null;
  timeoutMs?: number;
  log?: StudioLog;
  /** Default: publishing.readFor("readback"). */
  read?: YouTubeRead;
}

function studioDriver(publishing: Publishing, wiring: StudioWiring, recorder: StudioRecorder): BoundStudioDriver {
  return createStudioDriver({
    browser: wiring.browser,
    read: wiring.read ?? publishing.readFor("readback"),
    revertToPrivate: (videoId, id, reason) => publishing.writer.revertToPrivate(videoId, id, reason),
    verifyApproval: (token) => publishing.guard.verifyApproval(token, token.videoId),
    verifyConfirmation: (token, videoId) => publishing.guard.verifyConfirmation(token, videoId, "auto_dub_change"),
    recorder,
    timeoutMs: wiring.timeoutMs,
    log: wiring.log,
  });
}

/** A StudioDriver over a WS5a Publishing: its guard checks tokens, its PublishActions records steps, its Writer reverts. */
export function publishingStudioDriver(publishing: Publishing, wiring: StudioWiring): BoundStudioDriver {
  return studioDriver(publishing, wiring, publishActionsRecorder(publishing.actions, wiring.card === undefined ? "publish" : wiring.card));
}

/**
 * The recorder of a recovered Studio step: the step runs on the pending row recovery found, so the driver begins no
 * second row. The Writer closes that row: done with the readback the executor returns, or failed when it throws.
 */
function pendingRowRecorder(actionId: string): StudioRecorder {
  let begun = false;
  return {
    begin(task) {
      if (begun) throw new Error(`recovered studio ${task.kind} on ${actionId} began a second write step`);
      begun = true;
      return actionId;
    },
    done() {},
    fail() {},
  };
}

/**
 * WS5a's restart recovery re-runs a pending Studio row through this (PublishingOptions.studio) and stores the
 * returned readback in the row's done record. Recovery has no card run, so there is no agent-browser retry: a
 * failed script hands the task to the owner and the row fails.
 */
export function studioExecutor(publishing: Publishing, wiring: StudioWiring): StudioExecutor {
  return async (task, approval, actionId) => {
    const result = await studioDriver(publishing, wiring, pendingRowRecorder(actionId)).run(task, approval);
    if (result.status !== "done" && result.status !== "fallback_done") throw new Error(`studio ${task.kind} ${result.status}: ${result.instructions ?? "no detail"}`);
    return result.readback;
  };
}
