import { mkdir } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, persisted, ready, saved, test } from './fixtures.ts';

/** Optional: CONSOLE_SHOTS=<dir> saves 1440/1280 screenshots of the console stopped and playing. */
const shots = process.env.CONSOLE_SHOTS;
const lit = (page: Page, id: string) => page.getByTestId(`cs-meter-${id}`).locator('[data-on]').count();

async function drag(page: Page, testId: string, dy: number) {
  const el = page.getByTestId(testId).locator('[role="slider"]').first();
  const box = (await el.boundingBox())!;
  // Grab the fader cap / knob centre, then move in small steps like a hand would.
  const cap = page.getByTestId(testId).locator('.cs-fader-cap');
  const at = (await cap.count()) ? (await cap.boundingBox())! : box;
  const x = at.x + at.width / 2, y = at.y + at.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x, y + (dy * i) / 10);
  await page.mouse.up();
}

test('console: opens from A1, edits limiter and clip gain through undoable commands, meters follow real playback', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page);
  const before = (await saved(request)).project, clipId = before.clips[0]!.id;
  await expect(page.getByTestId('console-open')).toBeVisible();
  await page.getByTestId('tl-mix-desk').click();
  const con = page.getByTestId('console');
  await expect(con).toBeVisible();
  await expect(page.getByTestId('cs-scribble-clip-scope')).toHaveText('이 클립만');
  await expect(page.getByTestId('cs-scribble-a1-scope')).toHaveText('A1 전체');
  await expect(page.getByTestId('cs-scribble-main-scope')).toHaveText('영상 전체');

  // Stopped: no live light anywhere.
  for (const id of ['clip', 'a1', 'mainL', 'mainR', 'gr']) expect(await lit(page, id), id).toBe(0);
  if (shots) { await mkdir(shots, { recursive: true }); await page.screenshot({ path: `${shots}/console-1440-stopped.png` }); }

  // MAIN limiter: switch on (one command), then drag the ceiling knob down (one command for the gesture).
  await page.getByTestId('cs-main-limiter-on').click();
  await persisted(request, 'coastline', (p) => p.master?.limiterDb === -1);
  await drag(page, 'cs-main-limiter', 60);
  const afterLimit = await persisted(request, 'coastline', (p) => (p.master?.limiterDb ?? 0) < -1);
  const ceiling = afterLimit.master!.limiterDb!;

  // SELECTED CLIP fader: one drag = one set_audio.
  await drag(page, 'cs-clip-fader', 50);
  const afterGain = await persisted(request, 'coastline', (p) => (p.clips.find((c) => c.id === clipId)?.audio?.gainDb ?? 0) < 0);
  expect(afterGain.master?.limiterDb).toBe(ceiling);

  // Undo walks back gesture by gesture: gain, ceiling, limiter on.
  await page.keyboard.press('ControlOrMeta+z');
  await persisted(request, 'coastline', (p) => p.clips.find((c) => c.id === clipId)?.audio?.gainDb === undefined && p.master?.limiterDb === ceiling);
  await page.keyboard.press('ControlOrMeta+z');
  await persisted(request, 'coastline', (p) => p.master?.limiterDb === -1);
  await page.keyboard.press('ControlOrMeta+z');
  await persisted(request, 'coastline', (p) => p.master?.limiterDb === undefined);

  // Drive the limiter for real: ceiling -6 dBFS and the clip at +12 dB, so the preview limiter must reduce.
  await page.getByTestId('cs-main-limiter-on').click();
  const knob = page.getByTestId('cs-main-limiter').locator('[role="slider"]');
  await knob.focus(); await page.keyboard.press('End');
  await persisted(request, 'coastline', (p) => p.master?.limiterDb === -6);
  const fader = page.getByTestId('cs-clip-fader').locator('[role="slider"]');
  await fader.focus(); await page.keyboard.press('Home');
  await persisted(request, 'coastline', (p) => p.clips.find((c) => c.id === clipId)?.audio?.gainDb === 12);

  // Play the starter's synthetic soundtrack: A1 and MAIN light from the Web Audio analysers.
  await page.getByTestId('cs-play').click();
  await expect.poll(() => lit(page, 'mainL'), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect.poll(() => lit(page, 'a1'), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.getByTestId('cs-meter-mainL')).toHaveAttribute('data-live', 'true');
  await expect.poll(() => lit(page, 'gr'), { timeout: 10_000, message: 'limiter gain reduction lights while it works' }).toBeGreaterThan(0);
  if (shots) { await page.waitForTimeout(1500); await page.screenshot({ path: `${shots}/console-1440-playing.png` }); }
  // Pause: dark at once (no signal, no decay animation pretending there is one).
  await page.getByTestId('cs-play').click();
  await expect.poll(() => lit(page, 'mainL')).toBe(0);
  for (const id of ['clip', 'a1', 'mainL', 'mainR']) expect(await lit(page, id), id).toBe(0);

  // Stopped: the screen shows measured numbers from analyze_audio_quality (local FFmpeg on the source audio).
  await page.getByTestId('cs-view-status').click();
  await expect(page.getByTestId('cs-findings').locator('li').first()).toBeVisible({ timeout: 30_000 });
  if (shots) await page.screenshot({ path: `${shots}/console-1440-status.png` });
  await page.getByTestId('cs-view-loud').click();
  await expect(page.getByTestId('cs-src-lufs')).not.toHaveText('–');
  if (shots) await page.screenshot({ path: `${shots}/console-1440-loudness.png` });
  await page.getByTestId('cs-scribble-clip').click();
  await expect(page.getByTestId('cs-page-eq')).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/console-1440-clip-eq.png` });

  if (shots) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: `${shots}/console-1280-stopped.png` });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  // Esc closes the console and leaves the editor where it was.
  await page.keyboard.press('Escape');
  await expect(con).toBeHidden();
});
