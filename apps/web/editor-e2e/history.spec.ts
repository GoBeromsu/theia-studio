import type { Page } from '@playwright/test';
import { expect, persisted, sample, saved, test } from './fixtures.ts';

const t = (page: Page, id: string) => page.getByTestId(id);
type V = { id: string; reason: string; label?: string; diff: { lines: string[] } };
const list = async (request: Parameters<typeof saved>[0]) => ((await (await request.get('/api/editor/projects/coastline/versions')).json()) as { versions: V[] }).versions;

test('기록: save a named version, edit, see the diff on hover, restore as one undo step', async ({ page, request }) => {
  const { project } = await sample(page, request);
  await t(page, 'history-open').click();
  await t(page, 'history-label').fill('원본');
  await t(page, 'history-save').click();
  await expect(t(page, 'history-row').first()).toContainText('원본');
  await expect.poll(async () => (await list(request)).some(v => v.label === '원본' && v.reason === 'manual')).toBe(true);
  await page.keyboard.press('Escape');
  await expect(t(page, 'history-popover')).toHaveCount(0);
  // An edit: delete the selected first clip.
  await page.locator('[data-clip-id]').first().click();
  await page.keyboard.press('Delete');
  await persisted(request, 'coastline', p => p.clips.length === project.clips.length - 1);
  await t(page, 'history-open').click();
  await t(page, 'history-label').fill('컷 뒤');
  await t(page, 'history-save').click();
  const rows = t(page, 'history-row');
  await expect(rows.first()).toContainText('컷 뒤');
  // Diff lines appear for the hovered row only.
  // What changed shows for the hovered row, in a strip that does not move the rows.
  const box = await rows.nth(1).boundingBox();
  await rows.first().hover();
  await expect(t(page, 'history-diff')).toContainText('클립 1개 삭제');
  expect(await rows.nth(1).boundingBox()).toEqual(box);
  // Restore the named original: asks once in the row.
  const original = rows.filter({ hasText: '원본' });
  await original.getByTestId('history-restore').click();
  await expect(page.getByTestId('history-restore-confirm')).toBeVisible();
  expect((await saved(request)).project.clips.length).toBe(project.clips.length - 1);
  await page.getByTestId('history-restore-confirm').click();
  await expect(t(page, 'history-popover')).toHaveCount(0);
  await persisted(request, 'coastline', p => p.clips.length === project.clips.length);
  await expect(page.locator('[data-clip-id]')).toHaveCount(project.clips.length);
  // Nothing was lost: both named versions are still in the log (the pre-restore state equals 컷 뒤, so the server did not need a second copy).
  expect((await list(request)).map(v => v.label).filter(Boolean)).toEqual(expect.arrayContaining(['원본', '컷 뒤']));
  // One undo step locally returns to the cut state and saves it.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('[data-clip-id]')).toHaveCount(project.clips.length - 1);
  await persisted(request, 'coastline', p => p.clips.length === project.clips.length - 1);
});

test('기록: an export start leaves a 내보내기 version', async ({ page, request }) => {
  await sample(page, request);
  await page.getByTestId('export-open').click();
  await page.getByRole('dialog').getByRole('button', { name: '렌더링 시작' }).click();
  await expect.poll(async () => (await list(request)).some(v => v.reason === 'render')).toBe(true);
});
