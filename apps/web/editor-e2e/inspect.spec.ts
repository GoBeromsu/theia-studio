/**
 * Clip inspector E2E on the real web + real server: channel strip, colour and fades are written as commands, saved
 * through the API, survive a reload and undo one gesture at a time.
 */
import type { Page } from '@playwright/test';
import { expect, persisted, saved, test, ready } from './fixtures.ts';

async function openClipTab(page: Page, clipId: string) {
  const shot = page.locator(`[data-clip-id="${clipId}"]`).getByRole('button').first();
  await shot.focus(); await page.keyboard.press('Enter');
  await page.getByTestId('tool-clip').click();
  await expect(page.getByTestId('clip-inspector')).toBeVisible();
  await expect(page.getByTestId('audio-inspector')).toBeVisible();
}
const num = async (page: Page, id: string, value: string) => { const f = page.getByTestId(`${id}-n`); await f.fill(value); await f.press('Enter'); };
const seconds = async (page: Page, id: string, value: string) => { await page.getByTestId(id).fill(value); await page.keyboard.press('Tab'); };

test('channel strip, grade, look and fades save as commands, come back after a reload and undo per gesture', async ({ page, request }) => {
  await ready(page);
  const { project: original, id } = await saved(request);
  const clip = original.clips[0]!;
  const first = async (match: (c: typeof clip) => boolean) => (await persisted(request, id, p => match(p.clips[0]!))).clips[0]!;
  await openClipTab(page, clip.id);

  // Every control teaches on hover.
  await page.getByTestId('fx-hpf-hz').hover();
  await expect(page.locator('[data-ui="teach"]')).toContainText('웅웅거림');
  await page.mouse.move(0, 0);

  // High-pass: the switch turns the stage on at its default, the number field sets the corner.
  await page.getByTestId('fx-hpf-on').click();
  expect((await first(c => c.audio?.fx?.hpfHz === 80)).audio).toEqual({ fx: { hpfHz: 80 } });
  await num(page, 'fx-hpf-hz', '120');
  await first(c => c.audio?.fx?.hpfHz === 120);
  await expect(page.getByTestId('stage-hpf')).toHaveAttribute('data-on', 'true');

  // Compressor on (defaults), then one value.
  await page.getByTestId('fx-comp-on').click();
  await first(c => c.audio?.fx?.comp?.ratio === 3);
  await num(page, 'fx-comp-threshold-db', '-24');
  expect((await first(c => c.audio?.fx?.comp?.thresholdDb === -24)).audio).toEqual({ fx: { hpfHz: 120, comp: { thresholdDb: -24, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 0 } } });
  await expect(page.getByTestId('eq-curve')).toBeVisible();
  await expect(page.getByTestId('comp-gr')).toBeVisible();

  // Volume keeps the chain (the fx-dropping bug).
  await page.getByTestId('audio-gain').fill('-3');
  expect((await first(c => c.audio?.gainDb === -3)).audio?.fx?.hpfHz).toBe(120);

  // Colour: a keyboard step on the slider is one edit; a look; the scopes switch.
  await page.getByTestId('grade-exposure').getByRole('slider').focus();
  await page.keyboard.press('ArrowRight');
  await first(c => c.grade?.exposure === 0.05);
  await num(page, 'grade-contrast', '12');
  await page.getByTestId('look-warm-film').click();
  const graded = await first(c => c.look === 'warm-film');
  expect(graded.grade).toEqual({ exposure: 0.05, contrast: 12 });
  await expect(page.getByTestId('look-warm-film')).toHaveAttribute('aria-checked', 'true');
  for (const kind of ['parade', 'vector', 'histogram', 'waveform']) {
    await page.getByTestId(`scope-${kind}`).click();
    await expect(page.getByTestId('scope-canvas')).toHaveAttribute('data-kind', kind);
  }

  // Fades: together = picture and sound in ONE step.
  await expect(page.getByTestId('fade-apart')).toHaveAttribute('aria-checked', 'false');
  await seconds(page, 'video-fade-in', '0.5');
  const faded = await first(c => c.videoFade?.inMs === 500);
  expect(faded.videoFade).toEqual({ inMs: 500 });
  expect(faded.audio).toMatchObject({ gainDb: -3, fadeInMs: 500 });
  await page.getByRole('button', { name: '실행 취소' }).click();
  const unfaded = await first(c => c.videoFade === undefined);
  expect(unfaded.audio?.fadeInMs, 'one undo removes both fades').toBeUndefined();
  expect(unfaded.look).toBe('warm-film');
  await page.getByRole('button', { name: '다시 실행' }).click();
  const expected = await first(c => c.videoFade?.inMs === 500);

  // Master: the inspector points to the console; its MAIN strip turns the limiter on at -1 dB.
  await page.getByTestId('audio-scope').getByRole('radio', { name: '마스터' }).click();
  await page.getByTestId('master-open-console').click();
  await page.getByTestId('cs-main-limiter-on').click();
  await persisted(request, id, p => p.master?.limiterDb === -1);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('console')).toBeHidden();
  await page.getByTestId('audio-scope').getByRole('radio', { name: '클립' }).click();

  // Reload: everything comes back on the controls.
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await page.reload(); await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await openClipTab(page, clip.id);
  await expect(page.getByTestId('fx-hpf-hz-n')).toHaveValue('120');
  await expect(page.getByTestId('fx-comp-threshold-db-n')).toHaveValue('−24.0');
  await expect(page.getByTestId('stage-comp')).toHaveAttribute('data-on', 'true');
  await expect(page.getByTestId('audio-gain')).toHaveValue('-3');
  await expect(page.getByTestId('grade-contrast-n')).toHaveValue('12');
  await expect(page.getByTestId('look-warm-film')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('video-fade-in')).toHaveValue('0.5');
  expect((await saved(request, id)).project.clips[0]).toEqual(expected);

  // After the reload an edit is still one undo step back to the saved state.
  await page.getByTestId('look-none').click();
  await first(c => c.look === undefined);
  await page.getByTestId('fx-hpf-on').click();
  await first(c => c.audio?.fx?.hpfHz === undefined);
  await page.getByRole('button', { name: '실행 취소' }).click();
  await first(c => c.audio?.fx?.hpfHz === 120);
  await page.getByRole('button', { name: '실행 취소' }).click();
  expect(await first(c => c.look === 'warm-film')).toEqual(expected);
});
