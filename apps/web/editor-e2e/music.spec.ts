import type { APIRequestContext, Page } from '@playwright/test';
import type { EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { expect, persisted, saved, scrub, test, ready } from './fixtures.ts';

const headers = { 'x-studio-client': 'web' };
async function withMusic(page: Page, request: APIRequestContext) {
  await ready(page);
  const file = await saved(request);
  const project: EditorProject = { ...file.project, music: [{ id: 'mu1', assetId: 'shore-2', startMs: 1000, inMs: 0, outMs: 3000, gainDb: -6, fadeInMs: 500, duck: true }] };
  const res = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project } });
  expect(res.ok(), `PUT project: ${res.status()} ${await res.text()}`).toBe(true);
  await page.reload(); await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  return (await res.json() as ProjectFile);
}
const clip = (page: Page) => page.locator('[data-testid="tl-music"][data-music-id="mu1"]');
const song = (page: Page) => page.getByTestId('mon-music');

test('no music: A2 and A3 stay out of sight until used; "all tracks" shows them as thin empty tracks; the music element is absent', async ({ page }) => {
  await ready(page);
  await expect(page.getByTestId('tl-music-lane')).toHaveCount(0);
  await page.getByTestId('tl-all-tracks').click();
  await expect(page.locator('[data-testid="tl-music-lane"][data-empty]')).toHaveCount(2);
  await page.getByTestId('tl-all-tracks').click();
  await expect(page.getByTestId('tl-music-lane')).toHaveCount(0);
  await expect(page.getByTestId('tl-music')).toHaveCount(0);
  await expect(song(page)).toHaveCount(0);
});

test('music lane: clip shows gain, fade and duck; drag moves, edge trims, one undo step each', async ({ page, request }) => {
  const { id, project } = await withMusic(page, request);
  await expect(page.getByRole('group', { name: 'A2 오디오 트랙' })).toBeVisible();
  const c = clip(page);
  await expect(c).toHaveAttribute('data-start-ms', '1000');
  await expect(c).toHaveAttribute('data-fade-in-ms', '500');
  await expect(c).toContainText('−6 dB');
  await page.getByTestId('tl-music-duck').hover();
  await expect(page.locator('[data-ui="tip"]')).toContainText('내보내기에 적용');
  // Move: drag the body to the right.
  const box = (await c.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * .7); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height * .7, { steps: 8 });
  await expect(c).not.toHaveAttribute('data-start-ms', '1000');
  await page.mouse.up();
  const moved = await persisted(request, id, p => (p.music?.[0]?.startMs ?? 0) > 1200);
  expect(moved.music![0]).toMatchObject({ id: 'mu1', inMs: 0, outMs: 3000, gainDb: -6, duck: true });
  // Trim the end: drag the right edge to the left.
  const b2 = (await c.boundingBox())!;
  await c.hover();
  await page.mouse.move(b2.x + b2.width - 2, b2.y + b2.height / 2); await page.mouse.down();
  await page.mouse.move(b2.x + b2.width * .6, b2.y + b2.height / 2, { steps: 8 }); await page.mouse.up();
  const trimmed = await persisted(request, id, p => (p.music?.[0]?.outMs ?? 9e9) < 2500);
  expect(trimmed.music![0]!.startMs).toBe(moved.music![0]!.startMs);
  expect(trimmed.music![0]!.inMs).toBe(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await saved(request, id)).project.music).toEqual(moved.music);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await saved(request, id)).project.music).toEqual(project.music);
});

test('music context menu: ducking, gain, fade and delete are commands', async ({ page, request }) => {
  const { id } = await withMusic(page, request);
  const c = clip(page), menu = page.getByTestId('tl-music-menu');
  await c.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText(['음량', '덕킹 끄기', '페이드', '삭제']);
  await menu.getByRole('menuitem', { name: '덕킹 끄기' }).click();
  await persisted(request, id, p => !!p.music?.[0] && !p.music[0].duck);
  await expect(page.getByTestId('tl-music-duck')).toHaveCount(0);
  await c.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '음량' }).click();
  await page.getByRole('menuitemradio', { name: '−12 dB' }).click();
  await persisted(request, id, p => p.music?.[0]?.gainDb === -12);
  await expect(c).toContainText('−12 dB');
  await c.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '페이드' }).click();
  await page.getByRole('menuitemradio', { name: '1초' }).click();
  await persisted(request, id, p => p.music?.[0]?.fadeInMs === 1000 && p.music[0].fadeOutMs === 1000);
  await c.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '삭제' }).click();
  await persisted(request, id, p => !p.music?.length);
  await expect(page.getByTestId('tl-music-lane')).toHaveCount(0); // the emptied track folds away again
});

test('preview: the music element follows the scrub position and plays with the transport', async ({ page, request }) => {
  await withMusic(page, request);
  await expect(song(page)).toHaveCount(1);
  await scrub(page).fill('2000');
  await expect(song(page)).toHaveAttribute('data-music-id', 'mu1');
  await expect.poll(() => song(page).evaluate((a: HTMLAudioElement) => Math.round(a.currentTime * 10))).toBe(10);
  expect(await song(page).evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
  expect(await song(page).evaluate((a: HTMLAudioElement) => Number(a.dataset.gain))).toBeCloseTo(10 ** (-6 / 20), 2);
  await page.getByRole('button', { name: '재생', exact: true }).click();
  await expect.poll(() => song(page).evaluate((a: HTMLAudioElement) => !a.paused && a.currentTime > 1.15), { intervals: [50, 100] }).toBe(true);
  await page.getByRole('button', { name: '일시 정지', exact: true }).click();
  await expect.poll(() => song(page).evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
  const [music, program] = [await song(page).evaluate((a: HTMLAudioElement) => a.currentTime * 1000), Number(await scrub(page).inputValue())];
  expect(Math.abs(music - (program - 1000))).toBeLessThan(300);
  // Outside the music clip nothing sounds.
  await scrub(page).fill('5000');
  await expect(song(page)).not.toHaveAttribute('data-music-id', 'mu1');
});

test('G1 +: the graphic gallery opens in a popover and inserts at the playhead', async ({ page, request }) => {
  await ready(page);
  const { id, project } = await saved(request);
  await scrub(page).fill('500');
  await page.getByTestId('tl-graphic-add').click();
  const gallery = page.getByTestId('graphic-gallery');
  await expect(gallery).toBeVisible();
  await gallery.getByRole('button', { name: '넣기' }).click();
  await expect(gallery).toHaveCount(0);
  const next = await persisted(request, id, p => (p.graphics?.length ?? 0) === (project.graphics?.length ?? 0) + 1);
  expect(next.graphics!.at(-1)).toMatchObject({ kind: 'title' });
  await expect(page.locator('[data-timeline-graphic-id]')).toHaveCount(next.graphics!.length);
});
