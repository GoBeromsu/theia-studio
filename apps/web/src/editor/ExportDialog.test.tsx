// @vitest-environment jsdom
import './ui/test-dom.ts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { ExportDialog, parseChannel } from './ExportDialog.tsx';
import { UIProvider } from './ui/index.ts';

const project: EditorProject = { version: 1, title: '제목', aspect: '9:16', muted: false, clips: [], captions: [] };
type Routes = Record<string, (init?: RequestInit) => { status?: number; json: unknown }>;
function serve(routes: Routes) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const hit = routes[url]?.(init) ?? { status: 404, json: { error: { code: 'not_found', message: 'none' } } };
    return new Response(JSON.stringify(hit.json), { status: hit.status ?? 200, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}
const base: Routes = { '/api/editor/publish/status': () => ({ json: { mode: 'simulation', message: '연습' } }) };
const open = (props: Partial<Parameters<typeof ExportDialog>[0]> = {}) =>
  render(<div className="ed-app"><UIProvider><ExportDialog project={project} projectId="f1" onClose={() => {}} {...props} /></UIProvider></div>);

beforeEach(() => { serve(base); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('ExportDialog initial render', () => {
  it('is a modal dialog with geometry and 30 fps, and no helper paragraphs', async () => {
    open();
    const dialog = screen.getByRole('dialog', { name: '내보내기' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByTestId('export-spec').textContent).toBe('9:16 · 1080×1920 · 30 fps · 자막 번인 + SRT');
    await waitFor(() => expect(screen.getByText('시뮬레이션')).toBeTruthy());
    expect(dialog.textContent).not.toContain('완료되면');
  });
  it('blocks upload and preview before a ready render; consent unchecked', () => {
    open();
    expect(document.querySelector('video')).toBeNull();
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false');
    expect((screen.getByRole('button', { name: '비공개로 업로드' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: '렌더링 시작' })).toBeTruthy();
  });
  it('shows no channel UI before an explicit check', () => {
    open();
    expect(document.body.textContent).not.toContain('채널 확인');
    expect(document.body.textContent).not.toContain('업로드 대상');
  });
});

describe('parseChannel', () => {
  it('accepts only a complete live response', () => {
    expect(parseChannel({ mode: 'live', channelId: 'UC1', title: 'Me' })).toEqual({ channelId: 'UC1', title: 'Me' });
    expect(parseChannel({ mode: 'simulation', channelId: 'UC1', title: 'Me' })).toBeNull();
    expect(parseChannel({ mode: 'live', channelId: '', title: 'Me' })).toBeNull();
    expect(parseChannel({ mode: 'live', channelId: 'UC1' })).toBeNull();
    expect(parseChannel(null)).toBeNull();
  });
});

describe('loudness select and edit-list downloads', () => {
  const loudness = () => screen.getByTestId('export-loudness') as HTMLButtonElement;
  it('is off by default and read-only without a callback', () => {
    open();
    expect(loudness().textContent).toContain('음량 맞춤 끔');
    expect(loudness().disabled).toBe(true);
  });
  it('reflects project.loudness, the prop wins over the project, and a choice calls back with the target', async () => {
    const withTarget = { ...project, loudness: { targetLufs: -16 } } as EditorProject;
    const first = open({ project: withTarget, onLoudness: () => {} });
    expect(loudness().textContent).toContain('−16 LUFS');
    first.unmount();
    const onLoudness = vi.fn();
    open({ project: withTarget, loudness: -23, onLoudness });
    expect(loudness().textContent).toContain('−23 LUFS');
    expect(loudness().disabled).toBe(false);
    const user = userEvent.setup();
    await user.click(loudness());
    await user.click(await screen.findByRole('option', { name: '−14 LUFS · YouTube' }));
    expect(onLoudness).toHaveBeenCalledWith(-14);
  });
  it('links OTIO and EDL as plain downloads for a saved project only', () => {
    const saved = open();
    const otio = screen.getByRole('link', { name: 'OTIO 다운로드' }) as HTMLAnchorElement;
    expect(otio.getAttribute('href')).toBe('/api/editor/projects/f1/export.otio'); expect(otio.hasAttribute('download')).toBe(true);
    expect(screen.getByRole('link', { name: 'EDL 다운로드' }).getAttribute('href')).toBe('/api/editor/projects/f1/export.edl');
    saved.unmount();
    open({ projectId: undefined });
    expect(screen.queryByRole('link', { name: 'OTIO 다운로드' })).toBeNull();
  });
});

describe('Drive에 복사', () => {
  it('is hidden without a mounted Drive folder (or without the route)', async () => {
    open();
    await waitFor(() => expect(screen.getByText('시뮬레이션')).toBeTruthy());
    expect(screen.queryByTestId('drive-copy')).toBeNull();
  });
  it('shows the detected account, copies the project and lists the resulting paths', async () => {
    const calls = serve({
      ...base,
      '/api/editor/drive/status': () => ({ json: { mounts: [{ id: 'm1', label: 'g***@gmail.com', available: true }] } }),
      '/api/editor/drive/copy': () => ({ json: { mount: { id: 'm1', label: 'g***@gmail.com' }, folder: 'Cutroom/제목', files: [{ name: '제목.json', path: 'Cutroom/제목/제목.json', bytes: 10 }, { name: '제목.otio', path: 'Cutroom/제목/제목.otio', bytes: 20 }] } }),
    });
    open();
    expect((await screen.findByTestId('drive-account')).textContent).toBe('g***@gmail.com');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Drive에 복사' }));
    const result = await screen.findByTestId('drive-result');
    expect([...result.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Cutroom/제목/제목.json', 'Cutroom/제목/제목.otio']);
    const post = calls.find((c) => c.url === '/api/editor/drive/copy')!;
    expect(JSON.parse(String(post.init!.body))).toEqual({ projectId: 'f1', mountId: 'm1' });
  });
  it('several accounts: nothing is copied until one is chosen', async () => {
    serve({ ...base, '/api/editor/drive/status': () => ({ json: { mounts: [{ id: 'a', label: 'a***' }, { id: 'b', label: 'b***' }] } }) });
    open();
    expect(await screen.findByTestId('drive-mount')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Drive에 복사' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('썸네일 row', () => {
  const filmed: EditorProject = { ...project, aspect: '16:9', title: '  제주 한 달\n살기  ', clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 4000 }] };
  const made = (calls: { url: string; init?: RequestInit }[]) => calls.filter((c) => c.url === '/api/editor/thumbnails').map((c) => JSON.parse(String(c.init!.body)));
  const thumbs: Routes = { ...base, '/api/editor/thumbnails': (init) => { const b = JSON.parse(String(init!.body)); const id = `${b.side}-${b.style}`; return { status: 201, json: { id, width: 1280, height: 720, bytes: 9, imageUrl: `/api/editor/thumbnails/${id}/image` } }; } };
  beforeEach(() => { localStorage.clear(); });

  it('is inert without clips: no request, disabled inputs, no preview box', async () => {
    const calls = serve(thumbs);
    open();
    const row = screen.getByTestId('thumb-row');
    expect((screen.getByLabelText('썸네일 문구') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId('thumb-frame')).toBeNull();
    expect((screen.getByTestId('thumb-upload') as HTMLButtonElement).disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 450));
    expect(made(calls)).toEqual([]);
    expect(row.querySelector('p')).toBeNull(); // no helper paragraph
  });

  it('makes a preview from the playhead with the project title, and remakes it when side, style or text change', async () => {
    const calls = serve(thumbs);
    open({ project: filmed, timeMs: 99_999.6 });
    const text = screen.getByLabelText('썸네일 문구') as HTMLInputElement;
    expect(text.value).toBe('제주 한 달 살기'); expect(text.maxLength).toBe(40);
    expect(screen.getByTestId('thumb-frame')).toBeTruthy(); // the box is reserved before the image arrives
    const img = (await screen.findByTestId('thumb-preview')) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/editor/thumbnails/left-clean/image');
    expect(made(calls)).toEqual([{ project: filmed, timeMs: 3999, title: '제주 한 달 살기', side: 'left', style: 'clean' }]);
    const post = calls.find((c) => c.url === '/api/editor/thumbnails')!;
    expect(post.init!.method).toBe('POST'); expect((post.init!.headers as Record<string, string>)['x-studio-client']).toBe('web');
    const link = screen.getByRole('link', { name: '썸네일 다운로드' }) as HTMLAnchorElement;
    expect([link.getAttribute('href'), link.getAttribute('download')]).toEqual(['/api/editor/thumbnails/left-clean/image', 'thumbnail.jpg']);
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: '오른쪽' }));
    await user.click(screen.getByRole('radio', { name: '박스' }));
    await waitFor(() => expect((screen.getByTestId('thumb-preview') as HTMLImageElement).getAttribute('src')).toBe('/api/editor/thumbnails/right-box/image'), { timeout: 2000 });
    expect(made(calls).at(-1)).toMatchObject({ side: 'right', style: 'box', timeMs: 3999 });
    await user.clear(text);
    await waitFor(() => expect(screen.queryByTestId('thumb-preview')).toBeNull());
    expect(screen.queryByRole('link', { name: '썸네일 다운로드' })).toBeNull();
    // Upload stays off until a video was uploaded in this dialog; the reason is a tooltip, not a paragraph.
    const upload = screen.getByTestId('thumb-upload') as HTMLButtonElement;
    expect(upload.disabled).toBe(true); expect(upload.textContent).toBe('썸네일 올리기');
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(calls.some((c) => c.url === '/api/editor/publish/thumbnail')).toBe(false);
  });

  it('shows the server message when the frame cannot be made', async () => {
    serve({ ...base, '/api/editor/thumbnails': () => ({ status: 400, json: { error: { code: 'invalid_time', message: '시점을 다시 골라 주세요.' } } }) });
    open({ project: filmed, timeMs: 10 });
    expect((await screen.findByRole('alert')).textContent).toContain('시점을 다시 골라 주세요.');
    expect(screen.queryByTestId('thumb-preview')).toBeNull();
  });

  it('after an upload in this dialog: consent, then one POST with the shown mode, video and thumbnail; consent resets', async () => {
    const calls = serve({
      ...thumbs,
      '/api/editor/renders': () => ({ status: 202, json: { id: 'r1', status: 'queued', progress: 0 } }),
      '/api/editor/renders/r1': () => ({ json: { id: 'r1', status: 'ready', progress: 100, videoUrl: '/api/editor/renders/r1/video' } }),
      '/api/editor/publish': () => ({ json: { videoId: 'vid123', url: null, privacy: 'private', simulated: true } }),
      '/api/editor/publish/thumbnail': (init) => ({ json: { ...JSON.parse(String(init!.body)), confirmed: undefined, simulated: true } }),
    });
    open({ project: filmed, projectId: 'thumb-flow', timeMs: 1200 });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '렌더링 시작' }));
    await screen.findByRole('link', { name: 'MP4 다운로드' });
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: '비공개로 업로드' }));
    await screen.findByText('시뮬레이션 완료 (실제 업로드 아님)');
    await screen.findByTestId('thumb-preview');
    const upload = () => screen.getByTestId('thumb-upload') as HTMLButtonElement;
    const consent = screen.getByRole('checkbox', { name: '동의' }); // the upload form's checkbox is gone; this is the only one
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(consent.getAttribute('aria-checked')).toBe('false'); expect(upload().disabled).toBe(true);
    await user.click(consent); expect(upload().disabled).toBe(false);
    await user.click(upload());
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/editor/publish/thumbnail')).toHaveLength(1));
    const post = calls.find((c) => c.url === '/api/editor/publish/thumbnail')!;
    expect(JSON.parse(String(post.init!.body))).toEqual({ videoId: 'vid123', thumbnailId: 'left-clean', confirmed: true });
    expect(post.init!.headers).toMatchObject({ 'x-editor-publish-mode': 'simulation', 'x-studio-client': 'web' });
    expect((post.init!.headers as Record<string, string>)['x-editor-channel-id']).toBeUndefined();
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '동의' }).getAttribute('aria-checked')).toBe('false'));
    expect(upload().disabled).toBe(true); expect(screen.queryByRole('alert')).toBeNull();
  });
});
