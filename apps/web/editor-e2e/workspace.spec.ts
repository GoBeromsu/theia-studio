import type { EditorAsset, ProjectFile } from '../../../contracts/editor.ts';
import { openAgent } from './workbench-fixture.ts';
import { demoImport, expect, nativeVideo, persisted, sample, saved, scrub, test } from './fixtures.ts';

test('blank project, actual file input, append, byte ranges, editable captions and independent projects', async ({ page, request }) => {
  const original = await sample(page, request);
  const [created] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/projects' && r.request().method() === 'POST'),
    page.getByTestId('session-new').click(),
  ]);
  expect(created.status()).toBe(201);
  const blank: ProjectFile = await created.json();
  expect(blank.id).not.toBe(original.id); expect(blank.project).toMatchObject({ clips: [], captions: [], captionStyle: { preset: 'word-pop' } });
  expect(original.project.captionStyle).toBeUndefined(); // the example keeps its legacy look
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-clip-id]')).toHaveCount(0);
  await page.getByTestId('session-surface').getByRole('radio', { name: '편집실' }).click();
  await expect(page.getByRole('button', { name: '재생', exact: true })).toBeDisabled();
  await page.getByTestId('tool-media').click();
  const [upload] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/assets' && r.request().method() === 'POST'),
    page.getByTestId('media-files').setInputFiles(demoImport),
  ]);
  expect(upload.status(), 'Raw file sent to the real import/transcode endpoint').toBe(201);
  // Chromium may evict the network inspector body for a file POST. Verify the newly persisted
  // catalogue entry independently, not a DevTools cache or the optimistic file name in the UI.
  const library = await request.get('/api/editor/assets'); expect(library.ok()).toBe(true);
  const imported = (await library.json() as { assets: EditorAsset[] }).assets.filter(a => a.name === 'shore-2.mp4');
  expect(imported).toHaveLength(1);
  const asset = imported[0]!;
  expect(asset).toMatchObject({ name: 'shore-2.mp4', width: 1280, height: 720, hasAudio: true });
  expect(asset.id).not.toMatch(/^shore-/); expect(asset.durationMs).toBeGreaterThan(1000);
  expect(asset.frames?.length).toBeGreaterThan(0); expect(asset.peaks?.some(n => n > 0)).toBe(true);
  await persisted(request, blank.id, p => p.clips.length === 1 && p.clips[0]!.assetId === asset.id);
  // A second explicit append from the bin is a second clip instance, not a second media file.
  await page.getByTestId('tool-media').click();
  await page.getByRole('button', { name: `${asset.name} 타임라인에 추가`, exact: true }).click();
  const appended = await persisted(request, blank.id, p => p.clips.length === 2);
  expect(appended.clips.map(c => c.assetId)).toEqual([asset.id, asset.id]);
  expect(appended.clips[0]!.id).not.toBe(appended.clips[1]!.id);
  const media = await request.get(asset.mediaUrl, { headers: { Range: 'bytes=0-31' } });
  expect(media.status()).toBe(206);
  expect(media.headers()['content-range']).toMatch(/^bytes 0-31\/[1-9]\d+$/);
  expect(media.headers()['accept-ranges']).toBe('bytes'); expect(media.headers()['content-type']).toContain('video/mp4');
  const bytes = await media.body(); expect(bytes.length).toBe(32); expect(bytes.toString('ascii', 4, 8)).toBe('ftyp');
  const outside = await request.get(asset.mediaUrl, { headers: { Range: 'bytes=99999999999-' } });
  expect(outside.status()).toBe(416);

  await page.getByTestId('tool-captions').click(); await page.getByTestId('caption-add').click();
  const caption = '테스트로 확인한 해안선 자막';
  await page.getByTestId('caption-text').fill(caption);
  await page.getByRole('button', { name: '자막 적용' }).click();
  await persisted(request, blank.id, p => p.captions.length === 1 && p.captions[0]!.text === caption);
  await expect(page.getByRole('button', { name: `자막 선택: ${caption}` })).toBeVisible();
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  // A new project draws captions with the word-pop preset through the caption layer; the picker switches the look.
  await expect(page.locator('svg.ed-cap-layer[data-preset="word-pop"]')).toBeAttached();
  await expect(page.locator('svg.ed-cap-layer rect[data-part="word"]')).toBeAttached();
  await page.getByTestId('caption-preset').click(); await page.getByRole('option', { name: '프로스트' }).click();
  await persisted(request, blank.id, p => p.captionStyle?.preset === 'frost');
  await expect(page.locator('svg.ed-cap-layer[data-preset="frost"]')).toBeAttached();
  await page.getByTestId('caption-preset').click(); await page.getByRole('option', { name: '단어 강조' }).click();
  const edited = await persisted(request, blank.id, p => p.captionStyle?.preset === 'word-pop');
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await page.getByTestId('session-row').filter({ hasText: original.project.title }).first().click();
  await expect(page.locator('[data-clip-id]')).toHaveCount(original.project.clips.length);
  expect((await saved(request, original.id)).project).toEqual(original.project);
  await page.getByTestId('session-row').filter({ hasText: blank.project.title }).first().click();
  await expect(page.locator('[data-clip-id]')).toHaveCount(2);
  await page.reload();
  await expect(page.getByRole('button', { name: `자막 선택: ${caption}` })).toBeVisible();
  expect((await saved(request, blank.id)).project).toEqual(edited);
});

test('앞 1초 잘라줘: compare original and proposal without saving, explicitly apply and undo', async ({ page, request }) => {
  const initial = await sample(page, request);
  const duration = Number(await scrub(page).getAttribute('max'));
  await openAgent(page); // the agent is a dock tab now, not the default surface
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'PUT' && new URL(r.url()).pathname.endsWith(`/projects/${initial.id}`)) writes.push(r.method()); });
  await page.getByTestId('assistant-command').fill('앞 1초 잘라줘');
  const [proposal] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname.includes('/editor/assist') && r.request().method() === 'POST'),
    page.getByTestId('run-command').click(),
  ]);
  expect(proposal.ok()).toBe(true);
  await page.getByTestId('proposal-before').click();
  await expect(scrub(page)).toHaveAttribute('max', String(duration));
  await page.getByTestId('proposal-preview').click();
  await expect(scrub(page)).toHaveAttribute('max', String(duration - 1000));
  await expect(page.getByTestId('proposal-preview')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-clip-id][data-proposal-change~="trimmed"]')).toHaveCount(1);
  await expect(page.getByRole('group',{name:'편집안 변경 범례'})).toBeVisible();
  // Both UI comparisons were real previews; neither may have touched the original file or its revision.
  expect(writes).toHaveLength(0); expect(await saved(request, initial.id)).toEqual(initial);
  await page.getByTestId('proposal-apply').click();
  const changed = await persisted(request, initial.id, p => p.clips[0]!.inMs === initial.project.clips[0]!.inMs + 1000);
  expect(changed.clips.slice(1)).toEqual(initial.project.clips.slice(1));
  await expect(page.getByTestId('proposal-apply')).toHaveCount(0);
  expect(writes).toHaveLength(1);
  await expect(page.getByRole('group',{name:'편집안 변경 범례'})).toHaveCount(0);
  await page.getByRole('button', { name: '실행 취소', exact: true }).click();
  await expect.poll(async () => (await saved(request, initial.id)).project).toEqual(initial.project);
  await expect(scrub(page)).toHaveAttribute('max', String(duration));
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  test('monitor, editor tools and agent remain reachable without horizontal page overflow', async ({ page, request }) => {
    await sample(page, request);
    await page.getByTestId('mobile-monitor').tap();
    await expect(nativeVideo(page)).toBeInViewport();
    await page.getByTestId('mobile-tools').tap();
    await expect(page.getByRole('button', { name: /미디어 가져오기/ })).toBeInViewport();
    await page.getByTestId('mobile-agent').tap();
    await expect(page.getByTestId('dock-chat')).toHaveAttribute('aria-pressed', 'true'); // mobile keeps the current dock pane
    await expect(page.getByTestId('chat-input')).toBeInViewport();
    await page.getByTestId('chat-details-toggle').tap();
    await expect(page.getByTestId('assistant-command')).toBeInViewport();
    await page.getByTestId('assistant-command').fill('앞 1초 잘라줘');
    await page.getByTestId('run-command').tap();
    await expect(page.getByTestId('proposal-apply')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  });
});

test('two tabs: reject a stale save and recover its changes to a copy without overwriting the first tab', async ({ page, context, request }) => {
  const initial = await sample(page, request);
  const stale = await context.newPage();
  try {
    await stale.goto('/');
    await expect(stale.getByTestId('project-menu')).toContainText(initial.project.title);
    // This tab stays stale on purpose: it must not have polled for the newer revision before it edits.
    await stale.route(url => url.pathname === '/api/editor/projects', route => route.request().method() === 'GET' ? route.abort() : route.continue());
    await page.getByRole('button', { name: '음소거', exact: true }).click();
    const accepted = await persisted(request, initial.id, p => p.muted);
    const [conflict] = await Promise.all([
      stale.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname.endsWith(`/projects/${initial.id}`)),
      (async () => { await stale.getByRole('combobox', { name: '화면 비율' }).click(); await stale.getByRole('option', { name: '1:1' }).click(); })(),
    ]);
    expect(conflict.status()).toBe(409);
    await expect(stale.getByTestId('save-indicator')).toContainText('저장 실패');
    await stale.getByRole('button', { name: '복사본 저장' }).click();
    await expect(stale.getByTestId('project-menu')).toContainText('복구본');
    await expect(stale.getByTestId('save-indicator')).toContainText('저장됨');
    const rows = await (await request.get('/api/editor/projects')).json() as { projects: { id: string; title: string }[] };
    const recovered = rows.projects.find(r => r.id !== initial.id && r.title.includes('복구본'));
    expect(recovered).toBeDefined();
    expect((await saved(request, recovered!.id)).project).toMatchObject({ muted: false, aspect: '1:1', clips: initial.project.clips });
    expect((await saved(request, initial.id)).project).toEqual(accepted);
  } finally { await stale.close(); }
});

test('starter surf pause: the offline audio assistant proposes a real shorter edit without changing the saved project', async ({page,request}) => {
  const initial = await sample(page, request);
  await openAgent(page);
  const [r] = await Promise.all([page.waitForResponse(x => x.request().method()==='POST' && new URL(x.url()).pathname==='/api/editor/assist'),
    page.getByRole('button',{name:/무음 줄이기/}).click()]);
  expect(r.ok()).toBe(true); const suggestion = await r.json();
  expect(suggestion).toMatchObject({engine:'ffmpeg/silencedetect',summary:expect.stringContaining('무음 1곳')});
  await page.getByTestId('proposal-preview').click();
  const after = Number(await scrub(page).getAttribute('max')); expect(after).toBeGreaterThan(19500); expect(after).toBeLessThan(20000);
  expect(await saved(request,initial.id)).toEqual(initial);
  await page.getByRole('button',{name:'취소',exact:true}).click();
  await expect(scrub(page)).toHaveAttribute('max','21000');
});

test('external revision: an idle page picks up a newer saved revision as one undoable step', async ({ page, request }) => {
  const initial = await sample(page, request);
  await expect(page.locator('[data-clip-id]')).toHaveCount(initial.project.clips.length);
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  // Something else (an agent, the CLI, another tab) saves revision + 1 through the same API.
  const external = { ...initial.project, title: '밖에서 고친 편집', clips: initial.project.clips.slice(0, -1), captions: initial.project.captions.filter(c => c.clipId !== initial.project.clips.at(-1)!.id) };
  const put = await request.put(`/api/editor/projects/${initial.id}`, { headers: { 'x-studio-client': 'web' }, data: { revision: initial.revision, project: external } });
  expect(put.ok(), `external save: ${put.status()}`).toBe(true);
  expect((await put.json()).revision).toBe(initial.revision + 1);
  await expect(page.locator('[data-clip-id]')).toHaveCount(external.clips.length, { timeout: 12_000 });
  await expect(page.locator('[data-ui="toast"]').filter({ hasText: '외부 편집을 불러왔습니다' })).toBeVisible();
  await expect(page.getByTestId('project-menu')).toContainText('밖에서 고친 편집');
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  expect((await saved(request, initial.id)).revision, 'picking up writes nothing').toBe(initial.revision + 1);
  // ONE undo restores what this page had before, and saves it on top of the external revision (no conflict).
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('[data-clip-id]')).toHaveCount(initial.project.clips.length);
  await expect.poll(async () => (await saved(request, initial.id)).project).toEqual(initial.project);
  expect((await saved(request, initial.id)).revision).toBe(initial.revision + 2);
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(async () => (await saved(request, initial.id)).project).toEqual(external);
});

test('external revision: unsaved or failed local edits are never replaced', async ({ page, context, request }) => {
  const initial = await sample(page, request);
  const other = await context.newPage();
  try {
    await other.goto('/');
    await expect(other.getByTestId('project-menu')).toContainText(initial.project.title);
    await other.route(url => url.pathname === '/api/editor/projects', route => route.request().method() === 'GET' ? route.abort() : route.continue());
    await page.getByRole('button', { name: '음소거', exact: true }).click();
    await persisted(request, initial.id, p => p.muted);
    await other.getByRole('combobox', { name: '화면 비율' }).click(); await other.getByRole('option', { name: '1:1' }).click(); // stale save fails: this tab now holds unsaved edits
    await expect(other.getByTestId('save-indicator')).toContainText('저장 실패');
    await other.unroute('**/*');
    await other.waitForTimeout(4000); // more than one poll interval
    await expect(other.getByRole('combobox', { name: '화면 비율' })).toHaveText('1:1');
    await expect(other.getByTestId('save-indicator')).toContainText('저장 실패');
  } finally { await other.close(); }
});

test.describe('first run', () => {
  test.use({ starter: false });
  test('opens an EMPTY project with one import affordance; 예제 opens from the session sidebar', async ({ page, request }) => {
    await page.goto('/');
    await expect(page.getByTestId('project-menu')).toContainText('제목 없는 프로젝트');
    await expect(page.locator('[data-clip-id]')).toHaveCount(0);
    const rows = (await (await request.get('/api/editor/projects')).json() as { projects: { id: string }[] }).projects;
    expect(rows).toHaveLength(1); expect(rows[0]!.id).not.toBe('coastline');
    await expect(page.getByTestId('chat-input')).toBeVisible();
    await expect(page.locator('.ed-source')).toBeHidden();
    await expect(page.locator('.ed-timeline-slot')).toBeHidden();
    await page.getByTestId('session-surface').getByRole('radio', { name: '편집실' }).click();
    const source = page.getByRole('complementary', { name: '파일과 편집 결과' });
    await expect(source.getByText('미디어 없음')).toBeVisible();
    await expect(source.getByRole('button', { name: '가져오기', exact: true })).toHaveCount(1);
    await expect(page.getByTestId('media-item')).toHaveCount(0);
    await page.getByTestId('session-starter').click();
    await expect(page.getByTestId('project-menu')).toContainText('해안선의 기록');
    await expect(page.locator('[data-clip-id]')).toHaveCount(3);
    expect((await (await request.get('/api/editor/projects/coastline')).json() as ProjectFile).project.clips).toHaveLength(3);
  });
});
