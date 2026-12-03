import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, sample, test } from './fixtures.ts';

type FakeCall = { endpoint: string; args: Record<string, unknown> };
async function fakeCalls(temp: string): Promise<FakeCall[]> {
  try {
    const lines = (await readFile(join(temp, 'fake-youtube.jsonl'), 'utf8')).trim();
    return lines ? lines.split('\n').map(line => JSON.parse(line) as FakeCall) : [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; // no fake requests recorded yet
    throw e;
  }
}

// No route stubs. fixtures.ts refuses non-simulation, uses a fresh home, and fences browser network access.
test('real render, two separate consents, simulated public readback and receipt-only reopen', async ({ page, request, studio }, info) => {
  test.setTimeout(150_000);
  const publish = '/api/editor/publish', pub = `${publish}/public`;
  const posts: string[] = [];
  page.on('request', r => {
    const path = new URL(r.url()).pathname;
    if (r.method() === 'POST' && (path === publish || path.startsWith(`${publish}/`))) posts.push(path);
  });
  const response = (path: string) => page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === path);
  const fake = () => fakeCalls(studio.temp);
  const writes = (calls: FakeCall[]) => calls.filter(c => c.endpoint === 'videos.update' && c.args.part === 'status');
  await sample(page, request);
  await page.getByTestId('export-open').click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  const priv = dialog.getByRole('region', { name: '비공개 업로드', exact: true });
  const promotion = dialog.getByRole('region', { name: '공개 전환', exact: true });
  await expect(priv.getByText('시뮬레이션', { exact: true })).toBeVisible();
  const upload = priv.getByRole('button', { name: '비공개로 업로드', exact: true });
  await expect(upload).toBeDisabled(); await expect(promotion).toHaveCount(0);
  const [job] = await Promise.all([response('/api/editor/renders'), dialog.getByRole('button', { name: '렌더링 시작' }).click()]);
  expect(job.status()).toBe(202);
  const { id: renderId } = await job.json() as { id: string };
  await expect(dialog.getByRole('link', { name: 'MP4 다운로드' })).toBeVisible({ timeout: 70_000 });
  const title = 'Coastline: local public review';
  await priv.getByLabel('제목', { exact: true }).fill(title);
  const privateConsent = priv.getByRole('checkbox', { name: /비공개/ });
  await expect(privateConsent).not.toBeChecked(); await expect(upload).toBeDisabled();
  await privateConsent.check(); await expect(upload).toBeEnabled();
  expect(posts).toEqual([]); expect(await fake()).toEqual([]);

  const [privateResponse, initialHistory] = await Promise.all([response(publish), response(`${pub}/receipt`), upload.click()]);
  expect(privateResponse.ok()).toBe(true);
  expect(privateResponse.request().postDataJSON()).toMatchObject({ renderId, title, confirmed: true });
  expect(privateResponse.request().headers()['x-editor-publish-mode']).toBe('simulation');
  const privateReceipt = await privateResponse.json();
  expect(privateReceipt).toMatchObject({ privacy: 'private', simulated: true, url: null, videoId: expect.any(String) });
  const { videoId } = privateReceipt;
  expect(await initialHistory.json()).toEqual({ receipt: null });
  const first = await fake();
  expect(first.map(c => c.endpoint)).toEqual(['videos.insert', 'videos.list']);
  expect(first[0]?.args).toMatchObject({ title, privacyStatus: 'private' });
  // React StrictMode may re-mount the local history effect. Neither mount may preview or confirm.
  expect(posts.filter(path => path !== `${pub}/receipt`)).toEqual([publish]);

  const [preview] = await Promise.all([response(`${pub}/preview`), promotion.getByRole('button', { name: '공개 전환 검토' }).click()]);
  expect(preview.ok()).toBe(true);
  const { review } = await preview.json();
  expect(review).toMatchObject({ renderId, videoId, title, mode: 'simulation', channelId: 'UCw0bOwner00000000000000', channelTitle: 'W0b Studio Owner' });
  for (const text of [title, videoId, review.channelId, review.channelTitle]) await expect(promotion).toContainText(text);
  await expect(promotion).toContainText('실제 채널에는 변경이 없습니다');
  const publicConsent = promotion.getByRole('checkbox', { name: '모의 공개 전환에 동의합니다.' });
  const promote = promotion.getByRole('button', { name: '모의 공개 전환', exact: true });
  await expect(publicConsent).not.toBeChecked(); await expect(promote).toBeDisabled();
  expect(posts.filter(p => p === `${pub}/confirm`)).toHaveLength(0); expect(writes(await fake())).toHaveLength(0);
  await publicConsent.check(); await expect(promote).toBeEnabled();
  // Checking the box is not a write either. Only pressing the separate public submit may send one.
  expect(posts.filter(p => p === `${pub}/confirm`)).toHaveLength(0); expect(writes(await fake())).toHaveLength(0);
  await promotion.screenshot({ path: info.outputPath('consented-public-review.png') });
  const [commit] = await Promise.all([response(`${pub}/confirm`), promote.click()]);
  expect(commit.ok()).toBe(true);
  expect(commit.request().headers()['x-editor-publish-mode']).toBe('simulation');
  const submitted = commit.request().postDataJSON();
  expect(submitted).toMatchObject({ confirmPublic: true, title, renderId, videoId, channelId: review.channelId, digest: review.digest });
  expect(submitted.nonce === review.nonce).toBe(true);
  const { receipt } = await commit.json();
  expect(receipt).toMatchObject({ action: 'public_readback', simulated: true, mode: 'simulation', renderId, videoId, title, channelId: review.channelId, digest: review.digest });
  await expect(promotion.getByText('공개 전환 시뮬레이션 기록')).toBeVisible();
  const after = await fake();
  expect(writes(after)).toHaveLength(1);
  expect(writes(after)[0]?.args).toMatchObject({ id: videoId, privacyStatus: 'public', approval: true });
  expect(after.at(-1)).toMatchObject({ endpoint: 'videos.list', args: { ids: [videoId] } });
  // Query the independent temporary journal read-only; an HTTP result alone is not a public readback.
  const data = (await readdir(studio.temp)).filter(p => p.startsWith('data-')); expect(data).toHaveLength(1);
  const db = new DatabaseSync(join(studio.temp, data[0]!, 'editor', 'publishing', 'ledger.sqlite'), { readOnly: true });
  try {
    const actions = db.prepare('SELECT kind,status,readback_json FROM publish_actions WHERE target_youtube_id=? ORDER BY rowid').all(videoId);
    expect(actions.map(a => [a.kind, a.status])).toEqual([['insert_video', 'done'], ['set_privacy', 'done']]);
    expect(JSON.parse(String(actions[0]!.readback_json))).toMatchObject({ videoId, privacyStatus: 'private' });
    expect(JSON.parse(String(actions[1]!.readback_json))).toMatchObject({ videoId, title, channelId: review.channelId, privacyStatus: 'public' });
  } finally { db.close(); }

  await dialog.getByRole('button', { name: '닫기', exact: true }).click(); await expect(dialog).toHaveCount(0);
  const beforeReopen = posts.length;
  await page.reload(); // JS state is discarded; only private upload history is stored client-side
  const [reopened] = await Promise.all([response(`${pub}/receipt`), page.getByTestId('export-open').click()]);
  expect(await reopened.json()).toEqual({ receipt });
  await expect(priv.getByText('시뮬레이션 완료 (실제 업로드 아님)')).toBeVisible();
  await expect(promotion.getByText('공개 전환 시뮬레이션 기록')).toBeVisible();
  await expect(promotion).toContainText('현재 상태 아님'); await expect(promotion.getByRole('button')).toHaveCount(0);
  expect([...new Set(posts.slice(beforeReopen))]).toEqual([`${pub}/receipt`]);
  expect(posts.filter(p => p === `${pub}/confirm`)).toHaveLength(1);
  expect(await fake()).toEqual(after); // zero provider reads or writes to restore historical evidence
  await promotion.screenshot({ path: info.outputPath('reopened-public-receipt.png') });
});
