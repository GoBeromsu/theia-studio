import type { APIRequestContext, Page } from '@playwright/test';
import type { EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { expect, persisted, saved, scrub, test, ready } from './fixtures.ts';

const headers = { 'x-studio-client': 'web' };
async function withOverlay(page: Page, request: APIRequestContext, extra: Partial<EditorProject> = {}) {
  await ready(page);
  const file = await saved(request);
  const project: EditorProject = { ...file.project, overlays: [{ id: 'ov1', assetId: 'shore-2', lane: 2, startMs: 1000, inMs: 0, outMs: 3000, x: 0.5, y: 0.5, scale: 0.3 }], ...extra };
  const res = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project } });
  expect(res.ok(), `PUT project: ${res.status()} ${await res.text()}`).toBe(true);
  await page.reload(); await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  return (await res.json() as ProjectFile);
}
const clip = (page: Page) => page.locator('[data-testid="tl-overlay"][data-overlay-id="ov1"]');
const picture = (page: Page) => page.locator('[data-testid="mon-overlay"][data-overlay-id="ov1"]');
const ov = (p: EditorProject) => p.overlays?.find(o => o.id === 'ov1');

test('no overlays: V4, V3, V2 stay out of sight until used; "all tracks" shows them as thin empty tracks; there is no overlay picture', async ({ page }) => {
  await ready(page);
  await expect(page.getByTestId('tl-overlay-lane')).toHaveCount(0);
  await page.getByTestId('tl-all-tracks').click();
  await expect(page.locator('[data-testid="tl-overlay-lane"][data-empty]')).toHaveCount(3);
  await page.getByTestId('tl-all-tracks').click();
  await expect(page.getByTestId('tl-overlay-lane')).toHaveCount(0);
  await expect(page.getByTestId('tl-overlay')).toHaveCount(0);
  await expect(page.getByTestId('mon-overlay')).toHaveCount(0);
});

test('overlay lane: the clip sits on V2 above the graphics, moves and trims with one undo step each, Delete removes it', async ({ page, request }) => {
  const { id } = await withOverlay(page, request);
  await expect(page.getByRole('group', { name: 'V2 비디오 트랙' })).toBeVisible();
  await expect(page.getByTestId('tl-overlay-lane')).toHaveCount(1); // only the track in use; V3 and V4 are not drawn
  const c = clip(page);
  await expect(c).toHaveAttribute('data-start-ms', '1000');
  const lane = (await page.locator('[data-testid="tl-overlay-lane"][data-lane="2"]').boundingBox())!, video = (await page.locator('.ed-tl-video-row').last().boundingBox())!;
  expect(lane.y).toBeLessThan(video.y);
  // Move right.
  const box = (await c.boundingBox())!, y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 90, y, { steps: 6 }); await page.mouse.up();
  const moved = await persisted(request, id, p => (ov(p)?.startMs ?? 0) > 1000);
  expect(ov(moved)).toMatchObject({ inMs: 0, outMs: 3000, lane: 2 });
  // Trim the end.
  const b2 = (await c.boundingBox())!;
  await page.mouse.move(b2.x + b2.width - 2, y); await page.mouse.down();
  await page.mouse.move(b2.x + b2.width - 40, y, { steps: 6 }); await page.mouse.up();
  const trimmed = await persisted(request, id, p => (ov(p)?.outMs ?? 3000) < 3000);
  expect(ov(trimmed)!.startMs).toBe(ov(moved)!.startMs);
  await page.getByRole('button', { name: '실행 취소' }).click();
  await persisted(request, id, p => ov(p)?.outMs === 3000 && ov(p)?.startMs === ov(moved)!.startMs);
  // Delete with the keyboard.
  await c.focus(); await page.keyboard.press('Delete');
  await persisted(request, id, p => !p.overlays?.length);
  await expect(page.getByTestId('tl-overlay')).toHaveCount(0);
});

test('monitor: the overlay plays in sync; the selected one has a frame to drag, a corner to scale and arrow keys to nudge', async ({ page, request }) => {
  const { id } = await withOverlay(page, request);
  await scrub(page).fill('500');
  await expect(picture(page)).toHaveCount(0);
  await scrub(page).fill('2000');
  await expect(picture(page)).toBeVisible();
  await expect.poll(() => picture(page).evaluate((v: HTMLVideoElement) => Math.round(v.currentTime * 10))).toBe(10);
  const out = (await page.locator('.ed-mon-output').boundingBox())!;
  const pic = (await picture(page).boundingBox())!;
  expect(Math.abs(pic.width - out.width * 0.3)).toBeLessThan(2);
  expect(Math.abs(pic.x + pic.width / 2 - (out.x + out.width / 2))).toBeLessThan(2);
  // Select it by pressing the picture, then drag the frame.
  await picture(page).click();
  const frame = page.getByTestId('mon-overlay-box');
  await expect(frame).toBeVisible();
  await expect(clip(page)).toHaveClass(/ed-tl-ov-selected/);
  if (process.env.STUDIO_E2E_SHOTS) await page.screenshot({ path: `${process.env.STUDIO_E2E_SHOTS}-overlay.png` });
  const revision = (await saved(request, id)).revision;
  const f = (await frame.boundingBox())!;
  await page.mouse.move(f.x + f.width / 2, f.y + f.height / 2); await page.mouse.down();
  await page.mouse.move(f.x + f.width / 2 + out.width * 0.2, f.y + f.height / 2 - out.height * 0.1, { steps: 8 });
  expect((await saved(request, id)).revision, 'nothing is saved while dragging').toBe(revision);
  await page.mouse.up();
  const dragged = await persisted(request, id, p => (ov(p)?.x ?? 0.5) !== 0.5);
  expect(ov(dragged)!.x).toBeCloseTo(0.7, 1); expect(ov(dragged)!.y).toBeCloseTo(0.4, 1); expect(ov(dragged)!.scale).toBe(0.3);
  // Corner: scale keeps the centre.
  const handle = frame.locator('[data-handle="se"]'), h = (await handle.boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2); await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 - out.width * 0.05, h.y, { steps: 6 }); await page.mouse.up();
  const scaled = await persisted(request, id, p => (ov(p)?.scale ?? 0.3) < 0.29);
  expect(ov(scaled)!.scale).toBeCloseTo(0.2, 1); expect(ov(scaled)!.x).toBe(ov(dragged)!.x);
  // Arrow keys: 1 % each.
  await frame.focus(); await page.keyboard.press('ArrowLeft');
  const nudged = await persisted(request, id, p => ov(p)?.x !== ov(scaled)!.x);
  expect(ov(nudged)!.x).toBeCloseTo(ov(scaled)!.x - 0.01, 4);
  // Playback: the overlay follows the program clock.
  await page.getByRole('button', { name: '재생', exact: true }).click();
  await expect.poll(() => picture(page).evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 1.1).catch(() => false), { intervals: [50, 100] }).toBe(true);
  await page.getByRole('button', { name: '일시 정지', exact: true }).click();
});

test('monitor: grade is an SVG filter from the contract maths, a video fade dims the picture, opacity and fades apply to the overlay', async ({ page, request }) => {
  await ready(page);
  const file = await saved(request);
  const [first, ...rest] = file.project.clips;
  const project: EditorProject = { ...file.project, clips: [{ ...first!, grade: { exposure: 0.5, saturation: -100 }, videoFade: { inMs: 1000 } }, ...rest],
    overlays: [{ id: 'ov1', assetId: 'shore-2', lane: 3, startMs: 1000, inMs: 0, outMs: 3000, x: 0.5, y: 0.5, scale: 0.3, opacity: 0.5, fadeInMs: 1000 }] };
  const res = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project } });
  expect(res.ok(), `PUT project: ${res.status()} ${await res.text()}`).toBe(true);
  await page.reload(); await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  const video = page.locator('video.ed-mon-video');
  await scrub(page).fill('500');
  await expect(video).toHaveAttribute('data-graded', 'true');
  const filter = page.getByTestId('mon-grade');
  expect(await filter.getAttribute('color-interpolation-filters')).toBe('sRGB');
  expect(await filter.locator('feColorMatrix').count()).toBe(1); // saturation
  expect(await video.evaluate(v => getComputedStyle(v).filter)).toContain('url(');
  // Half-way through the 1 s fade-in the picture is at half brightness over black.
  expect(Number(await video.evaluate(v => getComputedStyle(v).opacity))).toBeCloseTo(0.5, 1);
  await scrub(page).fill('1500');
  expect(Number(await video.evaluate(v => getComputedStyle(v).opacity))).toBe(1);
  expect(Number(await picture(page).evaluate(v => getComputedStyle(v).opacity))).toBeCloseTo(0.25, 1);
  await scrub(page).fill('2500');
  expect(Number(await picture(page).evaluate(v => getComputedStyle(v).opacity))).toBeCloseTo(0.5, 2);
  // The second clip has no grade: no filter.
  await scrub(page).fill(String(first!.outMs - first!.inMs + 500));
  await expect(video).not.toHaveAttribute('data-graded', 'true');
});

test('drop: a video dragged from the media panel onto V2 becomes a FULL-FRAME clip at the drop time; picture-in-picture is a menu preset', async ({ page, request }) => {
  await ready(page);
  const { id } = await saved(request);
  // The upper tracks are not drawn until needed; they open while a video asset is dragged.
  await expect(page.getByTestId('tl-overlay-lane')).toHaveCount(0);
  await page.evaluate(() => {
    const dt = new DataTransfer(); dt.setData('application/x-studio-asset', 'shore-3');
    (window as unknown as { __dt: DataTransfer }).__dt = dt;
    document.body.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
  });
  const lane = page.locator('[data-testid="tl-overlay-lane"][data-lane="2"]');
  await expect(lane).toBeVisible();
  await expect(page.locator('[data-testid="tl-overlay-lane"][data-lane="3"]')).toBeVisible();
  const box = (await lane.boundingBox())!, plane = (await page.locator('.ed-tl-plane').boundingBox())!;
  const x = plane.x + plane.width * 0.25;
  await lane.evaluate((el, at) => {
    const dt = (window as unknown as { __dt: DataTransfer }).__dt, init = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: at.x, clientY: at.y };
    el.dispatchEvent(new DragEvent('dragover', init)); el.dispatchEvent(new DragEvent('drop', init));
  }, { x, y: box.y + box.height / 2 });
  const next = await persisted(request, id, p => p.overlays?.length === 1);
  const o = next.overlays![0]!;
  expect(o).toMatchObject({ assetId: 'shore-3', lane: 2, inMs: 0, scale: 1, x: 0.5, y: 0.5, fit: 'contain' });
  expect(o.startMs).toBeGreaterThan(3000); expect(o.startMs).toBeLessThan(8000);
  await expect(page.locator('[data-testid="tl-overlay"]')).toHaveCount(1);
  expect(next.clips).toHaveLength(3); // nothing was appended to the sequence
  // The picture-in-picture preset from the clip menu: corner, 30 %.
  await page.locator('[data-testid="tl-overlay"]').click({ button: 'right' });
  await page.getByTestId('tl-overlay-pip').click();
  const pip = (await persisted(request, id, p => p.overlays?.[0]?.scale === 0.3)).overlays![0]!;
  expect(pip.fit).toBeUndefined(); expect(pip.x).toBeGreaterThan(0.8); expect(pip.y).toBeGreaterThan(0.8);
});
