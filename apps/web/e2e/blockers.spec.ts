// AC27 (screen part): a replayed blocker.created fires a browser notification and shows a one-click
// "진행 / 진행 안 함" pair with an optional note on the board card and on the approval screen; clicking posts the
// right body to POST /blockers/:id/decision; machine_check blockers show no buttons and lock approval.
import { expect, test } from "@playwright/test";
import { emit, isApi, notifications, open, recordNotifications, resetFake, writeRequests } from "./helpers.ts";
import { MACHINE_BLOCKER, POLICY_BLOCKER, VIDEO_ID } from "./fixtures.ts";

const created = (b: typeof POLICY_BLOCKER, card: "listing" | "render") =>
  ({ type: "blocker.created", video_id: VIDEO_ID, blocker_id: b.id, card, scope: b.scope, target: b.target, detail: b.detail }) as const;

test.beforeEach(async ({ page }) => {
  await resetFake();
  await recordNotifications(page);
});

test("blocker.created on the board: notification, decision buttons with note, right request body (AC27)", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await emit(created(POLICY_BLOCKER, "listing"));

  await expect.poll(() => notifications(page)).toEqual([
    { title: "결정이 필요합니다 (정책): listing", body: POLICY_BLOCKER.detail, tag: POLICY_BLOCKER.id },
  ]);
  await expect(page.getByTestId("toast")).toContainText(POLICY_BLOCKER.detail);

  const card = page.locator('[data-testid="card-node"][data-card="listing"]');
  const blocker = card.locator(`[data-testid="blocker"][data-blocker-id="${POLICY_BLOCKER.id}"]`);
  await expect(blocker).toBeVisible();
  await expect(blocker.getByTestId("decide-yes")).toHaveText("진행");
  await expect(blocker.getByTestId("decide-no")).toHaveText("진행 안 함");
  await blocker.getByTestId("decision-note").fill("음원 라이선스 있음");

  const [req] = await Promise.all([page.waitForRequest(isApi("POST", `/blockers/${POLICY_BLOCKER.id}/decision`)), blocker.getByTestId("decide-yes").click()]);
  expect(req.postDataJSON()).toEqual({ decision: "yes", note: "음원 라이선스 있음" });
  expect(req.headers()["authorization"]).toBeUndefined();
  // a "yes" closes the blocker: it leaves the card
  await expect(blocker).toHaveCount(0);
});

test("machine_check blocker: notification, no decision buttons on the board", async ({ page }) => {
  await open(page, `/board/${VIDEO_ID}`);
  await emit(created(MACHINE_BLOCKER, "render"));
  await expect.poll(async () => (await notifications(page)).map((n) => n.title)).toEqual(["기계 검사 실패: render"]);
  const blocker = page.locator(`[data-testid="card-node"][data-card="render"] [data-blocker-id="${MACHINE_BLOCKER.id}"]`);
  await expect(blocker).toBeVisible();
  await expect(blocker.getByTestId("machine-check-note")).toBeVisible();
  await expect(blocker.locator("button")).toHaveCount(0);
  await expect(blocker.getByTestId("decision-note")).toHaveCount(0);
});

test("approval screen: decisions per blocker, approve locked while pending / no / machine_check is open (AC27)", async ({ page }) => {
  await open(page, `/approval/${VIDEO_ID}`);
  const approve = page.getByTestId("approve");
  await expect(approve).toBeEnabled();

  await emit(created(POLICY_BLOCKER, "listing"));
  await expect.poll(async () => (await notifications(page)).length).toBe(1);
  const blocker = page.locator(`[data-testid="bundle-blocker"][data-blocker-id="${POLICY_BLOCKER.id}"]`);
  await expect(blocker.getByTestId("decide-yes")).toBeVisible();
  await expect(blocker.getByTestId("decide-no")).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(page.getByTestId("lock-reasons")).toContainText("결정을 기다리는 문제");

  // "진행 안 함" without a note: body carries no note key; approval stays locked
  const [no] = await Promise.all([page.waitForRequest(isApi("POST", `/blockers/${POLICY_BLOCKER.id}/decision`)), blocker.getByTestId("decide-no").click()]);
  expect(no.postDataJSON()).toEqual({ decision: "no" });
  await expect(blocker.getByTestId("blocker-status")).toHaveText("진행 안 함");
  await expect(approve).toBeDisabled();
  await expect(page.getByTestId("lock-reasons")).toContainText("'진행 안 함'");

  // the owner changes the decision to "진행" with a note: approval unlocks, both rows stay in the log
  await blocker.getByTestId("decision-note").fill("확인함");
  const [yes] = await Promise.all([page.waitForRequest(isApi("POST", `/blockers/${POLICY_BLOCKER.id}/decision`)), blocker.getByTestId("decide-yes").click()]);
  expect(yes.postDataJSON()).toEqual({ decision: "yes", note: "확인함" });
  await expect(blocker.getByTestId("decision-row")).toHaveCount(2);
  await expect(blocker.getByTestId("decision-log")).toContainText("확인함");
  await expect(approve).toBeEnabled();

  // a machine_check blocker: no buttons, approval locked again
  await emit(created(MACHINE_BLOCKER, "render"));
  const machine = page.locator(`[data-testid="bundle-blocker"][data-blocker-id="${MACHINE_BLOCKER.id}"]`);
  await expect(machine.getByTestId("machine-check-note")).toBeVisible();
  await expect(machine.locator("button")).toHaveCount(0);
  await expect(approve).toBeDisabled();
  await expect(page.getByTestId("lock-reasons")).toContainText("기계 검사 실패");

  const decisions = (await writeRequests()).filter((r) => r.path.startsWith("/blockers/"));
  expect(decisions.map((r) => r.body)).toEqual([{ decision: "no" }, { decision: "yes", note: "확인함" }]);
});

test("blockers screen lists open blockers of the video with the same controls", async ({ page }) => {
  await open(page, `/blockers/${VIDEO_ID}`);
  await expect(page.getByText("열린 문제가 없습니다.")).toBeVisible();
  await emit(created(POLICY_BLOCKER, "listing"));
  await emit(created(MACHINE_BLOCKER, "render"));
  await expect(page.getByTestId("blocker")).toHaveCount(2);
  await expect(page.locator(`[data-blocker-id="${POLICY_BLOCKER.id}"] button`)).toHaveCount(2);
  await expect(page.locator(`[data-blocker-id="${MACHINE_BLOCKER.id}"] button`)).toHaveCount(0);
});
