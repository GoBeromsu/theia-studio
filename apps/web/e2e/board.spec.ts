// AC2: the board draws 18 nodes and the 22 order edges of plan 4.2 by default, the 37 data edges with "데이터 보기",
// and offers no way to create cards or edit edges. Card and gate states follow SSE card.state / gate.state.
import { expect, test, type Page } from "@playwright/test";
import { emit, open, resetFake, writeRequests } from "./helpers.ts";
import { VIDEO_ID } from "./fixtures.ts";

// Written out from the plan 4.2 text, independent of the app's cards.json computation.
const PLAN_ORDER_EDGES = [
  "preflight->cut",
  "cut->audio",
  "cut->transcript",
  "transcript->captions",
  "transcript->motion",
  "transcript->thumbnail",
  "transcript->metadata",
  "audio->assemble",
  "captions->assemble",
  "motion->assemble",
  "assemble->review",
  "thumbnail->review",
  "metadata->review",
  "review->draft",
  "draft->render",
  "render->upload",
  "upload->listing",
  "upload->shorts",
  "listing->approval",
  "shorts->approval",
  "approval->publish",
  "publish->wrapup",
];

// "받는 카드 ← 주는 카드" list of plan 4.2, as producer->consumer.
const PLAN_DATA_EDGES = Object.entries({
  cut: ["preflight"],
  transcript: ["cut"],
  audio: ["cut"],
  captions: ["transcript", "cut"],
  motion: ["transcript", "cut"],
  thumbnail: ["transcript"],
  metadata: ["transcript"],
  assemble: ["cut", "audio", "captions", "motion"],
  review: ["assemble", "captions", "thumbnail", "metadata"],
  render: ["assemble", "audio", "review"],
  upload: ["render"],
  listing: ["upload", "metadata", "thumbnail", "captions", "review"],
  shorts: ["upload", "render", "cut", "captions", "metadata"],
  publish: ["listing", "shorts", "metadata", "thumbnail"],
  wrapup: ["publish", "review"],
}).flatMap(([to, froms]) => froms.map((from) => `${from}->${to}`));

async function edgeIds(page: Page, kind: "order" | "data"): Promise<string[]> {
  const ids = await page.locator(`[data-testid^="rf__edge-${kind}:"]`).evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")!));
  return ids.map((id) => id.replace(/^rf__edge-(order|data):/, "")).sort();
}

async function nodeX(page: Page, id: string): Promise<{ x: number; y: number }> {
  const box = await page.locator(`[data-testid="rf__node-${id}"]`).boundingBox();
  if (!box) throw new Error(`node ${id} has no box`);
  return { x: box.x, y: box.y };
}

test.beforeEach(resetFake);

test("board renders 18 nodes and 22 order edges by default, 37 data edges with the toggle (AC2)", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await expect(page.locator(".react-flow__node")).toHaveCount(18);
  await expect(page.getByTestId("card-node")).toHaveCount(16);
  await expect(page.getByTestId("gate-node")).toHaveCount(2);
  await expect(page.getByTestId("gate-node").locator("svg")).toHaveCount(2); // gates are drawn as locks

  await expect(page.locator('[data-testid^="rf__edge-"]')).toHaveCount(22);
  expect(PLAN_ORDER_EDGES).toHaveLength(22);
  expect(await edgeIds(page, "order")).toEqual([...PLAN_ORDER_EDGES].sort());

  await page.getByTestId("toggle-data-edges").check();
  await expect(page.locator('[data-testid^="rf__edge-data:"]')).toHaveCount(37);
  await expect(page.locator('[data-testid^="rf__edge-order:"]')).toHaveCount(22);
  expect(PLAN_DATA_EDGES).toHaveLength(37);
  expect(await edgeIds(page, "data")).toEqual([...PLAN_DATA_EDGES].sort());

  await page.getByTestId("toggle-data-edges").uncheck();
  await expect(page.locator('[data-testid^="rf__edge-"]')).toHaveCount(22);
});

test("board follows the plan 4.2 layout left to right", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await expect(page.locator(".react-flow__node")).toHaveCount(18);
  const main = ["preflight", "cut", "transcript", "captions", "assemble", "review", "draft", "render", "upload", "listing", "approval", "publish", "wrapup"];
  const xs = await Promise.all(main.map(async (id) => (await nodeX(page, id)).x));
  for (let i = 1; i < xs.length; i++) expect(xs[i]!, `${main[i]} right of ${main[i - 1]}`).toBeGreaterThan(xs[i - 1]!);
  // the four transcript branches share one column, top to bottom; listing and shorts share one column
  const branch = await Promise.all(["captions", "motion", "thumbnail", "metadata"].map((id) => nodeX(page, id)));
  for (let i = 1; i < branch.length; i++) {
    expect(branch[i]!.x).toBeCloseTo(branch[0]!.x, 0);
    expect(branch[i]!.y).toBeGreaterThan(branch[i - 1]!.y);
  }
  expect((await nodeX(page, "shorts")).x).toBeCloseTo((await nodeX(page, "listing")).x, 0);
  expect((await nodeX(page, "audio")).y).toBeLessThan((await nodeX(page, "transcript")).y);
});

test("board has no card creation or edge editing controls (AC2)", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await expect(page.locator(".react-flow__node")).toHaveCount(18);
  await expect(page.locator(".react-flow__handle.connectable, .react-flow__handle.connectablestart, .react-flow__handle.connectableend")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /추가|만들기|새 카드|연결|삭제|add|create|connect|delete/i })).toHaveCount(0);

  // Delete / Backspace on an edge does nothing
  await page.locator('[data-testid="rf__edge-order:cut->audio"] path').first().click({ force: true });
  await page.keyboard.press("Delete");
  await page.keyboard.press("Backspace");
  await expect(page.locator('[data-testid^="rf__edge-"]')).toHaveCount(22);

  // nodes cannot be dragged: the node's flow position (its transform) stays the same
  const node = page.locator('[data-testid="rf__node-metadata"]');
  const before = await node.evaluate((el) => (el as HTMLElement).style.transform);
  const box = (await node.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 110, { steps: 8 });
  await page.mouse.up();
  expect(await node.evaluate((el) => (el as HTMLElement).style.transform)).toBe(before);

  // dragging from a card's source handle onto another card does not create an edge
  await page.reload();
  await expect(page.locator(".react-flow__node")).toHaveCount(18);
  const from = (await page.locator('[data-testid="rf__node-cut"] .react-flow__handle.source').boundingBox())!;
  const to = (await page.locator('[data-testid="rf__node-review"] .react-flow__handle.target').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(page.locator('[data-testid^="rf__edge-"]')).toHaveCount(22);
  await expect(page.locator('[data-testid="rf__edge-order:cut->review"], .react-flow__connection')).toHaveCount(0);
});

test("card and gate states follow SSE card.state and gate.state", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  const publish = page.locator('[data-testid="card-node"][data-card="publish"]');
  await expect(publish).toHaveAttribute("data-state", "blocked");
  await emit({ type: "card.state", video_id: VIDEO_ID, card: "publish", from: "blocked", to: "running", attempt: 1 });
  await expect(publish).toHaveAttribute("data-state", "running");
  await expect(publish.getByTestId("card-state")).toHaveText("실행 중");

  const approval = page.locator('[data-testid="gate-node"][data-gate="approval"]');
  await expect(approval).toHaveAttribute("data-state", "ready");
  await emit({ type: "gate.state", video_id: VIDEO_ID, gate: "approval", state: "approved" });
  await expect(approval).toHaveAttribute("data-state", "approved");

  // events for another video do not touch this board
  await emit({ type: "card.state", video_id: "vid_01JCZ0000000000000000000ZZ", card: "wrapup", from: "blocked", to: "running", attempt: 1 });
  await expect(page.locator('[data-testid="card-node"][data-card="wrapup"]')).toHaveAttribute("data-state", "blocked");
});

test("kanban cards and graph nodes open a closable detail panel; the sidebar collapses", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await expect(page.getByTestId("card-panel")).toHaveCount(0);

  await page.locator('[data-testid="kanban-card"][data-card="audio"]').click();
  const panel = page.getByTestId("card-panel");
  await expect(panel).toHaveAttribute("data-card", "audio");
  await expect(panel.getByRole("link", { name: "오디오 화면 열기" })).toHaveAttribute("href", `/audio/${VIDEO_ID}`);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);

  await page.locator('[data-testid="rf__node-metadata"]').click();
  await expect(panel).toHaveAttribute("data-card", "metadata");
  await panel.getByRole("button", { name: "패널 닫기" }).click();
  await expect(panel).toHaveCount(0);

  await page.getByRole("button", { name: "사이드바 닫기" }).click();
  await expect(page.locator("aside.sidebar")).toHaveCount(0);
  await page.getByRole("button", { name: "사이드바 열기" }).click();
  await expect(page.locator("aside.sidebar")).toBeVisible();
});

test("a card waiting for the owner with nothing to answer opens a choice popup (change 022)", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await emit({ type: "card.state", video_id: VIDEO_ID, card: "upload", from: "failed", to: "needs_owner", attempt: 3 });
  const card = page.locator('[data-testid="kanban-card"][data-card="upload"]');
  await expect(card).toContainText("결정 필요");

  await card.click();
  const popup = page.getByTestId("owner-choice");
  await expect(popup).toBeVisible();
  await expect(popup).toContainText("3번째 시도");
  await popup.getByTestId("owner-choice-details").click();
  await expect(popup).toHaveCount(0);
  await expect(page.getByTestId("card-panel")).toHaveAttribute("data-card", "upload");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("card-panel")).toHaveCount(0);

  await card.click();
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);

  await card.click();
  await popup.getByTestId("owner-choice-retry").click();
  await expect(popup).toHaveCount(0);
  await expect.poll(async () => (await writeRequests()).filter((r) => r.method === "POST" && /^\/cards\/[^/]+\/retry$/.test(r.path)).length).toBe(1);
  await expect(card).not.toContainText("결정 필요");
});

test("kanban has Backlog/Todo/In Progress/Done, the sidebar lists videos, editing tools open global settings", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await expect(page.getByTestId("kanban-col")).toHaveCount(4);
  await expect(page.getByTestId("kanban-col").locator(".kanban-col-head")).toHaveText([/Backlog/, /Todo/, /In Progress/, /Done/]);
  const videoLink = page.getByTestId("video-nav").locator(`a[href="/board/${VIDEO_ID}"]`);
  await expect(videoLink).toBeVisible();
  await page.locator("aside.sidebar").getByRole("link", { name: /오디오/ }).click();
  await expect(page).toHaveURL(/\/audio$/);
  await expect(page.getByTestId("tool-defaults")).toHaveAttribute("data-tool", "audio");
  await expect(page.getByTestId("tool-loudness")).toBeVisible();
});
