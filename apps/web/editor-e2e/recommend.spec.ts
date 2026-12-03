/**
 * Recommendations E2E on isolated servers (own API + Vite on OS-assigned ports, temp data root, packaged synthetic 예제).
 * 썸네일: three cards appear without any generate button; 이걸로 정하기 persists after reload and is offered in the export
 * dialog. 쇼츠: recommended rows appear by themselves, preview sets In/Out with a quiet band on the timeline, and
 * 쇼츠로 만들기 creates exactly one draft. Set THEIA_SHOTS=<dir> to save screenshots.
 */
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { expect, sample, test } from './fixtures.ts';

const shots = process.env.THEIA_SHOTS;
const shot = async (page: Page, name: string, locator?: ReturnType<Page['locator']>) => {
  if (!shots) return;
  if (locator) await locator.screenshot({ path: join(shots, `${name}.png`) });
  else await page.screenshot({ path: join(shots, `${name}.png`) });
};
const dock = async (page: Page, id: 'dock-thumbs' | 'dock-shorts', pane: string) => {
  await expect(async () => { await page.getByTestId(id).click(); await expect(page.getByTestId(pane)).toBeVisible({ timeout: 1000 }); }).toPass({ timeout: 10_000 });
};

test('썸네일: three typed cards appear by themselves; Use this persists after reload and is offered in the export dialog', async ({ page, request }) => {
  test.setTimeout(150_000);
  const posts: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/editor\/(recommend\/thumbnails|thumbnails\/candidates)/.test(r.url())) posts.push(new URL(r.url()).pathname); if (/\/publish\//.test(r.url()) && r.method() === 'POST') throw new Error('publish call ' + r.url()); });
  const original = await sample(page, request);
  await dock(page, 'dock-thumbs', 'thumb-results');
  await expect(page.getByTestId('thumb-generate')).toHaveCount(0);
  await expect(page.getByTestId('thumb-rec')).toHaveCount(3, { timeout: 90_000 });
  await expect(page.getByTestId('thumb-rec-img')).toHaveCount(3, { timeout: 90_000 });
  expect(posts.every((p) => p === '/api/editor/recommend/thumbnails')).toBe(true);
  await expect(page.getByTestId('thumb-rec-type')).toHaveText(['얼굴 클로즈업 + 3단어', '질문형', '대비 · 키워드 카드']);
  for (const sig of await page.getByTestId('thumb-rec-signals').all()) await expect(sig).toContainText('선명도');
  await shot(page, 'thumbs-tab', page.locator('.wb-dock'));
  // Use this on the question card.
  const card = page.getByTestId('thumb-rec').nth(1);
  const src = await card.getByTestId('thumb-rec-img').getAttribute('src');
  const put = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/editor/projects/${original.id}/thumbnail-choice`));
  await card.getByTestId('thumb-rec-use').click();
  expect((await put).status()).toBe(200);
  await expect(card.getByTestId('thumb-rec-chosen')).toBeVisible();
  // Reload: the choice is stored on the project, not in the page.
  await page.reload();
  await expect(page.getByTestId('project-menu')).toContainText('해안선의 기록', { timeout: 30_000 });
  await dock(page, 'dock-thumbs', 'thumb-results');
  await expect(page.getByTestId('thumb-choice').locator('img')).toHaveAttribute('src', src!);
  await expect(page.getByTestId('thumb-rec').nth(1).getByTestId('thumb-rec-chosen')).toBeVisible({ timeout: 90_000 });
  // Export dialog offers it and uses it.
  await page.getByTestId('export-open').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('thumb-project-choice')).toBeVisible();
  await expect(dialog.getByTestId('thumb-frame')).toHaveAttribute('data-source', 'chosen');
  await expect(dialog.getByTestId('thumb-preview')).toHaveAttribute('src', src!);
  await shot(page, 'export-dialog-chosen', dialog.getByTestId('thumb-row'));
});

test('쇼츠: recommended rows appear by themselves; preview sets In/Out with a band; Make this short creates exactly one draft', async ({ page, request }) => {
  test.setTimeout(120_000);
  const original = await sample(page, request);
  const before = ((await (await request.get('/api/editor/projects')).json()) as { projects: unknown[] }).projects.length;
  await dock(page, 'dock-shorts', 'shorts-panel');
  await expect(page.getByTestId('shorts-batch')).toBeHidden(); // the batch tool is folded away, not the primary action
  await expect(page.getByTestId('shorts-rec').first()).toBeVisible({ timeout: 30_000 });
  const row = page.getByTestId('shorts-rec').first();
  await expect(row.getByTestId('shorts-rec-parts').locator('[data-part]')).toHaveCount(4);
  await expect(row.getByTestId('shorts-rec-hook')).toContainText('해안선을 따라');
  await expect(row.getByTestId('shorts-rec-why')).not.toBeEmpty();
  await expect(page.getByTestId('tl-band').first()).toBeAttached();
  await row.hover();
  await expect(page.locator('[data-testid="tl-band"][data-active]')).toHaveCount(1);
  await row.getByTestId('shorts-rec-preview').click();
  const [a, b] = (await row.getAttribute('data-range'))!.split('-').map(Number);
  await expect(page.getByTestId('tl-range')).toHaveAttribute('data-in-ms', String(a));
  await expect(page.getByTestId('tl-range')).toHaveAttribute('data-out-ms', String(b));
  await shot(page, 'shorts-tab');
  const creates: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/editor\/shorts\/(create|batch)/.test(r.url())) creates.push(new URL(r.url()).pathname); });
  const made = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/editor/shorts/create');
  await row.getByTestId('shorts-rec-make').click();
  const res = await made;
  expect(res.status()).toBe(201);
  const file = await res.json() as { id: string; project: { aspect: string } };
  expect(file.id).not.toBe(original.id); expect(file.project.aspect).toBe('9:16');
  await expect(page.getByTestId('project-menu')).toContainText('쇼츠');
  expect(creates).toEqual(['/api/editor/shorts/create']);
  const after = ((await (await request.get('/api/editor/projects')).json()) as { projects: unknown[] }).projects.length;
  expect(after).toBe(before + 1);
});
