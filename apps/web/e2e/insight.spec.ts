// AC11 / AC30 / AC13 (screen parts): reference channel registration shows the video list and first scores as soon as
// the API has them; discovery shows the cost preview before "발굴", then candidates with evidence (registered channels
// left out) and registers one in one click; my channel shows the card grid, CTR and retention charts and the diagnosis.
import { expect, test } from "@playwright/test";
import { isApi, open, resetFake, writeRequests } from "./helpers.ts";
import { myVideos, suggestions } from "./fixtures.ts";

test.beforeEach(resetFake);

test("registering a reference channel by URL shows its videos and first scores (AC11 screen part)", async ({ page }) => {
  await open(page, "/insight");
  const list = page.getByTestId("channel-list");
  await expect(list.getByTestId("channel")).toHaveCount(1);

  await page.getByTestId("channel-input").fill("https://www.youtube.com/@newref");
  const [req] = await Promise.all([page.waitForRequest(isApi("POST", "/insight/channels")), page.getByTestId("channel-register").click()]);
  expect(req.postDataJSON()).toEqual({ channel: "https://www.youtube.com/@newref" });

  const channel = list.getByTestId("channel").filter({ hasText: "newref" });
  await expect(channel).toBeVisible();
  // collection finishes in the fake ~300 ms later (insight.job done); the screen shows the result without a reload
  const started = Date.now();
  await expect(channel.getByTestId("outlier-row")).toHaveCount(3, { timeout: 5_000 });
  expect(Date.now() - started).toBeLessThan(5_000);
  await expect(channel.getByTestId("outlier-score").first()).toHaveText("6.0×");
  await expect(channel).toContainText("영상 3개");
});

test("discover shows the cost preview first, then candidates with evidence, and registers in one click (AC30)", async ({ page }) => {
  await open(page, "/insight");
  const discovery = page.getByTestId("discovery");
  await expect(discovery.getByTestId("discover-run")).toHaveCount(0);
  // The shared fake starts with candidates from an earlier discovery. A preview must not change them.
  await expect(discovery.getByTestId("suggestion")).toHaveCount(2);
  const beforePreview = await discovery.getByTestId("suggestion").allTextContents();

  await discovery.getByTestId("discover-query").fill("영상 편집 자동화");
  const [preview] = await Promise.all([page.waitForRequest(isApi("POST", "/insight/discover")), discovery.getByTestId("discover-preview").click()]);
  expect(preview.postDataJSON()).toEqual({ query: "영상 편집 자동화", dry_run: true });
  await expect(discovery.getByTestId("discover-estimated")).toHaveText("300");
  await expect(discovery.getByTestId("discover-remaining")).toHaveText("1000");
  await expect(discovery.getByTestId("discover-search-calls")).toHaveText("3");
  expect(await discovery.getByTestId("suggestion").allTextContents()).toEqual(beforePreview);

  const [run] = await Promise.all([page.waitForRequest(isApi("POST", "/insight/discover")), discovery.getByTestId("discover-run").click()]);
  expect(run.postDataJSON()).toEqual({ query: "영상 편집 자동화", dry_run: false });

  // the already registered channel (sug 3) is left out
  const fixture = suggestions();
  await expect(discovery.getByTestId("suggestion")).toHaveCount(2, { timeout: 5_000 });
  await expect(discovery.getByTestId("suggestion").filter({ hasText: fixture[2]!.title })).toHaveCount(0);
  const featured = discovery.locator(`[data-suggestion-id="${fixture[0]!.id}"]`);
  const searched = discovery.locator(`[data-suggestion-id="${fixture[1]!.id}"]`);
  await expect(featured.getByTestId("suggestion-evidence")).toHaveText("근거: 편집 연구소의 추천 채널 묶음");
  await expect(searched.getByTestId("suggestion-evidence")).toHaveText('근거: 검색어 "영상 편집 자동화"');

  const [reg] = await Promise.all([
    page.waitForRequest(isApi("POST", `/insight/channel-suggestions/${fixture[0]!.id}/register`)),
    featured.getByTestId("suggestion-register").click(),
  ]);
  expect(reg.postDataJSON()).toBeNull();
  await expect(featured).toHaveCount(0);
  const registered = page.getByTestId("channel-list").getByTestId("channel").filter({ hasText: fixture[0]!.title });
  await expect(registered).toContainText("발굴로 등록");
  await registered.getByTestId("channel-toggle").click();
  await expect(registered.getByTestId("outlier-row")).toHaveCount(3, { timeout: 5_000 });

  // search.list (dry_run=false) ran only after a preview of the same request
  const discovers = (await writeRequests()).filter((r) => r.path === "/insight/discover").map((r) => (r.body as { dry_run: boolean }).dry_run);
  expect(discovers).toEqual([true, false]);
});

test("my channel shows the card grid, CTR and retention charts and the diagnosis (AC13 screen part)", async ({ page }) => {
  const fixture = myVideos();
  await open(page, "/insight");
  const grid = page.getByTestId("my-video-grid");
  await expect(grid.getByTestId("my-video")).toHaveCount(3);

  // charts: one bar per video with a value
  await expect(page.getByTestId("ctr-chart").getByTestId("bar")).toHaveCount(fixture.filter((v) => v.ctr !== null).length);
  await expect(page.getByTestId("retention-chart").getByTestId("bar")).toHaveCount(fixture.filter((v) => v.retention_30s !== null).length);
  await expect(page.getByTestId("ctr-chart").getByTestId("baseline")).toHaveCount(1);

  // 12,000 impressions: stages in order CTR -> 30 s drop-off -> topic, with the CTR finding
  const first = grid.locator(`[data-youtube-id="${fixture[0]!.youtube_video_id}"]`).getByTestId("diagnosis");
  await expect(first).toHaveAttribute("data-diagnosis", "stages");
  await expect(first.locator("li > strong")).toHaveText(["클릭률", "30초 이탈", "주제"]);
  await expect(first.getByTestId("stage-ctr").getByTestId("finding")).toContainText("thumbnail.style");

  // 640 impressions: "데이터 부족"
  const second = grid.locator(`[data-youtube-id="${fixture[1]!.youtube_video_id}"]`).getByTestId("diagnosis");
  await expect(second).toHaveAttribute("data-diagnosis", "insufficient");
  await expect(second).toContainText("데이터 부족");

  // no impressions and no CTR from the API: the CTR stage becomes a manual input field
  const third = grid.locator(`[data-youtube-id="${fixture[2]!.youtube_video_id}"]`).getByTestId("diagnosis");
  await expect(third.getByTestId("stage-ctr").getByTestId("manual-ctr")).toContainText("수동 입력");
  await third.getByTestId("manual-ctr-input").fill("3.1");
  await expect(third.getByTestId("manual-ctr-result")).toContainText("기준 5.0% 미만");
  const [save] = await Promise.all([page.waitForRequest(isApi("PUT", `/insight/my-videos/${fixture[2]!.youtube_video_id}/manual-ctr`)), third.getByTestId("manual-ctr-save").click()]);
  expect(save.postDataJSON()).toEqual({ ctr: 0.031 });
  await expect(third.getByRole("status")).toHaveText("저장됨");
  await expect(third.getByTestId("stage-retention_30s").getByTestId("finding")).toContainText("cut.cold_open");
});

test("diagnosis chart and manual-entry baselines come from settings; manual CTR persists", async ({ page, request }) => {
  const changed = await request.put("/api/settings", { data: { diagnosis_baselines: { ctr: 0.02, retention_30s: 0.7 } } });
  expect(changed.ok()).toBe(true);
  await open(page, "/insight");
  await expect(page.getByTestId("ctr-chart").getByTestId("baseline")).toHaveAttribute("data-value", "0.02");
  await expect(page.getByTestId("retention-chart").getByTestId("baseline")).toHaveAttribute("data-value", "0.7");
  const input = page.getByTestId("manual-ctr");
  await input.getByTestId("manual-ctr-input").fill("3.1");
  await expect(input.getByTestId("manual-ctr-result")).toContainText("기준 2.0% 이상");
  await input.getByTestId("manual-ctr-save").click();
  await expect(input.getByRole("status")).toHaveText("저장됨");
  await page.reload();
  const video = page.locator(`[data-testid="my-video"][data-youtube-id="${myVideos()[2]!.youtube_video_id}"]`);
  await expect(video).toContainText("3.1%");
  await expect(video.getByTestId("manual-ctr")).toHaveCount(0);
});
