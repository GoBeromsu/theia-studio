// @vitest-environment jsdom
import './ui/test-dom.ts';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { VisualReviewDialog, type VisualReviewApi } from './VisualReviewDialog.tsx';
import { UIProvider } from './ui/index.ts';
import { resolveKeymap } from './keymap.ts';

const packet = { token: 'vr_t', clip: 'clip-ab12', sample: { filename: 'visual-review-clip-ab12.mp4', max_ms: 8000 }, window: { duration_ms: 8000 } };
const view = { token: 'vr_t', resultSha256: 'sha', draftTitle: 'T · 시각 검토', note: '어두워집니다', diff: { lines: [], markers: [{ atMs: 1500, sequenceMs: 4500, label: '어두워지는 지점' }] } };
function setup(over: Partial<VisualReviewApi> = {}) {
  const api: VisualReviewApi = {
    request: vi.fn(async () => ({ request: packet, filename: 'visual-review-clip-ab12.json', json: '{"a":1}' })),
    sample: vi.fn(async () => ({ blob: new Blob(['mp4']), filename: 'visual-review-clip-ab12.mp4' })),
    preview: vi.fn(async () => view),
    confirm: vi.fn(async () => ({ draftId: 'draft-1', title: 'T' })),
    ...over,
  };
  const save = vi.fn(), onSaved = vi.fn();
  render(<UIProvider keymap={resolveKeymap()}><VisualReviewDialog open onOpenChange={() => {}} projectId="p" clipId="c" revision={3} api={api} save={save} onSaved={onSaved} /></UIProvider>);
  return { api, save, onSaved };
}
it('exports one request and its sample from the same token, only on click', async () => {
  const { api, save } = setup();
  expect(api.request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /요청 저장/ }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]![1]).toBe('visual-review-clip-ab12.json');
  fireEvent.click(screen.getByRole('button', { name: /샘플 저장/ }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(api.request).toHaveBeenCalledTimes(1); expect(api.sample).toHaveBeenCalledWith('vr_t');
  expect(api.request).toHaveBeenCalledWith({ projectId: 'p', clipId: 'c', revision: 3, focus: 'markers', windowStartMs: undefined });
});
it('previews first and saves a new draft only on the explicit button', async () => {
  const { api, onSaved } = setup();
  const save = screen.getByRole('button', { name: /새 초안으로 저장/ });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('답변 붙여넣기'), { target: { value: '{"x":1}' } });
  fireEvent.click(screen.getByRole('button', { name: /검토/ }));
  await screen.findByText(/어두워지는 지점/);
  expect(api.confirm).not.toHaveBeenCalled(); expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('draft-1'));
  expect(api.confirm).toHaveBeenCalledWith('vr_t', 'sha');
  expect((save as HTMLButtonElement).disabled).toBe(true); // no second save of the same reply
});
it('shows a rejected reply and offers no save', async () => {
  setup({ preview: vi.fn(async () => { throw new Error('답변의 token 값이 다릅니다'); }) });
  fireEvent.change(screen.getByLabelText('답변 붙여넣기'), { target: { value: 'x' } });
  fireEvent.click(screen.getByRole('button', { name: /검토/ }));
  expect((await screen.findByRole('alert')).textContent).toContain('token');
  expect((screen.getByRole('button', { name: /새 초안으로 저장/ }) as HTMLButtonElement).disabled).toBe(true);
});
it('a new focus discards the old request', async () => {
  const { api } = setup();
  fireEvent.click(screen.getByRole('button', { name: /요청 저장/ })); await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('radio', { name: '색 보정' }));
  fireEvent.click(screen.getByRole('button', { name: /요청 저장/ })); await waitFor(() => expect(api.request).toHaveBeenCalledTimes(2));
  expect((api.request as ReturnType<typeof vi.fn>).mock.calls[1]![0].focus).toBe('grade');
});
