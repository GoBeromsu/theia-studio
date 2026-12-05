import type { Page } from '@playwright/test';
import { demoImport, expect, nativeTime, nativeVideo, persisted, ready, sample, saved, scrub, test } from './fixtures.ts';

const undo = (page: Page) => page.keyboard.press('ControlOrMeta+z');
const clipNode = (page: Page, id: string) => page.locator(`[data-clip-id="${id}"]`);
async function clickClip(page: Page, id: string, fraction = 0.5) {
  const shot = clipNode(page, id).getByRole('button');
  const rect = await shot.boundingBox(); expect(rect).not.toBeNull();
  await shot.click({ position: { x: Math.round(rect!.width * fraction), y: Math.round(rect!.height / 2) } });
}

test('sample home: keyboard split, delete and undo; drag trim is saved across reload', async ({ page, request }) => {
  const { project: original, id } = await sample(page, request);
  const clips = page.locator('[data-clip-id]');
  const initialCount = original.clips.length;
  await expect(clips).toHaveCount(initialCount);
  const first = original.clips[0]!;
  await clickClip(page, first.id);
  await page.keyboard.press('ControlOrMeta+b');
  const split = await persisted(request, id, p => p.clips.length === initialCount + 1);
  await expect(clips).toHaveCount(initialCount + 1);
  expect(split.clips[0]!.outMs).toBe(split.clips[1]!.inMs);
  expect(split.clips[0]!.outMs).toBeGreaterThan(first.inMs + 34);
  expect(split.clips[1]).toMatchObject({ assetId: first.assetId, outMs: first.outMs });
  await clickClip(page, split.clips[1]!.id);
  await page.keyboard.press('Delete');
  await persisted(request, id, p => p.clips.length === initialCount && !p.clips.some(c => c.id === split.clips[1]!.id));
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(split);
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);

  const before = clipNode(page, first.id);
  await before.hover();
  const handle = await before.locator('[data-trim="out"]').boundingBox(), rect = await before.boundingBox();
  expect(handle).not.toBeNull(); expect(rect).not.toBeNull();
  const x = handle!.x + handle!.width / 2, y = handle!.y + handle!.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x - rect!.width * .2, y, { steps: 6 }); await page.mouse.up();
  const trimmed = await persisted(request, id, p => p.clips[0]!.outMs < first.outMs - 100);
  expect(trimmed.clips[0]!.inMs).toBe(first.inMs);
  expect(trimmed.clips.slice(1)).toEqual(original.clips.slice(1));
  const duration = trimmed.clips.reduce((t, c) => t + c.outMs - c.inMs, 0);
  await expect(scrub(page)).toHaveAttribute('max', String(duration));
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await page.reload();
  await expect(scrub(page)).toHaveAttribute('max', String(duration));
  await expect(clipNode(page, first.id)).toBeVisible();
  expect((await saved(request, id)).project).toEqual(trimmed);

  // Reorder from the shot body (not a trim handle): cross the midpoint of the next shot.
  const body = await clipNode(page, first.id).getByRole('button').boundingBox();
  const second = await clipNode(page, trimmed.clips[1]!.id).getByRole('button').boundingBox();
  expect(body).not.toBeNull(); expect(second).not.toBeNull();
  await page.mouse.move(body!.x + body!.width / 2, body!.y + body!.height / 2); await page.mouse.down();
  await page.mouse.move(second!.x + second!.width * .8, second!.y + second!.height / 2, { steps: 10 }); await page.mouse.up();
  const moved = await persisted(request, id, p => p.clips[1]?.id === first.id);
  expect(moved.clips).toEqual([trimmed.clips[1], trimmed.clips[0], ...trimmed.clips.slice(2)]);
  expect(moved.captions).toEqual(trimmed.captions);
});

test('native video advances, skips a deleted interval in the same source, and switches assets at the next cut', async ({ page, request }) => {
  const { id, project } = await sample(page, request);
  // Import a distinct asset so the playback scenario always has a source switch, even for a one-item starter kit.
  await page.getByTestId('media-files').setInputFiles(demoImport);
  const sequence = await persisted(request, id, p => p.clips.length === project.clips.length + 1);
  const initialCount = sequence.clips.length, first = sequence.clips[0]!;
  await clickClip(page, first.id, .25); await page.keyboard.press('ControlOrMeta+b');
  const once = await persisted(request, id, p => p.clips.length === initialCount + 1);
  await clickClip(page, once.clips[1]!.id, .5); await page.keyboard.press('ControlOrMeta+b');
  const twice = await persisted(request, id, p => p.clips.length === initialCount + 2);
  await clickClip(page, twice.clips[1]!.id); await page.keyboard.press('Delete');
  const cut = await persisted(request, id, p => p.clips.length === initialCount + 1 && p.clips[1]!.id === twice.clips[2]!.id);
  const outgoing = cut.clips[0]!, incoming = cut.clips[1]!;
  expect(outgoing.assetId).toBe(incoming.assetId);
  expect(incoming.inMs - outgoing.outMs).toBeGreaterThan(500);
  await clickClip(page, outgoing.id, .55);
  const video = nativeVideo(page);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState >= 2 && !v.seeking && v.currentTime > 0)).toBe(true);
  const before = await nativeTime(page);
  await page.getByRole('button', { name: '재생', exact: true }).click();
  await expect.poll(() => nativeTime(page), { intervals: [40, 75] }).toBeGreaterThan(before + .12);
  await expect.poll(() => nativeTime(page), { intervals: [40, 75] }).toBeGreaterThan(incoming.inMs / 1000 + .12);
  await page.getByRole('button', { name: '일시 정지', exact: true }).click();
  const decoder = await video.evaluate((v: HTMLVideoElement) => ({ ms: v.currentTime * 1000, url: v.currentSrc, frames: v.getVideoPlaybackQuality().totalVideoFrames }));
  const timeline = Number(await scrub(page).inputValue());
  expect(decoder.url).toContain(`/assets/${first.assetId}/media`);
  expect(decoder.frames).toBeGreaterThan(0);
  const firstDuration = outgoing.outMs - outgoing.inMs;
  expect(timeline).toBeGreaterThanOrEqual(firstDuration);
  expect(Math.abs(decoder.ms - (timeline - firstDuration + incoming.inMs))).toBeLessThan(180);
  await page.getByRole('button', { name: '다음 편집점' }).click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement, next: string) => v.readyState >= 2 && v.currentSrc.endsWith(`/assets/${next}/media`), sequence.clips[1]!.assetId)).toBe(true);
  expect(await nativeTime(page)).toBeLessThan(.3);
});

test('tracks: only tracks in use by default; empty ones open while media is dragged in and with the header toggle, which is remembered', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page);
  const work = page.locator('.ed-tl-work'), toggle = page.getByTestId('tl-all-tracks');
  const need = () => page.locator('.ed-timeline-slot').evaluate(el => parseFloat((el as HTMLElement).style.getPropertyValue('--tl-need')));
  await expect(work).toHaveAttribute('data-tracks', 'V1 A1');
  for (const t of ['V4', 'V3', 'V2', 'A2', 'A3']) await expect(page.getByTestId(`tl-track-head-${t}`)).toHaveCount(0);
  await expect(page.getByTestId('tl-graphic-add')).toBeVisible(); // adding a graphic does not need an empty G1 row
  const compact = await need();
  // Dragging media in opens the empty tracks so it can be dropped on them; they fold away when the drag ends without a drop.
  await page.evaluate(() => { const dt = new DataTransfer(); dt.setData('application/x-studio-asset', 'shore-3'); document.body.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })); });
  await expect(work).toHaveAttribute('data-tracks', 'V1 V4 V3 V2 A1 A2 A3');
  await page.evaluate(() => document.body.dispatchEvent(new DragEvent('dragend', { bubbles: true })));
  await expect(work).toHaveAttribute('data-tracks', 'V1 A1');
  // The toggle shows every track, the timeline asks for more height, and the choice survives a reload.
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(work).toHaveAttribute('data-tracks', 'V1 V4 V3 V2 A1 A2 A3');
  await expect.poll(need).toBeGreaterThan(compact + 80);
  await page.reload();
  await expect(page.getByTestId('tl-all-tracks')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.ed-tl-work')).toHaveAttribute('data-tracks', 'V1 V4 V3 V2 A1 A2 A3');
  await page.getByTestId('tl-all-tracks').click();
  await expect(page.locator('.ed-tl-work')).toHaveAttribute('data-tracks', 'V1 A1');
  await expect.poll(need).toBe(compact);
  expect(await page.evaluate(() => localStorage.getItem('theia:timeline:all-tracks'))).toBeNull();
});
