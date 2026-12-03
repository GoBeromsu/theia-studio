// AC22 screen part: >= 3 caption-style previews over the owner's video; one click sends exactly one selections
// write and the board shows assemble re-running while captions does not run again.
import { expect, test } from "@playwright/test";
import { rerunSet } from "@studio/contracts";
import { VIDEO_ID, bySlot, guardLocalOnly, open, resetFake, selections, writeRequests } from "../../evidence/e2e/support.ts";
import candidates from "../../../../../contracts/fixtures/roles/cards/captions/captions-candidates.json" with { type: "json" };

// Preview paths come from the regenerated fixture, so a new frame name does not break the test.
const previewPath = new Map(candidates.slots.flatMap((s) => s.candidates.map((c) => [c.candidate_id, c.preview.path] as const)));

test.beforeEach(resetFake);

test("shows >= 3 caption-style previews rendered over the owner's video", async ({ page }) => {
  const outside = guardLocalOnly(page);
  const served = new Map<string, string>();
  page.on("response", async (response) => {
    const match = /\/files\/(cards\/captions\/previews\/[^?]+)$/.exec(response.url());
    if (match && response.ok()) served.set(match[1]!, `${response.headers()["content-type"]} ${(await response.body()).toString("base64").length}`);
  });
  await open(page, `/captions-picker/${VIDEO_ID}`);

  // The real captions card renders each style over a frame of the owner's proxy (cards/captions/previews/<id>/frame).
  const previews = page.getByTestId("caption-preview");
  await expect(previews).toHaveCount(3);
  const ids = ["cs_clean", "cs_bold", "cs_middle"];
  for (const id of ids) {
    const img = page.locator(`[data-testid="caption-preview"][data-candidate-id="${id}"]`).getByTestId("rendered-preview");
    await expect(img).toHaveAttribute("src", `/api/videos/${VIDEO_ID}/files/${previewPath.get(id)}`);
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  }
  await expect(page.locator('[data-candidate-id="cs_clean"]')).toHaveAttribute("data-selected", "true");
  await expect.poll(() => [...served.keys()].sort()).toEqual(ids.map((id) => previewPath.get(id)!).sort());
  // each style is drawn differently: three distinct images
  expect([...served.values()].every((v) => v.startsWith("image/"))).toBe(true);
  const bytes = await Promise.all(ids.map((id) => page.request.get(`/api/videos/${VIDEO_ID}/files/${previewPath.get(id)}`).then((r) => r.body())));
  expect(new Set(bytes.map((b) => b.toString("base64"))).size).toBe(3);
  expect(outside()).toEqual([]);
});

test("one click picks a style with one selections write; the board shows assemble re-running, not captions", async ({ page }) => {
  await open(page, `/captions-picker/${VIDEO_ID}`);
  await expect(page.getByTestId("caption-preview")).toHaveCount(3);
  const before = await selections();

  const put = page.waitForResponse((r) => r.request().method() === "PUT" && new URL(r.url()).pathname === `/api/videos/${VIDEO_ID}/selections`);
  await page.locator('[data-candidate-id="cs_bold"]').getByTestId("pick-style").click();
  expect((await put).status()).toBe(200);
  await expect(page.locator('[data-candidate-id="cs_bold"]')).toHaveAttribute("data-selected", "true");
  await expect(page.locator('[data-candidate-id="cs_clean"]')).toHaveAttribute("data-selected", "false");

  expect(await writeRequests()).toEqual([{ method: "PUT", path: `/videos/${VIDEO_ID}/selections`, body: { selections: [{ slot: "captions.style", value: "cs_bold" }] } }]);
  const after = await selections();
  expect(after.find((s) => s.slot === "captions.style")?.value).toBe("cs_bold");
  expect(bySlot(after.filter((s) => s.slot !== "captions.style"))).toEqual(bySlot(before.filter((s) => s.slot !== "captions.style")));

  const rerun = rerunSet({ kind: "selection", slot: "captions.style" }).cards;
  expect(rerun[0]).toBe("assemble");
  expect(rerun).not.toContain("captions");
  await expect(page.getByTestId("rerun-note")).toContainText(rerun.join(", "));

  const strip = (card: string) => page.locator(`[data-testid="strip-card"][data-card="${card}"]`);
  await expect(strip("assemble")).toHaveAttribute("data-state", "ready");
  await expect(strip("captions")).toHaveAttribute("data-state", "done");

  await page.getByTestId("board-link").click();
  await expect(page).toHaveURL(`/board/${VIDEO_ID}`);
  const node = (card: string) => page.locator(`[data-testid="card-node"][data-card="${card}"]`);
  await expect(node("assemble")).toHaveAttribute("data-state", "ready");
  await expect(node("captions")).toHaveAttribute("data-state", "done");
  expect(await writeRequests()).toHaveLength(1);
});

test("the caption-density suggestion carries evidence links to the reference video", async ({ page }) => {
  await open(page, `/captions-picker/${VIDEO_ID}`);
  const link = page.getByTestId("caption-density").getByTestId("evidence-link");
  await expect(link).toHaveCount(1);
  await expect(link).toContainText("How I pick thumbnails (Beta Tutorials)");
  await link.click();
  await expect(page.getByTestId("evidence-video-title")).toHaveText("How I pick thumbnails");
});
