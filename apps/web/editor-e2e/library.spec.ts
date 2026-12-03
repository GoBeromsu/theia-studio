import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { APIRequestContext, Page } from '@playwright/test';
import type { EditorAsset } from '../../../contracts/editor.ts';
import { demoImport, expect, persisted, sample, test, toolsPath } from './fixtures.ts';

const t = (page: Page, id: string) => page.getByTestId(id);
const assets = async (request: APIRequestContext) => ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets;
const item = (page: Page, id: string) => page.locator(`[data-testid="media-item"][data-asset-id="${id}"]`);
async function upload(page: Page, request: APIRequestContext, file: string, name: string) {
  await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/assets' && r.request().method() === 'POST'),
    t(page, 'media-files').setInputFiles(file),
  ]);
  let found: EditorAsset | undefined;
  await expect.poll(async () => { found = (await assets(request)).find(a => a.name === name && !a.id.startsWith('shore-')); return !!found; }).toBe(true);
  await expect(item(page, found!.id)).toBeVisible();
  return found!;
}
async function newFolder(page: Page, name: string) {
  await t(page, 'media-import').click(); await t(page, 'new-folder').click();
  await t(page, 'folder-name').fill(name); await page.keyboard.press('Enter');
  await expect(page.locator(`[data-testid="folder-row"][data-folder$="${name}"]`)).toBeVisible();
}

test('folders: create, move by menu and by drag, breadcrumb, search across folders', async ({ page, request }) => {
  await sample(page, request);
  const clip = await upload(page, request, demoImport, 'shore-2.mp4');
  await newFolder(page, 'B롤');
  const folder = page.locator('[data-testid="folder-row"][data-folder="B롤"]');
  await item(page, clip.id).click({ button: 'right' });
  await t(page, 'menu-move').click(); await page.locator('[data-testid="move-to"][data-folder="B롤"]').click();
  await expect.poll(async () => (await assets(request)).find(a => a.id === clip.id)?.folder).toBe('B롤');
  await expect(item(page, clip.id), 'left the root listing').toHaveCount(0);
  await expect(folder).toContainText('1');
  // Search is a real filter over every folder.
  await t(page, 'media-search').fill('shore-2');
  await expect(item(page, clip.id)).toBeVisible(); await expect(folder).toHaveCount(0);
  await t(page, 'media-search').fill('없는 이름');
  await expect(page.locator('[data-testid="media-item"]')).toHaveCount(0); await expect(page.getByText('결과 없음')).toBeVisible();
  await t(page, 'media-search').fill('');
  // Enter the folder, then drag the item onto the root crumb.
  await folder.click();
  await expect(t(page, 'media-crumbs')).toContainText('B롤'); await expect(item(page, clip.id)).toBeVisible();
  await item(page, clip.id).dragTo(t(page, 'crumb-root'));
  await expect.poll(async () => (await assets(request)).find(a => a.id === clip.id)?.folder ?? '').toBe('');
  await t(page, 'crumb-root').click();
  await expect(item(page, clip.id)).toBeVisible();
  // And back in by dragging onto the folder row.
  await item(page, clip.id).dragTo(folder);
  await expect.poll(async () => (await assets(request)).find(a => a.id === clip.id)?.folder).toBe('B롤');
  // Grid / list toggle keeps the items.
  await folder.click(); await t(page, 'media-view').click();
  await expect(page.locator('.ed-asset-list')).toBeVisible(); await expect(item(page, clip.id)).toBeVisible();
});

test('audio import: a sound-only file gets a waveform tile, is not placed as a clip, and 음악으로 추가 puts it on the music lane at the playhead', async ({ page, request, studio }) => {
  const { id, project } = await sample(page, request);
  const tone = join(studio.temp, 'tone.wav');
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ar', '48000', '-ac', '2', tone], { env: { PATH: toolsPath, HOME: studio.temp } });
  const sound = await upload(page, request, tone, 'tone.wav');
  expect(sound).toMatchObject({ kind: 'audio', width: 0, height: 0, hasAudio: true });
  const row = item(page, sound.id);
  await expect(row).toHaveAttribute('data-kind', 'audio');
  await expect(row.getByTestId('audio-tile')).toBeVisible();
  await expect(row.locator('img')).toHaveCount(0); await expect(row).not.toContainText('0×0');
  await page.waitForTimeout(600);
  expect((await persisted(request, id, () => true)).clips, 'audio is never appended as a video clip').toHaveLength(project.clips.length);
  const playhead = Number(await page.getByRole('slider', { name: '미리보기 재생 위치' }).inputValue());
  await row.click({ button: 'right' });
  await expect(t(page, 'menu-add-clip')).toHaveCount(0);
  await t(page, 'menu-add-music').click();
  const withMusic = await persisted(request, id, p => (p.music?.length ?? 0) === 1);
  expect(withMusic.music![0]).toMatchObject({ assetId: sound.id, startMs: Math.round(playhead), inMs: 0, gainDb: -12, duck: true });
  await expect(page.locator('[data-ui="toast"]').filter({ hasText: '음악을 추가했습니다' })).toBeVisible();
  // One undo step removes it again.
  await page.getByRole('button', { name: '실행 취소', exact: true }).click();
  await persisted(request, id, p => !p.music?.length);
});

test('폴더 가져오기: a local folder path is copied into the library with progress and a result toast', async ({ page, request, studio }) => {
  await sample(page, request);
  const dir = join(studio.temp, 'home', 'Movies', 'trip'); await mkdir(dir, { recursive: true });
  await copyFile(demoImport, join(dir, 'beach.mp4'));
  await t(page, 'media-import').click(); await t(page, 'import-folder').click();
  await t(page, 'import-path').fill('/nope/missing'); await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await t(page, 'import-path').fill(dir); await page.keyboard.press('Enter');
  await expect(page.locator('[data-ui="toast"]').filter({ hasText: '1개 가져옴' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const got = (await assets(request)).find(a => a.name === 'beach.mp4');
  expect(got).toBeTruthy();
  await t(page, 'media-search').fill('beach');
  await expect(item(page, got!.id)).toBeVisible();
});

test('settings: role → connection, model and effort are saved at once through the real routes and survive a reload', async ({ page, request, studio }) => {
  // The fixture server runs with the director off (no providers). Only the provider LIST is added to the real
  // responses here; every GET/PUT still goes to the real settings routes and the real agent-settings.json.
  const providers = [
    { id: 'claude-code', label: 'Claude Code', available: true, detail: '', color: '#D97757', defaultModel: 'sonnet', efforts: ['low', 'medium', 'high'], models: [{ id: 'sonnet', label: 'Sonnet', suggested: true }, { id: 'opus', label: 'Opus', suggested: true }] },
    { id: 'gjc-openai-codex', label: 'GJC', available: true, detail: '', color: '#0FA37F', defaultModel: 'gpt-test', efforts: ['low', 'high'], models: [] },
  ];
  const puts: unknown[] = [];
  await page.route('**/api/editor/agents/settings', async route => {
    if (route.request().method() === 'PUT') puts.push(route.request().postDataJSON());
    const res = await route.fetch(); const body = await res.json();
    await route.fulfill({ response: res, json: res.ok() ? { ...body, providers, recommended: 'claude-code' } : body });
  });
  await sample(page, request);
  await page.keyboard.press('ControlOrMeta+,'); // ⌘, opens settings like any desktop app
  const dialog = page.getByRole('dialog', { name: '설정' });
  await expect(t(page, 'settings-tab-agents')).toHaveAttribute('data-state', 'active');
  for (const role of ['director', 'cut', 'audio', 'caption', 'motion', 'shorts']) await expect(t(page, `agent-row-${role}`)).toBeVisible();
  await expect(t(page, 'agent-status-cut')).toHaveAttribute('data-available', 'true');
  // The owner picks a subscription, then a model by its name; the CLI in between is never a choice.
  await expect(t(page, 'agent-provider-cut')).toHaveText('Claude');
  await expect(t(page, 'agent-settings')).not.toContainText(/GJC|Claude Code/);
  await expect(t(page, 'agent-status-cut')).toHaveAttribute('data-via', 'Claude Code');
  // Suggested model from the list, then a free-text id.
  await t(page, 'agent-model-cut').click(); await page.getByRole('option', { name: 'Opus' }).click();
  await expect.poll(() => puts.length).toBe(1);
  await t(page, 'agent-model-audio').click(); await page.getByRole('option', { name: '직접 입력' }).click();
  await t(page, 'agent-model-input-audio').fill('my-custom/model-1'); await page.keyboard.press('Enter');
  await t(page, 'agent-effort-cut').click(); await page.getByRole('option', { name: '높음', exact: true }).click();
  await t(page, 'agent-provider-caption').click(); await page.getByRole('option', { name: 'ChatGPT' }).click();
  await expect(t(page, 'agent-status-caption')).toHaveAttribute('data-via', 'GJC');
  await t(page, 'agents-at-work').click();
  const want = { roles: { cut: { provider: 'claude-code', model: 'opus', effort: 'high' }, audio: { provider: 'claude-code', model: 'my-custom/model-1' }, caption: { provider: 'gjc-openai-codex' } }, showAgentsAtWork: false };
  await expect.poll(async () => (await (await request.get('/api/editor/agents/settings')).json()).settings).toEqual(want);
  // An id the server pattern refuses is never sent.
  const sent = puts.length;
  await t(page, 'agent-model-motion').click(); await page.getByRole('option', { name: '직접 입력' }).click();
  await t(page, 'agent-model-input-motion').fill('bad model!'); await page.keyboard.press('Enter');
  await expect(t(page, 'agent-model-input-motion')).toHaveAttribute('aria-invalid', 'true');
  await page.waitForTimeout(300); expect(puts.length).toBe(sent);
  // Persisted on disk by the server, and shown again after a reload.
  const files = await readdir(studio.temp, { recursive: true });
  const file = files.find(f => f.endsWith('agent-settings.json'));
  expect(file, 'agent-settings.json written by the real route').toBeTruthy();
  expect(JSON.parse(await readFile(join(studio.temp, file!), 'utf8'))).toMatchObject(want);
  await page.reload();
  await t(page, 'settings-open').click();
  await expect(t(page, 'agent-model-cut')).toHaveText('Opus');
  await expect(t(page, 'agent-model-input-audio')).toHaveValue('my-custom/model-1');
  await expect(t(page, 'agent-effort-cut')).toContainText('높음');
  await expect(t(page, 'agents-at-work')).toHaveAttribute('aria-checked', 'false');
  // 화면: the theme applies at once.
  await t(page, 'settings-tab-look').click();
  await t(page, 'theme-switch').getByRole('radio', { name: '그레이' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-ed-theme', 'grey');
  await expect(dialog).toBeVisible();
});

test('export: Drive에 복사 is hidden without a Drive folder and copies the project into the detected one', async ({ page, request, studio }) => {
  const { id } = await sample(page, request);
  await t(page, 'export-open').click();
  await expect(page.getByRole('dialog').getByRole('link', { name: 'OTIO 다운로드' })).toBeVisible();
  await expect(t(page, 'drive-copy')).toHaveCount(0);
  await page.keyboard.press('Escape');
  const drive = join(studio.temp, 'home', 'Library', 'CloudStorage', 'GoogleDrive-tester@example.com', 'My Drive');
  await mkdir(drive, { recursive: true });
  await t(page, 'export-open').click();
  await expect(t(page, 'drive-account')).toBeVisible();
  await expect(t(page, 'drive-account'), 'the account is shown masked').not.toContainText('tester@example.com');
  await t(page, 'drive-copy-run').click();
  const rows = t(page, 'drive-result').locator('li');
  await expect(rows).toHaveCount(2);
  for (const path of await rows.allTextContents()) expect((await readFile(join(drive, path))).length).toBeGreaterThan(0);
  expect(id).toBeTruthy();
});
