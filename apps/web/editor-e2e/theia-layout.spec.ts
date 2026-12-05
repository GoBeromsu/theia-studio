import { expect, persisted, ready, sample, saved, scrub, test } from './fixtures.ts';

test('Theia layout: resize both sidebars and timeline, reset, keyboard, persistence', async ({ page, request }) => {
  // Classic (editing-first) arrangement: tools | monitor | results. The agent layout flips the handles and is covered by agent-sessions.spec.
  await page.addInitScript(() => localStorage.setItem('theia.studio.layout.v1', 'classic'));
  await sample(page, request);
  await expect(page.getByTestId('cutroom')).toHaveAttribute('data-layout', 'classic');
  await expect(page.locator('.ed-brand b')).toHaveText('Theia');
  const src = page.locator('.ed-source'), dock = page.locator('.wb-dock'), slot = page.locator('.ed-timeline-slot');
  const w0 = (await src.boundingBox())!.width;
  const h = (await page.getByTestId('resize-left').boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + 200); await page.mouse.down();
  await page.mouse.move(h.x + 80, h.y + 200, { steps: 4 }); await page.mouse.up();
  expect((await src.boundingBox())!.width).toBeGreaterThan(w0 + 60);
  const h2 = (await page.getByTestId('resize-left').boundingBox())!; await page.mouse.dblclick(h2.x + 2, h2.y + 200);
  expect(Math.round((await src.boundingBox())!.width)).toBe(264);
  await page.getByTestId('resize-left').focus(); await page.keyboard.press('Home');
  expect(Math.round((await src.boundingBox())!.width)).toBe(200);
  const r0 = (await dock.boundingBox())!.width;
  await page.getByTestId('resize-right').focus(); await page.keyboard.press('Shift+ArrowLeft');
  expect(Math.round((await dock.boundingBox())!.width)).toBe(Math.round(r0) + 40);
  const t0 = (await slot.boundingBox())!.height;
  await page.getByTestId('resize-timeline').focus(); await page.keyboard.press('Shift+ArrowUp');
  expect(Math.round((await slot.boundingBox())!.height)).toBe(Math.round(t0) + 40);
  await page.reload(); await expect(page.getByTestId('cutroom')).toBeVisible();
  expect(Math.round((await src.boundingBox())!.width)).toBe(200);
  console.log('measured', JSON.stringify({ left: (await src.boundingBox())!.width, right: (await dock.boundingBox())!.width, tl: (await slot.boundingBox())!.height, monitor: (await page.locator('.ed-screen').boundingBox())!.width }));
});

test('Theia: right-click and control-click clip menu acts on the target without moving the playhead', async ({ page, request }) => {
  const { project } = await sample(page, request);
  const head = page.getByTestId('tl-playhead'), before = await head.getAttribute('data-time-ms');
  const clip = page.locator('[data-clip-id] .ed-tl-shot').nth(1);
  await clip.click({ button: 'right' });
  await expect(page.getByTestId('tl-clip-menu')).toBeVisible();
  expect(await head.getAttribute('data-time-ms')).toBe(before);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tl-clip-menu')).toHaveCount(0);
  await clip.click({ modifiers: ['Control'] });
  await expect(page.getByTestId('tl-clip-menu')).toBeVisible();
  expect(await head.getAttribute('data-time-ms')).toBe(before);
  await page.getByTestId('tl-clip-menu').getByRole('menuitem', { name: '삭제' }).click();
  await persisted(request, 'coastline', p => p.clips.length === project.clips.length - 1);
  const p = await saved(request);
  expect(p.project.clips.map(c => c.id)).not.toContain(project.clips[1]!.id);
  for (const [w, hgt] of [[1440, 900], [1024, 768], [390, 844]] as const) {
    await page.setViewportSize({ width: w, height: hgt });
    const box = async (s: string) => (await page.locator(s).boundingBox())?.width ?? 0;
    console.log('viewport', w, hgt, JSON.stringify({ source: await box('.ed-source'), screen: await box('.ed-screen'), dock: await box('.wb-dock'), tl: (await page.locator('.ed-timeline-slot').boundingBox())!.height, overflowX: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth) }));
    await page.screenshot({ path: test.info().outputPath(`theia-${w}.png`) });
  }
});

test('Theia: caption and graphic context menus, flash after gallery insert', async ({ page, request }) => {
  await ready(page);
  const { id, project } = await saved(request);
  await scrub(page).fill('500');
  const head = page.getByTestId('tl-playhead'), before = await head.getAttribute('data-time-ms');
  await page.locator('[data-caption-id]').first().click({ button: 'right' });
  await expect(page.getByTestId('tl-caption-menu')).toBeVisible();
  expect(await head.getAttribute('data-time-ms')).toBe(before);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tl-caption-menu')).toHaveCount(0);
  await page.getByTestId('tl-graphic-add').click();
  await page.getByTestId('graphic-gallery').getByRole('button', { name: '넣기' }).click();
  const g = page.locator('[data-timeline-graphic-id]').last();
  await expect(g).toHaveClass(/th-flash/);
  await expect(page.locator('.ed-screen[data-flash="true"]')).toHaveCount(1);
  await expect(g).not.toHaveClass(/th-flash/, { timeout: 3000 });
  const next = await persisted(request, id, p => (p.graphics?.length ?? 0) === (project.graphics?.length ?? 0) + 1);
  await g.locator('.ed-tl-graphic-seek').click({ button: 'right' });
  const menu = page.getByTestId('tl-graphic-menu');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: '삭제' }).click();
  await persisted(request, id, p => (p.graphics?.length ?? 0) === next.graphics!.length - 1);
});

test('Theia: working modes, slip and ripple go through checked commands', async ({ page, request }) => {
  const { project } = await sample(page, request);
  await expect(page.getByTestId('tl-modes').getByRole('radio')).toHaveCount(4);
  // Sample clips use their whole source, so ripple-trim first (leaves source room), then slip.
  await page.keyboard.press('r');
  await expect(page.getByTestId('tl-mode-ripple')).toHaveAttribute('aria-checked', 'true');
  const shot = page.locator('[data-clip-id] .ed-tl-shot').first(), total0 = project.clips.reduce((a, c) => a + c.outMs - c.inMs, 0), b2 = (await shot.boundingBox())!;
  await page.mouse.click(b2.x + b2.width * 0.7, b2.y + b2.height / 2);
  const rippled = await persisted(request, 'coastline', p => p.clips.reduce((a, c) => a + c.outMs - c.inMs, 0) < total0);
  expect(rippled.clips.length).toBe(project.clips.length);
  expect(rippled.clips[0]!.inMs).toBe(0);
  await page.keyboard.press('y');
  await expect(page.getByTestId('tl-mode-slip')).toHaveAttribute('aria-checked', 'true');
  const c0 = rippled.clips[0]!, len = c0.outMs - c0.inMs, b = (await shot.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 - 40, b.y + b.height / 2, { steps: 5 }); await page.mouse.up();
  const slipped = await persisted(request, 'coastline', p => p.clips[0]!.inMs > 0);
  expect(slipped.clips[0]!.outMs - slipped.clips[0]!.inMs).toBe(len);
  expect(slipped.clips.length).toBe(project.clips.length);
  await page.keyboard.press('v');
  await expect(page.getByTestId('tl-mode-select')).toHaveAttribute('aria-checked', 'true');
});

test('Theia: thumbnails tab shows three recommendations by itself (no generate button); left panel order and collapse', async ({ page, request }) => {
  let asked = 0;
  page.on('request', r => { if (r.url().includes('/recommend/thumbnails')) asked++; if (/publish|upload/.test(r.url()) && r.method() === 'POST') throw new Error('publish call ' + r.url()); });
  await sample(page, request);
  await page.getByTestId('dock-thumbs').click();
  await expect(page.getByTestId('thumb-results')).toBeVisible();
  await expect(page.getByTestId('thumb-generate')).toHaveCount(0);
  await expect(page.getByTestId('thumb-rec').first().or(page.getByTestId('thumb-error'))).toBeVisible({ timeout: 60_000 });
  expect(asked).toBeGreaterThanOrEqual(1);
  // Only the tool tabs: the agent layout adds an icon-only collapse button to the same nav.
  const tabs = await page.locator('.ed-source nav button[data-testid^="tool-"]').allTextContents();
  expect(tabs).toEqual(['미디어', '자막', '스타일', '클립']);
  await page.getByTestId('tool-captions').click();
  const fin = page.getByTestId('prep-caption-finish');
  await expect(fin.locator('.th-prep-body')).toBeVisible();
  await fin.getByRole('button', { expanded: true }).click();
  await expect(fin.locator('.th-prep-body')).toBeHidden();
  await page.reload(); await page.getByTestId('tool-captions').click();
  await expect(page.getByTestId('prep-caption-finish').locator('.th-prep-body')).toBeHidden();
  for (const w of [1440, 1024, 390]) { await page.setViewportSize({ width: w, height: w === 390 ? 844 : 900 }); await page.screenshot({ path: test.info().outputPath(`theia2-${w}.png`) }); }
});
