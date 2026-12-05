import { expect, test } from "@playwright/test";
import type { Settings } from "@studio/contracts";
import { fakeGet, guardLocalOnly, open, resetFake } from "../../evidence/e2e/support.ts";

test("existing CLI adapter IDs are read-only; changing unrelated settings never migrates them implicitly", async ({ page }) => {
  await resetFake();
  const outside = guardLocalOnly(page);
  let stored = { ...(await fakeGet<Settings>("/settings")), work_adapter: "claude-cli", verify_adapter: "codex-cli" };
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "PUT") {
      const patch = route.request().postDataJSON();
      writes.push(patch);
      stored = { ...stored, ...patch };
    }
    await route.fulfill({ json: stored });
  });
  await open(page, "/settings");
  const work = page.getByTestId("work-adapter"), verify = page.getByTestId("verify-adapter");
  await expect(work).toHaveValue("claude-cli");
  await expect(verify).toHaveValue("codex-cli");
  await expect(work.locator("option:checked")).toBeDisabled();
  await expect(verify.locator("option:checked")).toBeDisabled();
  expect(writes).toEqual([]);
  await page.getByTestId("transcribe-language").fill("en");
  await page.getByTestId("settings-save").click();
  await expect.poll(() => writes).toEqual([{ transcribe_language: "en" }]);
  await expect(page.getByTestId("settings-message")).toBeVisible();
  await work.selectOption("api-theia-work");
  await verify.selectOption("api-theia-verify");
  await page.getByTestId("settings-save").click();
  await expect.poll(() => writes[1]).toEqual({ work_adapter: "api-theia-work", verify_adapter: "api-theia-verify" });
  await page.reload();
  await expect(work).toHaveValue("api-theia-work");
  await expect(verify).toHaveValue("api-theia-verify");
  await expect(work.locator('option[value="claude-cli"]')).toHaveCount(0);
  await expect(verify.locator('option[value="codex-cli"]')).toHaveCount(0);
  await expect(work.locator('option[value="fake"]')).toContainText("테스트");
  await expect(verify.locator('option[value="api-fake-verifier"]')).toContainText("테스트");
  expect(outside()).toEqual([]);
});
