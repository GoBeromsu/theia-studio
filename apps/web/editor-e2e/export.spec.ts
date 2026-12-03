import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Locator, Page } from '@playwright/test';
import { expect, sample, test, toolsPath } from './fixtures.ts';

async function download(page: Page, link: Locator) {
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(await file.failure()).toBeNull();
  const path = await file.path(); expect(path).toBeTruthy(); return path!;
}

test('download real MP4 and SRT, then explicitly consent to a simulated private upload', async ({ page, request, studio }) => {
  const { project } = await sample(page, request);
  const publishPosts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/editor/publish') publishPosts.push(req.url());
  });
  await page.getByTestId('export-open').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('시뮬레이션', { exact: true })).toBeVisible();
  const publish = dialog.getByRole('button', { name: '비공개로 업로드', exact: true });
  const confirm = dialog.getByRole('checkbox');
  await expect(publish).toBeDisabled(); await expect(confirm).not.toBeChecked();
  const [job] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/editor/renders'),
    dialog.getByRole('button', { name: '렌더링 시작' }).click(),
  ]);
  expect(job.status()).toBe(202);
  const { id } = await job.json() as { id: string };
  // Polling the real endpoint also exposes failures immediately instead of reporting a missing link.
  await expect.poll(async () => {
    const res = await request.get(`/api/editor/renders/${id}`); const state = await res.json();
    if (state.status === 'failed') throw new Error(state.error); return state.status;
  }, { timeout: 60_000, intervals: [150, 400, 800] }).toBe('ready');
  const mp4 = await download(page, dialog.getByRole('link', { name: 'MP4 다운로드' }));
  const srt = await download(page, dialog.getByRole('link', { name: 'SRT 다운로드' }));
  const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', mp4], { env: { PATH: toolsPath, HOME: studio.temp } });
  const metadata = JSON.parse(stdout) as { streams: Record<string, unknown>[]; format: { duration: string } };
  expect(metadata.streams).toEqual(expect.arrayContaining([
    expect.objectContaining({ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1' }),
    expect.objectContaining({ codec_type: 'audio', codec_name: 'aac' }),
  ]));
  const expectedMs = project.clips.reduce((n, c) => n + c.outMs - c.inMs, 0);
  expect(Math.abs(Number(metadata.format.duration) * 1000 - expectedMs)).toBeLessThan(75);
  const subtitle = await readFile(srt, 'utf8');
  expect(subtitle.match(/\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/g)).toHaveLength(project.captions.length);
  for (const { text } of project.captions) expect(subtitle).toContain(text);
  await expect(publish).toBeDisabled(); expect(publishPosts).toHaveLength(0);
  // Server-side consent is independently required, even when bypassing the disabled button.
  const unconfirmed = await request.post('/api/editor/publish', { headers: { 'x-studio-client': 'web' }, data: { renderId: id, title: 'E2E fixture', description: '', confirmed: false } });
  expect(unconfirmed.status()).toBe(409);
  expect(await unconfirmed.json()).toMatchObject({ error: { code: 'approval_required' } });
  await dialog.getByLabel('제목', { exact: true }).fill('해안선 테스트');
  await confirm.check(); await expect(publish).toBeEnabled();
  await dialog.getByLabel('설명', { exact: true }).fill('합성 샘플만 사용한 로컬 테스트');
  await expect(confirm).not.toBeChecked(); await expect(publish).toBeDisabled();
  await confirm.check();
  const [receipt] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/editor/publish'),
    publish.click(),
  ]);
  expect(receipt.ok()).toBe(true);
  expect(receipt.request().postDataJSON()).toMatchObject({ renderId: id, confirmed: true, title: '해안선 테스트' });
  const body = await receipt.json();
  expect(body).toMatchObject({ privacy: 'private', simulated: true, url: null, videoId: expect.any(String) });
  await expect(dialog.getByText('시뮬레이션 완료 (실제 업로드 아님)', { exact: true })).toBeVisible();
  await expect(dialog.getByText(body.videoId, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('link', { name: /YouTube/ })).toHaveCount(0); expect(publishPosts).toHaveLength(1);
  // Thumbnail: a real 1280x720 JPEG of the clean frame, then one consented, simulated upload for the video above.
  await expect(dialog.getByTestId('thumb-preview')).toBeVisible();
  const jpg = await download(page, dialog.getByRole('link', { name: '썸네일 다운로드' }));
  const image = await promisify(execFile)('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', jpg], { env: { PATH: toolsPath, HOME: studio.temp } });
  expect(image.stdout.trim()).toBe('mjpeg,1280,720');
  const send = dialog.getByTestId('thumb-upload'); await expect(send).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '동의' }).check();
  const [sent] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/editor/publish/thumbnail'),
    send.click(),
  ]);
  expect(sent.ok()).toBe(true);
  expect(sent.request().headers()['x-editor-publish-mode']).toBe('simulation');
  expect(await sent.json()).toMatchObject({ videoId: body.videoId, simulated: true });
  await expect(dialog.getByRole('checkbox', { name: '동의' })).not.toBeChecked(); await expect(send).toBeDisabled();
});

test('live-mode UI with an explicitly stubbed target: no lookup on open, show the channel, send its ID, reject a swap without retry', async ({page,request}) => {
  // This server is still the isolated FAKE service. No identity/secret lookup or external write is possible:
  // only these three loopback response shapes are replaced to exercise the separately guarded live UI.
  const id='UC0000000000000000000000'; const title='테스트용 채널'; let checks=0; let posts=0;
  await page.route('**/api/editor/publish/status', r=>r.fulfill({json:{mode:'live',message:'테스트 전용 대상 확인'}}));
  await page.route('**/api/editor/publish/channel', async r=>{checks++;expect(r.request().method()).toBe('POST');expect(r.request().headers()['x-editor-publish-mode']).toBe('live');await r.fulfill({json:{mode:'live',channelId:id,title}});});
  await page.route('**/api/editor/publish', async r=>{posts++; expect(r.request().headers()['x-editor-channel-id']).toBe(id);expect(r.request().postDataJSON().confirmed).toBe(true);await r.fulfill({status:409,json:{error:{code:'channel_changed',message:'확인한 대상 채널이 변경되었습니다.'}}});});
  await sample(page,request);await page.getByTestId('export-open').click();const dialog=page.getByRole('dialog');
  await expect(dialog.getByText('실제 업로드',{exact:true})).toBeVisible();const consent=dialog.getByRole('checkbox');const publish=dialog.getByRole('button',{name:'비공개로 업로드',exact:true});
  expect(checks).toBe(0);expect(posts).toBe(0);await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/editor/renders'),dialog.getByRole('button',{name:'렌더링 시작'}).click()]);
  await expect(dialog.getByRole('link',{name:'MP4 다운로드'})).toBeVisible({timeout:60000});expect(checks).toBe(0);await expect(consent).toBeDisabled();
  const check=dialog.getByRole('button',{name:'업로드할 채널 확인',exact:true});await check.click();await expect(dialog.getByText(id,{exact:true})).toBeVisible();
  await expect(dialog.getByLabel(new RegExp(title))).toBeVisible();await expect(publish).toBeDisabled();await consent.check();await publish.click();
  await expect(dialog.getByRole('alert').filter({hasText:'채널이 변경'})).toBeVisible();await expect(consent).not.toBeChecked();await expect(publish).toBeDisabled();
  expect(posts).toBe(1);expect(checks).toBe(1);await check.click();await expect(consent).toBeEnabled();expect(checks).toBe(2);expect(posts).toBe(1);
});

test('export options: encoder and quality follow the capabilities and travel in the query; three thumbnail candidates, one is chosen', async ({ page, request }) => {
  test.setTimeout(180_000); // candidates decode up to 90 frames with FFmpeg; slow when the machine is busy
  await sample(page, request);
  const caps = await (await request.get('/api/editor/renders/capabilities')).json() as { videotoolbox: boolean };
  await page.getByTestId('export-open').click();
  const dialog = page.getByRole('dialog');
  const gpu = dialog.getByTestId('export-encoder').getByRole('radio', { name: 'GPU' });
  if (caps.videotoolbox) await expect(gpu).toBeEnabled(); else await expect(gpu).toBeDisabled();
  // No translations: no burn-in language choice.
  await expect(dialog.getByTestId('export-caption-lang')).toHaveCount(0);
  // Candidates from distinct moments; choosing one makes it the thumbnail.
  const cands = dialog.getByTestId('thumb-candidate');
  await expect(dialog.getByTestId('thumb-candidate-loading')).toHaveCount(3);
  await expect(cands.first()).toBeVisible({ timeout: 120_000 });
  expect(await cands.count()).toBeGreaterThanOrEqual(1); expect(await cands.count()).toBeLessThanOrEqual(3);
  await expect(dialog.getByTestId('thumb-frame')).toHaveAttribute('data-source', 'playhead');
  await cands.first().click();
  await expect(cands.first()).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByTestId('thumb-frame')).toHaveAttribute('data-source', 'candidate');
  const src = await cands.first().locator('img').getAttribute('src');
  await expect(dialog.getByTestId('thumb-preview')).toHaveAttribute('src', src!);
  await expect(dialog.getByRole('link', { name: '썸네일 다운로드' })).toHaveAttribute('href', src!);
  await dialog.getByTestId('export-encoder').getByRole('radio', { name: '정밀' }).click();
  await dialog.getByTestId('export-quality').getByRole('radio', { name: '초안' }).click();
  const [job] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/editor/renders'),
    dialog.getByRole('button', { name: '렌더링 시작' }).click(),
  ]);
  expect(new URL(job.url()).search).toBe('?encoder=x264&quality=draft');
  expect(job.status()).toBe(202);
});
