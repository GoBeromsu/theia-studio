import type { Page } from '@playwright/test';
import { expect, saved, test } from './fixtures.ts';

async function ready(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('project-menu')).toContainText('해안선의 기록', { timeout: 30_000 });
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
}
const timeline = (page: Page) => page.locator('.ed-timeline');
const zoomOf = async (page: Page) => Number(await timeline(page).getAttribute('data-zoom'));
const scrollLeft = (page: Page) => page.locator('.ed-tl-scroll').evaluate(el => el.scrollLeft);
/** px per ms that is laid out right now. */
const scaleOf = (page: Page) => page.locator('.ed-tl-plane').evaluate(el => Number((el as HTMLElement).style.getPropertyValue('--tl-s')));

test('⌘/Ctrl+wheel zooms around the pointer, Shift+wheel pans, the overview shows and drags the window', async ({ page }) => {
  await ready(page);
  expect(await zoomOf(page)).toBe(1);
  const second = page.locator('[data-clip-id]').nth(1), before = (await second.boundingBox())!;
  const y = before.y + before.height / 2;
  await page.mouse.move(before.x, y);
  await page.keyboard.down('Control');
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up('Control');
  // The layout settles after the gesture rests; the cut under the pointer has not moved.
  await expect.poll(() => zoomOf(page)).toBeGreaterThan(2);
  await expect.poll(async () => page.locator('.ed-tl-plane').evaluate(el => (el as HTMLElement).style.transform)).toBe('');
  const after = (await second.boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThan(3);
  expect(after.width).toBeGreaterThan(before.width * 2);
  expect(await page.evaluate(() => window.devicePixelRatio === Math.round(window.devicePixelRatio) && visualViewport!.scale)).toBe(1); // the page itself did not zoom

  // The overview window now covers only part of the bar.
  const win = page.getByTestId('tl-overview-window'), bar = page.getByTestId('tl-overview');
  const [w, b] = [(await win.boundingBox())!, (await bar.boundingBox())!];
  expect(w.width).toBeLessThan(b.width * 0.6);

  // Shift+wheel pans, a plain sideways wheel pans too.
  const left = await scrollLeft(page);
  await page.keyboard.down('Shift'); await page.mouse.wheel(0, 120); await page.keyboard.up('Shift');
  await expect.poll(() => scrollLeft(page)).toBeGreaterThan(left + 60);
  const left2 = await scrollLeft(page);
  await page.mouse.wheel(-50, 0);
  await expect.poll(() => scrollLeft(page)).toBeLessThan(left2);

  // Drag the overview window to the start.
  const w2 = (await win.boundingBox())!;
  await page.mouse.move(w2.x + w2.width / 2, w2.y + w2.height / 2);
  await page.mouse.down(); await page.mouse.move(b.x - 20, w2.y + w2.height / 2, { steps: 5 }); await page.mouse.up();
  await expect.poll(() => scrollLeft(page)).toBe(0);
});

test('zoom runs from fit to one frame at about 12 px; the keys and the fit button still work', async ({ page }) => {
  await ready(page);
  const box = (await page.locator('.ed-tl-video-row').first().boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 20);
  await page.keyboard.down('Meta');
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Meta');
  await expect.poll(async () => Math.round((await scaleOf(page)) * 1000 / 30)).toBe(12);
  await expect(page.getByRole('button', { name: '타임라인 확대' })).toBeDisabled();
  // Only what is near the viewport is in the DOM: the first clip is far to the left now.
  const top = await zoomOf(page);
  await page.getByRole('button', { name: '전체 구간 맞춤' }).click();
  await expect.poll(() => zoomOf(page)).toBe(1);
  await expect(page.locator('[data-clip-id]')).toHaveCount(3);
  await page.locator('.ed-tl-plane').focus();
  await page.keyboard.press('=');
  await expect.poll(() => zoomOf(page)).toBe(2);
  await page.keyboard.press('-');
  await expect.poll(() => zoomOf(page)).toBe(1);
  expect(top).toBeGreaterThan(4); // a 21 s sequence: fit is already 66 px per second
});

// Was: the waveform is exactly --c-wave. The lanes were recoloured so audio (teal-grey) and captions (slate-blue) are told
// apart: the waveform is now the timeline's --tl-wave, --c-wave tinted towards the audio token. It is still never the green itself.
test('lanes: the waveform is the calm teal-grey lane colour, never the green audio colour', async ({ page }) => {
  await ready(page);
  const colours = await page.locator('.ed-tl-audio').first().evaluate(el => {
    const probe = (value: string) => { const p = document.createElement('i'); p.style.color = value; el.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; };
    const s = getComputedStyle(el);
    return { color: s.color, bg: s.backgroundColor, lane: probe('var(--tl-wave)'), wave: probe('var(--c-wave)'), audio: probe('var(--c-audio)'), caption: getComputedStyle(document.querySelector('.ed-tl-caption, .ed-tl-run-caption')!).backgroundColor };
  });
  /** rgb(r, g, b) or color(srgb r g b) → channels 0..1. */
  const channels = (c: string) => { const n = c.match(/[\d.]+/g)!.map(Number); return (c.startsWith('color(') ? n : n.map(v => v / 255)).slice(0, 3) as [number, number, number]; };
  expect(colours.color).toBe(colours.lane);
  expect(colours.color).not.toBe(colours.audio);
  expect(colours.color).not.toBe(colours.caption);
  // Teal-grey: between the neutral wave token and the audio green, and far from saturated (channels within 0.25 of each other).
  const [r, g, bl] = channels(colours.color), [wr] = channels(colours.wave), [ar] = channels(colours.audio);
  expect(r).toBeLessThan(wr); expect(r).toBeGreaterThan(ar); expect(g).toBeGreaterThan(r);
  expect(Math.max(r, g, bl) - Math.min(r, g, bl)).toBeLessThan(0.25);
  // Contrast of the waveform against its lane colour is at least 3:1.
  const lum = (c: string) => { const [x, y, z] = channels(c).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!; };
  const [a, b] = [lum(colours.color), lum(colours.bg)];
  expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3);
});

test('fit zoom with four graphic rows: every lane down to A1 is on screen without scrolling; the deepest zoom ticks frames', async ({ page, request }) => {
  const file = await saved(request), c = file.project.clips[0]!;
  const graphics = (['title', 'lower-third', 'callout', 'hook'] as const).map((kind, i) => ({ id: `g${i}`, clipId: c.id, kind, text: `행 ${i + 1}`, startMs: c.inMs + 200 + i * 100, endMs: c.inMs + 2400 }));
  const put = await request.put(`/api/editor/projects/${file.id}`, { headers: { 'x-studio-client': 'web' }, data: { revision: file.revision, project: { ...file.project, graphics } } });
  expect(put.ok()).toBe(true);
  await ready(page);
  await expect(page.locator('.ed-tl-work')).toHaveAttribute('data-graphics', 'true');
  const work = page.locator('.ed-tl-work');
  await expect.poll(() => work.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  const a1 = (await page.locator('.ed-tl-gutter .ed-tl-audio-row').boundingBox())!, w = (await work.boundingBox())!;
  expect(a1.y + a1.height).toBeLessThanOrEqual(w.y + w.height + 1);
  // The slot is as tall as the lanes ask for (--tl-need, measured by the timeline), which four G rows push past the default height.
  const slotEl = page.locator('.ed-timeline-slot'), slot = (await slotEl.boundingBox())!;
  const need = await slotEl.evaluate(el => parseFloat((el as HTMLElement).style.getPropertyValue('--tl-need')));
  const floor = await slotEl.evaluate(el => parseFloat(getComputedStyle(el.closest('.ed-app')!).getPropertyValue('--th-tl')) || 0);
  const gutter = (await page.locator('.ed-tl-gutter').boundingBox())!, rows = await page.locator('.ed-tl-gutter-row').evaluateAll(els => els.reduce((h, el) => h + el.getBoundingClientRect().height, 0));
  expect(rows).toBeGreaterThanOrEqual(4 * 24 + 28 + 76); // four G rows, C1 and V1 at their full heights (A1 on top of that)
  expect(gutter.height).toBeGreaterThanOrEqual(rows);
  expect(need).toBeGreaterThan(floor); // this project does not fit the default timeline height
  expect(slot.height).toBeGreaterThanOrEqual(need);
  expect(slot.height).toBeLessThanOrEqual(need + 1);
  expect(slot.height).toBeLessThanOrEqual(page.viewportSize()!.height * 0.46 + 1);
  // Deepest zoom: minor ticks are one frame apart and labels between seconds are frame numbers.
  const box = (await page.locator('.ed-tl-video-row').first().boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 20);
  await page.keyboard.down('Meta');
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Meta');
  await expect.poll(async () => Math.round((await scaleOf(page)) * 1000 / 30)).toBe(12);
  const minor = await page.locator('.ed-tl-plane').evaluate(el => (el as HTMLElement).style.getPropertyValue('--tl-minor'));
  expect(minor).toContain('33.333');
  await expect(page.locator('.ed-tl-ruler span').filter({ hasText: /^\d+f$/ }).first()).toBeVisible();
});
