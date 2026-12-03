// AC29: the approval screen shows the whole ApprovalBundle on one screen: final video, title, thumbnail, pinned
// comment text, check results and the per-blocker yes/no decision log with notes.
import { expect, test } from "@playwright/test";
import { isApi, open, resetFake } from "./helpers.ts";
import { approvalBundle, VIDEO_ID } from "./fixtures.ts";

test.beforeEach(resetFake);

test("approval screen shows all six bundle items at once (AC29)", async ({ page }) => {
  const bundle = approvalBundle();
  await open(page, `/approval/${VIDEO_ID}`);

  const items = {
    finalVideo: page.getByTestId("bundle-final-video"),
    title: page.getByTestId("bundle-title"),
    thumbnails: page.getByTestId("bundle-thumbnails"),
    pinnedComment: page.getByTestId("bundle-pinned-comment"),
    checks: page.getByTestId("bundle-checks"),
    decisions: page.getByTestId("bundle-blockers"),
  };
  await expect(items.finalVideo).toContainText(bundle.final_video.path);
  await expect(items.finalVideo).toContainText(bundle.final_video.sha256);
  const player = items.finalVideo.locator("video");
  await expect(player).toHaveAttribute("src", `/api/videos/${VIDEO_ID}/files/${bundle.final_video.path}`);
  await expect.poll(() => player.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  await expect(items.finalVideo).toContainText("0:58");
  await expect(items.title).toContainText(bundle.title);
  await expect(items.title).toContainText(bundle.description);
  await expect(items.thumbnails.getByTestId("thumbnail")).toHaveCount(bundle.thumbnails.length);
  for (const t of bundle.thumbnails) {
    await expect(items.thumbnails).toContainText(t.path);
    const image = items.thumbnails.locator(`img[alt="썸네일 ${t.slot.toUpperCase()}"]`);
    await expect(image).toHaveAttribute("src", `/api/videos/${VIDEO_ID}/files/${t.path}`);
    await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
  await expect(items.pinnedComment).toContainText(bundle.pinned_comment!);
  await expect(items.checks.getByTestId("check-row")).toHaveCount(3); // render loudness, review length, review LLM verdict
  await expect(items.checks).toContainText("audio.loudness");
  await expect(items.checks).toContainText("-14.2 LUFS");
  const view = bundle.blockers[0]!;
  const blocker = items.decisions.locator(`[data-blocker-id="${view.blocker.id}"]`).first();
  await expect(blocker).toContainText(view.blocker.detail);
  await expect(blocker.getByTestId("decision-row")).toHaveCount(1);
  await expect(blocker.getByTestId("decision-row")).toContainText("진행");
  await expect(blocker.getByTestId("decision-row")).toContainText("얼굴은 흐림 처리됨");

  // one screen: all six are rendered together, without navigation or tabs
  for (const item of Object.values(items)) await expect(item).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/approval/${VIDEO_ID}`);
});

test("approve posts the digest the owner saw and shows the approval", async ({ page }) => {
  const bundle = approvalBundle();
  await open(page, `/approval/${VIDEO_ID}`);
  const approve = page.getByTestId("approve");
  await expect(approve).toBeEnabled();
  const [req] = await Promise.all([page.waitForRequest(isApi("POST", `/videos/${VIDEO_ID}/approval`)), approve.click()]);
  expect(req.postDataJSON()).toEqual({ digest: bundle.digest });
  await expect(approve).toHaveText("승인됨");
  await expect(approve).toBeDisabled();
  await expect(page.getByTestId("approval-gate")).toHaveText("승인됨");
});
