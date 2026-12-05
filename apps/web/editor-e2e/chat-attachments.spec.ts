import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { demoImport, expect, persisted, sample, saved, test } from './fixtures.ts';

const by = (p: Page, id: string) => p.getByTestId(id);
const srt = { name: 'example.srt', mimeType: 'application/x-subrip', buffer: Buffer.from('1\n00:00:00,200 --> 00:00:01,000\n내 자막\n') };
const vtt = { name: 'timed.vtt', mimeType: 'text/vtt', buffer: Buffer.from('WEBVTT\n\n00:06.500 --> 00:07.500\nAcross the cut\n') };
const chat = async (page: Page) => { await by(page, 'session-surface').getByRole('radio', { name: '대화', exact: true }).click(); await expect(by(page, 'chat-composer')).toBeVisible(); };
async function newChat(page: Page) {
  const made = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/editor/projects' && r.ok());
  await by(page, 'session-new').click(); const { id } = await (await made).json();
  expect(id).toEqual(expect.any(String)); expect(id).not.toBe('coastline');
  await expect.poll(() => new URL(page.url()).searchParams.get('project')).toBe(id);
  await expect(page.locator('[data-testid=session-row][aria-current=page]')).toHaveAttribute('data-session-id', id);
  await chat(page); return id as string;
}
/** Only packaged/generated files and isolated loopback editor routes; explicitly block any run, including a local auto-edit. */
async function noAgent(page: Page) {
  const calls: string[] = [];
  await page.route(/\/api\/editor\/(?:skills\/runs|crew\/(?:jobs|plan)|assist)(?:\?|$)/, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const path = new URL(route.request().url()).pathname;
    // Crew controls ask for a local cost estimate on mount/sequence changes. It does not start a job or call a provider.
    if (path.endsWith('/plan')) return route.fulfill({ status: 404, json: { error: { code: 'unavailable' } } });
    calls.push(path); await route.abort();
  });
  return calls;
}
async function drop(page: Page, name: string, text: string, target = 'chat-composer') {
  const data = await page.evaluateHandle(({ name, text }) => { const dt = new DataTransfer(); dt.items.add(new File([text], name)); return dt; }, { name, text });
  await by(page, target).dispatchEvent('dragover', { dataTransfer: data });
  await expect(by(page, 'chat')).toHaveAttribute('data-file-over', 'true');
  await by(page, target).dispatchEvent('drop', { dataTransfer: data }); await data.dispose();
}
function syntheticWave() {
  const rate = 8000, n = rate * 2, wav = Buffer.alloc(44 + n); // One second of synthetic PCM silence.
  wav.write('RIFF'); wav.writeUInt32LE(36 + n, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n, 40); return wav;
}

test('keyboard picker, cancel then drop to explicitly replace existing cues across a cut; draft and @context stay intact', async ({ page, request }, info) => {
  const calls = await noAgent(page), old = await sample(page, request); await chat(page);
  const input = by(page, 'chat-input'); await input.fill('@'); await input.press('Enter'); await expect(by(page, 'chat-input-mention')).toHaveCount(1);
  await input.fill('저장하지 않은 질문');
  const plus = by(page, 'chat-attach'); await plus.focus(); await plus.press('Enter');
  const picker = page.waitForEvent('filechooser'); await by(page, 'chat-attach-files').press('Enter'); await (await picker).setFiles(vtt);
  await expect(by(page, 'chat-subtitle-preview')).toContainText('기존 자막 3개');
  await by(page, 'chat-composer').screenshot({ path: info.outputPath('subtitle-import-preview.png') });
  expect((await saved(request, old.id)).project.captions).toEqual(old.project.captions);
  await by(page, 'chat-subtitle-cancel').click(); await expect(by(page, 'chat-subtitle-preview')).toHaveCount(0);
  await drop(page, vtt.name, vtt.buffer.toString()); await expect(by(page, 'chat-subtitle-preview')).toContainText('Across the cut');
  await by(page, 'chat-subtitle-apply').click(); await expect(by(page, 'chat-file-notice')).toContainText('적용됨');
  const next = await persisted(request, old.id, p => p.captions.length === 2);
  expect(next.captions.map(c => [c.clipId, c.startMs, c.endMs, c.text])).toEqual([[old.project.clips[0]!.id, 6500, 7000, 'Across the cut'], [old.project.clips[1]!.id, 0, 500, 'Across the cut']]);
  await expect(input).toHaveValue('저장하지 않은 질문'); await expect(by(page, 'chat-input-mention')).toHaveCount(1); expect(calls).toEqual([]);
});

test('subtitles wait on an empty timeline, invalid files are recoverable, unconfirmed subtitles never cross sessions', async ({ page, request }) => {
  const calls = await noAgent(page); await sample(page, request); const id = await newChat(page);
  await expect(by(page, 'chat-file-hint')).toBeVisible();
  await drop(page, 'bad.txt', 'not accepted', 'chat-empty'); await expect(by(page, 'chat-file-errors')).toContainText('bad.txt');
  await drop(page, 'broken.srt', 'bad timestamp'); await expect(by(page, 'chat-file-errors')).toContainText('broken.srt');
  await drop(page, srt.name, srt.buffer.toString(), 'chat-log'); await expect(by(page, 'chat-subtitle-apply')).toBeDisabled(); await expect(by(page, 'chat-subtitle-preview')).toContainText('먼저');
  await by(page, 'chat-attachment-files').setInputFiles(demoImport); await expect(by(page, 'chat-subtitle-apply')).toBeEnabled(); expect((await saved(request, id)).project.captions).toHaveLength(0);
  await by(page, 'chat-subtitle-apply').click(); await persisted(request, id, p => p.captions[0]?.text === '내 자막');
  await drop(page, 'unconfirmed.srt', srt.buffer.toString()); await expect(by(page, 'chat-subtitle-preview')).toContainText('unconfirmed');
  await page.locator('[data-testid=session-row][data-session-id=coastline]').click(); await expect.poll(() => new URL(page.url()).searchParams.get('project')).toBe('coastline'); await chat(page); await expect(by(page, 'chat-subtitle-preview')).toHaveCount(0);
  expect((await saved(request)).project.captions).toHaveLength(3); expect(calls).toEqual([]);
});

test('mixed subtitles-first input imports real synthetic video and library audio but stages captions; rejected media has no success receipt', async ({ page, request }) => {
  const calls = await noAgent(page); await sample(page, request); const id = await newChat(page);
  const files = by(page, 'chat-attachment-files'); await files.setInputFiles([srt,
    { name: 'generated.mp4', mimeType: 'video/mp4', buffer: await readFile(demoImport) },
    { name: 'silence.wav', mimeType: 'audio/wav', buffer: syntheticWave() }, { name: 'corrupt.mp4', mimeType: 'video/mp4', buffer: Buffer.from('not media') }]);
  await expect(by(page, 'chat-file-errors')).toContainText('corrupt.mp4'); await expect(by(page, 'chat-file-notice')).toContainText('silence.wav');
  await expect(by(page, 'chat-file-notice')).not.toContainText('corrupt.mp4'); await expect(by(page, 'chat-subtitle-apply')).toBeEnabled();
  const before = (await saved(request, id)).project; expect(before.clips).toHaveLength(1); expect(before.captions).toHaveLength(0);
  const library = await (await request.get('/api/editor/assets')).json(); expect(library.assets).toContainEqual(expect.objectContaining({ name: 'silence.wav', kind: 'audio' }));
  await by(page, 'chat-subtitle-apply').click(); await persisted(request, id, p => p.captions.length === 1 && p.captions[0]?.clipId === before.clips[0]?.id); expect(calls).toEqual([]);
});

test('locked V1 imports a video to the library only and never reports a timeline addition', async ({ page, request }) => {
  const calls = await noAgent(page), { id, revision, project } = await saved(request);
  const put = await request.put('/api/editor/projects/' + id, { headers: { 'x-studio-client': 'web' }, data: { revision, project: { ...project, tracks: { V1: { locked: true } } } } });
  expect(put.ok()).toBe(true); await page.goto('/'); await chat(page);
  await by(page, 'chat-attachment-files').setInputFiles({ name: 'locked-video.mp4', mimeType: 'video/mp4', buffer: await readFile(demoImport) });
  await expect(by(page, 'chat-file-errors')).toContainText('라이브러리에만'); await expect(by(page, 'chat-file-notice')).toHaveCount(0);
  expect((await saved(request, id)).project.clips).toEqual(project.clips);
  expect((await (await request.get('/api/editor/assets')).json()).assets).toContainEqual(expect.objectContaining({ name: 'locked-video.mp4' })); expect(calls).toEqual([]);
});
