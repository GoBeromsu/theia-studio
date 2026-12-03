import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { ApprovalBundle, DiscoverResult, InsightChannelList } from "@studio/contracts";

const videoId = process.env.STUDIO_IC1_VIDEO_ID!;

test("AC29: real approval renders the complete bundle and serves its media", async ({ page, request }) => {
  const response = await request.get(`/api/videos/${videoId}/approval`);
  expect(response.ok(), await response.text()).toBe(true);
  const bundle = await response.json() as ApprovalBundle;
  await page.goto(`/approval/${videoId}`);
  await expect(page.getByTestId("approval-screen")).toBeVisible();
  const finalVideo = page.getByTestId("bundle-final-video").locator("video");
  const fileUrl = `/api/videos/${videoId}/files/${bundle.final_video.path}`;
  await expect(finalVideo).toHaveAttribute("src", fileUrl);
  const media = await request.get(fileUrl, { headers: { Range: "bytes=0-31" } });
  expect(media.status()).toBe(206);
  expect(media.headers()["content-type"]).toMatch(/^video\//);
  expect((await media.body()).length).toBeGreaterThan(0);
  await expect.poll(() => finalVideo.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThan(0);
  const title = page.getByTestId("bundle-title");
  await expect(title).toContainText(bundle.title);
  await expect(title).toContainText(bundle.description);
  for (const tag of bundle.tags) await expect(title).toContainText(`#${tag}`);
  await expect(page.getByTestId("thumbnail")).toHaveCount(bundle.thumbnails.length);
  for (const thumb of bundle.thumbnails) {
    const image = page.getByTestId("bundle-thumbnails").locator(`img[alt="썸네일 ${thumb.slot.toUpperCase()}"]`);
    await expect(image).toHaveAttribute("src", `/api/videos/${videoId}/files/${thumb.path}`);
    await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
  await expect(page.getByTestId("bundle-pinned-comment")).toContainText(bundle.pinned_comment ?? "고정 댓글 없음");
  await expect(page.getByTestId("check-row")).toHaveCount(bundle.checks.reduce((n, c) => n + c.machine.length + (c.verdict === null ? 0 : 1), 0));
  for (const check of bundle.checks) {
    for (const row of check.machine) {
      const rendered = page.getByTestId("check-row").filter({ has: page.getByRole("cell", { name: check.card, exact: true }) }).filter({ has: page.getByRole("cell", { name: row.id, exact: true }) });
      // Row ids repeat within a card (one stub.sha256 row per output), so match the row by its detail too.
      await expect(rendered.filter({ hasText: row.detail }).first()).toBeVisible();
    }
  }
  await expect(page.getByTestId("bundle-blocker")).toHaveCount(bundle.blockers.length);
  for (const blocker of bundle.blockers) await expect(page.locator(`[data-testid="bundle-blocker"][data-blocker-id="${blocker.blocker.id}"]`)).toContainText(blocker.blocker.detail);
});

test("AC11/AC30: real insight channels and discovery quota preview load", async ({ page, request }) => {
  const response = await request.get("/api/insight/channels");
  expect(response.ok()).toBe(true);
  const channels = await response.json() as InsightChannelList;
  await page.goto("/insight");
  await expect(page.getByTestId("channel-list")).toBeVisible();
  await expect(page.getByTestId("channel-list").getByTestId("channel")).toHaveCount(channels.channels.length);
  for (const channel of channels.channels) await expect(page.getByTestId("channel-list")).toContainText(channel.title);
  await page.getByTestId("discover-query").fill("video editing workflow");
  const preview = page.waitForResponse((r) => r.url().endsWith("/api/insight/discover") && r.request().method() === "POST");
  await page.getByTestId("discover-preview").click();
  const result = await preview;
  expect(result.ok(), await result.text()).toBe(true);
  const cost = await result.json() as DiscoverResult;
  expect(cost.job).toBeNull();
  await expect(page.getByTestId("discover-estimated")).toHaveText(String(cost.quota.estimated_units));
  await expect(page.getByTestId("discover-search-calls")).toHaveText(String(cost.quota.estimated_search_calls));
  await expect(page.getByTestId("discover-remaining")).toHaveText(String(cost.quota.remaining_today));
});

test("AC2: the real board of the IC1 video draws 18 nodes, 22 order edges and 37 data edges", async ({ page }) => {
  await page.goto(`/board/${videoId}`);
  await expect(page.locator(".react-flow__node")).toHaveCount(18);
  await expect(page.locator('[data-testid^="rf__edge-"]')).toHaveCount(22);
  const nodes = await page.locator(".react-flow__node").count();
  const orderEdges = await page.locator('[data-testid^="rf__edge-"]').count();
  await page.getByTestId("toggle-data-edges").check();
  await expect(page.locator('[data-testid^="rf__edge-data:"]')).toHaveCount(37);
  const dataEdges = await page.locator('[data-testid^="rf__edge-data:"]').count();
  await expect(page.locator(".react-flow__handle.connectable, .react-flow__handle.connectablestart, .react-flow__handle.connectableend")).toHaveCount(0);
  // pnpm ic1 reads what the rendered board drew from this file (STUDIO_IC1_BOARD_COUNTS).
  const out = process.env.STUDIO_IC1_BOARD_COUNTS;
  if (out) writeFileSync(out, `${JSON.stringify({ video_id: videoId, nodes, order_edges: orderEdges, data_edges: dataEdges })}\n`);
});
