import { expect, test, type Locator } from "@playwright/test";
import { open } from "./helpers.ts";

// Resolve a role with the browser, in the element's own scope: hex in DESIGN.md and
// computed rgb() are the same colour. Fail explicitly if a generated token is missing.
async function colorRole(element: Locator, name: string) {
  return element.evaluate((el, token) => {
    if (!getComputedStyle(el).getPropertyValue(token).trim()) throw new Error(`Undefined design token: ${token}`);
    const probe = document.createElement("span");
    probe.style.color = `var(${token})`;
    el.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);
}

for (const scheme of ["dark", "light"] as const) {
  test(`operations chrome uses themed roles for navigation, focus and action (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, "/order");
    const nav = page.getByRole("navigation", { name: "Agent Studio" });
    const sidebar = page.locator("aside.sidebar");
    const current = nav.getByRole("link", { name: "주문", exact: true });
    const action = page.getByTestId("order-submit");

    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(current).toHaveCSS("background-color", await colorRole(current, "--ui-selected"));
    await expect(current).toHaveCSS("color", await colorRole(current, "--ui-selected-fg"));
    await expect(sidebar).toHaveCSS("background-color", await colorRole(sidebar, "--ui-sidebar"));
    await expect(sidebar).toHaveCSS("backdrop-filter", "none");
    await expect(page.locator("body")).toHaveCSS("background-image", "none");

    // Focus and selection coexist: keyboard movement must never recolour the persistent row.
    await page.keyboard.press("Tab");
    await current.focus();
    await expect(current).toBeFocused();
    await expect(current).toHaveCSS("outline-style", "solid");
    await expect(current).toHaveCSS("outline-color", await colorRole(current, "--ui-focus"));
    await expect(current).toHaveCSS("background-color", await colorRole(current, "--ui-selected"));

    await expect(action).toHaveCSS("background-color", await colorRole(action, "--ui-primary"));
    await expect(action).toHaveCSS("color", await colorRole(action, "--ui-primary-fg"));
    const controlHeight = await action.evaluate(el => getComputedStyle(el).getPropertyValue("--ui-control").trim());
    await expect(action).toHaveCSS("height", controlHeight);
    await expect(page.getByTestId("source-path")).toHaveCSS("height", controlHeight);
    await action.hover();
    await expect(action).toHaveCSS("background-color", await colorRole(action, "--ui-primary-hover"));
    await expect(nav.getByRole("link", { name: "Theia 영상 편집실" })).toHaveAttribute("href", "/");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("source-path")).toBeVisible();
    expect(await page.locator("html").evaluate(el => el.scrollWidth)).toBe(390);
  });
}

test("insight charts fit small viewports without changing data coordinates", async ({ page }) => {
  await open(page, "/insight");
  const chart = page.getByTestId("ctr-chart");
  await expect(chart).toBeVisible();
  const svg = chart.locator("svg");
  const frame = await svg.getAttribute("viewBox");
  expect(frame).toBeTruthy();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(svg).toHaveAttribute("viewBox", frame!);
    expect(await chart.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
    expect(await page.locator("html").evaluate(el => el.scrollWidth)).toBe(width);
  }
});
