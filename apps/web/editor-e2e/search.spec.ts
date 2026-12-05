import type { Page } from '@playwright/test';
import { expect, persisted, sample, scrub, test } from './fixtures.ts';

const t = (page: Page, id: string) => page.getByTestId(id);

test('말한 내용: index status, hits with the match in bold, preview at the moment, add the range to the timeline', async ({ page, request }) => {
  // The fixture has no speech model: the search and index routes are answered here with the documented shapes.
  let indexed = false, polls = 0;
  await page.route('**/api/editor/search/index**', async route => {
    const m = route.request().method(), id = new URL(route.request().url()).pathname.split('/').at(-1);
    const job = { id: 'job1', language: 'ko', total: 3, indexed: [], fresh: [], skipped: [] };
    if (m === 'POST') return route.fulfill({ status: 202, json: { ...job, status: 'running', done: 0 } });
    if (id === 'job1') { polls++; indexed = polls >= 2; return route.fulfill({ json: { ...job, status: indexed ? 'done' : 'running', done: indexed ? 3 : 1 } }); }
    return route.fulfill({ json: { job: null, indexed: indexed ? [{ assetId: 'shore-2' }, { assetId: 'shore-1' }, { assetId: 'shore-3' }] : [], pending: { ko: indexed ? 0 : 3, en: indexed ? 0 : 3 } } });
  });
  const asked: string[] = [];
  await page.route(url => url.pathname === '/api/editor/search', async route => {
    const u = new URL(route.request().url()); asked.push(`${u.searchParams.get('scope')}:${u.searchParams.get('q')}`);
    await route.fulfill({ json: { scope: 'said', q: u.searchParams.get('q'), searched: 3, unindexed: 0,
      hits: indexed ? [{ assetId: 'shore-2', name: 'shore-2.mp4', language: 'ko', startMs: 1200, endMs: 2600, text: '파도가 지나간 자리에 잠시 머뭅니다', score: 1.2 }] : [] } });
  });
  const { project } = await sample(page, request);
  await expect(t(page, 'media-search')).toHaveCount(0);
  await t(page, 'media-search-toggle').click();
  await t(page, 'media-search-mode').getByRole('radio', { name: '말한 내용' }).click();
  await expect(t(page, 'search-index-chip')).toHaveText('색인 안 됨 3');
  await t(page, 'search-index-run').click();
  await expect(page.getByRole('progressbar', { name: '색인 진행률' })).toBeVisible();
  await expect(t(page, 'search-index-chip')).toHaveText('색인됨 3');
  await t(page, 'media-search').fill('지나간 자리');
  const hit = t(page, 'said-hit');
  await expect(hit).toHaveCount(1);
  await expect(hit.locator('b')).toHaveText('지나간 자리');
  expect(asked.at(-1)).toBe('said:지나간 자리');
  // Click = preview of that asset at that time.
  await hit.getByRole('button', { name: /미리보기/ }).click();
  const video = t(page, 'moment-video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => Math.round(v.currentTime * 10) / 10)).toBe(1.2);
  await t(page, 'moment-add').click();
  const p = await persisted(request, 'coastline', x => x.clips.length === project.clips.length + 1);
  expect(p.clips.at(-1)).toMatchObject({ assetId: 'shore-2', inMs: 950, outMs: 2850 });
  // Back to names: the bin lists items again.
  await t(page, 'media-search').fill('');
  await t(page, 'media-search-mode').getByRole('radio', { name: '이름' }).click();
  await expect(t(page, 'media-item').first()).toBeVisible();
});

test('⌘F searches captions and markers of the project through the real route and seeks the playhead', async ({ page, request }) => {
  const { project } = await sample(page, request);
  await page.locator('[data-clip-id]').first().click();
  await page.keyboard.press('ControlOrMeta+f');
  const dialog = page.getByRole('dialog', { name: '프로젝트 검색' });
  await expect(dialog).toBeVisible();
  await t(page, 'project-search-input').fill('저물어');
  const hit = t(page, 'project-hit');
  await expect(hit).toHaveCount(1);
  await expect(hit.locator('b')).toHaveText('저물어');
  await hit.click();
  await expect(dialog).toHaveCount(0);
  const before = project.clips.slice(0, 2).reduce((n, c) => n + c.outMs - c.inMs, 0);
  await expect.poll(async () => Number(await scrub(page).inputValue())).toBeGreaterThanOrEqual(before);
});
