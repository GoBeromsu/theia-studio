/**
 * Agent layout E2E: the sessions sidebar (create, switch, group into projects, search, fold), the chat as the centre
 * column with one thread per session, keyboard focus, and the responsive arrangement of sessions | chat | monitor | tools.
 * Real web + real projects API on the fixture's own loopback ports and temp data root. Chat requests here are unknown
 * slash commands, answered in the page without any provider.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, sample, saved, test } from './fixtures.ts';

const ui = (p: Page, id: string) => p.getByTestId(id);
const box = async (l: Locator) => (await l.boundingBox())!;
const row = (p: Page, title: string) => ui(p, 'session-row').filter({ hasText: title });
const rowMenu = async (p: Page, title: string) => {
  const li = p.locator('.ss-row').filter({ has: row(p, title) });
  await li.hover();
  return li.getByTestId('session-menu');
};
const group = (p: Page, collection: string) => ui(p, 'session-group').and(p.locator(`[data-collection="${collection}"]`));
const projectId = (p: Page) => new URL(p.url()).searchParams.get('project');
type Rows = { projects: { id: string; title: string; collection?: string }[] };
const rows = async (request: Parameters<typeof saved>[0]) => (await (await request.get('/api/editor/projects')).json() as Rows).projects;

/** One message the page answers by itself: an unknown command gives the user line and an error line. */
async function say(page: Page, text: string) {
  const field = ui(page, 'chat-input');
  await field.fill(text);
  await field.press('Enter');
  await expect(ui(page, 'chat-user').last()).toHaveText(text);
  await expect(ui(page, 'chat-error-text').last()).toContainText('명령을 찾지 못했습니다');
}

test('agent layout at 1440: sessions | chat | monitor | tools; ⌘K and / focus the chat; focus view keeps the picture; the sidebar choice is remembered', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sample(page, request);
  const app = ui(page, 'cutroom'), side = ui(page, 'session-sidebar'), dock = page.locator('.wb-dock'), screen = page.locator('.ed-screen'), tools = page.locator('.ed-source');
  await expect(app).toHaveAttribute('data-layout', 'agent');
  await expect(app).toHaveAttribute('data-sessions', 'open');
  await expect(side).toBeVisible();
  await expect(ui(page, 'project-menu')).toBeHidden();
  await expect(app).not.toHaveAttribute('data-tools-rail', /.*/); // tools start expanded from 1440
  await expect(ui(page, 'tools-collapse')).toBeVisible();
  await expect(ui(page, 'dock-collapse')).toHaveCount(0); // the chat column never folds in this layout

  expect(await page.locator('.ed-workarea > aside, .ed-workarea > .ed-screen').evaluateAll(nodes => nodes.map(n => n.classList[0]))).toEqual(['wb-dock', 'ed-screen', 'ed-source']);
  // Left to right without overlap; the chat is a reading column, not a sliver.
  const [s, d, m, t] = [await box(side), await box(dock), await box(screen), await box(tools)];
  expect(s.x + s.width).toBeLessThanOrEqual(d.x + 1);
  expect(d.x + d.width).toBeLessThanOrEqual(m.x + 1);
  expect(m.x + m.width).toBeLessThanOrEqual(t.x + 1);
  expect(d.width).toBeGreaterThanOrEqual(340);
  expect(d.width).toBeLessThanOrEqual(600);
  expect(m.width).toBeGreaterThan(d.width);
  await expect(page.locator('.wb-dock-tabs button').first()).toHaveText('채팅');
  await expect(ui(page, 'dock-chat')).toHaveAttribute('aria-pressed', 'true');
  await expect(ui(page, 'chat-empty')).toBeVisible();
  await page.screenshot({ path: info.outputPath('agent-1440.png') });

  // Results belong beside the picture; they do not displace the conversation or its unsent draft.
  await ui(page, 'chat-input').fill('이 장면만 살펴보기');
  for (const id of ['cut', 'shorts', 'thumbs']) {
    await ui(page, 'dock-' + id).click();
    await expect(tools.locator('#wb-' + id + '-pane')).toBeVisible();
    await expect(ui(page, 'chat-input')).toBeVisible();
    await expect(ui(page, 'chat-input')).toHaveValue('이 장면만 살펴보기');
    await expect(screen).toBeVisible();
    await ui(page, 'result-back').click();
    await expect(ui(page, 'dock-' + id)).toBeFocused();
    await expect(tools.locator('#wb-' + id + '-pane')).toBeHidden();
  }
  await ui(page, 'chat-input').fill('');

  // Keyboard: ⌘K from the picture focuses the composer; Escape leaves it; '/' comes back.
  const field = ui(page, 'chat-input');
  await page.locator('.ed-mon-stage').click();
  await expect(field).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).not.toBeFocused();
  await page.keyboard.press('/');
  await expect(field).toBeFocused();
  await field.fill('');

  // Focus view: only the monitor and the timeline; back again restores the columns.
  await ui(page, 'focus-workspace').click();
  await expect(side).toBeHidden();
  await expect(dock).toBeHidden();
  expect((await box(screen)).width).toBeGreaterThan(m.width + d.width);
  await ui(page, 'focus-workspace').click();
  await expect(side).toBeVisible(); await expect(dock).toBeVisible();

  // Closing the sidebar (by keyboard) gives its width to the columns and survives a reload.
  await ui(page, 'sessions-toggle').focus();
  await page.keyboard.press('Enter');
  await expect(app).toHaveAttribute('data-sessions', 'closed');
  await expect(side).toBeHidden();
  await expect(ui(page, 'project-menu')).toBeVisible();
  expect((await box(dock)).x).toBeLessThan(d.x - 100);
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(app).toHaveAttribute('data-sessions', 'closed');
  await expect(side).toBeHidden();
  await ui(page, 'sessions-toggle').click();
  await expect(side).toBeVisible();
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(side).toBeVisible();
});

test('sessions: a new session opens empty with its own chat thread and composer draft; switching restores each; the open session survives a reload', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sample(page, request);
  const menu = ui(page, 'project-menu');
  await expect(ui(page, 'session-row')).toHaveCount(1);
  await expect(row(page, '해안선의 기록')).toHaveAttribute('aria-current', 'page');
  const modes = ui(page, 'session-surface');
  await expect(modes.getByRole('radio', { name: '편집실' })).toBeChecked();
  await say(page, '/첫세션');

  // New session: created on the server, opened, listed first-class and current; its chat starts empty.
  await ui(page, 'session-new').click();
  await expect(menu).toContainText('새 세션');
  const fresh = projectId(page);
  expect(fresh).toBeTruthy(); expect(fresh).not.toBe('coastline');
  await expect(ui(page, 'session-row')).toHaveCount(2);
  await expect(row(page, '새 세션')).toHaveAttribute('aria-current', 'page');
  await expect(row(page, '해안선의 기록')).not.toHaveAttribute('aria-current', /.*/);
  await expect(modes.getByRole('radio', { name: '대화' })).toBeChecked();
  await expect(page.locator('.ed-timeline-slot')).toBeHidden();
  await expect(ui(page, 'chat-empty')).toBeVisible();
  await expect(ui(page, 'chat-user')).toHaveCount(0);
  await expect(page.locator('[data-clip-id]')).toHaveCount(0);
  expect((await rows(request)).find((r) => r.id === fresh)?.title).toBe('새 세션');
  await say(page, '/둘째세션');
  await ui(page, 'chat-input').fill('B의 보내지 않은 초안');
  await modes.getByRole('radio', { name: '편집실' }).click();
  await expect(page.locator('.ed-timeline-slot')).toBeVisible();
  await expect(ui(page, 'chat-input')).toHaveValue('B의 보내지 않은 초안');

  // Back to the first session: its own thread, not the other one.
  await row(page, '해안선의 기록').click();
  await expect(menu).toContainText('해안선의 기록');
  await expect(row(page, '해안선의 기록')).toHaveAttribute('aria-current', 'page');
  await expect(ui(page, 'chat-user')).toHaveCount(1);
  await expect(ui(page, 'chat-user')).toHaveText('/첫세션');
  // Unsent text stays with its session while this tab is open (the first session had none).
  await expect(ui(page, 'chat-input')).toHaveValue('');
  await ui(page, 'chat-input').fill('A의 보내지 않은 초안');
  await row(page, '새 세션').click();
  await expect(menu).toContainText('새 세션');
  await expect(ui(page, 'chat-input')).toHaveValue('B의 보내지 않은 초안');
  await expect(ui(page, 'chat-user')).toHaveText('/둘째세션');
  await row(page, '해안선의 기록').click();
  await expect(menu).toContainText('해안선의 기록');
  await expect(ui(page, 'chat-input')).toHaveValue('A의 보내지 않은 초안');

  // Reload keeps the session that was open, with its thread (unsent text is never stored); then the other one, likewise.
  await page.reload();
  await expect(menu).toContainText('해안선의 기록', { timeout: 30_000 });
  await expect(ui(page, 'chat-user')).toHaveText('/첫세션');
  await expect(ui(page, 'chat-input')).toHaveValue('');
  await row(page, '새 세션').click();
  await expect(menu).toContainText('새 세션');
  await expect(ui(page, 'chat-user')).toHaveText('/둘째세션');
  await page.reload();
  await expect(menu).toContainText('새 세션', { timeout: 30_000 });
  expect(projectId(page)).toBe(fresh);
  await expect(modes.getByRole('radio', { name: '편집실' })).toBeChecked();
  await expect(ui(page, 'chat-user')).toHaveText('/둘째세션');
  await expect(ui(page, 'session-row')).toHaveCount(2);
  expect((await saved(request)).project.collection, 'the starter stays outside any project').toBeUndefined();
});

test('sessions: group into a project, add to it, search by title or project, fold (remembered) and rename the project', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sample(page, request);
  await ui(page, 'session-new').click();
  await expect(ui(page, 'project-menu')).toContainText('새 세션');
  const fresh = projectId(page)!;

  // Move the (not open) starter into a new project through its row menu.
  await (await rowMenu(page, '해안선의 기록')).click();
  await page.getByTestId('session-move').click();
  const dialog = ui(page, 'collection-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('collection-name').fill('바다 시리즈');
  await dialog.getByRole('button', { name: '저장' }).click();
  await expect(dialog).toHaveCount(0);
  const sea = group(page, '바다 시리즈');
  await expect(sea).toBeVisible();
  await expect(sea.getByTestId('session-row')).toHaveCount(1);
  await expect(sea.getByTestId('session-row')).toContainText('해안선의 기록');
  await expect.poll(async () => (await saved(request)).project.collection).toBe('바다 시리즈');
  // The loose session is listed apart from the project.
  await expect(group(page, '').getByTestId('session-row')).toHaveCount(1);

  // A new session inside the project: opened, grouped, and named in the header.
  await sea.getByRole('button', { name: '바다 시리즈에 새 세션' }).click();
  await expect(sea.getByTestId('session-row')).toHaveCount(2);
  await expect(ui(page, 'project-collection')).toContainText('바다 시리즈');
  const inner = projectId(page)!;
  expect(inner).not.toBe(fresh);
  await expect.poll(async () => (await rows(request)).find((r) => r.id === inner)?.collection).toBe('바다 시리즈');
  await page.screenshot({ path: info.outputPath('sessions-grouped.png') });

  // Search matches titles and project names; nothing matching says so.
  const search = page.getByRole('searchbox', { name: '세션 검색' });
  await search.fill('해안');
  await expect(ui(page, 'session-row')).toHaveCount(1);
  await expect(ui(page, 'session-row')).toContainText('해안선의 기록');
  await search.fill('바다');
  await expect(ui(page, 'session-row')).toHaveCount(2);
  await search.fill('없는세션zz');
  await expect(ui(page, 'session-row')).toHaveCount(0);
  await expect(ui(page, 'session-sidebar')).toContainText('맞는 세션이 없습니다');
  await search.fill('');
  await expect(ui(page, 'session-row')).toHaveCount(3);

  // Fold the project: its rows hide, the choice survives a reload, and a search still reaches inside.
  const toggle = sea.getByRole('button', { expanded: true }).first();
  await toggle.click();
  await expect(sea.getByRole('button', { expanded: false })).toBeVisible();
  await expect(sea.getByTestId('session-row')).toHaveCount(0);
  await page.reload();
  await expect(ui(page, 'project-menu')).toContainText('새 세션', { timeout: 30_000 });
  await expect(group(page, '바다 시리즈').getByTestId('session-row')).toHaveCount(0);
  await search.fill('해안');
  await expect(group(page, '바다 시리즈').getByTestId('session-row')).toHaveCount(1);
  await search.fill('');
  await group(page, '바다 시리즈').getByRole('button', { expanded: false }).click();
  await expect(group(page, '바다 시리즈').getByTestId('session-row')).toHaveCount(2);

  // Rename the project: every session in it moves, on the server too.
  await group(page, '바다 시리즈').getByRole('button', { name: '프로젝트 이름 바꾸기' }).click();
  await dialog.getByTestId('collection-name').fill('바다 연작');
  await dialog.getByRole('button', { name: '저장' }).click();
  await expect(group(page, '바다 연작').getByTestId('session-row')).toHaveCount(2);
  await expect(group(page, '바다 시리즈')).toHaveCount(0);
  await expect.poll(async () => (await rows(request)).filter((r) => r.collection === '바다 연작').map((r) => r.id).sort()).toEqual(['coastline', inner].sort());
  expect((await rows(request)).find((r) => r.id === fresh)?.collection).toBeUndefined();
});

test('narrower windows: sessions inline but closed at 1200, an overlay below 1150 that leaves the columns alone, a drawer on the phone', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await sample(page, request);
  const app = ui(page, 'cutroom'), side = ui(page, 'session-sidebar'), dock = page.locator('.wb-dock');
  await expect(app).toHaveAttribute('data-layout', 'agent');
  await expect(side).toBeHidden();
  await expect(app).toHaveAttribute('data-tools-rail', /.*/); // tools fold below 1440
  await expect(ui(page, 'chat-input')).toBeVisible();
  const closed = await box(dock);
  await ui(page, 'sessions-toggle').click();
  await expect(side).toBeVisible();
  const s = await box(side), opened = await box(dock);
  expect(s.x + s.width, 'inline: the chat moves aside').toBeLessThanOrEqual(opened.x + 1);
  expect(opened.x).toBeGreaterThan(closed.x + 100);
  await ui(page, 'sessions-toggle').click();
  await expect(side).toBeHidden();

  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(side).toBeHidden();
  const before = await box(dock);
  await ui(page, 'sessions-toggle').click();
  await expect(side).toBeVisible();
  expect(Math.round((await box(dock)).x), 'overlay: the chat column does not move').toBe(Math.round(before.x));
  await page.screenshot({ path: info.outputPath('sessions-overlay-1024.png') });
  await page.getByRole('searchbox', { name: '세션 검색' }).focus();
  await page.keyboard.press('Escape');
  await expect(side).toBeHidden();
  // Opening a session from the overlay closes it.
  await ui(page, 'sessions-toggle').click();
  await ui(page, 'session-new').click();
  await expect(ui(page, 'project-menu')).toContainText('새 세션');
  await expect(side).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(side).toBeHidden();
  await ui(page, 'sessions-toggle').click();
  await expect(side).toBeVisible();
  await row(page, '해안선의 기록').click();
  await expect(ui(page, 'project-menu')).toContainText('해안선의 기록');
  await expect(side).toBeHidden();
  await page.screenshot({ path: info.outputPath('sessions-phone.png') });
});
