// AC15 screen part: each next-video candidate carries evidence links that name the video and the number, and a link
// opens that video with that metric. Diagnosis findings link to the owner's video and the metric that triggered them.
import { expect, test } from "@playwright/test";
import type { InsightChannelList, MyVideoList, RefVideo, RefVideoList, TopicSuggestionList } from "@studio/contracts";
import { fakeGet, guardLocalOnly, open, resetFake } from "./support.ts";

async function refVideoIndex(): Promise<Map<string, RefVideo>> {
  const { channels } = await fakeGet<InsightChannelList>("/insight/channels");
  const lists = await Promise.all(channels.map((c) => fakeGet<RefVideoList>(`/insight/channels/${c.id}/outliers`)));
  return new Map(lists.flatMap((l) => l.videos).map((v) => [v.id, v]));
}

test.beforeEach(resetFake);

test("each next-video candidate shows evidence links that open the named video and metric", async ({ page }) => {
  const outside = guardLocalOnly(page);
  const { suggestions } = await fakeGet<TopicSuggestionList>("/insight/topic-suggestions");
  const refs = await refVideoIndex();
  expect(suggestions.length).toBeGreaterThan(0);
  await open(page, "/evidence");
  await expect(page.getByTestId("next-video-candidate")).toHaveCount(suggestions.length);

  for (const s of suggestions) {
    const links = page.locator(`[data-testid="next-video-candidate"][data-id="${s.id}"]`).getByTestId("evidence-link");
    await expect(links).toHaveCount(s.evidence_video_ids.length);
    for (const [i, id] of s.evidence_video_ids.entries()) {
      const ref = refs.get(id)!;
      const link = links.nth(i);
      await expect(link).toHaveAttribute("data-target", id);
      await expect(link.getByTestId("evidence-link-video")).toContainText(ref.title);
      await expect(link.getByTestId("evidence-link-metric")).toContainText(`${ref.score}배`);

      await link.click();
      await expect(page).toHaveURL(`/evidence/ref/${id}?metric=score`);
      await expect(page.getByTestId("evidence-video-title")).toHaveText(ref.title);
      const metric = page.locator('[data-testid="evidence-metric"][data-highlighted="true"]');
      await expect(metric).toHaveCount(1);
      await expect(metric).toHaveAttribute("data-metric", "score");
      await expect(metric.getByTestId("evidence-metric-value")).toHaveText(`${ref.score}배`);
      await page.goBack();
      await expect(page.getByTestId("next-video-candidate")).toHaveCount(suggestions.length);
    }
  }
  expect(outside()).toEqual([]);
});

test("style candidates and patterns carry evidence links too", async ({ page }) => {
  await open(page, "/evidence");
  await expect(page.getByTestId("style-candidate")).toHaveCount(3);
  for (const block of await page.getByTestId("style-candidate").all()) expect(await block.getByTestId("evidence-link").count()).toBeGreaterThan(0);
  for (const block of await page.getByTestId("pattern").all()) expect(await block.getByTestId("evidence-link").count()).toBeGreaterThan(0);
  await expect(page.getByTestId("evidence-missing")).toHaveCount(0);
});

test("a diagnosis finding links to the owner's video with the metric that triggered it", async ({ page }) => {
  const { videos } = await fakeGet<MyVideoList>("/insight/my-videos");
  const v = videos.find((x) => x.findings.some((f) => f.stage === "ctr"))!;
  const f = v.findings.find((x) => x.stage === "ctr")!;
  await open(page, "/evidence");
  const link = page.locator(`[data-testid="diagnosis-finding"][data-id="${f.id}"]`).getByTestId("evidence-link");
  await expect(link.getByTestId("evidence-link-video")).toHaveText(v.title);
  await expect(link.getByTestId("evidence-link-metric")).toHaveText("클릭률 6.1% (기준 8%)");
  await link.click();
  await expect(page).toHaveURL(`/evidence/my/${v.youtube_video_id}?metric=${f.evidence.metric}`);
  await expect(page.getByTestId("evidence-video-title")).toHaveText(v.title);
  const metric = page.locator('[data-testid="evidence-metric"][data-highlighted="true"]');
  await expect(metric).toHaveAttribute("data-metric", f.evidence.metric);
  await expect(metric.getByTestId("evidence-metric-value")).toHaveText("6.1%");
});
