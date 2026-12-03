// AC25 screen part: every removed range shows its removed[].reason on the timeline; restore and re-request send
// owner_edits and the board shows cut re-running; the screen has no control that changes segment order.
import { expect, test } from "@playwright/test";
import type { EdlBase, OwnerEditList } from "@studio/contracts";
import { VIDEO_ID, fakeGet, guardLocalOnly, open, readRoleJson, resetFake, writeRequests } from "../../evidence/e2e/support.ts";

test.beforeEach(resetFake);

test("every removed range is on the timeline with its reason, in source order", async ({ page }) => {
  const outside = guardLocalOnly(page);
  const edl = await readRoleJson<EdlBase>("cards/cut/edl-base.json");
  await open(page, `/cut-timeline/${VIDEO_ID}`);

  await expect(page.getByTestId("removed-span")).toHaveCount(edl.removed.length);
  await expect(page.getByTestId("timeline-removed")).toHaveCount(edl.removed.length);
  await expect(page.getByTestId("timeline-segment")).toHaveCount(edl.segments.length);
  for (const r of edl.removed) {
    await expect(page.locator(`[data-testid="removed-span"][data-id="${r.id}"]`).getByTestId("removed-reason")).toHaveText(r.reason);
    await expect(page.locator(`[data-testid="timeline-removed"][data-id="${r.id}"]`)).toHaveAttribute("title", `${r.id} · ${r.reason}`);
  }
  const rows = await page.locator('[data-testid="cut-ranges"] tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute("data-id")));
  const bySource = [...edl.segments, ...edl.removed].sort((a, b) => a.src_in_ms - b.src_in_ms).map((x) => x.id);
  expect(rows).toEqual(bySource);
  expect(outside()).toEqual([]);
});

test("restore and re-request send owner_edits and the board shows cut re-running", async ({ page }) => {
  await open(page, `/cut-timeline/${VIDEO_ID}`);
  const rm3 = page.locator('[data-testid="removed-span"][data-id="rm_3"]');
  const seg4 = page.locator('[data-testid="kept-segment"][data-id="seg_4"]');

  await rm3.getByTestId("restore").click();
  await expect(rm3).toHaveAttribute("data-edit", "restore");
  await expect(rm3.getByTestId("restore")).toBeDisabled();
  await expect(page.getByTestId("rerun-note")).toContainText("cut, transcript");

  await seg4.getByTestId("rerequest-note").fill("cut the second take only");
  await seg4.getByTestId("rerequest").click();
  await expect(seg4).toHaveAttribute("data-edit", "rerequest");

  const rm5 = page.locator('[data-testid="removed-span"][data-id="rm_5"]');
  await rm5.getByTestId("rerequest").click();
  await expect(rm5).toHaveAttribute("data-edit", "rerequest");

  expect(await writeRequests()).toEqual([
    { method: "POST", path: `/videos/${VIDEO_ID}/owner-edits`, body: { kind: "restore", target_id: "rm_3" } },
    { method: "POST", path: `/videos/${VIDEO_ID}/owner-edits`, body: { kind: "rerequest", target_id: "seg_4", note: "cut the second take only" } },
    { method: "POST", path: `/videos/${VIDEO_ID}/owner-edits`, body: { kind: "rerequest", target_id: "rm_5" } },
  ]);
  const edits = (await fakeGet<OwnerEditList>(`/videos/${VIDEO_ID}/owner-edits`)).owner_edits;
  expect(edits.map((e) => [e.kind, e.target_id])).toEqual([["restore", "rm_3"], ["rerequest", "seg_4"], ["rerequest", "rm_5"]]);
  await expect(page.getByTestId("owner-edit")).toHaveCount(3);

  await expect(page.locator('[data-testid="strip-card"][data-card="cut"]')).toHaveAttribute("data-state", "ready");
  await page.getByTestId("board-link").click();
  await expect(page.locator('[data-testid="card-node"][data-card="cut"]')).toHaveAttribute("data-state", "ready");
  await expect(page.locator('[data-testid="card-node"][data-card="preflight"]')).toHaveAttribute("data-state", "done");
});

test("the cut timeline has no reorder control", async ({ page }) => {
  await open(page, `/cut-timeline/${VIDEO_ID}`);
  await expect(page.getByTestId("removed-span")).toHaveCount(9);
  const screen = page.getByTestId("cut-timeline");
  await expect(screen.getByRole("button", { name: /순서|위로|아래로|앞으로|뒤로|옮기|reorder|move|up|down/i })).toHaveCount(0);
  await expect(page.locator('[draggable="true"]')).toHaveCount(0);
  const labels = await screen.getByRole("button").allTextContents();
  expect(new Set(labels)).toEqual(new Set(["되살리기", "이 구간 다시 주문"]));

  // dragging a segment onto another does not change the order
  const before = await page.locator('[data-testid="cut-ranges"] tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute("data-id")));
  await page.locator('[data-testid="kept-segment"][data-id="seg_1"]').dragTo(page.locator('[data-testid="kept-segment"][data-id="seg_8"]'));
  expect(await page.locator('[data-testid="cut-ranges"] tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getAttribute("data-id")))).toEqual(before);
  expect((await writeRequests()).filter((r) => r.path.includes("/reorder"))).toEqual([]);
});
