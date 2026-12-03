// AC23 screen part: recommended segments with >= 2 candidates each; pick, exclude (value null) and a per-segment
// re-request that leaves the other segments' candidates and selections unchanged in the fake state.
import { expect, test } from "@playwright/test";
import type { CandidateList, EdlOverlays } from "@studio/contracts";
import { VIDEO_ID, bySlot, cardId, fakeGet, guardLocalOnly, open, readRoleJson, resetFake, selections, writeRequests } from "../../evidence/e2e/support.ts";

const seg = (page: import("@playwright/test").Page, n: number) => page.locator(`[data-testid="motion-segment"][data-seg="${n}"]`);
const motionCandidates = async () => (await fakeGet<CandidateList>(`/videos/${VIDEO_ID}/candidates?card=motion`)).candidates;

test.beforeEach(resetFake);

test("shows every recommended segment with its time, reason and >= 2 candidates", async ({ page }) => {
  const outside = guardLocalOnly(page);
  const overlays = await readRoleJson<EdlOverlays>("cards/motion/edl-overlays.json");
  await open(page, `/motion-picker/${VIDEO_ID}`);

  await expect(page.getByTestId("motion-segment")).toHaveCount(overlays.segments.length);
  for (const o of overlays.segments) {
    await expect(seg(page, o.seg)).toContainText(o.reason);
    const count = await seg(page, o.seg).getByTestId("motion-candidate").count();
    expect(count, `segment ${o.seg}`).toBeGreaterThanOrEqual(2);
    for (const img of await seg(page, o.seg).locator("img").all()) await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  }
  // the world's selections: seg 1 and 2 picked, seg 3 excluded
  await expect(seg(page, 1)).toHaveAttribute("data-picked", "mc_1_g0a");
  await expect(seg(page, 2)).toHaveAttribute("data-picked", "mc_2_g0b");
  await expect(seg(page, 3)).toHaveAttribute("data-choice", "excluded");
  expect(outside()).toEqual([]);
});

test("pick and exclude write one selection each; exclude sends value null", async ({ page }) => {
  await open(page, `/motion-picker/${VIDEO_ID}`);
  await expect(page.getByTestId("motion-segment")).toHaveCount(3);

  await seg(page, 3).locator('[data-candidate-id="mc_3_g0b"]').getByTestId("pick-candidate").click();
  await expect(seg(page, 3)).toHaveAttribute("data-picked", "mc_3_g0b");
  await expect(page.getByTestId("rerun-note")).toContainText("assemble");

  await seg(page, 1).getByTestId("exclude-segment").click();
  await expect(seg(page, 1)).toHaveAttribute("data-choice", "excluded");

  expect(await writeRequests()).toEqual([
    { method: "PUT", path: `/videos/${VIDEO_ID}/selections`, body: { selections: [{ slot: "motion.seg.3", value: "mc_3_g0b" }] } },
    { method: "PUT", path: `/videos/${VIDEO_ID}/selections`, body: { selections: [{ slot: "motion.seg.1", value: null }] } },
  ]);
  const now = await selections();
  expect(now.find((s) => s.slot === "motion.seg.1")).toEqual({ slot: "motion.seg.1", value: null });
  expect(now.find((s) => s.slot === "motion.seg.2")).toEqual({ slot: "motion.seg.2", value: "mc_2_g0b" });
  expect(now.find((s) => s.slot === "motion.seg.3")).toEqual({ slot: "motion.seg.3", value: "mc_3_g0b" });

  await expect(page.locator('[data-testid="strip-card"][data-card="assemble"]')).toHaveAttribute("data-state", "ready");
  await expect(page.locator('[data-testid="strip-card"][data-card="motion"]')).toHaveAttribute("data-state", "done");
});

test("re-requesting one segment sends segments [n] to the motion card and leaves other segments unchanged", async ({ page }) => {
  await open(page, `/motion-picker/${VIDEO_ID}`);
  await expect(page.getByTestId("motion-segment")).toHaveCount(3);
  const motionId = await cardId("motion");
  const beforeSelections = bySlot(await selections());
  const beforeCandidates = await motionCandidates();

  await seg(page, 2).getByTestId("rerequest-note").fill("less text, more arrows");
  await seg(page, 2).getByTestId("rerequest-segment").click();
  await expect(page.getByTestId("rerequest-notice")).toContainText("구간 2만 다시 주문했습니다");

  expect(await writeRequests()).toEqual([{ method: "POST", path: `/cards/${motionId}/reorder`, body: { segments: [2], note: "less text, more arrows" } }]);
  expect(bySlot(await selections())).toEqual(beforeSelections);
  expect(await motionCandidates()).toEqual(beforeCandidates);
  await expect(seg(page, 1)).toHaveAttribute("data-picked", "mc_1_g0a");
  await expect(seg(page, 3)).toHaveAttribute("data-choice", "excluded");
  // the fake moves the re-ordered motion card back to ready
  await expect(page.locator('[data-testid="strip-card"][data-card="motion"]')).toHaveAttribute("data-state", "ready");
});
