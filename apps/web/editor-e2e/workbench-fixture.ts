import type { APIRequestContext, Page } from '@playwright/test';
import { expect, nativeVideo, sample } from './fixtures.ts';

/** Desktop dock tabs: 채팅 is the default; the crew controls (the old agent tab) sit behind the chat's ⋯ Details. */
export const dock = (p: Page, id: 'cut' | 'agent') => p.getByTestId(id === 'agent' ? 'chat-details-toggle' : `dock-${id}`);
export const focusToggle = (p: Page) => p.getByTestId('focus-workspace');

/** Make the agent surface visible without assuming it is the default (desktop tab or phone tab). */
export async function openAgent(page: Page) {
  // Let the project finish loading first: a project (re)load resets the dock to 컷 편집 by design.
  await expect(page.getByTestId('project-menu')).toContainText('해안선의 기록').catch(() => {});
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  const mobile = page.getByTestId('mobile-agent');
  const onPhone = await mobile.isVisible().catch(() => false);
  if (onPhone) await mobile.click(); // phone: this only reveals the dock; the pane inside is still chosen via the chat's ⋯
  const tab = dock(page, 'agent');
  if (await tab.count()) {
    // The crew controls sit behind the chat's ⋯: show the chat tab first.
    if ((await page.getByTestId('dock-chat').getAttribute('aria-pressed')) !== 'true') await page.getByTestId('dock-chat').click();
    // Click until the pane really shows: the first click can land before the freshly reloaded workbench has hydrated.
    await expect(async () => {
      if ((await tab.getAttribute('aria-pressed')) !== 'true') await tab.click();
      await expect(tab).toHaveAttribute('aria-pressed', 'true', { timeout: 1000 });
      await expect(page.getByTestId('chat-details')).toBeVisible({ timeout: 1000 });
      await page.waitForTimeout(400); // must survive a late project-load reset
      await expect(tab).toHaveAttribute('aria-pressed', 'true', { timeout: 1000 });
    }).toPass({ timeout: 10_000 });
  }
}
export async function openCut(page: Page) {
  const tab = dock(page, 'cut');
  if (await tab.count() && await tab.isVisible()) await tab.click();
}
/** sample() then open the cut desk (the chat is the default tab). */
export async function openWorkbench(page: Page, request: APIRequestContext) {
  const s = await sample(page, request);
  await expect(page.getByTestId('dock-chat')).toHaveAttribute('aria-pressed', 'true');
  if (await page.getByTestId('dock-cut').isVisible()) await page.getByTestId('dock-cut').click();
  else { await page.getByTestId('mobile-agent').click(); await page.getByTestId('dock-cut').click(); }
  await expect(page.getByTestId('cut-desk')).toBeVisible();
  return s;
}
export const seq = (p: { clips: { inMs: number; outMs: number }[] }) => p.clips.reduce((n, c) => n + c.outMs - c.inMs, 0);
export const clipsOf = (p: { clips: { id: string; assetId: string; inMs: number; outMs: number }[] }) => p.clips.map(c => [c.assetId, c.inMs, c.outMs]);
/** Poll the real <video>: playing means currentTime advanced and the element is not paused/ended. */
export async function videoAdvances(page: Page, minMs = 250) {
  const seqTime = async () => Number(await page.getByRole('slider', { name: '미리보기 재생 위치' }).inputValue());
  const a = await seqTime();
  // Sequence time (not <video>.currentTime, which is per-asset and resets at a clip seam) must advance while the element plays.
  await expect.poll(async () => (await seqTime()) - a, { timeout: 8000 }).toBeGreaterThan(minMs);
  expect(await nativeVideo(page).evaluate((v: HTMLVideoElement) => !v.paused && !v.ended)).toBe(true);
  expect(await nativeVideo(page).evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
}
