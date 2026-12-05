import { expect, sample, test } from './fixtures.ts';

/* The results rail belongs to the classic (editing-first) layout: tools | monitor | results. The agent layout keeps the
 * chat open as its centre column and folds the tools column instead (tested at the end). */
test.describe('classic layout', () => {
test.beforeEach(async ({ page }) => { await page.addInitScript(() => localStorage.setItem('theia.studio.layout.v1', 'classic')); });

test('results rail returns width to the monitor, retains the draft and remembers explicit choices', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await sample(page, request);
  const by = (id: string) => page.getByTestId(id), field = by('chat-input');
  const monitor = () => page.locator('.ed-screen').evaluate(el => el.clientWidth);
  await expect(by('dock-collapse')).toBeVisible();
  const before = await monitor();
  await page.screenshot({ path: info.outputPath('expanded.png') });
  await field.fill('보내지 않을 초안');
  await by('dock-collapse').click();
  await expect(field).toBeHidden();
  await expect(by('resize-right')).toBeHidden();
  await expect(by('dock-chat')).toBeFocused();
  expect(await monitor()).toBeGreaterThan(before + 200);
  await page.screenshot({ path: info.outputPath('rail.png') });
  await page.keyboard.press('Enter');
  await expect(field).toBeVisible();
  await expect(field).toHaveValue('보내지 않을 초안');
  await by('dock-collapse').click();
  await page.reload();
  await expect(by('dock-chat')).toBeVisible(); await expect(field).toBeHidden();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(field).toBeFocused();
  await page.reload(); // Revealing for a shortcut never changes the stored choice.
  await expect(by('dock-chat')).toBeVisible(); await expect(field).toBeHidden();
  await by('dock-cut').click(); await expect(by('cut-desk')).toBeVisible();
  await page.reload(); await expect(field).toBeVisible();
});

test('mid-size desktop defaults to four tools; phone keeps its labeled single-pane navigation', async ({ page, request }) => {
  await page.setViewportSize({ width: 960, height: 800 }); await sample(page, request);
  const by = (id: string) => page.getByTestId(id);
  await expect(page.locator('.wb-dock-tabs button')).toHaveCount(4);
  await expect(by('chat-input')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await by('mobile-agent').click(); await expect(by('dock-chat')).toHaveText('채팅');
  await expect(by('chat-input')).toBeVisible(); await expect(by('dock-collapse')).toHaveCount(0);
  await page.setViewportSize({ width: 960, height: 800 });
  await expect(by('chat-input')).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(by('chat-input')).toBeVisible();
});
});

test('agent layout: the chat never folds; the tools column folds to a rail below 1440, returns width to the monitor and remembers the choice', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await sample(page, request);
  const by = (id: string) => page.getByTestId(id), app = by('cutroom'), field = by('chat-input');
  const monitor = () => page.locator('.ed-screen').evaluate(el => el.clientWidth);
  await expect(app).toHaveAttribute('data-layout', 'agent');
  await expect(by('dock-collapse')).toHaveCount(0);
  await expect(field).toBeVisible();
  // Below 1440 the tools start as an icon rail.
  await expect(app).toHaveAttribute('data-tools-rail', /.*/);
  await expect(by('tools-collapse')).toHaveCount(0);
  const folded = await monitor();
  await field.fill('보내지 않을 초안');
  await by('tool-captions').click(); // a tool opens the column, and that is now the owner's choice
  await expect(app).not.toHaveAttribute('data-tools-rail', /.*/);
  await expect(by('tools-collapse')).toBeVisible();
  expect(await monitor()).toBeLessThan(folded - 100);
  await page.screenshot({ path: info.outputPath('agent-tools-open.png') });
  await expect(field).toHaveValue('보내지 않을 초안'); // the chat keeps its draft
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(app).not.toHaveAttribute('data-tools-rail', /.*/);
  await by('tools-collapse').click();
  await expect(app).toHaveAttribute('data-tools-rail', /.*/);
  await expect(page.locator('.ed-source [data-tool-id]:focus'), 'focus lands on the active tool in the rail').toHaveCount(1);
  expect(await monitor()).toBeGreaterThan(folded - 2);
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(app).toHaveAttribute('data-tools-rail', /.*/);
  await expect(field).toBeVisible();
  // From 1440 a fresh window starts with the tools open; the phone keeps its single-pane tabs.
  await page.evaluate(() => localStorage.removeItem('theia.studio.tools-rail.v1'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(app).not.toHaveAttribute('data-tools-rail', /.*/);
  await page.setViewportSize({ width: 390, height: 844 });
  await by('mobile-agent').click();
  await expect(field).toBeVisible();
  await expect(by('tools-collapse')).toHaveCount(0);
});
