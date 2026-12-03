import type { APIRequestContext, Page } from '@playwright/test';
import type { EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { expect, nativeVideo, persisted, saved, scrub, test, ready } from './fixtures.ts';

const headers = { 'x-studio-client': 'web' };
/** Change the saved project through the API (not the UI), like an external tool would. */
async function put(request: APIRequestContext, change: (p: EditorProject) => EditorProject) {
  const file = await saved(request);
  const res = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project: change(structuredClone(file.project)) } });
  expect(res.ok(), `PUT project: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as ProjectFile;
}
const lane = (page: Page, clipId: string) => page.locator(`[data-audio-clip-id="${clipId}"]`);
const gainOf = (page: Page) => nativeVideo(page).evaluate((v: HTMLVideoElement) => Number(v.dataset.gain));
async function openClipTab(page: Page, clipId: string) {
  const shot = page.locator(`[data-clip-id="${clipId}"]`).getByRole('button').first();
  await shot.focus(); await page.keyboard.press('Enter');
  await page.getByTestId('tool-clip').click();
  await expect(page.getByTestId('audio-inspector')).toBeVisible();
}

test('markers and clip audio saved through the API render on the timeline, seek on click and drive the preview gain', async ({ page, request }) => {
  await ready(page);
  const { project } = await put(request, p => {
    const [a, b] = p.clips;
    return { ...p,
      clips: [{ ...a!, audio: { gainDb: 6, fadeInMs: 500 } }, { ...b!, audio: { muted: true, fadeOutMs: 300 } }, ...p.clips.slice(2)],
      markers: [{ id: 'mk-b', clipId: b!.id, atMs: b!.inMs + 500, label: '' }, { id: 'mk-a', clipId: a!.id, atMs: a!.inMs + 1000, label: '첫 장면' }] };
  });
  const [a, b] = project.clips, firstLength = a!.outMs - a!.inMs;
  await page.reload(); await expect(page.locator('[data-clip-id]').first()).toBeVisible();

  // Markers: sequence time, sorted, named, focusable.
  const markers = page.getByTestId('tl-marker');
  await expect(markers).toHaveCount(2);
  await expect(markers.nth(0)).toHaveAttribute('data-ms', '1000');
  await expect(markers.nth(0)).toHaveAttribute('aria-label', '마커: 첫 장면');
  await expect(markers.nth(1)).toHaveAttribute('data-ms', String(firstLength + 500));
  await expect(markers.nth(1)).toHaveAttribute('aria-label', /^마커: \d\d:\d\d:\d\d:\d\d$/);
  await expect(page.getByRole('button', { name: '마커: 첫 장면' })).toBeVisible();

  // Audio lane: gain label, fade wedge as long as the fade, muted clip dimmed and labelled.
  await expect(lane(page, a!.id)).toHaveAttribute('data-gain-db', '6');
  await expect(lane(page, a!.id)).toContainText('+6 dB');
  const wedge = await lane(page, a!.id).locator('.ed-tl-fade-in').boundingBox(), clipBox = await lane(page, a!.id).boundingBox();
  expect(wedge!.width / clipBox!.width).toBeCloseTo(500 / firstLength, 1);
  await expect(lane(page, a!.id).locator('.ed-tl-fade-out')).toHaveCount(0);
  await expect(lane(page, b!.id)).toHaveAttribute('data-muted', 'true');
  await expect(lane(page, b!.id)).toContainText('음소거');
  await expect(lane(page, b!.id)).toHaveCSS('opacity', '0.4');
  await expect(lane(page, b!.id).locator('.ed-tl-fade-out')).toHaveCount(1);

  // The fade-in starts silent before the first play.
  await scrub(page).fill('0');
  await expect.poll(() => gainOf(page)).toBe(0);
  // Click seeks and lights the marker under the playhead.
  await markers.nth(0).click();
  await expect(scrub(page)).toHaveValue('1000');
  await expect(markers.nth(0)).toHaveAttribute('data-current', 'true');
  await expect(markers.nth(1)).not.toHaveAttribute('data-current', 'true');
  await expect.poll(() => gainOf(page)).toBeCloseTo(10 ** (6 / 20), 2);
  // Keyboard: focus + Enter.
  await markers.nth(1).focus(); await page.keyboard.press('Enter');
  await expect(scrub(page)).toHaveValue(String(firstLength + 500));
  await expect.poll(() => gainOf(page)).toBe(0); // muted clip

  // Playing a +6 dB clip keeps playing, at the boosted gain, through Web Audio or capped on the element.
  await markers.nth(0).click();
  await page.getByRole('button', { name: '재생', exact: true }).click();
  await expect.poll(async () => Number(await scrub(page).inputValue()), { timeout: 8000 }).toBeGreaterThan(1250);
  expect(await nativeVideo(page).evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  expect(await gainOf(page)).toBeCloseTo(10 ** (6 / 20), 2);
  const path = await nativeVideo(page).getAttribute('data-audio-path');
  expect(['webaudio', 'element']).toContain(path);
  expect(await nativeVideo(page).evaluate((v: HTMLVideoElement) => v.volume)).toBe(1);
  await page.getByRole('button', { name: '일시 정지', exact: true }).click();

  // The inspector shows what was saved.
  await openClipTab(page, a!.id);
  await expect(page.getByTestId('audio-gain')).toHaveValue('6');
  await expect(page.getByTestId('audio-gain-value')).toHaveText('+6.0 dB');
  await expect(page.getByTestId('audio-fade-in')).toHaveValue('0.5');
  await expect(page.getByTestId('audio-mute')).toHaveAttribute('aria-pressed', 'false');
  // Nothing above edits the document.
  expect((await saved(request)).project).toEqual(project);
});

test('inspector: gain, mute and fades are saved, survive a reload, and each gesture is one undo step', async ({ page, request }) => {
  await ready(page);
  const { project: original, id } = await saved(request);
  const clip = original.clips[0]!, length = clip.outMs - clip.inMs;
  const audio = async (match: (a: NonNullable<EditorProject['clips'][number]['audio']> | undefined) => boolean) =>
    (await persisted(request, id, p => match(p.clips[0]!.audio))).clips[0]!.audio;
  await openClipTab(page, clip.id);
  const gain = page.getByTestId('audio-gain'), readout = page.getByTestId('audio-gain-value');
  // Requires Studio to pass onAudio to ClipPanel (tmp/build/wiring/audio-web.md §1).
  await expect(gain, 'ClipPanel onAudio is wired in Studio').toBeEnabled();
  await expect(readout).toHaveText('0.0 dB');

  await gain.fill('-6');
  expect(await audio(a => a?.gainDb === -6)).toEqual({ gainDb: -6 });
  await expect(readout).toHaveText('−6.0 dB');
  await expect(lane(page, clip.id)).toContainText('−6 dB');

  await page.getByTestId('audio-mute').click();
  expect(await audio(a => a?.muted === true)).toEqual({ gainDb: -6, muted: true });
  await expect(lane(page, clip.id)).toContainText('음소거');

  await page.getByTestId('audio-fade-in').fill('0.5'); await page.keyboard.press('Tab');
  expect(await audio(a => a?.fadeInMs === 500)).toEqual({ gainDb: -6, muted: true, fadeInMs: 500 });
  // A fade longer than the clip is clamped to what the fade-in leaves (max 10 s).
  await page.getByTestId('audio-fade-out').fill('999'); await page.keyboard.press('Tab');
  const fadeOutMs = Math.min(10_000, length - 500);
  const full = { gainDb: -6, muted: true, fadeInMs: 500, fadeOutMs };
  expect(await audio(a => !!a?.fadeOutMs)).toEqual(full);
  await expect(page.getByTestId('audio-fade-out')).toHaveValue((fadeOutMs / 1000).toFixed(1));
  // Only the audio changed.
  expect((await saved(request, id)).project).toEqual({ ...original, clips: [{ ...clip, audio: full }, ...original.clips.slice(1)] });

  // One undo per gesture.
  await page.getByRole('button', { name: '실행 취소' }).click();
  expect(await audio(a => !a?.fadeOutMs)).toEqual({ gainDb: -6, muted: true, fadeInMs: 500 });
  await page.getByRole('button', { name: '다시 실행' }).click();
  expect(await audio(a => !!a?.fadeOutMs)).toEqual(full);

  // A slider drag shows the live value, saves once on release, and is ONE undo step. Near 0 it snaps to 0 dB.
  const box = (await gain.boundingBox())!, y = box.y + box.height / 2;
  const xAt = (db: number) => box.x + 8 + (db + 60) / 72 * (box.width - 16);
  const revision = (await saved(request, id)).revision;
  await page.mouse.move(xAt(-6), y); await page.mouse.down();
  await page.mouse.move(xAt(-30), y, { steps: 4 });
  await expect(readout).not.toHaveText('−6.0 dB');
  expect((await saved(request, id)).revision, 'nothing is saved while dragging').toBe(revision);
  await page.mouse.move(xAt(8), y, { steps: 4 });
  await expect(readout).toHaveText(/^\+\d+\.\d dB$/);
  // Walk left one pixel at a time: the thumb sticks to exactly 0 dB when it gets within half a dB.
  for (let x = Math.round(xAt(8)); x > xAt(-8) && (await readout.textContent()) !== '0.0 dB'; x--) await page.mouse.move(x, y);
  await expect(readout).toHaveText('0.0 dB');
  await page.mouse.up();
  expect(await audio(a => a?.gainDb === undefined)).toEqual({ muted: true, fadeInMs: 500, fadeOutMs });
  await page.getByRole('button', { name: '실행 취소' }).click();
  expect(await audio(a => a?.gainDb === -6)).toEqual(full);

  // Reload: the saved values come back in the inspector and on the lane.
  await page.reload(); await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await openClipTab(page, clip.id);
  await expect(page.getByTestId('audio-gain')).toHaveValue('-6');
  await expect(page.getByTestId('audio-mute')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('audio-fade-in')).toHaveValue('0.5');
  await expect(lane(page, clip.id)).toHaveAttribute('data-muted', 'true');
  await expect(lane(page, clip.id).locator('.ed-tl-fade-in')).toHaveCount(1);

  // Double-click resets the gain; un-muting and clearing the fades removes `audio` entirely.
  await page.getByTestId('audio-mute').click();
  await audio(a => !a?.muted);
  await page.getByTestId('audio-gain').dblclick({ position: { x: 8 + (-6 + 60) / 72 * (box.width - 16), y: box.height / 2 } });
  await audio(a => a?.gainDb === undefined && !a?.muted);
  await page.getByTestId('audio-fade-in').fill('0'); await page.keyboard.press('Tab');
  await audio(a => !a?.fadeInMs);
  await page.getByTestId('audio-fade-out').fill('0'); await page.keyboard.press('Tab');
  await persisted(request, id, p => p.clips[0]!.audio === undefined);
  expect((await saved(request, id)).project).toEqual(original);
});
