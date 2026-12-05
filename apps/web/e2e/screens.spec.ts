// Order, draft gate, confirmations, settings, and the shell (no login screen, no auth header).
import { test as editorTest } from "../editor-e2e/fixtures.ts";
import { expect, test } from "@playwright/test";
import { emit, isApi, open, resetFake } from "./helpers.ts";
import { confirmations, VIDEO_ID } from "./fixtures.ts";

test.beforeEach(resetFake);

test("order: loudness target defaults to -14 LUFS, denoise and BGM go into POST /videos", async ({ page }) => {
  await open(page, "/order");
  await expect(page.getByTestId("loudness")).toHaveValue("-14");
  await expect(page.getByTestId("denoise")).toHaveValue("medium");
  await expect(page.getByTestId("bgm-on")).not.toBeChecked();
  await expect(page.getByTestId("order-form")).toContainText("true peak -1 dBTP 이하");

  await page.getByTestId("source-path").fill("~/Movies/demo.mov");
  await page.getByTestId("denoise").selectOption("high");
  await page.getByTestId("bgm-on").check();
  await page.getByTestId("bgm-track").fill("~/Music/calm.mp3");
  await page.getByTestId("bgm-gain").fill("-18");
  const [req] = await Promise.all([page.waitForRequest(isApi("POST", "/videos")), page.getByTestId("order-submit").click()]);
  expect(req.postDataJSON()).toEqual({
    source_path: "~/Movies/demo.mov",
    settings: { loudness_target_lufs: -14, denoise_strength: "high", bgm: { track: "~/Music/calm.mp3", gain_db: -18 } },
  });
  await expect(page).toHaveURL(/\/board\/vid_[0-9A-Z]{26}$/);
  await expect(page.locator(".react-flow__node")).toHaveCount(18);
});

test("order without BGM sends bgm null", async ({ page }) => {
  await open(page, "/order");
  await page.getByTestId("source-path").fill("~/Movies/demo.mov");
  await page.getByTestId("loudness").fill("-16");
  const [req] = await Promise.all([page.waitForRequest(isApi("POST", "/videos")), page.getByTestId("order-submit").click()]);
  expect(req.postDataJSON()).toEqual({ source_path: "~/Movies/demo.mov", settings: { loudness_target_lufs: -16, denoise_strength: "medium", bgm: null } });
});

test("draft gate: timer from draft.timer, hold / release / extend / confirm via POST draft-gate", async ({ page }) => {
  await open(page, `/draft/${VIDEO_ID}`);
  await expect(page.getByTestId("draft-state")).toHaveText("시간 재는 중");
  await expect(page.getByTestId("draft-remaining")).toHaveText(/^1:(30:00|29:5\d)$/);

  await emit({ type: "draft.timer", video_id: VIDEO_ID, started_at: "2026-11-14T01:00:00Z", remaining_ms: 600_000, paused: true });
  await expect(page.getByTestId("draft-remaining")).toHaveText("0:10:00");
  await expect(page.getByTestId("draft-paused")).toBeVisible();
  await emit({ type: "draft.timer", video_id: VIDEO_ID, started_at: "2026-11-14T01:00:00Z", remaining_ms: 600_000, paused: false });
  await expect(page.getByTestId("draft-paused")).toHaveCount(0);
  await expect(page.getByTestId("draft-remaining")).toHaveText(/^0:09:5\d$/, { timeout: 5_000 });

  const post = isApi("POST", `/videos/${VIDEO_ID}/draft-gate`);
  const [hold] = await Promise.all([page.waitForRequest(post), page.getByTestId("draft-hold").click()]);
  expect(hold.postDataJSON()).toEqual({ action: "hold" });
  await expect(page.getByTestId("draft-state")).toHaveText("보류");
  const [release] = await Promise.all([page.waitForRequest(post), page.getByTestId("draft-release").click()]);
  expect(release.postDataJSON()).toEqual({ action: "release" });
  await page.getByTestId("draft-extend-minutes").fill("15");
  const [extend] = await Promise.all([page.waitForRequest(post), page.getByTestId("draft-extend").click()]);
  expect(extend.postDataJSON()).toEqual({ action: "extend", extend_ms: 900_000 });
  const [confirm] = await Promise.all([page.waitForRequest(post), page.getByTestId("draft-confirm").click()]);
  expect(confirm.postDataJSON()).toEqual({ action: "confirm" });
  await expect(page.getByTestId("draft-state")).toHaveText("확정됨");
  await expect(page.getByTestId("draft-confirm")).toBeDisabled();
});

test("confirm: delete_reupload and auto_dub_change arrive by SSE and are answered via /confirmations/:id", async ({ page }) => {
  const [reupload, dub] = confirmations();
  await open(page, "/confirm");
  await emit({ type: "confirmation.created", video_id: VIDEO_ID, confirmation_id: reupload!.id, kind: "delete_reupload" });
  await emit({ type: "confirmation.created", video_id: VIDEO_ID, confirmation_id: dub!.id, kind: "auto_dub_change" });

  const first = page.locator(`[data-confirmation-id="${reupload!.id}"]`);
  const second = page.locator(`[data-confirmation-id="${dub!.id}"]`);
  await expect(first).toContainText("삭제 후 다시 올리기");
  await expect(first).toContainText(reupload!.detail.summary);
  await expect(second).toContainText("자동 더빙 변경");

  const [decline] = await Promise.all([page.waitForRequest(isApi("POST", `/confirmations/${reupload!.id}`)), first.getByTestId("confirm-decline").click()]);
  expect(decline.postDataJSON()).toEqual({ result: "declined" });
  await expect(first.getByTestId("confirmation-status")).toHaveText("거절함");
  await expect(first.getByTestId("confirm-accept")).toHaveCount(0);

  const [accept] = await Promise.all([page.waitForRequest(isApi("POST", `/confirmations/${dub!.id}`)), second.getByTestId("confirm-accept").click()]);
  expect(accept.postDataJSON()).toEqual({ result: "accepted" });
  await expect(second.getByTestId("confirmation-status")).toHaveText("수락함");
});

test("settings: transcribe_language seeded ko is confirmed by the owner; saving sends only changed keys", async ({ page }) => {
  await open(page, "/settings");
  await expect(page.getByTestId("transcribe-language")).toHaveValue("ko");
  const put = isApi("PUT", "/settings");
  const [confirm] = await Promise.all([page.waitForRequest(put), page.getByTestId("confirm-transcribe-language").click()]);
  expect(confirm.postDataJSON()).toEqual({ transcribe_language: "ko" });
  await expect(page.getByTestId("settings-message")).toContainText("ko");

  await page.getByTestId("transcribe-language").fill("en");
  await page.getByTestId("concurrency").fill("4");
  await page.getByTestId("budget-order-alarm").fill("25");
  const [save] = await Promise.all([page.waitForRequest(put), page.getByTestId("settings-save").click()]);
  expect(save.postDataJSON()).toEqual({ transcribe_language: "en", concurrency_per_video: 4, budget: { order_alarm_calls: 25, order_cap_calls: 60, video_alarm_calls: 100 } });
  await page.reload();
  await expect(page.getByTestId("transcribe-language")).toHaveValue("en");
});

test("confirmations are seeded by REST and survive a page reload without an SSE creation", async ({ page }) => {
  const fixture = confirmations();
  await open(page, "/confirm");
  await expect(page.getByTestId("confirmation")).toHaveCount(fixture.length);
  for (const confirmation of fixture) await expect(page.locator(`[data-confirmation-id="${confirmation.id}"]`)).toContainText(confirmation.detail.summary);
  await page.reload();
  await expect(page.getByTestId("confirmation")).toHaveCount(fixture.length);
});

test("no login screen and no auth header anywhere", async ({ page }) => {
  const authHeaders: string[] = [];
  page.on("request", (req) => {
    const auth = req.headers()["authorization"];
    if (auth) authHeaders.push(auth);
  });
  for (const path of ["/", "/board", `/board/${VIDEO_ID}`, "/order", `/draft/${VIDEO_ID}`, `/approval/${VIDEO_ID}`, "/confirm", "/blockers", "/settings", "/insight"]) {
    if (path === "/") {
      // This operations-only fake intentionally has no editor API. It must show an offline state, never a login form.
      await page.goto(path);
      await expect(page.getByRole("heading", { name: "편집 서버 연결 안 됨" })).toBeVisible();
    } else await open(page, path);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.getByText(/로그인|login|sign in/i)).toHaveCount(0);
  }
  await page.goto("/login");
  await expect(page.getByText("없는 화면입니다.")).toBeVisible();
  expect(authHeaders).toEqual([]);
});

// The operations fake covers the disconnected root above. This test opens both aliases against a fresh real editor API.
editorTest("both connected editor aliases open without login or authorization headers", async ({ page, studio }) => {
  const authenticated: string[] = [];
  page.on("request", request => { if (request.headers()["authorization"]) authenticated.push(new URL(request.url()).pathname); });
  for (const route of ["/", "/editor"]) {
    await page.goto(new URL(route, studio.webUrl).href);
    await expect(page.getByTestId("cutroom")).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /로그인|login|sign in/i })).toHaveCount(0);
  }
  expect(authenticated).toEqual([]);
});
