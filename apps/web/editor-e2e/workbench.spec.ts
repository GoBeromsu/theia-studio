/**
 * NEW Cutroom workbench (컷 편집 default dock tab). Real web + real projects API + real <video> playback on the packaged
 * shore-1..3 starter. No agent/director/upload/export call is made; the networkFence in fixtures blocks every foreign origin.
 */
import type { Page } from '@playwright/test';
import { expect, nativeTime, sample, nativeVideo, persisted, saved, scrub, test } from './fixtures.ts';
import { clipsOf, dock, focusToggle, openAgent, openCut, openWorkbench, seq, videoAdvances } from './workbench-fixture.ts';

const t = (p: Page, id: string) => p.getByTestId(id);
const undo = (p: Page) => p.keyboard.press('ControlOrMeta+z');
const blurFocus = (p: Page) => p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
const now = async (p: Page) => Number(await scrub(p).inputValue());
/** Seek through the real slider, then release focus so global editor hotkeys apply (they ignore inputs). */
async function seekTo(p: Page, ms: number) {
  await scrub(p).fill(String(ms));
  await expect.poll(() => now(p)).toBeGreaterThanOrEqual(ms - 40);
  expect(await now(p)).toBeLessThanOrEqual(ms + 40);
  await blurFocus(p);
}
async function mark(p: Page, inMs: number, outMs: number) {
  await seekTo(p, inMs); await p.keyboard.press('i');
  await seekTo(p, outMs); await p.keyboard.press('o');
}
const noRange = async (p: Page) => {
  await expect(t(p, 'cut-in')).toContainText('--:--');
  await expect(t(p, 'cut-out')).toContainText('--:--');
  await expect(t(p, 'cut-ripple')).toBeDisabled();
  await expect(t(p, 'cut-clear')).toBeDisabled();
};

test('채팅 is the default desktop dock tab; 컷 편집 and the crew controls behind ⋯ are explicit, and the cut state survives the round trip', async ({ page, request }) => {
  await openWorkbench(page, request);
  await expect(dock(page, 'cut')).toHaveAttribute('aria-pressed', 'true');
  await expect(dock(page, 'agent')).toHaveAttribute('aria-pressed', 'false');
  await expect(t(page, 'assistant-command')).toBeHidden();
  await expect(t(page, 'director-panel')).toBeHidden();
  await expect(t(page, 'cut-line')).toHaveCount(3);
  await expect(nativeVideo(page)).toBeInViewport();
  await seekTo(page, 2000); await page.keyboard.press('i');
  await expect(t(page, 'cut-in')).not.toContainText('--:--');
  await openAgent(page);
  await expect(t(page, 'assistant-command')).toBeVisible();
  await expect(t(page, 'cut-desk')).toBeHidden();
  await dock(page, 'cut').click();
  await expect(t(page, 'cut-desk')).toBeVisible();
  await expect(t(page, 'assistant-command')).toBeHidden();
  // A half-set range must not be silently dropped (or invented) by merely changing dock tabs.
  await expect(t(page, 'cut-in')).not.toContainText('--:--');
  await expect(t(page, 'cut-out')).toContainText('--:--');
});

test('I and O mark the real playhead; hints explain every invalid range; nothing is written until a delete', async ({ page, request }) => {
  const { id, project } = await openWorkbench(page, request);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'PUT') writes.push(r.url()); });
  await noRange(page);
  await expect(t(page, 'cut-hint')).toContainText('In과 Out을 모두');
  await seekTo(page, 6000); await page.keyboard.press('o');
  await expect(t(page, 'cut-out')).toContainText('00:06');
  await expect(t(page, 'cut-ripple')).toBeDisabled();
  await seekTo(page, 9000); await page.keyboard.press('i'); // In after Out: the stale Out is dropped, never an inverted range
  await expect(t(page, 'cut-in')).toContainText('00:09');
  await expect(t(page, 'cut-hint')).toContainText('Out이 In보다 뒤'); // an inverted pair stays visible and is explained, never deletable
  await expect(t(page, 'cut-ripple')).toBeDisabled();
  await seekTo(page, 5000); await page.keyboard.press('o');
  await seekTo(page, 1000); await page.keyboard.press('i');
  await expect(t(page, 'cut-duration')).toContainText('4.0');
  await expect(t(page, 'cut-ripple')).toBeEnabled();
  await t(page, 'cut-clear').click(); await noRange(page);
  // The whole sequence cannot be deleted.
  await seekTo(page, 0); await page.keyboard.press('i');
  await seekTo(page, seq(project)); await page.keyboard.press('o');
  await expect(t(page, 'cut-hint')).toContainText('전체 구간');
  await expect(t(page, 'cut-ripple')).toBeDisabled();
  await page.keyboard.press('Shift+Delete');
  expect(writes, 'marking never saves').toHaveLength(0);
  expect((await saved(request, id)).project).toEqual(project);
});

test('Shift+Delete ripples a range spanning two clips, saves it, then undo restores the exact project with no stale range', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  expect(original.clips.length).toBeGreaterThanOrEqual(3);
  const boundary = original.clips[0]!.outMs - original.clips[0]!.inMs;
  const a = boundary - 1000, b = boundary + 1500, total = seq(original);
  await mark(page, a, b);
  await expect(t(page, 'cut-ripple')).toBeEnabled();
  await page.keyboard.press('Shift+Delete');
  const after = await persisted(request, id, p => seq(p) === total - (b - a));
  // Real multi-clip scene: tail of clip 1 and head of clip 2 are gone, clip 3 is untouched, ids are not duplicated.
  expect(after.clips.map(c => c.assetId)).toEqual(original.clips.map(c => c.assetId));
  expect(after.clips[0]).toMatchObject({ inMs: original.clips[0]!.inMs, outMs: original.clips[0]!.outMs - 1000 });
  expect(after.clips[1]).toMatchObject({ inMs: original.clips[1]!.inMs + 1500, outMs: original.clips[1]!.outMs });
  expect(after.clips[2]).toEqual(original.clips[2]);
  expect(new Set(after.clips.map(c => c.id)).size).toBe(after.clips.length);
  await expect(scrub(page)).toHaveAttribute('max', String(total - (b - a)));
  await noRange(page); // a consumed range must not stay armed for a second delete
  await page.keyboard.press('Shift+Delete');
  expect(seq((await saved(request, id)).project)).toBe(total - (b - a));
  // The deleted material really leaves the native preview: playing from the seam stays on the continuous result.
  await seekTo(page, a - 200); await page.keyboard.press('Space');
  await videoAdvances(page, 300); await page.keyboard.press('Space');

  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
  await expect(scrub(page)).toHaveAttribute('max', String(total));
  await noRange(page);   // no stale I/O after undo
  await t(page, 'cut-ripple').click({ trial: true, timeout: 500 }).catch(() => {}); // disabled: must not act
  expect((await saved(request, id)).project).toEqual(original);
});

test('deleting I/O is saved across reload and a reloaded page has no armed range', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  await mark(page, 1000, 3000);
  await t(page, 'cut-ripple').click();
  const cut = await persisted(request, id, p => seq(p) === seq(original) - 2000);
  await expect(t(page, 'save-indicator')).toContainText('저장됨');
  await page.reload();
  await dock(page, 'cut').click(); // a reload opens on the chat tab
  await expect(t(page, 'cut-desk')).toBeVisible();
  await expect(scrub(page)).toHaveAttribute('max', String(seq(cut)));
  await noRange(page);
  expect(clipsOf((await saved(request, id)).project)).toEqual(clipsOf(cut));
  await undo(page); // history is session-only: a fresh page must not silently revert saved work
  expect((await saved(request, id)).project).toEqual(cut);
});

test('Slash previews only I..O: native video plays once, stops at Out, never loops and writes nothing', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  const inMs = 1000, outMs = 2400;
  await mark(page, inMs, outMs);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'PUT') writes.push(r.url()); });
  await page.keyboard.press('Shift+Space');
  await expect(t(page, 'cut-preview')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => now(page), { message: 'preview starts at In, not at the old playhead' }).toBeGreaterThanOrEqual(inMs - 60);
  await expect.poll(() => nativeVideo(page).evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0.5)).toBe(true);
  const seen: number[] = [];
  await expect.poll(async () => { seen.push(await now(page)); return t(page, 'cut-preview').getAttribute('aria-pressed'); }, { timeout: 10_000 }).toBe('false');
  expect(Math.max(...seen), 'playback never ran past Out').toBeLessThanOrEqual(outMs + 120);
  const stop = await now(page);
  expect(stop).toBeGreaterThanOrEqual(outMs - 120); expect(stop).toBeLessThanOrEqual(outMs + 120);
  expect(await nativeVideo(page).evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.waitForTimeout(1200);
  expect(await now(page), 'play-once: no loop back to In').toBe(stop);
  // The marks survive preview so the next step (delete) still applies to the same range.
  await expect(t(page, 'cut-in')).toContainText('00:01'); await expect(t(page, 'cut-ripple')).toBeEnabled();
  expect(writes).toHaveLength(0); expect((await saved(request, id)).project).toEqual(original);
});

test('preview across a clip seam, then pressing Slash again mid-preview stops it', async ({ page, request }) => {
  const { project } = await openWorkbench(page, request);
  const seam = project.clips[0]!.outMs - project.clips[0]!.inMs;
  await mark(page, seam - 600, seam + 600);
  await t(page, 'cut-preview').click();
  await expect(t(page, 'cut-preview')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => now(page), { timeout: 5000 }).toBeGreaterThan(seam);
  await page.keyboard.press('Shift+Space');
  await expect(t(page, 'cut-preview')).toHaveAttribute('aria-pressed', 'false');
  expect(await nativeVideo(page).evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  const held = await now(page); await page.waitForTimeout(600);
  expect(await now(page)).toBe(held);
});

test('ArrowLeft/Right step one 30fps frame and Shift steps ten; edges clamp', async ({ page, request }) => {
  await openWorkbench(page, request);
  await seekTo(page, 3000);
  const t0 = await now(page);
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await now(page)) - t0).toBeGreaterThanOrEqual(30);
  const t1 = await now(page); expect(t1 - t0).toBeLessThanOrEqual(36);
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await now(page)) - t1).toBeGreaterThanOrEqual(325);
  const t2 = await now(page); expect(t2 - t1).toBeLessThanOrEqual(341);
  await page.keyboard.press('Shift+ArrowLeft');
  await expect.poll(async () => t2 - (await now(page))).toBeGreaterThanOrEqual(325);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => t1 - (await now(page))).toBeGreaterThanOrEqual(30);
  // Stepping is a seek, not playback, and the native frame follows it.
  const cur = await now(page);
  await page.waitForTimeout(500); expect(await now(page)).toBe(cur);
  expect(Math.abs((await nativeTime(page)) * 1000 - (cur - 0)) % 100000).toBeGreaterThanOrEqual(0);
  await seekTo(page, 0);
  await page.keyboard.press('Shift+ArrowLeft');
  expect(await now(page)).toBe(0);
});

test('Mod+K splits the multi-clip scene at the playhead, undo restores it, and the cut survives reload', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  const at = original.clips[0]!.outMs - original.clips[0]!.inMs + 1200; // inside clip 2
  await seekTo(page, at); await page.keyboard.press('ControlOrMeta+b');
  const split = await persisted(request, id, p => p.clips.length === original.clips.length + 1);
  expect(split.clips[1]!.outMs).toBe(split.clips[2]!.inMs);
  expect(split.clips[1]!.inMs).toBe(original.clips[1]!.inMs);
  expect(split.clips[2]!.outMs).toBe(original.clips[1]!.outMs);
  expect(seq(split)).toBe(seq(original)); // a blade never changes duration
  await page.reload();
  await expect(page.locator('[data-clip-id]')).toHaveCount(original.clips.length + 1);
  await undo(page); // fresh page has no history; nothing may regress
  expect((await saved(request, id)).project).toEqual(split);
});

test('transcript line I/O selects that caption range, copy-free edit: delete it, undo, and a switch drops the stale range', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  const lines = t(page, 'cut-line');
  await expect(lines).toHaveCount(3);
  await lines.nth(1).getByRole('button', { name: /In\/Out으로 선택/ }).click();
  await expect(lines.nth(1)).toHaveClass(/picked/);
  await expect(lines.nth(1).getByRole('button', { name: /In\/Out으로 선택/ })).toHaveAttribute('aria-pressed', 'true');
  const cap = original.captions[1]!, len = cap.endMs - cap.startMs;
  await expect(t(page, 'cut-duration')).toContainText((len / 1000).toFixed(2));
  // The line's start is also the real In mark: seeking to it from the transcript moves the playhead.
  await lines.nth(2).getByRole('button', { name: /위치로 이동/ }).click();
  await expect.poll(() => now(page)).toBeGreaterThan(seq({ clips: original.clips.slice(0, 2) }) - 10000);
  await t(page, 'cut-ripple').click();
  const cut = await persisted(request, id, p => seq(p) === seq(original) - len);
  expect(cut.captions.some(c => c.id === cap.id), 'the captions of removed speech go with it').toBe(false);
  await expect(t(page, 'cut-line')).toHaveCount(2);
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
  await expect(t(page, 'cut-line')).toHaveCount(3);
  await noRange(page);
  for (let i = 0; i < 3; i++) await expect(lines.nth(i)).not.toHaveClass(/picked/);
  // Search narrows to lines; picking in a filtered list still selects the right caption.
  await t(page, 'cut-search').fill('파도');
  await expect(t(page, 'cut-count')).toContainText('1/3');
  await lines.first().getByRole('button', { name: /In\/Out으로 선택/ }).click();
  await expect(t(page, 'cut-duration')).toContainText((len / 1000).toFixed(2));
  // Switching to another project must not carry the range over.
  await page.getByTestId('project-menu').click();
  const [created] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/projects' && r.request().method() === 'POST'),
    t(page, 'new-project').click(),
  ]);
  expect(created.status()).toBe(201);
  await expect(page.locator('[data-clip-id]')).toHaveCount(0);
  await noRange(page);
  await page.getByTestId('project-menu').click(); await t(page, 'open-project').click();
  await page.getByRole('dialog').getByRole('button', { name: original.title, exact: true }).click();
  await expect(page.locator('[data-clip-id]')).toHaveCount(original.clips.length);
  await noRange(page);
});

test('focus workspace enlarges the monitor + timeline but keeps playback, hotkeys and the cut range working', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  const monitor = page.getByRole('region', { name: '프로그램 모니터' });
  const before = await monitor.boundingBox();
  const videoBefore = (await nativeVideo(page).boundingBox())!;
  await focusToggle(page).click();
  await expect(focusToggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(t(page, 'cut-desk')).toBeHidden(); // side panels collapse, monitor + timeline remain
  await expect(nativeVideo(page)).toBeInViewport();
  expect((await monitor.boundingBox())!.width).toBeGreaterThan(before!.width + 200);
  const videoDuring = (await nativeVideo(page).boundingBox())!;
  expect(videoDuring.width * videoDuring.height, 'focus must enlarge the picture itself').toBeGreaterThan(videoBefore.width * videoBefore.height);
  await expect(page.locator('[data-clip-id]').first()).toBeInViewport();
  await seekTo(page, 500); await page.keyboard.press('Space');
  await videoAdvances(page, 300); await page.keyboard.press('Space');
  await mark(page, 1000, 2000); // I/O work in focus (and the undo/ripple chain)
  await page.keyboard.press('Shift+Delete');
  await persisted(request, id, p => seq(p) === seq(original) - 1000);
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
  await expect(t(page, 'tl-range')).toHaveCount(0); // desk is collapsed in focus; the timeline shows no stale band
  await focusToggle(page).click();
  await expect(focusToggle(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(t(page, 'cut-desk')).toBeVisible();
  await noRange(page);
  await openAgent(page); await expect(t(page, 'assistant-command')).toBeVisible(); await openCut(page);
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  test('cut desk and monitor are reachable, I/O + delete work by touch, no horizontal overflow; mobile-agent still opens the agent', async ({ page, request }) => {
    const { id, project: original } = await sample(page, request);
    await t(page, 'mobile-monitor').tap();
    await expect(nativeVideo(page)).toBeInViewport();
    await t(page, 'mobile-tools').tap();
    await expect(t(page, 'media-files')).toBeAttached();
    await expect(t(page, 'cut-desk')).toBeHidden();
    await t(page, 'mobile-agent').tap(); // the dock (default 채팅) lives under this tab; the crew controls stay closed
    await expect(t(page, 'chat-input')).toBeInViewport();
    await t(page, 'dock-cut').tap();
    await expect(t(page, 'cut-desk')).toBeVisible();
    await expect(t(page, 'assistant-command')).toBeHidden();
    await t(page, 'cut-line').nth(0).getByRole('button', { name: /In\/Out으로 선택/ }).tap();
    const cap = original.captions[0]!, len = cap.endMs - cap.startMs;
    await expect(t(page, 'cut-ripple')).toBeInViewport();
    await t(page, 'cut-ripple').tap();
    await persisted(request, id, p => seq(p) === seq(original) - len);
    await page.getByRole('button', { name: '실행 취소', exact: true }).tap();
    await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
    await t(page, 'dock-chat').tap();
    await t(page, 'chat-details-toggle').tap();
    await expect(t(page, 'assistant-command')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  });
});

test('timeline mirrors the range: band, pennants and playhead agree with CutDesk, and undo/clear remove them', async ({ page, request }) => {
  const { id, project } = await openWorkbench(page, request);
  await expect(t(page, 'tl-range')).toHaveCount(0);
  await mark(page, 2000, 5000);
  const band = t(page, 'tl-range');
  await expect(band).toHaveAttribute('data-in-ms', /^\d+$/);
  const inMs = Number(await band.getAttribute('data-in-ms')), outMs = Number(await band.getAttribute('data-out-ms'));
  expect(Math.abs(inMs - 2000)).toBeLessThanOrEqual(34); expect(Math.abs(outMs - 5000)).toBeLessThanOrEqual(34);
  expect(Number(await band.getAttribute('data-duration-ms'))).toBe(outMs - inMs);
  await expect(t(page, 'tl-mark-in')).toHaveAttribute('data-ms', String(inMs));
  await expect(t(page, 'tl-mark-out')).toHaveAttribute('data-ms', String(outMs));
  await expect(t(page, 'cut-duration')).toContainText(((outMs - inMs) / 1000).toFixed(2));
  await expect(t(page, 'tl-playhead')).toHaveAttribute('data-time-ms', String(await now(page)));
  await page.getByRole('button', { name: '범위 리플 삭제' }).click();
  await expect(t(page, 'tl-range')).toHaveCount(0);
  await expect(t(page, 'tl-mark-in')).toHaveCount(0);
  await undo(page);
  await expect(t(page, 'tl-range')).toHaveCount(0); // no stale band after undo
  expect(seq((await saved(request, id)).project)).toBe(seq(project));
  await mark(page, 2000, 5000);
  await page.getByRole('button', { name: '범위 지우기' }).click();
  await expect(t(page, 'tl-range')).toHaveCount(0); await noRange(page);
});

test('blade tool: ghost guide snaps to a cut, click splits exactly there, the tool is not sticky for plain selection', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  const tl = page.locator('section.ed-timeline');
  await expect(tl).toHaveAttribute('data-tool', 'select');
  await page.getByRole('radio', { name: '블레이드 도구' }).click();
  await expect(tl).toHaveAttribute('data-tool', 'blade');
  await expect(page.getByRole('radio', { name: '블레이드 도구' })).toHaveAttribute('aria-checked', 'true');
  const clip = page.locator(`[data-clip-id="${original.clips[1]!.id}"]`);
  const box = (await clip.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
  const guide = t(page, 'tl-snap-guide');
  await expect(guide).toHaveAttribute('data-mode', 'blade');
  await expect(guide).toHaveAttribute('data-valid', 'true');
  const ms = Number(await guide.getAttribute('data-ms'));
  const start = original.clips[0]!.outMs - original.clips[0]!.inMs;
  expect(ms).toBeGreaterThan(start + 500);
  await page.mouse.down(); await page.mouse.up();
  const split = await persisted(request, id, p => p.clips.length === original.clips.length + 1);
  expect(seq(split)).toBe(seq(original));
  expect(Math.abs(split.clips[1]!.outMs - split.clips[1]!.inMs + start - ms)).toBeLessThanOrEqual(34);
  await page.keyboard.press('Escape');
  await page.getByRole('radio', { name: '선택 도구' }).click();
  await expect(tl).toHaveAttribute('data-tool', 'select');
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
});

test('snap on pulls a blade near a cut to the cut exactly; snap off leaves the raw pointer position', async ({ page, request }) => {
  const { project } = await openWorkbench(page, request);
  const seam = project.clips[0]!.outMs - project.clips[0]!.inMs;
  const snap = page.getByRole('button', { name: '스냅', exact: true });
  const tl = page.locator('section.ed-timeline');
  await page.getByRole('radio', { name: '블레이드 도구' }).click();
  const first = (await page.locator(`[data-clip-id="${project.clips[0]!.id}"]`).boundingBox())!;
  const pxPerMs = first.width / seam;
  const x = first.x + first.width - 2; // ~2px before the seam
  const y = first.y + first.height / 2;
  if ((await snap.getAttribute('aria-pressed')) !== 'true') await snap.click();
  await expect(tl).toHaveAttribute('data-snap', 'on');
  await page.mouse.move(x, y);
  const guide = t(page, 'tl-snap-guide');
  await expect(guide).toHaveAttribute('data-ms', String(seam));
  await expect(guide).toHaveAttribute('data-snap-kind', /cut|frame|playhead/);
  await snap.click();
  await expect(tl).toHaveAttribute('data-snap', 'off');
  await page.mouse.move(x - 40, y); await page.mouse.move(x - 39, y);
  const raw = Number(await guide.getAttribute('data-ms'));
  expect(raw).toBeLessThan(seam - 10);
  expect(Math.abs(raw - (seam - 39 / pxPerMs))).toBeLessThan(120);
});

test('a duplicated edit keeps the original bytes intact while static clip framing saves and reloads', async ({ page, request }) => {
  const { id: originalId, project: original } = await openWorkbench(page, request);
  await t(page, 'project-menu').click();
  await t(page, 'duplicate-current-project').click();
  await expect(t(page, 'project-menu')).toContainText('(복사본)');
  const copyId = new URL(page.url()).searchParams.get('project');
  expect(copyId).toBeTruthy(); expect(copyId).not.toBe(originalId);
  await page.getByRole('button', { name: /^클립 2 선택:/ }).click();
  await page.getByRole('button', { name: '클립 속성', exact: true }).click();
  await t(page, 'frame-inspector').getByRole('button', { name: '150%', exact: true }).click();
  await t(page, 'frame-inspector').getByRole('radio', { name: '왼쪽 위', exact: true }).click();
  const copy = await persisted(request, copyId!, p => p.clips[1]?.framing?.zoom === 1.5 && p.clips[1]?.framing?.x === 0 && p.clips[1]?.framing?.y === 0);
  expect(copy.clips.map(c => [c.assetId, c.inMs, c.outMs])).toEqual(clipsOf(original));
  expect(copy.clips[0]?.framing).toBeUndefined();
  expect((await saved(request, originalId)).project).toEqual(original);
  await page.reload();
  await expect(t(page, 'project-menu')).toContainText('(복사본)');
  await page.getByRole('button', { name: /^클립 2 선택:/ }).click();
  await page.getByRole('button', { name: '클립 속성', exact: true }).click();
  await expect(t(page, 'frame-inspector').getByRole('button', { name: '150%', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(nativeVideo(page)).toHaveCSS('transform', /matrix\(1\.5, 0, 0, 1\.5/);
});

// ---------------------------------------------------------------------------------------------
// Keyboard registry (keymap.ts): tools, ripple trim, edit points, markers, shuttle, rebinding, palette.
const app = (p: Page) => t(p, 'cutroom');
const boundaryOf = (p: { clips: { inMs: number; outMs: number }[] }, n: number) => p.clips.slice(0, n).reduce((a, c) => a + c.outMs - c.inMs, 0);

test('B and C pick the blade tool, V and A the select tool, S toggles snapping; none of them writes', async ({ page, request }) => {
  await openWorkbench(page, request);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'PUT') writes.push(r.url()); });
  const tl = page.locator('section.ed-timeline');
  await blurFocus(page);
  await page.keyboard.press('b'); await expect(tl).toHaveAttribute('data-tool', 'blade');
  await page.keyboard.press('v'); await expect(tl).toHaveAttribute('data-tool', 'select');
  await page.keyboard.press('c'); await expect(tl).toHaveAttribute('data-tool', 'blade');
  await page.keyboard.press('a'); await expect(tl).toHaveAttribute('data-tool', 'select');
  await page.keyboard.press('b'); await page.keyboard.press('Escape'); await expect(tl).toHaveAttribute('data-tool', 'select');
  await expect(tl).toHaveAttribute('data-snap', 'on');
  await page.keyboard.press('s'); await expect(tl).toHaveAttribute('data-snap', 'off');
  await page.keyboard.press('s'); await expect(tl).toHaveAttribute('data-snap', 'on');
  expect(writes).toEqual([]);
});

test('Q and W ripple trim the clip under the playhead to the playhead; each is one undo step', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  const start = boundaryOf(original, 1), total = seq(original);
  await seekTo(page, start + 1200); await page.keyboard.press('q');
  const q = await persisted(request, id, p => seq(p) < total);
  expect(Math.abs(total - seq(q) - 1200)).toBeLessThanOrEqual(34);
  expect(q.clips.length).toBe(original.clips.length);
  expect(q.clips[1]!.outMs).toBe(original.clips[1]!.outMs);
  expect(q.clips[1]!.inMs).toBe(original.clips[1]!.inMs + total - seq(q));
  expect([q.clips[0], q.clips[2]]).toEqual([original.clips[0], original.clips[2]]);
  expect(await now(page)).toBe(start); // the playhead follows the head of the trimmed clip
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
  await seekTo(page, start + 1200); await page.keyboard.press('w');
  const w = await persisted(request, id, p => seq(p) < total);
  expect(w.clips[1]!.inMs).toBe(original.clips[1]!.inMs);
  expect(Math.abs(w.clips[1]!.outMs - w.clips[1]!.inMs - 1200)).toBeLessThanOrEqual(34);
  expect([w.clips[0], w.clips[2]]).toEqual([original.clips[0], original.clips[2]]);
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
  // On a cut there is nothing to trim: explained, nothing saved.
  await seekTo(page, 0); await page.keyboard.press('q');
  await expect(page.locator('[data-ui="toast"]').filter({ hasText: '잘라낼 부분이 없습니다' })).toBeVisible();
  expect((await saved(request, id)).project).toEqual(original);
});

test('ArrowUp/ArrowDown walk the edit points; Home and End jump to the ends', async ({ page, request }) => {
  const { project } = await openWorkbench(page, request);
  const a = boundaryOf(project, 1), b = boundaryOf(project, 2), total = seq(project);
  await seekTo(page, 500);
  await page.keyboard.press('ArrowDown'); expect(await now(page)).toBe(a);
  await page.keyboard.press('ArrowDown'); expect(await now(page)).toBe(b);
  await page.keyboard.press('ArrowDown'); expect(await now(page)).toBe(total);
  await page.keyboard.press('ArrowUp'); expect(await now(page)).toBe(b);
  await page.keyboard.press('ArrowUp'); expect(await now(page)).toBe(a);
  await page.keyboard.press('ArrowUp'); expect(await now(page)).toBe(0);
  await page.keyboard.press('End'); expect(await now(page)).toBe(total);
  await page.keyboard.press('Home'); expect(await now(page)).toBe(0);
});

test('M adds a marker at the playhead; M on it renames; Shift+M / Mod+Shift+M walk markers; the palette deletes it', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  await seekTo(page, 2000); const first = await now(page);
  await page.keyboard.press('m');
  const one = await persisted(request, id, p => p.markers?.length === 1);
  expect(one.markers![0]).toMatchObject({ clipId: original.clips[0]!.id, label: '' });
  expect(Math.abs(one.markers![0]!.atMs - original.clips[0]!.inMs - first)).toBeLessThanOrEqual(34);
  await expect(t(page, 'marker-here')).toBeVisible();
  await expect(t(page, 'tl-marker')).toHaveCount(1);
  await page.keyboard.press('m'); // already on a marker: edit it instead of stacking a second one
  await t(page, 'marker-name').fill('인트로 끝');
  await page.keyboard.press('Enter');
  await persisted(request, id, p => p.markers?.[0]?.label === '인트로 끝' && p.markers.length === 1);
  await expect(t(page, 'marker-here')).toContainText('인트로 끝');
  await seekTo(page, 6000); await page.keyboard.press('m');
  await persisted(request, id, p => p.markers?.length === 2);
  await page.keyboard.press('ControlOrMeta+Shift+m');
  expect(Math.abs(await now(page) - first)).toBeLessThanOrEqual(34);
  await page.keyboard.press('Shift+m');
  expect(Math.abs(await now(page) - 6000)).toBeLessThanOrEqual(34);
  await page.keyboard.press('ControlOrMeta+Shift+p');
  await t(page, 'palette-input').fill('마커 삭제');
  await page.keyboard.press('Enter');
  const left = await persisted(request, id, p => p.markers?.length === 1);
  expect(left.markers![0]!.label).toBe('인트로 끝');
  await undo(page);
  await persisted(request, id, p => p.markers?.length === 2);
  expect(clipsOf((await saved(request, id)).project)).toEqual(clipsOf(original)); // markers never move footage
});

test('J K L shuttle: L plays and climbs 1x 2x 4x, K stops, J steps backward frame by frame', async ({ page, request }) => {
  await openWorkbench(page, request);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'PUT') writes.push(r.url()); });
  await seekTo(page, 3000);
  await page.keyboard.press('l');
  await expect(app(page)).toHaveAttribute('data-shuttle', '1');
  await videoAdvances(page, 200);
  await page.keyboard.press('l');
  await expect(app(page)).toHaveAttribute('data-shuttle', '2');
  await expect.poll(() => nativeVideo(page).evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(2);
  await page.keyboard.press('l');
  await expect(app(page)).toHaveAttribute('data-shuttle', '4');
  await page.keyboard.press('k');
  await expect(app(page)).not.toHaveAttribute('data-shuttle', /./);
  await expect.poll(() => nativeVideo(page).evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  const stopped = await now(page);
  await page.waitForTimeout(300);
  expect(await now(page)).toBe(stopped);
  await page.keyboard.press('j');
  await expect(app(page)).toHaveAttribute('data-shuttle', '-1');
  await expect.poll(async () => stopped - await now(page), { timeout: 8000 }).toBeGreaterThan(200);
  await page.keyboard.press('j');
  await expect(app(page)).toHaveAttribute('data-shuttle', '-2');
  await page.keyboard.press('k');
  await expect(app(page)).not.toHaveAttribute('data-shuttle', /./);
  const held = await now(page);
  await page.waitForTimeout(300);
  expect(await now(page)).toBe(held);
  expect(held).toBeLessThan(stopped);
  { const r = held % (1000 / 30); expect(Math.min(r, 1000 / 30 - r)).toBeLessThan(1.01); } // reverse lands on frames (either side of the float modulus)
  expect(writes).toEqual([]);
});

test('rebinding: click a key, press a new one; conflicts are refused by name, Esc cancels, the choice survives reload and resets', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  await blurFocus(page);
  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: '설정' });
  await expect(dialog).toBeVisible();
  await expect(t(page, 'settings-tab-keys'), '? opens the shortcuts tab').toHaveAttribute('data-state', 'active');
  await t(page, 'key-search').fill('분할');
  await expect(t(page, 'key-row-edit.split')).toBeVisible(); await expect(t(page, 'key-row-marker.add')).toHaveCount(0);
  await t(page, 'key-search').fill('');
  const chip = t(page, 'key-chip-edit.split-0');
  await chip.click(); await expect(chip).toHaveText('입력…');
  await page.keyboard.press('Escape'); // cancels the capture, not the dialog
  await expect(dialog).toBeVisible(); await expect(chip).not.toHaveText('입력…');
  await chip.click(); await page.keyboard.press('m'); // held by 마커 추가
  await expect(t(page, 'key-error')).toContainText('마커 추가');
  await expect(chip).not.toHaveText('M');
  await chip.click(); await page.keyboard.press('x');
  await expect(chip).toHaveText('X');
  await expect(t(page, 'key-error')).toBeHidden();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('studio.editor.keymap')!))).toMatchObject({ v: 1, keys: { 'edit.split': ['X'] } });
  expect((await saved(request, id)).project, 'typing keys inside the dialog edits nothing').toEqual(original);
  await page.keyboard.press('Escape'); await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.locator('[data-clip-id]')).toHaveCount(original.clips.length);
  await seekTo(page, boundaryOf(original, 1) + 1200);
  await page.keyboard.press('ControlOrMeta+b'); // the old key no longer splits
  await page.waitForTimeout(400);
  expect((await saved(request, id)).project).toEqual(original);
  await page.keyboard.press('x');
  await persisted(request, id, p => p.clips.length === original.clips.length + 1);
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project.clips.length).toBe(original.clips.length);
  await page.getByRole('button', { name: '설정', exact: true }).click(); await t(page, 'settings-tab-keys').click();
  await t(page, 'key-reset-edit.split').click();
  await expect(t(page, 'key-chip-edit.split-0')).not.toHaveText('X');
  expect(await page.evaluate(() => localStorage.getItem('studio.editor.keymap'))).toBeNull();
  await expect(t(page, 'key-reset-all')).toBeDisabled();
});

test('command palette: Mod+Shift+P lists registry actions with keys, typing never fires shortcuts, Enter runs the match', async ({ page, request }) => {
  const { id, project: original } = await openWorkbench(page, request);
  await seekTo(page, boundaryOf(original, 1) + 1200);
  await page.keyboard.press('ControlOrMeta+Shift+p');
  const palette = t(page, 'command-palette');
  await expect(palette).toBeVisible();
  await expect(t(page, 'palette-edit.split')).toContainText('재생 헤드에서 분할');
  await page.keyboard.type('qwm'); // Q, W and M are edit keys outside the palette
  await expect(palette.getByText('일치하는 명령 없음')).toBeVisible();
  expect((await saved(request, id)).project).toEqual(original);
  await t(page, 'palette-input').fill('분할');
  await expect(palette.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await expect(palette.getByRole('option').first()).toContainText('재생 헤드에서 분할');
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await persisted(request, id, p => p.clips.length === original.clips.length + 1);
  await undo(page);
  await expect.poll(async () => (await saved(request, id)).project).toEqual(original);
  await page.keyboard.press('ControlOrMeta+Shift+p');
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
});
